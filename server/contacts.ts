import {
  commitWrites,
  documentName,
  fieldString,
  firestoreDocumentToJson,
  getDocument,
  jsonToFirestoreValue,
  queryDocuments,
  stableId,
  stringArrayValue,
  stringValue,
  timestampValue,
  type FirestoreDocument,
  type FirestoreValue,
} from './server-data.js';

// The lead stages a contact moves through. A contact with no stage yet reads as "new".
export const contactStages = ['new', 'engaged', 'qualified', 'won', 'lost'] as const;

const idPattern = /^[A-Za-z0-9_-]{1,200}$/;
const customFieldKey = /^[A-Za-z_][A-Za-z0-9_]{0,59}$/;
const secretKey = /token|secret|password|api_?key|private_?key/i;
const upsertKeys = new Set(['id', 'workspaceId', 'name', 'email', 'phone', 'stage', 'tags', 'addTags', 'removeTags', 'customFields']);

const clean = (value: unknown, maximum: number) => typeof value === 'string' ? value.replace(/[\u0000-\u001f]/g, '').trim().slice(0, maximum) : '';
const idOf = (document: FirestoreDocument) => document.name?.split('/').pop() || '';

export function normalizeEmail(value: unknown) {
  const email = clean(value, 180).toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('INVALID_REQUEST');
  return email;
}

// Phones are stored one way, so the same person is found however the number was typed.
// A Philippine mobile written as 09XX or 639XX becomes +639XX.
export function normalizePhone(value: unknown) {
  const raw = clean(value, 40);
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) throw new Error('INVALID_REQUEST');
  if (/^09\d{9}$/.test(digits)) return `+63${digits.slice(1)}`;
  if (raw.startsWith('+') || /^639\d{9}$/.test(digits)) return `+${digits}`;
  return digits;
}

function tagList(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) throw new Error('INVALID_REQUEST');
  return [...new Set(value.map((item) => clean(item, 80)).filter(Boolean))];
}

function customFieldValues(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_REQUEST');
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 50) throw new Error('INVALID_REQUEST');
  return entries.map(([key, item]) => {
    if (secretKey.test(key)) throw new Error('SECRET_FIELD_FORBIDDEN');
    if (!customFieldKey.test(key)) throw new Error('INVALID_REQUEST');
    if (typeof item === 'string') return [key, clean(item, 1_000)] as const;
    if ((typeof item === 'number' && Number.isFinite(item)) || typeof item === 'boolean') return [key, item] as const;
    throw new Error('INVALID_REQUEST');
  });
}

export function contactJson(document: FirestoreDocument) {
  const data = firestoreDocumentToJson(document) as Record<string, unknown>;
  const text = (name: string) => typeof data[name] === 'string' ? data[name] as string : '';
  const list = (name: string) => Array.isArray(data[name]) ? (data[name] as unknown[]).filter((item): item is string => typeof item === 'string') : [];
  return {
    id: text('id'),
    // A name set in the CRM or through the API wins over the name a channel reports.
    name: text('customName') || text('name'),
    email: text('email'),
    phone: text('phone'),
    stage: text('stage') || 'new',
    tags: list('tags'),
    channels: list('channels'),
    customFields: data.customFields && typeof data.customFields === 'object' && !Array.isArray(data.customFields) ? data.customFields as Record<string, unknown> : {},
    source: text('sourceProvider'),
    lastSeenAt: text('lastSeenAt'),
    createdAt: text('createdAt') || text('_createdAt'),
    updatedAt: text('updatedAt') || text('_updatedAt'),
  };
}

export type ContactQuery = { id?: string; email?: string; phone?: string; tag?: string; updatedSince?: string; limit?: number; cursor?: string };

// One filter at a time keeps every lookup on a built-in index, so it stays fast at any size.
export async function listContacts(projectId: string, accessToken: string, workspaceId: string, query: ContactQuery) {
  const base = `workspaces/${workspaceId}`;
  if (query.id) {
    if (!idPattern.test(query.id)) throw new Error('INVALID_REQUEST');
    const document = await getDocument(projectId, accessToken, `${base}/contacts/${query.id}`);
    if (!document) throw new Error('RESOURCE_NOT_FOUND');
    return { contacts: [contactJson(document)], nextCursor: '' };
  }
  const filters = [
    query.email ? ['email', 'EQUAL', stringValue(normalizeEmail(query.email))] as const : null,
    query.phone ? ['phone', 'EQUAL', stringValue(normalizePhone(query.phone))] as const : null,
    query.tag ? ['tags', 'ARRAY_CONTAINS', stringValue(clean(query.tag, 80))] as const : null,
  ].filter((filter) => filter !== null);
  const since = query.updatedSince ? new Date(query.updatedSince) : null;
  if (since && !Number.isFinite(since.getTime())) throw new Error('INVALID_REQUEST');
  if (filters.length + (since ? 1 : 0) > 1) throw new Error('INVALID_REQUEST');
  const limit = Math.min(200, Math.max(1, Math.trunc(Number(query.limit)) || 50));
  const reference = (id: string) => ({ referenceValue: documentName(projectId, `${base}/contacts/${id}`) });
  const byName = { field: { fieldPath: '__name__' }, direction: 'ASCENDING' };
  let startAt: unknown;
  if (query.cursor) {
    // The cursor is the last contact of the page before: its id, and its updated time when syncing by time.
    const [id, updatedAt] = query.cursor.split('~');
    if (!idPattern.test(id || '') || (since ? !Number.isFinite(new Date(updatedAt || '').getTime()) : Boolean(updatedAt))) throw new Error('INVALID_REQUEST');
    startAt = { values: since ? [timestampValue(updatedAt), reference(id)] : [reference(id)], before: false };
  }
  const documents = await queryDocuments(projectId, accessToken, base, {
    from: [{ collectionId: 'contacts' }],
    ...(filters[0] ? { where: { fieldFilter: { field: { fieldPath: filters[0][0] }, op: filters[0][1], value: filters[0][2] } } } : {}),
    ...(since ? { where: { fieldFilter: { field: { fieldPath: 'updatedAt' }, op: 'GREATER_THAN_OR_EQUAL', value: timestampValue(since.toISOString()) } } } : {}),
    orderBy: since ? [{ field: { fieldPath: 'updatedAt' }, direction: 'ASCENDING' }, byName] : [byName],
    ...(startAt ? { startAt } : {}),
    limit: limit + 1,
  });
  const page = documents.slice(0, limit);
  const last = documents.length > limit ? page[page.length - 1] : null;
  return {
    contacts: page.map(contactJson),
    nextCursor: last ? (since ? `${idOf(last)}~${last.fields?.updatedAt?.timestampValue || ''}` : idOf(last)) : '',
  };
}

async function findOne(projectId: string, accessToken: string, workspaceId: string, field: 'email' | 'phone', value: string) {
  const [document] = await queryDocuments(projectId, accessToken, `workspaces/${workspaceId}`, {
    from: [{ collectionId: 'contacts' }],
    where: { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: stringValue(value) } },
    limit: 1,
  });
  return document || null;
}

// Create a contact, or update the one that already has this id, email or phone.
// Sending the same lead twice never makes a duplicate.
export async function upsertContact(
  projectId: string,
  accessToken: string,
  workspaceId: string,
  actorId: string,
  input: Record<string, unknown>,
  retried = false,
): Promise<{ contact: ReturnType<typeof contactJson>; created: boolean }> {
  if (Object.keys(input).some((key) => !upsertKeys.has(key))) throw new Error('INVALID_REQUEST');
  const base = `workspaces/${workspaceId}`;
  const id = clean(input.id, 200);
  if (id && !idPattern.test(id)) throw new Error('INVALID_REQUEST');
  const name = clean(input.name, 160);
  const email = normalizeEmail(input.email);
  const phone = normalizePhone(input.phone);
  const stage = clean(input.stage, 20);
  if (stage && !(contactStages as readonly string[]).includes(stage)) throw new Error('INVALID_REQUEST');
  const tags = 'tags' in input ? tagList(input.tags) : null;
  const addTags = 'addTags' in input ? tagList(input.addTags) : [];
  const removeTags = 'removeTags' in input ? tagList(input.removeTags) : [];
  const custom = 'customFields' in input ? customFieldValues(input.customFields) : [];

  const [byId, byEmail, byPhone] = await Promise.all([
    id ? getDocument(projectId, accessToken, `${base}/contacts/${id}`) : null,
    email ? findOne(projectId, accessToken, workspaceId, 'email', email) : null,
    phone ? findOne(projectId, accessToken, workspaceId, 'phone', phone) : null,
  ]);
  if (id && !byId) throw new Error('RESOURCE_NOT_FOUND');
  const matches = [byId, byEmail, byPhone].filter((document): document is FirestoreDocument => Boolean(document));
  // The email and the phone must not belong to two different people.
  if (new Set(matches.map(idOf)).size > 1) throw new Error('CONTACT_CONFLICT');
  const existing = matches[0] || null;
  if (!existing && !name && !email && !phone) throw new Error('INVALID_REQUEST');

  const contactId = existing ? idOf(existing) : `c_${(await stableId('contact', workspaceId, email || phone || crypto.randomUUID())).slice(0, 24)}`;
  const contactName = documentName(projectId, `${base}/contacts/${contactId}`);
  const now = new Date().toISOString();
  const fields: Record<string, FirestoreValue> = {};
  if (name) { fields.name = stringValue(name); fields.customName = stringValue(name); }
  if ('email' in input) fields.email = stringValue(email);
  if ('phone' in input) fields.phone = stringValue(phone);
  if (stage) fields.stage = stringValue(stage);
  const updateTransforms: unknown[] = [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }];
  if (tags || (addTags.length && removeTags.length)) {
    // A full replacement, or adding and removing in one request, is worked out here and saved as one list.
    const base = tags || (existing ? contactJson(existing).tags : []);
    fields.tags = stringArrayValue([...new Set([...base, ...addTags])].filter((tag) => !removeTags.includes(tag)));
  } else if (addTags.length) updateTransforms.push({ fieldPath: 'tags', appendMissingElements: { values: addTags.map(stringValue) } });
  else if (removeTags.length) updateTransforms.push({ fieldPath: 'tags', removeAllFromArray: { values: removeTags.map(stringValue) } });
  const changes = Object.keys(fields).length + custom.length + addTags.length + removeTags.length;
  if (existing && !changes) return { contact: contactJson(existing), created: false };

  const event = {
    update: { name: documentName(projectId, `${base}/events/contact_${crypto.randomUUID().replaceAll('-', '')}`), fields: {
      type: stringValue(existing ? 'contact.updated' : 'contact.created'),
      status: stringValue('succeeded'),
      provider: stringValue(actorId.startsWith('api_') ? 'api' : 'crm'),
      contactId: stringValue(contactId),
      actorUserId: stringValue(actorId),
      occurredAt: timestampValue(now),
    } },
    currentDocument: { exists: false },
  };
  const write = existing ? {
    update: { name: contactName, fields: { ...fields, ...(custom.length ? { customFields: jsonToFirestoreValue(Object.fromEntries(custom)) } : {}) } },
    // Custom fields merge key by key, so one integration never wipes another's fields.
    updateMask: { fieldPaths: [...Object.keys(fields), ...custom.map(([key]) => `customFields.${key}`)] },
    updateTransforms,
    currentDocument: { exists: true },
  } : {
    update: { name: contactName, fields: {
      handle: stringValue(''),
      channels: stringArrayValue([]),
      sourceProvider: stringValue(actorId.startsWith('api_') ? 'api' : 'manual'),
      createdBy: stringValue(actorId),
      createdAt: timestampValue(now),
      ...fields,
      name: stringValue(name || email || phone),
      email: stringValue(email),
      phone: stringValue(phone),
      stage: stringValue(stage || 'new'),
      tags: fields.tags || stringArrayValue([]),
      customFields: jsonToFirestoreValue(Object.fromEntries(custom)),
    } },
    updateTransforms,
    currentDocument: { exists: false },
  };
  const accepted = await commitWrites(projectId, accessToken, [write, event], true);
  if (!accepted) {
    // Two requests for the same new lead arrived together: the second one updates what the first created.
    if (retried) throw new Error('CONTACT_CONFLICT');
    return upsertContact(projectId, accessToken, workspaceId, actorId, input, true);
  }
  const saved = await getDocument(projectId, accessToken, `${base}/contacts/${contactId}`);
  if (!saved) throw new Error('RESOURCE_NOT_FOUND');
  if (existing && (tags || addTags.length || removeTags.length)) await syncConversationTags(projectId, accessToken, workspaceId, contactId, contactJson(saved).tags);
  return { contact: contactJson(saved), created: !existing };
}

// Remove a contact. Its conversations stay in the inbox, and the person comes back as a new contact if they write again.
export async function deleteContact(projectId: string, accessToken: string, workspaceId: string, actorId: string, id: string) {
  if (!idPattern.test(id)) throw new Error('INVALID_REQUEST');
  const base = `workspaces/${workspaceId}`;
  if (!await getDocument(projectId, accessToken, `${base}/contacts/${id}`)) throw new Error('RESOURCE_NOT_FOUND');
  await commitWrites(projectId, accessToken, [
    { delete: documentName(projectId, `${base}/contacts/${id}`) },
    { update: { name: documentName(projectId, `${base}/events/contact_${crypto.randomUUID().replaceAll('-', '')}`), fields: {
      type: stringValue('contact.deleted'),
      status: stringValue('succeeded'),
      provider: stringValue(actorId.startsWith('api_') ? 'api' : 'crm'),
      contactId: stringValue(id),
      actorUserId: stringValue(actorId),
      occurredAt: timestampValue(new Date().toISOString()),
    } }, currentDocument: { exists: false } },
  ]);
  return { deleted: id };
}

// The inbox shows tags from the conversation, so a tag change on the contact is copied there.
async function syncConversationTags(projectId: string, accessToken: string, workspaceId: string, contactId: string, tags: string[]) {
  const conversations = await queryDocuments(projectId, accessToken, `workspaces/${workspaceId}`, {
    from: [{ collectionId: 'conversations' }],
    where: { fieldFilter: { field: { fieldPath: 'contactId' }, op: 'EQUAL', value: stringValue(contactId) } },
    limit: 20,
  });
  if (!conversations.length) return;
  await commitWrites(projectId, accessToken, conversations.map((conversation) => ({
    update: { name: conversation.name, fields: { contactTags: stringArrayValue(tags) } },
    updateMask: { fieldPaths: ['contactTags'] },
    currentDocument: { exists: true },
  })));
}

export const contactSource = (document: FirestoreDocument) => fieldString(document, 'sourceProvider');
