import assert from 'node:assert/strict';
import handler from '../server/shopify-dispatch.js';
import { hashOrinApiKey, orinApiRateLimitPerMinute } from '../server/orin-api-auth.js';
import { contactJson, listContacts, normalizeEmail, normalizePhone, upsertContact } from '../server/contacts.js';
import { readControlResource } from '../server/control-plane.js';

// A small in-memory stand-in for the database, so the contact rules are checked without touching real data.
type Value = Record<string, any>;
type Doc = { name: string; fields: Record<string, Value>; createTime: string; updateTime: string };
const root = 'projects/test/databases/(default)/documents/';
const store = new Map<string, Doc>();
let clock = Date.parse('2026-12-01T00:00:00.000Z');
const tick = () => new Date(clock += 1_000).toISOString();
let hideNextQuery = false;
let commits = 0;

const reply = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });

function readPath(fields: Record<string, Value>, path: string) {
  const [head, ...rest] = path.split('.');
  let value: Value | undefined = fields[head];
  for (const key of rest) value = value?.mapValue?.fields?.[key];
  return value;
}

function writePath(fields: Record<string, Value>, path: string, value: Value | undefined) {
  const parts = path.split('.');
  let target = fields;
  for (const key of parts.slice(0, -1)) {
    target[key] ??= { mapValue: { fields: {} } };
    target[key].mapValue.fields ??= {};
    target = target[key].mapValue.fields;
  }
  const last = parts[parts.length - 1];
  if (value === undefined) delete target[last]; else target[last] = structuredClone(value);
}

function applyTransform(fields: Record<string, Value>, transform: Value, now: string) {
  const current = fields[transform.fieldPath];
  const values: Value[] = [...(current?.arrayValue?.values || [])];
  if (transform.setToServerValue) fields[transform.fieldPath] = { timestampValue: now };
  else if (transform.increment) fields[transform.fieldPath] = { integerValue: String(Number(current?.integerValue || 0) + Number(transform.increment.integerValue)) };
  else if (transform.appendMissingElements) {
    for (const item of transform.appendMissingElements.values) if (!values.some((value) => value.stringValue === item.stringValue)) values.push(item);
    fields[transform.fieldPath] = { arrayValue: { values } };
  } else if (transform.removeAllFromArray) {
    fields[transform.fieldPath] = { arrayValue: { values: values.filter((value) => !transform.removeAllFromArray.values.some((item: Value) => item.stringValue === value.stringValue)) } };
  } else throw new Error('Unsupported transform in test');
  return fields[transform.fieldPath];
}

function commit(writes: Value[]) {
  commits += 1;
  const nameOf = (write: Value) => write.update?.name || write.transform?.document || write.delete;
  for (const write of writes) {
    const current = store.get(nameOf(write));
    if (write.currentDocument?.exists === false && current) return reply({ error: { status: 'ALREADY_EXISTS' } }, 409);
    if (write.currentDocument?.exists === true && !current) return reply({ error: { status: 'NOT_FOUND' } }, 404);
  }
  const now = tick();
  return reply({ writeResults: writes.map((write) => {
    const name = nameOf(write);
    const current = store.get(name);
    if (write.delete) { store.delete(name); return {}; }
    let fields: Record<string, Value> = structuredClone(current?.fields || {});
    if (write.update) {
      if (write.updateMask) for (const path of write.updateMask.fieldPaths || []) writePath(fields, path, readPath(write.update.fields || {}, path));
      else fields = structuredClone(write.update.fields || {});
    }
    const transformResults = (write.updateTransforms || write.transform?.fieldTransforms || []).map((transform: Value) => applyTransform(fields, transform, now));
    store.set(name, { name, fields, createTime: current?.createTime || now, updateTime: now });
    return { updateTime: now, transformResults };
  }) });
}

function runQuery(parent: string, query: Value) {
  if (hideNextQuery) { hideNextQuery = false; return reply([{ readTime: tick() }]); }
  const prefix = `${parent}/${query.from[0].collectionId}/`;
  let documents = [...store.values()].filter((document) => document.name.startsWith(prefix) && !document.name.slice(prefix.length).includes('/'));
  const filter = query.where?.fieldFilter;
  if (filter) documents = documents.filter((document) => {
    const value = document.fields[filter.field.fieldPath];
    if (filter.op === 'EQUAL') return value?.stringValue !== undefined && value.stringValue === filter.value.stringValue;
    if (filter.op === 'ARRAY_CONTAINS') return (value?.arrayValue?.values || []).some((item: Value) => item.stringValue === filter.value.stringValue);
    if (filter.op === 'GREATER_THAN_OR_EQUAL') return Boolean(value?.timestampValue) && value.timestampValue >= filter.value.timestampValue;
    throw new Error('Unsupported filter in test');
  });
  const order: Value[] = query.orderBy || [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }];
  const keyOf = (document: Doc) => order.map((item) => item.field.fieldPath === '__name__' ? document.name : String(document.fields[item.field.fieldPath]?.timestampValue || document.fields[item.field.fieldPath]?.stringValue || ''));
  const compare = (left: string[], right: string[]) => {
    for (let index = 0; index < order.length; index += 1) if (left[index] !== right[index]) return (left[index] < right[index] ? -1 : 1) * (order[index].direction === 'DESCENDING' ? -1 : 1);
    return 0;
  };
  documents.sort((left, right) => compare(keyOf(left), keyOf(right)));
  if (query.startAt) {
    const start = query.startAt.values.map((value: Value) => String(value.referenceValue || value.timestampValue || value.stringValue || ''));
    documents = documents.filter((document) => query.startAt.before ? compare(keyOf(document), start) >= 0 : compare(keyOf(document), start) > 0);
  }
  if (query.limit) documents = documents.slice(0, query.limit);
  return reply(documents.length ? documents.map((document) => ({ document })) : [{ readTime: tick() }]);
}

const signingKeys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const privateKey = Buffer.from(await crypto.subtle.exportKey('pkcs8', signingKeys.privateKey)).toString('base64').match(/.{1,64}/g)?.join('\n') || '';
process.env.FIREBASE_CLIENT_EMAIL = 'firebase-adminsdk@example.iam.gserviceaccount.com';
process.env.FIREBASE_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${privateKey}\n-----END PRIVATE KEY-----`;
process.env.FIREBASE_PROJECT_ID = 'test';

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url === 'https://oauth2.googleapis.com/token') return reply({ access_token: 'access-token', expires_in: 3_600 });
  const marker = '/databases/(default)/documents';
  const at = url.indexOf(marker);
  if (!url.startsWith('https://firestore.googleapis.com/v1/projects/test') || at < 0) return reply({ error: 'unexpected request in test' }, 500);
  const rest = decodeURIComponent(url.slice(at + marker.length).split('?')[0]);
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (rest === ':commit') return commit(body.writes);
  if (rest.endsWith(':runQuery')) return runQuery(`${root}${rest.slice(1, -':runQuery'.length)}`.replace(/\/$/, ''), body.structuredQuery);
  const path = rest.slice(1);
  if (path.split('/').length % 2) {
    const prefix = `${root}${path}/`;
    return reply({ documents: [...store.values()].filter((document) => document.name.startsWith(prefix) && !document.name.slice(prefix.length).includes('/')) });
  }
  const document = store.get(`${root}${path}`);
  return document ? reply(document) : reply({ error: { status: 'NOT_FOUND' } }, 404);
}) as typeof fetch;

const workspaceId = 'workspace_test_1';
const rejects = (action: () => Promise<unknown>, code: string) => assert.rejects(action, (cause: Error) => cause.message === code);
const add = (input: Record<string, unknown>, actor = 'api_testkey') => upsertContact('test', 'access-token', workspaceId, actor, input);
const list = (query: Parameters<typeof listContacts>[3]) => listContacts('test', 'access-token', workspaceId, query);

// Phones and emails are stored one way.
assert.equal(normalizePhone('0917 123 4567'), '+639171234567');
assert.equal(normalizePhone('639171234567'), '+639171234567');
assert.equal(normalizePhone('+1 (415) 555-0100'), '+14155550100');
assert.throws(() => normalizePhone('123'));
assert.equal(normalizeEmail('  Ana@Example.COM '), 'ana@example.com');
assert.throws(() => normalizeEmail('not-an-email'));

// The same lead sent twice, with the phone typed two ways, stays one contact.
const first = await add({ name: 'Ana Reyes', phone: '0917 123 4567', tags: ['Lead'] });
assert.equal(first.created, true);
assert.match(first.contact.id, /^c_[A-Za-z0-9_-]{24}$/);
assert.equal(first.contact.stage, 'new');
assert.equal(first.contact.source, 'api');
const again = await add({ phone: '+63 917 123 4567', email: 'Ana@Example.com', stage: 'qualified' });
assert.equal(again.created, false);
assert.equal(again.contact.id, first.contact.id);
assert.equal(again.contact.email, 'ana@example.com');
assert.equal(again.contact.stage, 'qualified');
assert.equal(again.contact.name, 'Ana Reyes');
assert.equal((await add({ email: 'ana@example.com', name: 'Ana R.' })).contact.id, first.contact.id);

// An email and a phone that belong to two different people are refused, not merged.
const second = await add({ name: 'Ben Cruz', email: 'ben@example.com', phone: '0918 222 3333' });
await rejects(() => add({ email: 'ana@example.com', phone: '0918 222 3333' }), 'CONTACT_CONFLICT');

// Custom fields merge key by key; secrets and unknown fields are refused.
await add({ id: first.contact.id, customFields: { plan: 'pro' } });
const merged = await add({ id: first.contact.id, customFields: { city: 'Manila', visits: 3 } });
assert.deepEqual(merged.contact.customFields, { plan: 'pro', city: 'Manila', visits: 3 });
await rejects(() => add({ id: first.contact.id, customFields: { apiKey: 'x' } }), 'SECRET_FIELD_FORBIDDEN');
await rejects(() => add({ id: first.contact.id, handle: 'nope' }), 'INVALID_REQUEST');
await rejects(() => add({ id: first.contact.id, stage: 'maybe' }), 'INVALID_REQUEST');
await rejects(() => add({ id: 'missing_contact' , name: 'x' }), 'RESOURCE_NOT_FOUND');
await rejects(() => add({}), 'INVALID_REQUEST');

// Tags can be added, removed, or both at once.
assert.deepEqual((await add({ id: first.contact.id, addTags: ['VIP', 'Lead'] })).contact.tags, ['Lead', 'VIP']);
assert.deepEqual((await add({ id: first.contact.id, removeTags: ['Lead'] })).contact.tags, ['VIP']);
assert.deepEqual((await add({ id: first.contact.id, addTags: ['Booked'], removeTags: ['VIP'] })).contact.tags, ['Booked']);

// A name set in the CRM survives the next inbound message, which rewrites the channel's own name.
const firstName = `${root}workspaces/${workspaceId}/contacts/${first.contact.id}`;
commit([{ update: { name: firstName, fields: { name: { stringValue: 'ana.reyes.1990' }, handle: { stringValue: '@ana' } } }, updateMask: { fieldPaths: ['name', 'handle'] } }]);
assert.equal(contactJson(store.get(firstName) as Doc).name, 'Ana R.');

// A tag change on the contact reaches that contact's conversations, where the inbox reads tags.
const conversationName = `${root}workspaces/${workspaceId}/conversations/conv_1`;
store.set(conversationName, { name: conversationName, fields: { contactId: { stringValue: first.contact.id }, contactTags: { arrayValue: { values: [] } } }, createTime: tick(), updateTime: tick() });
await add({ id: first.contact.id, addTags: ['Paid'] });
assert.deepEqual(store.get(conversationName)?.fields.contactTags.arrayValue.values.map((value: Value) => value.stringValue), ['Booked', 'Paid']);

// Two requests for the same new lead at the same moment end as one contact.
await add({ name: 'Race One', phone: '0919 555 0001' });
hideNextQuery = true;
const raced = await add({ name: 'Race Two', phone: '0919 555 0001' });
assert.equal(raced.created, false);
assert.equal(raced.contact.name, 'Race Two');

// Lists can be read to the end, page by page, with no contact repeated or missed.
for (let index = 0; index < 5; index += 1) await add({ name: `Bulk ${index}`, email: `bulk${index}@example.com`, tags: ['Bulk'] });
const everyone = [...store.keys()].filter((name) => name.startsWith(`${root}workspaces/${workspaceId}/contacts/`)).length;
const seen: string[] = [];
let cursor = '';
do {
  const page = await list({ limit: 2, cursor });
  assert.ok(page.contacts.length <= 2);
  seen.push(...page.contacts.map((contact) => contact.id));
  cursor = page.nextCursor;
} while (cursor);
assert.equal(seen.length, everyone);
assert.equal(new Set(seen).size, everyone);

// Lookups: by id, email, phone and tag; one filter at a time.
assert.equal((await list({ id: second.contact.id })).contacts[0].name, 'Ben Cruz');
assert.equal((await list({ email: 'BEN@example.com' })).contacts[0].id, second.contact.id);
assert.equal((await list({ phone: '09171234567' })).contacts[0].id, first.contact.id);
assert.equal((await list({ tag: 'Bulk', limit: 200 })).contacts.length, 5);
assert.equal((await list({ email: 'nobody@example.com' })).contacts.length, 0);
await rejects(() => list({ id: 'missing_contact' }), 'RESOURCE_NOT_FOUND');
await rejects(() => list({ email: 'ben@example.com', tag: 'Bulk' }), 'INVALID_REQUEST');

// Syncing by time returns only what changed since then, also page by page.
const since = new Date(clock + 500).toISOString();
await add({ id: second.contact.id, stage: 'won' });
await add({ name: 'Late Lead', email: 'late@example.com' });
const changed: string[] = [];
cursor = '';
do {
  const page = await list({ updatedSince: since, limit: 1, cursor });
  changed.push(...page.contacts.map((contact) => contact.name));
  cursor = page.nextCursor;
} while (cursor);
assert.deepEqual(changed, ['Ben Cruz', 'Late Lead']);

// The general resource reader pages the same way.
const resourceIds: string[] = [];
cursor = '';
do {
  const page = await readControlResource('test', 'access-token', workspaceId, 'contacts', '', '', 3, cursor) as { items: Array<{ id: string }>; nextCursor: string };
  resourceIds.push(...page.items.map((item) => item.id));
  cursor = page.nextCursor;
} while (cursor);
assert.equal(new Set(resourceIds).size, everyone + 1);

// The live endpoint: key check, permissions, rate-limit numbers, clear errors and a request id.
const apiKey = `orin_live_${'k'.repeat(14)}_${'s'.repeat(43)}`;
const routeFields = (scopes: string[]) => ({
  keyHash: { stringValue: '' }, workspaceId: { stringValue: workspaceId }, createdBy: { stringValue: 'owner_user_1' }, revoked: { booleanValue: false },
  scopes: { arrayValue: { values: scopes.map((scope) => ({ stringValue: scope })) } },
});
const routeName = `${root}orinApiKeyRoutes/${'k'.repeat(14)}`;
const route = { name: routeName, fields: routeFields(['workspace:read', 'contacts:read', 'contacts:write']), createTime: tick(), updateTime: tick() };
route.fields.keyHash = { stringValue: await hashOrinApiKey(apiKey) };
store.set(routeName, route);

async function call(method: string, query: Record<string, string>, body?: unknown, key = apiKey) {
  const headers: Record<string, string> = {};
  let status = 0;
  let payload: Value = {};
  type Reply = { setHeader: (name: string, value: string) => void; status: (code: number) => Reply; json: (value: unknown) => void; end: () => void };
  const response: Reply = { setHeader: (name, value) => { headers[name] = value; }, status: (code) => { status = code; return response; }, json: (value) => { payload = value as Value; }, end: () => undefined };
  await handler({ method, headers: key ? { authorization: `Bearer ${key}` } : {}, query: { provider: 'orin', ...query }, body }, response);
  return { status, headers, payload };
}

const anonymous = await call('GET', { action: 'contacts' }, undefined, '');
assert.equal(anonymous.status, 401);
assert.equal(anonymous.payload.error, 'UNAUTHENTICATED');
assert.ok(anonymous.payload.message.length > 20);
assert.equal(anonymous.payload.requestId, anonymous.headers['X-Request-Id']);

const created = await call('POST', { action: 'contacts' }, { name: 'Webhook Lead', phone: '09201234567', tags: ['Website'] });
assert.equal(created.status, 200);
assert.equal(created.payload.created, true);
assert.equal(created.payload.contact.phone, '+639201234567');
assert.equal(created.headers['X-RateLimit-Limit'], String(orinApiRateLimitPerMinute));
assert.equal(Number(created.headers['X-RateLimit-Remaining']), orinApiRateLimitPerMinute - 1);
assert.ok(Number(created.headers['X-RateLimit-Reset']) >= 1 && Number(created.headers['X-RateLimit-Reset']) <= 60);

const found = await call('GET', { action: 'contacts', phone: '0920 123 4567' });
assert.equal(found.payload.contacts[0].name, 'Webhook Lead');
assert.equal(Number(found.headers['X-RateLimit-Remaining']), orinApiRateLimitPerMinute - 2);
const paged = await call('GET', { action: 'resource', resource: 'contacts', limit: '2' });
assert.equal(paged.payload.items.length, 2);
assert.ok(paged.payload.nextCursor);
const invalid = await call('POST', { action: 'contacts' }, { phone: '12' });
assert.equal(invalid.status, 400);
assert.equal(invalid.payload.error, 'INVALID_REQUEST');

// A contact can be deleted once; a second try says it is gone.
const removed = await call('DELETE', { action: 'contacts', id: created.payload.contact.id });
assert.equal(removed.payload.deleted, created.payload.contact.id);
assert.equal((await call('GET', { action: 'contacts', id: created.payload.contact.id })).status, 404);
assert.equal((await call('DELETE', { action: 'contacts', id: created.payload.contact.id })).status, 404);

// A key with read permission only cannot write.
const fresh = `orin_live_${'r'.repeat(14)}_${'s'.repeat(43)}`;
const readOnlyName = `${root}orinApiKeyRoutes/${'r'.repeat(14)}`;
store.set(readOnlyName, { name: readOnlyName, fields: { ...routeFields(['contacts:read']), keyHash: { stringValue: await hashOrinApiKey(fresh) } }, createTime: tick(), updateTime: tick() });
assert.equal((await call('POST', { action: 'contacts' }, { name: 'No' }, fresh)).status, 403);
assert.equal((await call('GET', { action: 'contacts', limit: '1' }, undefined, fresh)).status, 200);

// Past the limit the reply says when to try again.
const minute = Math.floor(Date.now() / 60_000);
for (const document of store.values()) if (document.name.includes('/orinApiRateLimits/')) document.fields.count = { integerValue: String(orinApiRateLimitPerMinute) };
const limited = await call('GET', { action: 'contacts', limit: '1' }, undefined, fresh);
if (Math.floor(Date.now() / 60_000) === minute) {
  assert.equal(limited.status, 429);
  assert.equal(limited.payload.error, 'RATE_LIMITED');
  assert.ok(Number(limited.headers['Retry-After']) >= 1);
  assert.equal(limited.headers['X-RateLimit-Remaining'], '0');
}

await new Promise((resolve) => setTimeout(resolve, 50));
globalThis.fetch = originalFetch;
console.log(`ORIN contacts self-test passed (${store.size} records, ${commits} writes).`);
