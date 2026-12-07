import assert from 'node:assert/strict';
import handler from '../server/shopify-dispatch.js';
import { checkConnections, runDailyConnectionCheck, siteStatus } from '../server/connection-health.js';
import { encryptJson } from '../server/server-data.js';

// A stand-in database and stand-in services, so the connection test is checked without touching real accounts.
type Value = Record<string, any>;
type Doc = { name: string; fields: Record<string, Value> };
const root = 'projects/test/databases/(default)/documents/';
const store = new Map<string, Doc>();
const workspace = 'workspace_test_1';
const reply = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
const text = (value: string) => ({ stringValue: value });
const list = (values: string[]) => ({ arrayValue: { values: values.map(text) } });

const signingKeys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const privateKey = Buffer.from(await crypto.subtle.exportKey('pkcs8', signingKeys.privateKey)).toString('base64').match(/.{1,64}/g)?.join('\n') || '';
process.env.FIREBASE_CLIENT_EMAIL = 'firebase-adminsdk@example.iam.gserviceaccount.com';
process.env.FIREBASE_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${privateKey}\n-----END PRIVATE KEY-----`;
process.env.FIREBASE_PROJECT_ID = 'test';
process.env.CONNECTOR_ENCRYPTION_KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
process.env.META_APP_ID = 'app_1';

async function connect(id: string, fields: Record<string, Value>, credential?: unknown) {
  store.set(`${root}workspaces/${workspace}/connections/${id}`, { name: `${root}workspaces/${workspace}/connections/${id}`, fields: { status: text('connected'), health: text('healthy'), displayName: text(id), ...fields } });
  if (!credential) return;
  const sealed = await encryptJson(credential, process.env.CONNECTOR_ENCRYPTION_KEY || '');
  store.set(`${root}workspaces/${workspace}/connectorVault/${id}`, { name: `${root}workspaces/${workspace}/connectorVault/${id}`, fields: { ciphertext: text(sealed.ciphertext), iv: text(sealed.iv) } });
}
const health = (id: string) => store.get(`${root}workspaces/${workspace}/connections/${id}`)?.fields.health?.stringValue;
const note = (id: string) => store.get(`${root}workspaces/${workspace}/connections/${id}`)?.fields.healthNote?.stringValue;

// What each outside service answers. Changed between runs to show a connector recovering.
const world = { n8n: 404, paymongo: 401, brokenPage: 400, x: 429 };
const asked: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization || '');
  if (url === 'https://oauth2.googleapis.com/token') return reply({ access_token: 'access-token', expires_in: 3_600 });
  const marker = '/databases/(default)/documents';
  const at = url.indexOf(marker);
  if (url.startsWith('https://firestore.googleapis.com/') && at >= 0) {
    const rest = decodeURIComponent(url.slice(at + marker.length).split('?')[0]);
    if (rest === ':commit') {
      for (const write of JSON.parse(String(init?.body)).writes as Value[]) {
        const current = store.get(write.update.name);
        if (!write.updateMask) {
          if (current && write.currentDocument?.exists === false) return reply({ error: { status: 'ALREADY_EXISTS' } }, 409);
          store.set(write.update.name, { name: write.update.name, fields: write.update.fields });
          continue;
        }
        if (!current) return reply({ error: { status: 'NOT_FOUND' } }, 404);
        for (const path of write.updateMask.fieldPaths) current.fields[path] = write.update.fields[path];
      }
      return reply({ writeResults: [] });
    }
    const path = rest.slice(1);
    if (path.split('/').length % 2) {
      const prefix = `${root}${path}/`;
      return reply({ documents: [...store.values()].filter((document) => document.name.startsWith(prefix) && !document.name.slice(prefix.length).includes('/')) });
    }
    const document = store.get(`${root}${path}`);
    return document ? reply(document) : reply({ error: { status: 'NOT_FOUND' } }, 404);
  }
  asked.push(new URL(url).host);
  if (url.includes('/page_ok/subscribed_apps')) return reply({ data: [{ id: 'app_1', subscribed_fields: ['messages'] }] });
  if (url.includes('/page_other_app/subscribed_apps')) return reply({ data: [{ id: 'someone_else', subscribed_fields: ['messages'] }] });
  if (url.includes('/page_broken/subscribed_apps')) return world.brokenPage === 200 ? reply({ data: [{ id: 'app_1', subscribed_fields: ['messages'] }] }) : reply({ error: { code: 190 } }, world.brokenPage);
  if (url.endsWith('/chat/completions')) return auth.includes('key-empty') ? reply({}, 402) : reply({ choices: [{ message: { content: '{"ok":true}' } }] });
  if (url.endsWith('/models')) return reply({ data: [] }, auth.includes('key-wrong') ? 401 : 200);
  if (url.startsWith('https://graph.threads.net/refresh_access_token')) return reply({ error: {} }, 400);
  if (url === 'https://api.x.com/2/users/me') return reply({}, world.x);
  if (url === 'https://api.elevenlabs.io/v1/models') return reply([]);
  if (url === 'https://api.paymongo.com/v1/webhooks') return reply({}, world.paymongo);
  if (url === 'https://gone.app.n8n.cloud/healthz') return reply({}, world.n8n);
  if (url.startsWith('https://api.telegram.org/')) return reply({ ok: true });
  return reply({ error: 'unexpected request in test' }, 500);
}) as typeof fetch;

await connect('meta', { pageIds: list(['page_ok', 'page_broken', 'page_other_app']), pageNames: list(['Good Page', 'Broken Page', 'Moved Page']), health: text('awaiting_first_event') }, { graphVersion: 'v24.0', pages: [{ id: 'page_ok', accessToken: 'a' }, { id: 'page_broken', accessToken: 'b' }, { id: 'page_other_app', accessToken: 'c' }] });
await connect('ai_cerebras', {}, { provider: 'cerebras', apiKey: 'key-empty' });
await connect('ai_qwen', {}, { provider: 'qwen', apiKey: 'key-good' });
await connect('ai_groq', {}, { provider: 'groq', apiKey: 'key-wrong' });
await connect('social_threads', {}, { accessToken: 'old-threads-token-0000000000', userId: '1', expiresAt: '2026-09-25T00:00:00.000Z' });
await connect('social_x', {}, { accessToken: 'bearer-only-token-000000000' });
await connect('social_telegram', {}, { botToken: '123456:abcdefghijklmnopqrstuvwxyz0123456789', chatId: '@channel' });
await connect('comms_elevenlabs', {}, { apiKey: 'eleven' });
await connect('paymongo', {}, { provider: 'paymongo', secretKey: 'sk_test_1', webhookSecret: 'whsk' });
await connect('n8n', { n8nInstanceHost: text('gone.app.n8n.cloud') });
await connect('website', {});
await connect('shopify', { status: text('authorization_required') });
for (const [id, provider, model] of [['agent_1', 'cerebras', 'cerebras/gpt-oss-120b'], ['agent_2', 'qwen', 'qwen/qwen3.6-flash']]) {
  store.set(`${root}workspaces/${workspace}/agents/${id}`, { name: `${root}workspaces/${workspace}/agents/${id}`, fields: { config: { mapValue: { fields: { aiMode: text('byok'), aiProvider: text(provider), aiModel: text(model) } } } } });
}

const first = await checkConnections('test', 'access-token', workspace);
const state = (run: typeof first, id: string) => run.results.find((result) => result.id === id);

// Connectors that are not connected are left alone.
assert.equal(state(first, 'shopify'), undefined);
// A working sign-in stays healthy, and a special state such as "awaiting first message" is not overwritten by one.
assert.equal(state(first, 'ai_qwen')?.state, 'working');
assert.equal(state(first, 'comms_elevenlabs')?.state, 'working');
assert.equal(state(first, 'social_telegram')?.state, 'working');
assert.equal(health('ai_qwen'), 'healthy');
// A Page whose token is refused, and a Page that now reports to another app, are both named.
assert.equal(state(first, 'meta')?.state, 'failing');
assert.match(state(first, 'meta')?.note || '', /saved sign-in for 1 of 3 Pages: Broken Page\. 1 of 3 Pages are not sending their messages to ORIN: Moved Page\. Connect Meta again\.$/);
assert.equal(health('meta'), 'failing');
// An empty AI balance is caught by asking the model, and a wrong key by the key check.
assert.match(state(first, 'ai_cerebras')?.note || '', /no credit left/);
assert.match(state(first, 'ai_groq')?.note || '', /key was rejected/);
// A Threads sign-in past its expiry cannot be renewed.
assert.match(state(first, 'social_threads')?.note || '', /sign-in expired/);
assert.equal(health('social_threads'), 'failing');
// A service that is busy is not marked as broken, and nothing is saved for it.
assert.equal(state(first, 'social_x')?.state, 'unknown');
assert.equal(health('social_x'), 'healthy');
assert.equal(note('social_x'), undefined);
// A rejected payment key and a deleted n8n workspace need attention.
assert.equal(state(first, 'paymongo')?.state, 'failing');
assert.match(state(first, 'n8n')?.note || '', /no longer exists/);
assert.equal(health('n8n'), 'failing');
// The website chat has nothing outside ORIN to test.
assert.equal(state(first, 'website')?.state, 'skipped');
assert.equal(health('website'), 'healthy');
assert.ok(!asked.some((host) => host.includes('shopify')));

// Once the services answer again, the same connectors recover on the next test.
Object.assign(world, { n8n: 200, paymongo: 200, x: 401 });
const second = await checkConnections('test', 'access-token', workspace);
assert.equal(state(second, 'n8n')?.state, 'working');
assert.equal(health('n8n'), 'healthy');
assert.equal(note('n8n'), '');
assert.equal(health('paymongo'), 'healthy');
assert.equal(state(second, 'social_x')?.state, 'failing');
assert.equal(health('social_x'), 'failing');

// The endpoint refuses a caller who is not signed in, with a reply a screen can read.
let status = 0;
let body: Value = {};
const res = { setHeader: () => undefined, status: (code: number) => { status = code; return res; }, json: (payload: unknown) => { body = payload as Value; }, end: () => undefined };
await handler({ method: 'POST', headers: {}, query: { provider: 'health', action: 'check' }, body: { workspaceId: workspace } }, res);
assert.equal(status, 401);
assert.equal(body.ok, false);

// The daily run tests every workspace once, and tells the owner only about a connection that has just stopped working.
store.set(`${root}workspaces/${workspace}`, { name: `${root}workspaces/${workspace}`, fields: { ownerId: text('owner_uid_1') } });
const alerts = () => [...store.values()].filter((document) => document.name.includes('/notifications/'));
Object.assign(world, { paymongo: 401 });
const monday = new Date('2026-12-07T00:01:00.000Z');
assert.deepEqual(await runDailyConnectionCheck(25_000, monday), { checked: 1 });
assert.equal(alerts().length, 1);
assert.equal(alerts()[0].fields.title.stringValue, 'paymongo stopped working');
assert.equal(alerts()[0].fields.recipientId.stringValue, 'owner_uid_1');
assert.equal(health('paymongo'), 'failing');
// Later calls on the same day do nothing, and a connection that was already failing (X) raised no alert.
assert.deepEqual(await runDailyConnectionCheck(25_000, monday), { checked: 0 });
// The next day it runs again, and a connection that is still failing is not reported twice.
assert.deepEqual(await runDailyConnectionCheck(25_000, new Date('2026-12-08T00:01:00.000Z')), { checked: 1 });
assert.equal(alerts().length, 1);

// The public status says the scheduler stopped when its last call is old, and running when it is fresh.
process.env.ORIN_SCHEDULER_PROVIDER = 'deno';
process.env.ORIN_SCHEDULER_SECRET = 'x'.repeat(32);
const beat = (at: string) => store.set(`${root}schedulerState/deno`, { name: `${root}schedulerState/deno`, fields: { lastSeenAt: { timestampValue: at } } });
beat('2026-01-01T00:00:00.000Z');
assert.deepEqual({ ...(await siteStatus()), checkedAt: '' }, { ok: false, scheduler: 'heartbeat_stale', checkedAt: '' });
beat(new Date().toISOString());
assert.equal((await siteStatus()).ok, true);
status = 0;
await handler({ method: 'GET', headers: {}, query: { provider: 'health', action: 'status' } }, res);
assert.equal(status, 200);
assert.equal(body.scheduler, 'running');

console.log(`ORIN connection test self-test passed (${first.results.length} connections, ${asked.length} outside calls).`);
