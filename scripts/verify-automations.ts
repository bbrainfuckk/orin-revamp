import assert from 'node:assert/strict';
import widgetHandler from '../api/widget/message.js';
import {
  automationTriggerLabels,
  deliverAutomationEvent,
  messageHasKeyword,
  normalizeAutomationTag,
  normalizeFollowUpDelay,
  normalizeNotificationTitle,
  runAutomationSweep,
  type AutomationContext,
  type AutomationEvent,
} from '../server/n8n-delivery.js';
import { stableId } from '../server/server-data.js';

// A stand-in database, so the automation engine is checked from trigger to run record without touching a real workspace.
type Value = Record<string, any>;
type Doc = { name: string; fields: Record<string, Value>; updateTime: string };
const root = 'projects/test/databases/(default)/documents/';
const store = new Map<string, Doc>();
const workspace = 'workspace_test_1';
const base = `workspaces/${workspace}`;
let version = 0;
const stamp = () => new Date(Date.UTC(2026, 0, 1) + (version += 1)).toISOString();
const put = (path: string, fields: Record<string, Value>) => { store.set(root + path, { name: root + path, fields, updateTime: stamp() }); };
const get = (path: string) => store.get(root + path);
const under = (path: string) => [...store.values()].filter((document) => document.name.startsWith(`${root}${path}/`));
const reply = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
const text = (value: string) => ({ stringValue: value });
const map = (fields: Record<string, Value>) => ({ mapValue: { fields } });
const list = (values: Value[]) => ({ arrayValue: { values } });

const signingKeys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const privateKey = Buffer.from(await crypto.subtle.exportKey('pkcs8', signingKeys.privateKey)).toString('base64').match(/.{1,64}/g)?.join('\n') || '';
process.env.FIREBASE_CLIENT_EMAIL = 'firebase-adminsdk@example.iam.gserviceaccount.com';
process.env.FIREBASE_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${privateKey}\n-----END PRIVATE KEY-----`;
process.env.FIREBASE_PROJECT_ID = 'test';
process.env.ORIN_SCHEDULER_PROVIDER = 'deno';
process.env.ORIN_SCHEDULER_SECRET = 'scheduler-secret-for-tests-0123456789';

// One commit is all or nothing: every precondition is checked before any write lands.
function commit(writes: Value[]) {
  for (const write of writes) {
    const current = store.get(write.update?.name || write.transform?.document || write.delete);
    if (write.currentDocument?.exists === false && current) return 409;
    if (write.currentDocument?.exists === true && !current) return 404;
    if (write.currentDocument?.updateTime && current?.updateTime !== write.currentDocument.updateTime) return 400;
  }
  for (const write of writes) {
    if (write.delete) { store.delete(write.delete); continue; }
    const name = write.update?.name || write.transform.document;
    const current = store.get(name)?.fields || {};
    const fields: Record<string, Value> = !write.update ? { ...current } : write.updateMask
      ? { ...current, ...Object.fromEntries(write.updateMask.fieldPaths.map((path: string) => [path, write.update.fields[path]])) }
      : { ...write.update.fields };
    for (const transform of [...(write.updateTransforms || []), ...(write.transform?.fieldTransforms || [])]) {
      if (transform.setToServerValue) fields[transform.fieldPath] = { timestampValue: new Date().toISOString() };
      if (transform.appendMissingElements) {
        const have: Value[] = fields[transform.fieldPath]?.arrayValue?.values || [];
        fields[transform.fieldPath] = list([...have, ...transform.appendMissingElements.values.filter((value: Value) => !have.some((item) => item.stringValue === value.stringValue))]);
      }
    }
    store.set(name, { name, fields, updateTime: stamp() });
  }
  return 200;
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url === 'https://oauth2.googleapis.com/token') return reply({ access_token: 'access-token', expires_in: 3_600 });
  const marker = '/databases/(default)/documents';
  const at = url.indexOf(marker);
  if (!url.startsWith('https://firestore.googleapis.com/') || at < 0) return reply({ error: 'unexpected request in test' }, 500);
  const rest = decodeURIComponent(url.slice(at + marker.length).split('?')[0]);
  if (rest === ':commit') {
    const status = commit(JSON.parse(String(init?.body)).writes);
    return reply(status === 200 ? { writeResults: [] } : { error: { code: status } }, status);
  }
  if (rest.endsWith(':runQuery')) {
    const query = JSON.parse(String(init?.body)).structuredQuery;
    const parent = rest.slice(1, -':runQuery'.length);
    const due = query.where?.fieldFilter.value.timestampValue;
    return reply(under(`${parent ? `${parent}/` : ''}${query.from[0].collectionId}`).filter((document) => !due || document.fields.scheduledAt.timestampValue <= due).map((document) => ({ document })));
  }
  const path = rest.slice(1);
  if (path.split('/').length % 2) return reply({ documents: under(path).filter((document) => !document.name.slice(root.length + path.length + 1).includes('/')) });
  const document = get(path);
  return document ? reply(document) : reply({ error: { status: 'NOT_FOUND' } }, 404);
}) as typeof fetch;

// The words a trigger listens for are matched as whole words, whatever the letter case.
assert.equal(messageHasKeyword('HOW   MUCH is it?', ['how much']), true);
assert.equal(messageHasKeyword('Price?', ['price']), true);
assert.equal(messageHasKeyword('Send me the pricelist', ['price']), false);
assert.equal(messageHasKeyword('Hello there', ['price', 'how much']), false);
assert.equal(messageHasKeyword('anything', []), false);
assert.deepEqual(automationTriggerLabels('message.received'), ['Customer message contains']);
assert.deepEqual(automationTriggerLabels('conversation.started'), ['New conversation']);
assert.deepEqual(automationTriggerLabels('lead.captured'), ['Lead captured']);
assert.deepEqual(automationTriggerLabels('conversation.escalated'), ['Human escalation', 'Human escalation requested']);
assert.deepEqual(automationTriggerLabels('conversation.resolved'), ['Conversation resolved']);
assert.deepEqual(automationTriggerLabels('value.attributed'), ['Order or booking attributed', 'Attributed order or booking']);
assert.equal(normalizeAutomationTag('  Qualified   lead  '), 'Qualified lead');
assert.equal(normalizeAutomationTag('x'.repeat(40)).length, 32);
assert.equal(normalizeFollowUpDelay(15), 15);
assert.equal(normalizeFollowUpDelay('60'), 60);
assert.equal(normalizeFollowUpDelay(30), 0);
assert.equal(normalizeNotificationTitle('  Customer   needs attention  '), 'Customer needs attention');

const contact = 'contact_test_12345678';
const conversation = 'conversation_test_1234567890';
const member = 'member_12345678901234567890';
put(`${base}/contacts/${contact}`, { name: text('Website visitor'), lastSeenAt: { timestampValue: new Date().toISOString() } });
put(`${base}/conversations/${conversation}`, { contactId: text(contact), channel: text('Website'), preview: text('') });
put(`${base}/members/${member}`, { role: text('editor') });
const step = (kind: string, config: Record<string, Value> = {}) => map({ kind: text(kind), config: map(config) });
const keywordAutomation = (id: string, steps: Value[], status = 'active') => put(`${base}/automations/${id}`, {
  name: text(id), status: text(status), trigger: text('Customer message contains'), keywords: list([text('price'), text('how much')]), steps: list(steps),
});
keywordAutomation('auto_keyword_steps', [
  step('Add a contact tag', { tag: text('Asked price') }),
  step('Wait', { delayMinutes: { integerValue: '15' } }),
  step('Only continue if', { check: text('tag'), value: text('asked price') }),
  step('Set contact stage', { stage: text('qualified') }),
  step('Send a message to the customer', { message: text('Our price list is on the way.') }),
]);
keywordAutomation('auto_condition_skips', [
  step('Only continue if', { check: text('channel'), value: text('Messenger') }),
  step('Add a contact tag', { tag: text('Messenger lead') }),
]);
keywordAutomation('auto_failing_step', [
  step('Notify a team member', { memberId: text(member), notificationTitle: text('Price question') }),
  step('Call a verified webhook'),
  step('Add a contact tag', { tag: text('Never added') }),
]);
keywordAutomation('auto_paused', [step('Add a contact tag', { tag: text('Paused tag') })], 'paused');
// Saved before steps existed: one action and its settings, no step list.
put(`${base}/automations/auto_old_one_action`, { name: text('Old tag automation'), status: text('active'), trigger: text('New conversation'), action: text('Add a contact tag'), actionConfig: map({ tag: text('Qualified lead') }) });

const event = (id: string, type: AutomationEvent['type'], body: string): AutomationEvent => ({
  id, type, workspaceId: workspace, channel: 'Website', contactId: contact, contactName: 'Website visitor', conversationId: conversation, occurredAt: new Date().toISOString(), preview: body, body,
});
const deliver = (item: AutomationEvent) => deliverAutomationEvent('test', 'access-token', item);
const runOf = async (eventId: string, automationId: string) => get(`${base}/automationRuns/${await stableId('automation-run', eventId, automationId)}`);
const stepsOf = (run: Doc | undefined) => (run?.fields.steps.arrayValue.values || []).map((value: Value) => [value.mapValue.fields.kind.stringValue, value.mapValue.fields.status.stringValue, value.mapValue.fields.detail.stringValue]);
const tags = () => (get(`${base}/contacts/${contact}`)?.fields.tags?.arrayValue.values || []).map((value: Value) => value.stringValue);
const sweep = () => runAutomationSweep({ headers: { 'x-orin-scheduler': process.env.ORIN_SCHEDULER_SECRET } });
const makeJobsDue = () => under('automationScheduleJobs').forEach((job) => { job.fields.scheduledAt = { timestampValue: new Date(Date.now() - 1_000).toISOString() }; });

// A message without the words starts nothing.
await deliver(event('event_message_0000', 'message.received', 'Hello, send me the pricelist'));
assert.equal(under(`${base}/automationRuns`).length, 0);

// A message with one of the words starts every active keyword automation, and no paused one.
await deliver(event('event_message_0001', 'message.received', 'How much is the PRICE?'));
assert.equal(under(`${base}/automationRuns`).length, 3);
assert.equal(await runOf('event_message_0001', 'auto_paused'), undefined);

// A condition that is not met skips the steps after it, and the run still completes.
const skippedRun = await runOf('event_message_0001', 'auto_condition_skips');
assert.equal(skippedRun?.fields.status.stringValue, 'succeeded');
assert.deepEqual(stepsOf(skippedRun), [
  ['Only continue if', 'skipped', 'Channel is Website, not Messenger'],
  ['Add a contact tag', 'skipped', 'Skipped by the condition in step 1'],
]);
assert.ok(!tags().includes('Messenger lead'));

// A failed step is recorded with its reason, and the steps after it do not run.
const failedRun = await runOf('event_message_0001', 'auto_failing_step');
assert.equal(failedRun?.fields.status.stringValue, 'failed');
assert.equal(failedRun?.fields.error.stringValue, 'Verified webhook connection is not healthy');
assert.deepEqual(stepsOf(failedRun), [
  ['Notify a team member', 'done', 'Price question'],
  ['Call a verified webhook', 'failed', 'Verified webhook connection is not healthy'],
]);
assert.equal(under(`${base}/notifications`).length, 1);
assert.ok(!tags().includes('Never added'));

// A Wait step pauses the run and leaves one job for the scheduler. The record says who, when and how far it got.
const waitingRun = await runOf('event_message_0001', 'auto_keyword_steps');
assert.equal(waitingRun?.fields.status.stringValue, 'waiting');
assert.equal(waitingRun?.fields.contactId.stringValue, contact);
assert.equal(waitingRun?.fields.automationId.stringValue, 'auto_keyword_steps');
assert.ok(waitingRun?.fields.occurredAt.timestampValue);
assert.deepEqual(stepsOf(waitingRun).map((item: string[]) => item.slice(0, 2)), [['Add a contact tag', 'done'], ['Wait', 'waiting']]);
assert.ok(Date.parse(stepsOf(waitingRun)[1][2]) > Date.now() + 14 * 60_000);
assert.deepEqual(tags(), ['Asked price']);
assert.equal(under('automationScheduleJobs').length, 1);
assert.equal(get(`${base}/contacts/${contact}`)?.fields.stage, undefined);

// The same event delivered twice changes nothing.
await deliver(event('event_message_0001', 'message.received', 'How much is the PRICE?'));
assert.equal(under(`${base}/automationRuns`).length, 3);
assert.equal(under(`${base}/notifications`).length, 1);
assert.equal(under('automationScheduleJobs').length, 1);

// The scheduler must prove who it is, and a run that is not due yet stays asleep.
await assert.rejects(runAutomationSweep({ headers: {} }), /FORBIDDEN/);
assert.equal((await sweep()).checked, 0);
assert.equal((await runOf('event_message_0001', 'auto_keyword_steps'))?.fields.status.stringValue, 'waiting');

// When the time comes the run resumes after the Wait: the condition passes, the stage is set, the message is sent.
makeJobsDue();
assert.equal((await sweep()).checked, 1);
const resumedRun = await runOf('event_message_0001', 'auto_keyword_steps');
assert.equal(resumedRun?.fields.status.stringValue, 'succeeded');
assert.deepEqual(stepsOf(resumedRun), [
  ['Add a contact tag', 'done', 'Tag: Asked price'],
  ['Wait', 'done', 'Waited'],
  ['Only continue if', 'done', 'Contact has the tag asked price'],
  ['Set contact stage', 'done', 'Stage: qualified'],
  ['Send a message to the customer', 'done', 'Sent'],
]);
assert.equal(get(`${base}/contacts/${contact}`)?.fields.stage.stringValue, 'qualified');
const sent = under(`${base}/conversations/${conversation}/messages`);
assert.equal(sent.length, 1);
assert.equal(sent[0].fields.body.stringValue, 'Our price list is on the way.');
assert.equal(sent[0].fields.automation.booleanValue, true);
assert.equal(under('automationScheduleJobs').length, 0);
assert.equal((await sweep()).checked, 0);

// An automation paused while a run waits does not carry on, and the record says why.
await deliver(event('event_message_0002', 'message.received', 'price please'));
get(`${base}/automations/auto_keyword_steps`)!.fields.status = text('paused');
makeJobsDue();
await sweep();
const stoppedRun = await runOf('event_message_0002', 'auto_keyword_steps');
assert.equal(stoppedRun?.fields.status.stringValue, 'failed');
assert.equal(stoppedRun?.fields.error.stringValue, 'The automation was paused or removed while waiting');
assert.equal(sent.length, under(`${base}/conversations/${conversation}/messages`).length);

// Without the scheduler a Wait cannot resume, so the run says so at once.
get(`${base}/automations/auto_keyword_steps`)!.fields.status = text('active');
process.env.ORIN_SCHEDULER_PROVIDER = '';
await deliver(event('event_message_0003', 'message.received', 'price'));
assert.equal((await runOf('event_message_0003', 'auto_keyword_steps'))?.fields.error.stringValue, 'Waiting needs the ORIN scheduler, which is not switched on');
process.env.ORIN_SCHEDULER_PROVIDER = 'deno';

// A website message sent after the visitor has left reaches nobody, so it is refused.
get(`${base}/contacts/${contact}`)!.fields.lastSeenAt = { timestampValue: new Date(Date.now() - 3 * 60 * 60_000).toISOString() };
keywordAutomation('auto_late_message', [step('Send a message to the customer', { message: text('Still there?') })]);
await deliver(event('event_message_0004', 'message.received', 'price'));
assert.equal((await runOf('event_message_0004', 'auto_late_message'))?.fields.error.stringValue, 'The website visitor has left the chat');

// An automation saved with one action, before steps existed, still runs as a list of one step.
await deliver(event('event_started_0001', 'conversation.started', 'Can you help me?'));
const oldRun = await runOf('event_started_0001', 'auto_old_one_action');
assert.equal(oldRun?.fields.status.stringValue, 'succeeded');
assert.equal(oldRun?.fields.automationName.stringValue, 'Old tag automation');
assert.deepEqual(stepsOf(oldRun), [['Add a contact tag', 'done', 'Tag: Qualified lead']]);
assert.ok(tags().includes('Qualified lead'));
assert.equal(await runOf('event_started_0001', 'auto_keyword_steps'), undefined);

// A verified webhook step is signed, and the same event is never delivered to it twice.
let webhookDeliveries = 0;
const webhookContext: AutomationContext = {
  desiredChannels: [], n8nHealthy: false, n8nWebhookUrl: '', n8nSigningSecret: '',
  webhookHealthy: true, webhookUrl: 'https://8.8.8.8/orin', webhookHostname: '8.8.8.8', webhookSigningSecret: 'webhook_signing_secret_12345678901234567890',
  webhookTransport: async (request) => {
    webhookDeliveries += 1;
    assert.equal(JSON.parse(request.body).source, 'ORIN AI');
    assert.equal(JSON.parse(request.body).automation.id, 'auto_webhook');
    assert.equal(request.headers['X-ORIN-Event'], 'conversation.started');
    assert.match(request.headers['X-ORIN-Signature-256'], /^sha256=[a-f0-9]{64}$/);
    return { ok: true, status: 202, contentType: '', body: '' };
  },
  automations: [{ id: 'auto_webhook', name: 'Send new conversations to the operations API', trigger: 'New conversation', keywords: [], steps: [{ kind: 'Call a verified webhook', config: {} }] }],
};
const webhookEvent = event('event_started_0002', 'conversation.started', 'Hello');
await deliverAutomationEvent('test', 'access-token', webhookEvent, Promise.resolve(webhookContext));
await deliverAutomationEvent('test', 'access-token', webhookEvent, Promise.resolve(webhookContext));
assert.equal(webhookDeliveries, 1);
assert.deepEqual(stepsOf(await runOf('event_started_0002', 'auto_webhook')), [['Call a verified webhook', 'done', 'HTTP 202']]);

// Follow-up tasks are still completed only by someone who is signed in.
let statusCode = 0;
let payload: unknown;
const response = { setHeader: () => undefined, status(code: number) { statusCode = code; return response; }, json(value: unknown) { payload = value; } };
await widgetHandler({ method: 'POST', headers: {}, body: { mode: 'task_update', action: 'complete_task', workspaceId: 'personal_attacker', taskId: 'task_12345678901234567890', requestId: 'request_1234567890' } }, response);
assert.equal(statusCode, 401);
assert.deepEqual(payload, { ok: false, error: 'Sign in again to manage this inbox.' });

// A website may use its own chat window: its page can read the reply, and a visitor session works only from the site it was issued to.
process.env.WIDGET_SIGNING_SECRET = 'widget-signing-secret-for-tests-0123456789';
const widgetKey = 'ow_test_widget_key_0123456789';
const site = 'https://shop.example';
put(`publicWidgets/${widgetKey}`, { status: text('active'), workspaceId: text(workspace), agentId: text('agent_test_12345678'), allowedOrigins: list([text(site)]) });
const fromSite = async (method: string, origin: string, body: Value = {}, query: Record<string, string> = {}) => {
  const seen = { status: 0, json: undefined as any, headers: {} as Record<string, string> };
  const res = { setHeader: (name: string, value: string) => { seen.headers[name] = value; }, status(code: number) { seen.status = code; return res; }, json(value: unknown) { seen.json = value; }, end() {} };
  await widgetHandler({ method, headers: { origin }, query, body }, res);
  return seen;
};
const visitor = await fromSite('POST', site, {}, { action: 'session', key: widgetKey });
assert.equal(visitor.status, 200);
assert.equal((await fromSite('POST', 'https://other.example', {}, { action: 'session', key: widgetKey })).status, 403);
const preflight = await fromSite('OPTIONS', site);
assert.equal(preflight.status, 204);
assert.equal(preflight.headers['Access-Control-Allow-Origin'], site);
assert.equal(preflight.headers['Access-Control-Allow-Headers'], 'Content-Type');
const chat = { token: visitor.json.token, widgetKey, requestId: 'request_1234567890', message: 'Hello' };
const stolen = await fromSite('POST', 'https://other.example', chat);
assert.equal(stolen.status, 401);
assert.equal((await fromSite('POST', 'https://other.example', { mode: 'widget_sync', token: chat.token, widgetKey, after: new Date().toISOString() })).status, 401);
// From its own site the session is accepted, so the request gets as far as the AI, which is not published in this test.
const own = await fromSite('POST', site, chat);
assert.deepEqual([own.status, own.json.error, own.headers['Access-Control-Allow-Origin']], [409, 'This ORIN AI is not published.', site]);
const synced = await fromSite('POST', site, { mode: 'widget_sync', token: chat.token, widgetKey, after: new Date().toISOString() });
assert.deepEqual([synced.status, synced.json.messages], [200, []]);

console.log(`ORIN automations self-test passed (${under(`${base}/automationRuns`).length} runs: keyword match, a condition that skips, a wait that resumes, an old one-action automation, failed steps with their reasons).`);
