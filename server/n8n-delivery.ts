import {
  base64ToBytes,
  booleanValue,
  commitWrites,
  constantTimeEqual,
  documentName,
  fieldBoolean,
  fieldInteger,
  fieldString,
  fieldTimestamp,
  getDocument,
  googleAccessToken,
  headerValue,
  integerValue,
  stableId,
  stringArrayValue,
  stringValue,
  timestampValue,
  type FirestoreDocument,
  type FirestoreValue,
  type ServerRequest,
} from './server-data.js';
import { contactStages } from './contacts.js';
import { deliverFollowUp } from './followup-dispatch.js';
import { listDueScheduledJobs, putScheduledJob, removeScheduledJob } from './scheduler-store.js';
import { assertPublicWebhookHost, decryptVerifiedWebhook, postPinnedWebhook, type WebhookTransport } from './webhook-connector.js';

export type AutomationEvent = {
  id: string;
  type: 'conversation.started' | 'conversation.escalated' | 'conversation.resolved' | 'lead.captured' | 'value.attributed' | 'message.received';
  workspaceId: string;
  channel: string;
  contactId: string;
  contactName: string;
  conversationId?: string;
  occurredAt: string;
  preview?: string;
  body?: string;
};

export type N8nEvent = AutomationEvent;

type AutomationStep = { kind: string; config: Record<string, FirestoreValue> };
type AutomationDefinition = { id: string; name: string; trigger: string; keywords: string[]; steps: AutomationStep[] };
type StepResult = { kind: string; status: 'done' | 'skipped' | 'waiting' | 'failed'; detail: string };
type StepOutcome = Omit<StepResult, 'kind'>;

export type AutomationContext = {
  desiredChannels: string[];
  n8nHealthy: boolean;
  n8nWebhookUrl: string;
  n8nSigningSecret: string;
  webhookHealthy: boolean;
  webhookUrl: string;
  webhookHostname: string;
  webhookSigningSecret: string;
  webhookTransport?: WebhookTransport;
  automations: AutomationDefinition[];
};

type FirestoreList = { documents?: FirestoreDocument[] };

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const followUpDelays = new Set([15, 60, 240, 1_440, 4_320, 10_080]);
const done = (detail = ''): StepOutcome => ({ status: 'done', detail });
const skipped = (detail: string): StepOutcome => ({ status: 'skipped', detail });
const failed = (detail: string): StepOutcome => ({ status: 'failed', detail });

function cleanText(value: unknown, maximum: number) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, maximum) : '';
}

function fieldStringArray(document: FirestoreDocument | null, name: string) {
  return (document?.fields?.[name]?.arrayValue?.values || []).flatMap((value) => value.stringValue ? [value.stringValue] : []);
}

function fieldMap(document: FirestoreDocument, name: string) {
  return document.fields?.[name]?.mapValue?.fields || {};
}

function configString(config: Record<string, FirestoreValue>, name: string) {
  return config[name]?.stringValue || '';
}

function configNumber(config: Record<string, FirestoreValue>, name: string) {
  const value = config[name];
  return Number(value?.integerValue ?? value?.doubleValue ?? Number.NaN);
}

function encodedPath(path: string) {
  return path.split('/').map(encodeURIComponent).join('/');
}

async function listDocuments(projectId: string, accessToken: string, path: string) {
  const documents: FirestoreDocument[] = [];
  let pageToken = '';
  for (let page = 0; page < 5; page += 1) {
    const url = new URL(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodedPath(path)}`);
    url.searchParams.set('pageSize', '100');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 404) return documents;
    if (!response.ok) throw new Error('SERVER_STORAGE_READ_FAILED');
    const payload = (await response.json()) as FirestoreList & { nextPageToken?: string };
    documents.push(...(payload.documents || []));
    pageToken = payload.nextPageToken || '';
    if (!pageToken) break;
  }
  return documents;
}

async function decryptN8n(document: FirestoreDocument | null) {
  const keyBytes = base64ToBytes((process.env.CONNECTOR_ENCRYPTION_KEY || '').trim());
  const ciphertext = fieldString(document, 'ciphertext');
  const iv = fieldString(document, 'iv');
  if (!document || keyBytes.byteLength !== 32 || !ciphertext || !iv) return null;
  try {
    const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
    const ivBytes = base64ToBytes(iv);
    const cipherBytes = base64ToBytes(ciphertext);
    const ivCopy = new Uint8Array(ivBytes.byteLength);
    const cipherCopy = new Uint8Array(cipherBytes.byteLength);
    ivCopy.set(ivBytes);
    cipherCopy.set(cipherBytes);
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivCopy.buffer, tagLength: 128 }, key, cipherCopy.buffer);
    const value = JSON.parse(decoder.decode(plaintext)) as { provider?: unknown; deployment?: unknown; webhookUrl?: unknown; signingSecret?: unknown };
    if (value.provider !== 'n8n' || value.deployment !== 'n8n_cloud' || typeof value.webhookUrl !== 'string' || typeof value.signingSecret !== 'string' || value.signingSecret.length < 20) return null;
    const webhook = new URL(value.webhookUrl);
    if (webhook.protocol !== 'https:' || webhook.username || webhook.password || (webhook.port && webhook.port !== '443') || (webhook.hostname !== 'n8n.cloud' && !webhook.hostname.endsWith('.n8n.cloud')) || !webhook.pathname.startsWith('/webhook/')) return null;
    return { webhookUrl: webhook.toString(), signingSecret: value.signingSecret };
  } catch {
    return null;
  }
}

export function automationTriggerLabels(type: AutomationEvent['type']) {
  if (type === 'conversation.started') return ['New conversation'];
  if (type === 'lead.captured') return ['Lead captured'];
  if (type === 'conversation.escalated') return ['Human escalation', 'Human escalation requested'];
  if (type === 'conversation.resolved') return ['Conversation resolved'];
  if (type === 'message.received') return ['Customer message contains'];
  return ['Order or booking attributed', 'Attributed order or booking'];
}

// True when the message holds one of the words or phrases as whole words, whatever the letter case.
export function messageHasKeyword(message: string, keywords: string[]) {
  return keywords.some((keyword) => {
    const phrase = keyword.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    return Boolean(phrase) && new RegExp(`(?<![\\p{L}\\p{N}])${phrase}(?![\\p{L}\\p{N}])`, 'iu').test(message);
  });
}

export function normalizeAutomationTag(value: unknown) {
  return cleanText(value, 32).replace(/\s+/g, ' ');
}

export function normalizeFollowUpDelay(value: unknown) {
  const delay = Number(value);
  return Number.isInteger(delay) && followUpDelays.has(delay) ? delay : 0;
}

export function normalizeNotificationTitle(value: unknown) {
  return cleanText(value, 100).replace(/\s+/g, ' ');
}

export async function loadAutomationContext(projectId: string, accessToken: string, workspaceId: string): Promise<AutomationContext> {
  const [connection, vault, webhookConnection, webhookVault, automationDocuments] = await Promise.all([
    getDocument(projectId, accessToken, `workspaces/${workspaceId}/connections/n8n`),
    getDocument(projectId, accessToken, `workspaces/${workspaceId}/connectorVault/n8n`),
    getDocument(projectId, accessToken, `workspaces/${workspaceId}/connections/webhook`),
    getDocument(projectId, accessToken, `workspaces/${workspaceId}/connectorVault/webhook`),
    listDocuments(projectId, accessToken, `workspaces/${workspaceId}/automations`),
  ]);
  const [credential, webhookCredential] = await Promise.all([decryptN8n(vault), decryptVerifiedWebhook(webhookVault)]);
  const automations = automationDocuments.flatMap((document) => {
    const id = document.name?.split('/').pop() || '';
    if (!id || fieldString(document, 'status') !== 'active') return [];
    const saved = document.fields?.steps?.arrayValue?.values;
    // An automation saved before steps existed has one action: it is read as a list of one step.
    const steps = saved
      ? saved.map((step) => ({ kind: step.mapValue?.fields?.kind?.stringValue || '', config: step.mapValue?.fields?.config?.mapValue?.fields || {} }))
      : [{ kind: fieldString(document, 'action'), config: fieldMap(document, 'actionConfig') }];
    return [{
      id,
      name: fieldString(document, 'name') || 'Untitled automation',
      trigger: fieldString(document, 'trigger'),
      keywords: fieldStringArray(document, 'keywords'),
      steps: steps.slice(0, 10),
    }];
  });
  return {
    desiredChannels: fieldStringArray(connection, 'desiredChannels'),
    n8nHealthy: fieldString(connection, 'status') === 'connected' && fieldString(connection, 'health') === 'healthy' && Boolean(credential),
    n8nWebhookUrl: credential?.webhookUrl || '',
    n8nSigningSecret: credential?.signingSecret || '',
    webhookHealthy: fieldString(webhookConnection, 'status') === 'connected' && fieldString(webhookConnection, 'health') === 'healthy' && Boolean(webhookCredential),
    webhookUrl: webhookCredential?.webhookUrl || '',
    webhookHostname: webhookCredential?.hostname || '',
    webhookSigningSecret: webhookCredential?.signingSecret || '',
    automations,
  };
}

const hasContact = (event: AutomationEvent) => /^[A-Za-z0-9_-]{8,128}$/.test(event.contactId);
const contactPath = (event: AutomationEvent) => `workspaces/${event.workspaceId}/contacts/${event.contactId}`;

async function addContactTag(projectId: string, accessToken: string, event: AutomationEvent, config: AutomationStep['config']) {
  const tag = normalizeAutomationTag(configString(config, 'tag'));
  if (!tag) return failed('Automation tag is missing');
  if (!hasContact(event)) return failed('Event has no customer record');
  if (!await getDocument(projectId, accessToken, contactPath(event))) return failed('Customer record was not found');
  await commitWrites(projectId, accessToken, [{
    transform: {
      document: documentName(projectId, contactPath(event)),
      fieldTransforms: [
        { fieldPath: 'tags', appendMissingElements: { values: [stringValue(tag)] } },
        { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
      ],
    },
    currentDocument: { exists: true },
  }]);
  return done(`Tag: ${tag}`);
}

async function createFollowUpTask(projectId: string, accessToken: string, event: AutomationEvent, automation: AutomationDefinition, index: number) {
  const { config } = automation.steps[index];
  const title = cleanText(configString(config, 'taskTitle'), 120);
  const delayMinutes = normalizeFollowUpDelay(configNumber(config, 'delayMinutes'));
  if (!title || !delayMinutes) return failed('Follow-up configuration is incomplete');
  const taskId = await stableId('automation-task', event.id, automation.id, String(index));
  const now = new Date().toISOString();
  await commitWrites(projectId, accessToken, [{
    update: { name: documentName(projectId, `workspaces/${event.workspaceId}/tasks/${taskId}`), fields: {
      title: stringValue(title),
      status: stringValue('open'),
      contactId: stringValue(event.contactId),
      contactName: stringValue(event.contactName || 'Customer'),
      conversationId: stringValue(event.conversationId || ''),
      channel: stringValue(event.channel),
      eventId: stringValue(event.id),
      eventType: stringValue(event.type),
      automationId: stringValue(automation.id),
      automationName: stringValue(automation.name),
      dueAt: timestampValue(new Date(Date.now() + delayMinutes * 60_000).toISOString()),
      createdAt: timestampValue(now),
      updatedAt: timestampValue(now),
    } },
    currentDocument: { exists: false },
  }], true);
  return done(title);
}

async function notifyTeamMember(projectId: string, accessToken: string, event: AutomationEvent, automation: AutomationDefinition, index: number) {
  const { config } = automation.steps[index];
  const recipientId = cleanText(configString(config, 'memberId'), 200);
  const title = normalizeNotificationTitle(configString(config, 'notificationTitle'));
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(recipientId) || !title) return failed('Team notification configuration is incomplete');
  const member = await getDocument(projectId, accessToken, `workspaces/${event.workspaceId}/members/${recipientId}`);
  if (!member || !['owner', 'admin', 'editor', 'viewer'].includes(fieldString(member, 'role'))) return failed('The selected team member no longer has access');
  const notificationId = await stableId('automation-notification', event.id, automation.id, recipientId, String(index));
  const now = new Date().toISOString();
  const detail = [event.contactName || 'Customer', event.channel, cleanText(event.preview || event.body, 160)].filter(Boolean).join(' · ').slice(0, 240);
  await commitWrites(projectId, accessToken, [{
    update: { name: documentName(projectId, `workspaces/${event.workspaceId}/notifications/${notificationId}`), fields: {
      recipientId: stringValue(recipientId),
      title: stringValue(title),
      body: stringValue(detail),
      status: stringValue('unread'),
      eventId: stringValue(event.id),
      eventType: stringValue(event.type),
      contactId: stringValue(event.contactId),
      conversationId: stringValue(event.conversationId || ''),
      automationId: stringValue(automation.id),
      automationName: stringValue(automation.name),
      createdAt: timestampValue(now),
      updatedAt: timestampValue(now),
    } },
    currentDocument: { exists: false },
  }], true);
  return done(title);
}

async function checkCondition(projectId: string, accessToken: string, event: AutomationEvent, config: AutomationStep['config']) {
  const check = configString(config, 'check');
  const value = cleanText(configString(config, 'value'), 80);
  if (!value || !['tag', 'stage', 'channel'].includes(check)) return failed('Condition is not set');
  if (check === 'channel') return event.channel.toLowerCase() === value.toLowerCase() ? done(`Channel is ${value}`) : skipped(`Channel is ${event.channel || 'unknown'}, not ${value}`);
  const contact = hasContact(event) ? await getDocument(projectId, accessToken, contactPath(event)) : null;
  if (!contact) return failed('Customer record was not found');
  if (check === 'stage') {
    const stage = fieldString(contact, 'stage') || 'new';
    return stage === value ? done(`Contact is in stage ${value}`) : skipped(`Contact is in stage ${stage}, not ${value}`);
  }
  return fieldStringArray(contact, 'tags').some((tag) => tag.toLowerCase() === value.toLowerCase()) ? done(`Contact has the tag ${value}`) : skipped(`Contact does not have the tag ${value}`);
}

async function setContactStage(projectId: string, accessToken: string, event: AutomationEvent, config: AutomationStep['config']) {
  const stage = configString(config, 'stage');
  if (!(contactStages as readonly string[]).includes(stage)) return failed('Stage is not set');
  if (!hasContact(event) || !await getDocument(projectId, accessToken, contactPath(event))) return failed('Customer record was not found');
  await commitWrites(projectId, accessToken, [{
    update: { name: documentName(projectId, contactPath(event)), fields: { stage: stringValue(stage) } },
    updateMask: { fieldPaths: ['stage'] },
    updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }],
    currentDocument: { exists: true },
  }]);
  return done(`Stage: ${stage}`);
}

const sendFailures: Record<string, string> = {
  FOLLOWUP_CONNECTION_MISSING: 'The channel is not connected',
  FOLLOWUP_AUTH_EXPIRED: 'The channel sign-in expired. Connect it again.',
  FOLLOWUP_RATE_LIMITED: 'The channel is busy. Try again later.',
};

// Text only, on the channel the conversation is on, and only while that channel still allows a reply.
async function sendCustomerMessage(projectId: string, accessToken: string, event: AutomationEvent, automation: AutomationDefinition, index: number) {
  const message = cleanText(configString(automation.steps[index].config, 'message'), 1_000);
  if (!message) return failed('Message text is missing');
  if (!event.conversationId) return failed('This event has no conversation to reply in');
  const provider = event.channel === 'Website' ? 'website' : event.channel === 'WhatsApp' ? 'whatsapp' : ['Messenger', 'Instagram'].includes(event.channel) ? 'meta' : '';
  if (!provider) return failed(`Sending is not available on ${event.channel || 'this channel'} yet`);
  const base = `workspaces/${event.workspaceId}`;
  if (provider === 'website') {
    // A website chat session lasts two hours at most, so a later message would reach nobody.
    const contact = hasContact(event) ? await getDocument(projectId, accessToken, contactPath(event)) : null;
    if (!(Date.now() - Date.parse(fieldTimestamp(contact, 'lastSeenAt')) <= 2 * 60 * 60_000)) return failed('The website visitor has left the chat');
  } else {
    const route = await getDocument(projectId, accessToken, `conversationRoutes/${provider}_${event.conversationId}`);
    if (!route || !fieldBoolean(route, 'active') || fieldString(route, 'workspaceId') !== event.workspaceId) return failed('The channel is not connected');
    if (!(Date.now() - Date.parse(fieldTimestamp(route, 'lastInboundAt')) <= 24 * 60 * 60_000)) return failed('The 24 hour reply window has closed');
    try {
      await deliverFollowUp(projectId, accessToken, {
        workspaceId: event.workspaceId, provider, channel: event.channel as 'Messenger' | 'Instagram' | 'WhatsApp', providerAccountId: fieldString(route, 'providerAccountId'), providerUserId: fieldString(route, 'providerUserId'), message,
      });
    } catch (cause) {
      return failed(sendFailures[cause instanceof Error ? cause.message : ''] || 'The channel did not accept the message');
    }
  }
  const now = new Date().toISOString();
  const messageId = await stableId('automation-message', event.id, automation.id, String(index));
  const saved = await commitWrites(projectId, accessToken, [
    {
      update: { name: documentName(projectId, `${base}/conversations/${event.conversationId}/messages/${messageId}`), fields: {
        body: stringValue(message), senderType: stringValue('agent'), senderName: stringValue('Automation'), provider: stringValue(provider), channel: stringValue(event.channel), automation: booleanValue(true), automationId: stringValue(automation.id), sentAt: timestampValue(now),
      } },
      currentDocument: { exists: false },
    },
    {
      update: { name: documentName(projectId, `${base}/conversations/${event.conversationId}`), fields: { preview: stringValue(message.slice(0, 180)) } },
      updateMask: { fieldPaths: ['preview'] },
      updateTransforms: [{ fieldPath: 'lastMessageAt', setToServerValue: 'REQUEST_TIME' }, { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }],
      currentDocument: { exists: true },
    },
  ]).catch(() => false);
  // On the website the saved message is the delivery: the chat widget reads it from the conversation.
  return saved || provider !== 'website' ? done('Sent') : failed('The message could not be saved');
}

function bytesToHex(value: Uint8Array) {
  return [...value].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function eventPayload(event: AutomationEvent) {
  return {
    id: event.id,
    event: event.type,
    source: 'ORIN AI',
    workspace_id: event.workspaceId,
    occurred_at: event.occurredAt,
    channel: event.channel,
    contact: { id: event.contactId, name: event.contactName },
    conversation: event.conversationId ? { id: event.conversationId, preview: event.preview || '' } : null,
    data: event.body ? { message: event.body } : {},
  };
}

async function signedHeaders(event: AutomationEvent, secret: string, body: string) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = bytesToHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body))));
  return { 'Content-Type': 'application/json', 'User-Agent': 'ORIN-AI-Automation/1.0', 'X-ORIN-Event': event.type, 'X-ORIN-Delivery': event.id, 'X-ORIN-Signature-256': `sha256=${signature}` };
}

async function postN8n(event: AutomationEvent, context: AutomationContext, automationIds: string[]) {
  if (!context.n8nHealthy) return { ok: false, status: 0, error: 'n8n connection is not healthy' };
  const body = JSON.stringify({ ...eventPayload(event), automation_ids: automationIds });
  try {
    const response = await fetch(context.n8nWebhookUrl, {
      method: 'POST',
      headers: await signedHeaders(event, context.n8nSigningSecret, body),
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    return { ok: response.ok, status: response.status, error: response.ok ? '' : `n8n returned HTTP ${response.status}` };
  } catch (cause) {
    return { ok: false, status: 0, error: cause instanceof Error && cause.name === 'TimeoutError' ? 'n8n timed out' : 'n8n delivery failed' };
  }
}

// One delivery per event for the n8n connection and every automation whose only step is "Send to n8n".
async function deliverN8n(projectId: string, accessToken: string, event: AutomationEvent, context: AutomationContext, automationIds: string[]) {
  const result = await postN8n(event, context, automationIds);
  const runId = await stableId('automation-run', event.id, 'n8n');
  await commitWrites(projectId, accessToken, [{
    update: { name: documentName(projectId, `workspaces/${event.workspaceId}/automationRuns/${runId}`), fields: {
      eventId: stringValue(event.id), eventType: stringValue(event.type), destination: stringValue('n8n'), status: stringValue(result.ok ? 'succeeded' : 'failed'), automationIds: stringArrayValue(automationIds), responseStatus: integerValue(result.status), error: stringValue(result.error.slice(0, 240)), occurredAt: timestampValue(event.occurredAt), updatedAt: timestampValue(new Date().toISOString()),
    } },
  }]);
}

async function postVerifiedWebhook(event: AutomationEvent, automation: AutomationDefinition, context: AutomationContext) {
  if (!context.webhookHealthy) return failed('Verified webhook connection is not healthy');
  const body = JSON.stringify({ ...eventPayload(event), automation: { id: automation.id, name: automation.name } });
  try {
    const resolved = await assertPublicWebhookHost(context.webhookHostname);
    const response = await (context.webhookTransport || postPinnedWebhook)({
      url: context.webhookUrl,
      hostname: context.webhookHostname,
      resolved,
      headers: await signedHeaders(event, context.webhookSigningSecret, body),
      body,
      timeoutMs: 6_000,
      maxResponseBytes: 8_192,
    });
    return response.ok ? done(`HTTP ${response.status}`) : failed(`Webhook returned HTTP ${response.status}`);
  } catch (cause) {
    return failed(cause instanceof Error && cause.message === 'WEBHOOK_URL_PRIVATE'
      ? 'Webhook hostname resolved to a private address'
      : cause instanceof Error && cause.name === 'TimeoutError' ? 'Webhook timed out' : 'Webhook delivery failed');
  }
}

async function runStep(projectId: string, accessToken: string, event: AutomationEvent, automation: AutomationDefinition, context: AutomationContext, index: number): Promise<StepOutcome> {
  const { kind, config } = automation.steps[index];
  if (kind === 'Add a contact tag') return addContactTag(projectId, accessToken, event, config);
  if (kind === 'Create a follow-up task') return createFollowUpTask(projectId, accessToken, event, automation, index);
  if (kind === 'Notify a team member') return notifyTeamMember(projectId, accessToken, event, automation, index);
  if (kind === 'Call a verified webhook') return postVerifiedWebhook(event, automation, context);
  if (kind === 'Only continue if') return checkCondition(projectId, accessToken, event, config);
  if (kind === 'Set contact stage') return setContactStage(projectId, accessToken, event, config);
  if (kind === 'Send a message to the customer') return sendCustomerMessage(projectId, accessToken, event, automation, index);
  if (kind === 'Send to n8n') {
    const result = await postN8n(event, context, [automation.id]);
    return result.ok ? done(`HTTP ${result.status}`) : failed(result.error);
  }
  return failed('This step is not available');
}

// The run record: which automation, which contact, when, and what each step did.
async function saveRun(projectId: string, accessToken: string, event: AutomationEvent, automation: AutomationDefinition, status: 'processing' | 'waiting' | 'succeeded' | 'failed', results: StepResult[], extra: Record<string, FirestoreValue> = {}, isNew = false) {
  const runId = await stableId('automation-run', event.id, automation.id);
  return commitWrites(projectId, accessToken, [{
    update: { name: documentName(projectId, `workspaces/${event.workspaceId}/automationRuns/${runId}`), fields: {
      eventId: stringValue(event.id),
      eventType: stringValue(event.type),
      status: stringValue(status),
      automationId: stringValue(automation.id),
      automationName: stringValue(automation.name),
      automationIds: stringArrayValue([automation.id]),
      action: stringValue(automation.steps.map((step) => step.kind).join(', ').slice(0, 240)),
      error: stringValue((results.find((result) => result.status === 'failed')?.detail || '').slice(0, 240)),
      contactId: stringValue(event.contactId),
      contactName: stringValue(event.contactName || 'Customer'),
      channel: stringValue(event.channel),
      conversationId: stringValue(event.conversationId || ''),
      preview: stringValue(cleanText(event.preview, 180)),
      body: stringValue(cleanText(event.body, 1_200)),
      steps: { arrayValue: { values: results.map((result) => ({ mapValue: { fields: { kind: stringValue(result.kind), status: stringValue(result.status), detail: stringValue(result.detail.slice(0, 240)) } } })) } },
      occurredAt: timestampValue(event.occurredAt),
      updatedAt: timestampValue(new Date().toISOString()),
      ...extra,
    } },
    ...(isNew ? { currentDocument: { exists: false } } : {}),
  }], true);
}

async function runSteps(projectId: string, accessToken: string, event: AutomationEvent, automation: AutomationDefinition, context: AutomationContext, from = 0, results: StepResult[] = []) {
  // The run record is created first, so one event runs an automation once however often it is delivered.
  if (from === 0 && !await saveRun(projectId, accessToken, event, automation, 'processing', results, {}, true)) return;
  for (let index = from; index < automation.steps.length; index += 1) {
    const step = automation.steps[index];
    if (step.kind === 'Wait') {
      const delay = normalizeFollowUpDelay(configNumber(step.config, 'delayMinutes'));
      const resumeAt = new Date(Date.now() + delay * 60_000).toISOString();
      // The same once-a-minute scheduler that sends agent follow-ups resumes the run when the time comes.
      const scheduled = Boolean(delay) && await putScheduledJob(projectId, accessToken, 'automation', event.workspaceId, await stableId('automation-run', event.id, automation.id), resumeAt).then(() => true, () => false);
      if (scheduled) {
        results.push({ kind: step.kind, status: 'waiting', detail: resumeAt });
        await saveRun(projectId, accessToken, event, automation, 'waiting', results, { nextStep: integerValue(index + 1), resumeAt: timestampValue(resumeAt) });
        return;
      }
      results.push({ kind: step.kind, ...failed(delay ? 'Waiting needs the ORIN scheduler, which is not switched on' : 'Wait time is not set') });
      break;
    }
    const outcome = await runStep(projectId, accessToken, event, automation, context, index).catch(() => failed('This step could not be completed'));
    results.push({ kind: step.kind, ...outcome });
    if (outcome.status === 'failed') break;
    if (outcome.status === 'skipped') {
      // A condition that is not met ends the run: the steps after it are recorded as skipped.
      automation.steps.slice(index + 1).forEach((later) => results.push({ kind: later.kind, ...skipped(`Skipped by the condition in step ${index + 1}`) }));
      break;
    }
  }
  await saveRun(projectId, accessToken, event, automation, results.some((result) => result.status === 'failed') ? 'failed' : 'succeeded', results);
}

// Continues a run whose Wait step has ended, from the step after it.
export async function resumeAutomationRun(projectId: string, accessToken: string, workspaceId: string, runId: string) {
  const path = `workspaces/${workspaceId}/automationRuns/${runId}`;
  const run = await getDocument(projectId, accessToken, path);
  if (!run?.updateTime || fieldString(run, 'status') !== 'waiting') return 'ignored';
  // Claiming the version just read stops two sweeps from resuming the same run.
  const claimed = await commitWrites(projectId, accessToken, [{
    update: { name: documentName(projectId, path), fields: { status: stringValue('processing') } },
    updateMask: { fieldPaths: ['status'] },
    currentDocument: { updateTime: run.updateTime },
  }], true).catch(() => false);
  if (!claimed) return 'busy';
  const event: AutomationEvent = {
    id: fieldString(run, 'eventId'), type: fieldString(run, 'eventType') as AutomationEvent['type'], workspaceId, channel: fieldString(run, 'channel'), contactId: fieldString(run, 'contactId'), contactName: fieldString(run, 'contactName'), conversationId: fieldString(run, 'conversationId'), occurredAt: fieldTimestamp(run, 'occurredAt'), preview: fieldString(run, 'preview'), body: fieldString(run, 'body'),
  };
  const results = (run.fields?.steps?.arrayValue?.values || []).map((value): StepResult => {
    const waited = value.mapValue?.fields?.status?.stringValue === 'waiting';
    return { kind: value.mapValue?.fields?.kind?.stringValue || '', status: waited ? 'done' : value.mapValue?.fields?.status?.stringValue as StepResult['status'], detail: waited ? 'Waited' : value.mapValue?.fields?.detail?.stringValue || '' };
  });
  const stopped: AutomationDefinition = { id: fieldString(run, 'automationId'), name: fieldString(run, 'automationName'), trigger: '', keywords: [], steps: [] };
  try {
    const context = await loadAutomationContext(projectId, accessToken, workspaceId);
    const automation = context.automations.find((item) => item.id === stopped.id);
    if (automation) {
      await runSteps(projectId, accessToken, event, automation, context, fieldInteger(run, 'nextStep'), results);
      return 'resumed';
    }
    await saveRun(projectId, accessToken, event, stopped, 'failed', [...results, { kind: 'Stopped', ...failed('The automation was paused or removed while waiting') }]);
    return 'stopped';
  } catch {
    await saveRun(projectId, accessToken, event, stopped, 'failed', [...results, { kind: 'Stopped', ...failed('The run could not be resumed') }]).catch(() => false);
    return 'failed';
  }
}

// Called by the scheduler once a minute: resumes every waiting run whose time has come.
export async function runAutomationSweep(req: ServerRequest) {
  const secret = process.env.ORIN_SCHEDULER_SECRET || '';
  if (secret.length < 32 || !constantTimeEqual(headerValue(req, 'x-orin-scheduler'), secret)) throw new Error('FORBIDDEN');
  const { projectId, accessToken } = await googleAccessToken();
  const jobs = await listDueScheduledJobs(projectId, accessToken, 'automation', new Date().toISOString(), 50);
  const startedAt = Date.now();
  let checked = 0;
  // ponytail: ten at a time inside a 20 second budget; the rest wait for the next minute.
  for (let index = 0; index < jobs.length && Date.now() - startedAt < 20_000; index += 10) {
    await Promise.all(jobs.slice(index, index + 10).map(async (job) => {
      const status = await resumeAutomationRun(projectId, accessToken, job.workspaceId, job.jobId).catch(() => 'failed');
      if (status !== 'busy') await removeScheduledJob(projectId, accessToken, 'automation', job.id);
      checked += 1;
    }));
  }
  return { ok: true, checked, deferred: jobs.length - checked };
}

export async function deliverAutomationEvent(
  projectId: string,
  accessToken: string,
  event: AutomationEvent,
  contextPromise?: Promise<AutomationContext>,
) {
  const context = await (contextPromise || loadAutomationContext(projectId, accessToken, event.workspaceId));
  const labels = automationTriggerLabels(event.type);
  const matches = context.automations.filter((automation) => labels.includes(automation.trigger)
    && (event.type !== 'message.received' || messageHasKeyword(event.body || '', automation.keywords)));
  const n8nOnly = (automation: AutomationDefinition) => automation.steps.length === 1 && automation.steps[0].kind === 'Send to n8n';
  const n8nAutomationIds = matches.filter(n8nOnly).map((automation) => automation.id);
  const n8nSubscribed = context.desiredChannels.some((channel) => labels.includes(channel)) || n8nAutomationIds.length > 0;
  await Promise.allSettled([
    ...matches.filter((automation) => !n8nOnly(automation)).map((automation) => runSteps(projectId, accessToken, event, automation, context)),
    ...(n8nSubscribed ? [deliverN8n(projectId, accessToken, event, context, n8nAutomationIds)] : []),
  ]);
}

export async function deliverN8nEvent(projectId: string, accessToken: string, event: N8nEvent) {
  return deliverAutomationEvent(projectId, accessToken, event);
}
