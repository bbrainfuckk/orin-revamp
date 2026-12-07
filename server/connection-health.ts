import {
  booleanValue, commitWrites, decryptJson, documentName, fieldBoolean, fieldString, getDocument, googleAccessToken, listDocuments,
  requireWorkspaceRole, stableId, stringValue, timestampValue, verifyFirebaseAccount, type FirestoreDocument, type ServerRequest,
} from './server-data.js';
import { denoSchedulerReadiness } from './scheduler-store.js';
import { aiProviderIds, probeAiCredential, validateAiProviderCredential, type AiProviderId } from './ai-router.js';
import { credentialFor as socialCredentialFor, xAuthorization } from './social-dispatch.js';
import { socialProviders, type SocialProvider } from './social-core.js';

// "Connected" is only true on the day a connector is set up. This asks each service one read-only
// question with the saved sign-in, so an expired login, a deleted account or an empty balance shows up.
type Credential = Record<string, string>;
export type ConnectionCheck = { id: string; name: string; was: string; state: 'working' | 'failing' | 'unknown' | 'skipped'; note: string };

const notes: Record<string, string> = {
  REJECTED: 'The saved sign-in or key was rejected. Connect it again.',
  PROVIDER_REAUTH_REQUIRED: 'The sign-in expired. Connect it again.',
  PROVIDER_NOT_CONNECTED: 'The saved sign-in is missing. Connect it again.',
  AI_CREDENTIAL_REJECTED: 'The API key was rejected. Paste a new key.',
  AI_PROVIDER_NO_CREDIT: 'The key works, but the account has no credit left. Top it up.',
  N8N_GONE: 'This n8n Cloud workspace no longer exists. Link a live one or remove it.',
};
const unknownNote = 'The service did not answer just now. Nothing was changed. Try again.';

// 401 and 403 (plus what `rejects` lists) mean the saved sign-in no longer works. Any other failure means we could not tell.
async function ask(url: string, init: RequestInit = {}, rejects: number[] = []) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error([401, 403, ...rejects].includes(response.status) ? 'REJECTED' : 'UNREACHABLE');
  return response;
}

async function secret<T = Credential>(projectId: string, accessToken: string, workspaceId: string, id: string) {
  const vault = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/connectorVault/${id}`);
  if (!vault) throw new Error('PROVIDER_NOT_CONNECTED');
  return decryptJson<T>(fieldString(vault, 'ciphertext'), fieldString(vault, 'iv'), process.env.CONNECTOR_ENCRYPTION_KEY || '');
}

async function checkSocial(provider: SocialProvider, credential: Credential) {
  const bearer = { Authorization: `Bearer ${credential.accessToken}` };
  if (provider === 'threads') await ask(`https://graph.threads.net/v1.0/me?${new URLSearchParams({ fields: 'id', access_token: credential.accessToken })}`, {}, [400]);
  else if (provider === 'linkedin') await ask('https://api.linkedin.com/v2/userinfo', { headers: bearer });
  else if (provider === 'x') {
    const url = 'https://api.x.com/2/users/me';
    await ask(url, { headers: credential.apiKey ? { Authorization: xAuthorization('GET', url, credential) } : bearer });
  } else if (provider === 'telegram') await ask(`https://api.telegram.org/bot${credential.botToken}/getMe`, {}, [404]);
  else if (provider === 'mastodon') await ask(`${credential.instanceUrl}/api/v1/accounts/verify_credentials`, { headers: bearer });
  else if (provider === 'bluesky') await ask('https://bsky.social/xrpc/com.atproto.server.createSession', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier: credential.handle, password: credential.appPassword }) }, [400]);
  else return false;
  return true;
}

async function checkCommunications(provider: string, credential: Credential) {
  if (provider === 'elevenlabs') await ask('https://api.elevenlabs.io/v1/models', { headers: { 'xi-api-key': credential.apiKey } });
  else if (provider === 'twilio') await ask(`https://api.twilio.com/2010-04-01/Accounts/${credential.accountSid}/Balance.json`, { headers: { Authorization: `Basic ${btoa(`${credential.accountSid}:${credential.authToken}`)}` } }, [404]);
  else if (provider === 'semaphore') await ask(`https://api.semaphore.co/api/v4/account?${new URLSearchParams({ apikey: credential.apiKey })}`);
  else if (provider === 'infobip') await ask(`${credential.baseUrl}/account/1/balance`, { headers: { Authorization: `App ${credential.apiKey}` } });
  else return false;
  return true;
}

// Every Page must still accept its saved token and still send its messages to this app.
async function checkMeta(connection: FirestoreDocument, credential: { graphVersion?: string; pages?: Array<{ id: string; accessToken: string }> }) {
  const pages = credential.pages || [];
  if (!pages.length) throw new Error('PROVIDER_NOT_CONNECTED');
  const names = new Map((connection.fields?.pageIds?.arrayValue?.values || []).map((id, index) => [id.stringValue || '', connection.fields?.pageNames?.arrayValue?.values?.[index]?.stringValue || '']));
  const busyCodes = [1, 2, 4, 17, 32, 341, 613];
  const outcomes = await Promise.all(pages.map(async (page) => {
    try {
      const response = await fetch(`https://graph.facebook.com/${credential.graphVersion || process.env.META_GRAPH_VERSION || 'v24.0'}/${encodeURIComponent(page.id)}/subscribed_apps`, { headers: { Authorization: `Bearer ${page.accessToken}` }, signal: AbortSignal.timeout(8_000) });
      const payload = await response.json().catch(() => ({})) as { data?: Array<{ id?: string; subscribed_fields?: string[] }>; error?: { code?: number } };
      if (!response.ok) {
        const code = Number(payload.error?.code || 0);
        if (code === 190) return 'expired';
        return [400, 401, 403].includes(response.status) && !busyCodes.includes(code) ? `code ${code || response.status}` : 'UNREACHABLE';
      }
      const mine = (payload.data || []).filter((app) => !process.env.META_APP_ID || app.id === process.env.META_APP_ID);
      return mine.some((app) => (app.subscribed_fields || []).includes('messages')) ? '' : 'silent';
    } catch { return 'UNREACHABLE'; }
  }));
  const named = (kind: (outcome: string) => boolean) => pages.filter((_, index) => kind(outcomes[index])).map((page) => names.get(page.id) || 'a Page');
  const count = (list: string[]) => `${list.length} of ${pages.length} Pages`;
  const some = (list: string[]) => `${list.slice(0, 5).join(', ')}${list.length > 5 ? ' and more' : ''}`;
  const expired = named((outcome) => outcome === 'expired');
  const silent = named((outcome) => outcome === 'silent');
  const refused = outcomes.find((outcome) => outcome.startsWith('code '));
  const note = [
    expired.length ? `Facebook no longer accepts the saved sign-in for ${count(expired)}: ${some(expired)}.` : '',
    silent.length ? `${count(silent)} are not sending their messages to ORIN: ${some(silent)}.` : '',
    refused ? `Meta refused the test (${refused}).` : '',
  ].filter(Boolean).join(' ');
  if (note) throw Object.assign(new Error('META_PAGES'), { note: `${note} Connect Meta again.` });
  if (outcomes.includes('UNREACHABLE')) throw new Error('UNREACHABLE');
}

async function checkOne(projectId: string, accessToken: string, workspaceId: string, connection: FirestoreDocument, agents: FirestoreDocument[]) {
  const id = connection.name?.split('/').pop() || '';
  if (id === 'meta') return checkMeta(connection, await secret(projectId, accessToken, workspaceId, 'meta')).then(() => true);
  if (id === 'paymongo') {
    const credential = await secret(projectId, accessToken, workspaceId, 'paymongo');
    return ask('https://api.paymongo.com/v1/webhooks', { headers: { Authorization: `Basic ${btoa(`${credential.secretKey}:`)}` } }).then(() => true);
  }
  if (id === 'n8n') {
    const host = fieldString(connection, 'n8nInstanceHost') || fieldString(connection, 'testedEndpointHost');
    if (!/^[a-z0-9-]+\.app\.n8n\.cloud$/.test(host)) return false;
    const response = await fetch(`https://${host}/healthz`, { signal: AbortSignal.timeout(8_000) });
    if (response.status === 404) throw new Error('N8N_GONE');
    if (!response.ok) throw new Error('UNREACHABLE');
    return true;
  }
  if (id.startsWith('comms_')) return checkCommunications(id.slice(6), await secret(projectId, accessToken, workspaceId, id));
  if (id.startsWith('social_') && socialProviders.includes(id.slice(7) as SocialProvider)) {
    const provider = id.slice(7) as SocialProvider;
    return checkSocial(provider, await socialCredentialFor(projectId, accessToken, workspaceId, provider));
  }
  if (id.startsWith('ai_') && aiProviderIds.includes(id.slice(3) as AiProviderId)) {
    const provider = id.slice(3) as AiProviderId;
    const credential = await secret<{ provider: AiProviderId; apiKey: string; baseUrl?: string }>(projectId, accessToken, workspaceId, id);
    // An AI that runs on this key is asked one tiny question, which also catches an account with no credit left.
    const setting = (agent: FirestoreDocument, key: string) => agent.fields?.config?.mapValue?.fields?.[key]?.stringValue || '';
    const uses = agents.find((agent) => setting(agent, 'aiMode') === 'byok' && setting(agent, 'aiProvider') === provider && setting(agent, 'aiModel'));
    const model = uses ? setting(uses, 'aiModel') : '';
    if (model) await probeAiCredential(credential, model); else await validateAiProviderCredential(provider, credential.apiKey, credential.baseUrl);
    return true;
  }
  return false;
}

export async function checkConnections(projectId: string, accessToken: string, workspaceId: string) {
  const [connections, agents] = await Promise.all([
    listDocuments(projectId, accessToken, `workspaces/${workspaceId}/connections`, 100),
    listDocuments(projectId, accessToken, `workspaces/${workspaceId}/agents`, 100),
  ]);
  const now = new Date().toISOString();
  const connected = connections.filter((connection) => fieldString(connection, 'status') === 'connected');
  const results: ConnectionCheck[] = await Promise.all(connected.map(async (connection) => {
    const base = { id: connection.name?.split('/').pop() || '', name: fieldString(connection, 'displayName') || fieldString(connection, 'provider'), was: fieldString(connection, 'health') };
    try {
      return await checkOne(projectId, accessToken, workspaceId, connection, agents)
        ? { ...base, state: 'working' as const, note: '' }
        : { ...base, state: 'skipped' as const, note: 'Nothing outside ORIN to test.' };
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : '';
      const note = (cause as { note?: string }).note || notes[code];
      return note ? { ...base, state: 'failing' as const, note } : { ...base, state: 'unknown' as const, note: unknownNote };
    }
  }));
  // Only a clear answer is saved. A service that did not reply leaves the connection as it was.
  const writes = results.flatMap((result) => {
    if (result.state !== 'working' && result.state !== 'failing') return [];
    const health = result.state === 'failing' ? 'failing' : result.was === 'failing' || !result.was ? 'healthy' : result.was;
    return [{
      update: { name: documentName(projectId, `workspaces/${workspaceId}/connections/${result.id}`), fields: { health: stringValue(health), healthNote: stringValue(result.note), healthCheckedAt: timestampValue(now) } },
      updateMask: { fieldPaths: ['health', 'healthNote', 'healthCheckedAt'] },
      currentDocument: { exists: true },
    }];
  });
  if (writes.length) await commitWrites(projectId, accessToken, writes);
  return { checkedAt: now, results };
}

// The scheduler calls this every minute. Once a day (the day turns at 8 AM Manila) it tests every workspace's
// connections, a few workspaces per call, and puts a notification in the owner's bell when one has stopped
// working, so a dead sign-in is found by ORIN and not by a customer. Tests the first 300 workspaces.
let finishedDay = '';
export async function runDailyConnectionCheck(budgetMs = 25_000, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  if (finishedDay === day) return { checked: 0 };
  const startedAt = Date.now();
  const { projectId, accessToken } = await googleAccessToken();
  const state = await getDocument(projectId, accessToken, 'schedulerState/connectionCheck');
  const today = fieldString(state, 'day') === day;
  if (today && fieldBoolean(state, 'done')) { finishedDay = day; return { checked: 0 }; }
  const idOf = (workspace: FirestoreDocument) => workspace.name?.split('/').pop() || '';
  let after = today ? fieldString(state, 'after') : '';
  const pending = (await listDocuments(projectId, accessToken, 'workspaces', 300)).filter((workspace) => idOf(workspace) > after).sort((left, right) => idOf(left) < idOf(right) ? -1 : 1);
  let checked = 0;
  for (const workspace of pending) {
    if (Date.now() - startedAt > budgetMs) break;
    const workspaceId = idOf(workspace);
    const recipientId = fieldString(workspace, 'ownerId');
    const run = await checkConnections(projectId, accessToken, workspaceId).catch(() => null);
    for (const result of run?.results || []) {
      if (result.state !== 'failing' || result.was === 'failing' || !recipientId) continue;
      const stamp = timestampValue(now.toISOString());
      await commitWrites(projectId, accessToken, [{
        update: { name: documentName(projectId, `workspaces/${workspaceId}/notifications/${await stableId('connection-alert', workspaceId, result.id, day)}`), fields: {
          recipientId: stringValue(recipientId), title: stringValue(`${result.name} stopped working`), body: stringValue(result.note.slice(0, 240)),
          status: stringValue('unread'), eventType: stringValue('connection.failing'), createdAt: stamp, updatedAt: stamp,
        } },
        currentDocument: { exists: false },
      }], true).catch(() => false);
    }
    after = workspaceId;
    checked += 1;
  }
  const done = checked === pending.length;
  await commitWrites(projectId, accessToken, [{ update: { name: documentName(projectId, 'schedulerState/connectionCheck'), fields: { day: stringValue(day), after: stringValue(after), done: booleanValue(done), updatedAt: timestampValue(now.toISOString()) } } }]);
  if (done) finishedDay = day;
  return { checked };
}

// What an uptime monitor reads at /api/health: the database answers and the once-a-minute scheduler is still calling.
export async function siteStatus() {
  const { projectId, accessToken } = await googleAccessToken();
  const scheduler = await denoSchedulerReadiness(projectId, accessToken);
  return { ok: scheduler.ready, scheduler: scheduler.ready ? 'running' : scheduler.reason, checkedAt: new Date().toISOString() };
}

export async function handleConnectionHealth(req: ServerRequest & { method?: string; body?: unknown }) {
  if (req.method !== 'POST') throw new Error('METHOD_NOT_ALLOWED');
  const body = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) as { workspaceId?: unknown } | null;
  const workspaceId = typeof body?.workspaceId === 'string' ? body.workspaceId : '';
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(workspaceId)) throw new Error('INVALID_REQUEST');
  const account = await verifyFirebaseAccount(req);
  const { projectId, accessToken } = await googleAccessToken();
  await requireWorkspaceRole(projectId, accessToken, workspaceId, account.localId);
  return { ok: true, ...(await checkConnections(projectId, accessToken, workspaceId)) };
}
