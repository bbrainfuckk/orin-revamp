import { waitUntil } from '@vercel/functions';
import {
  commitWrites,
  constantTimeEqual,
  documentName,
  fieldBoolean,
  fieldString,
  getDocument,
  googleAccessToken,
  integerValue,
  stableId,
  timestampValue,
  type FirestoreDocument,
  type FirestoreValue,
  type ServerRequest,
} from './server-data.js';

export type OrinApiRateLimit = { limit: number; remaining: number; resetSeconds: number };

export type OrinApiPrincipal = {
  keyId: string;
  workspaceId: string;
  scopes: string[];
  actorId: string;
  rateLimit: OrinApiRateLimit;
};

// Requests each key may make per minute.
export const orinApiRateLimitPerMinute = 600;

// 10 random bytes encode to a 14-character id; 32 random bytes encode to a
// 43-character secret. Fixed widths keep '_' inside base64url secrets from
// being mistaken for the id/secret delimiter.
const keyPattern = /^orin_live_([A-Za-z0-9_-]{14})_([A-Za-z0-9_-]{43})$/;
const stringArray = (document: FirestoreDocument | null, name: string) => (document?.fields?.[name]?.arrayValue?.values || []).flatMap((value) => value.stringValue ? [value.stringValue] : []);

// A key's record is kept for 30 seconds per warm instance, so a revoked key stops within 30 seconds.
const routeCache = new Map<string, { expiresAt: number; route: FirestoreDocument | null }>();

export function orinApiKeyFrom(req: ServerRequest) {
  const value = req.headers?.authorization || req.headers?.Authorization;
  const header = Array.isArray(value) ? value[0] || '' : value || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

export async function hashOrinApiKey(key: string) {
  return stableId('orin-api-key-v1', key);
}

// One write counts the request and returns the new total for this minute.
async function reserveRateLimit(projectId: string, accessToken: string, keyId: string): Promise<OrinApiRateLimit> {
  const minute = Math.floor(Date.now() / 60_000);
  const bucketId = await stableId('orin-api-rate', keyId, String(minute));
  const response = await fetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:commit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes: [{
      update: { name: documentName(projectId, `orinApiRateLimits/${bucketId}`), fields: { expiresAt: timestampValue(new Date((minute + 3) * 60_000).toISOString()) } },
      updateMask: { fieldPaths: ['expiresAt'] },
      updateTransforms: [{ fieldPath: 'count', increment: integerValue(1) }],
    }] }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('SERVER_STORAGE_WRITE_FAILED');
  const payload = await response.json().catch(() => ({})) as { writeResults?: Array<{ transformResults?: FirestoreValue[] }> };
  const count = Number(payload.writeResults?.[0]?.transformResults?.[0]?.integerValue || 1);
  const rateLimit = { limit: orinApiRateLimitPerMinute, remaining: Math.max(0, orinApiRateLimitPerMinute - count), resetSeconds: 60 - Math.floor((Date.now() % 60_000) / 1_000) };
  if (count > orinApiRateLimitPerMinute) throw Object.assign(new Error('RATE_LIMITED'), { rateLimit });
  return rateLimit;
}

export async function authorizeOrinApiKey(req: ServerRequest, requiredScope: string): Promise<OrinApiPrincipal> {
  const key = orinApiKeyFrom(req);
  const match = key.match(keyPattern);
  if (!match) throw new Error('UNAUTHENTICATED');
  const [, keyId] = match;
  const { projectId, accessToken } = await googleAccessToken();
  const cached = routeCache.get(keyId);
  const route = cached && cached.expiresAt > Date.now() ? cached.route : await getDocument(projectId, accessToken, `orinApiKeyRoutes/${keyId}`);
  if (!cached || cached.expiresAt <= Date.now()) {
    if (routeCache.size > 500) routeCache.clear();
    routeCache.set(keyId, { expiresAt: Date.now() + 30_000, route });
  }
  const scopes = stringArray(route, 'scopes');
  if (!route || fieldBoolean(route, 'revoked') || !constantTimeEqual(fieldString(route, 'keyHash'), await hashOrinApiKey(key))) throw new Error('UNAUTHENTICATED');
  if (!scopes.includes(requiredScope)) throw new Error('FORBIDDEN');
  const rateLimit = await reserveRateLimit(projectId, accessToken, keyId);
  const workspaceId = fieldString(route, 'workspaceId');
  // Usage counters are written after the reply goes out.
  waitUntil(commitWrites(projectId, accessToken, [
    {
      transform: { document: documentName(projectId, `orinApiKeyRoutes/${keyId}`), fieldTransforms: [{ fieldPath: 'usageCount', increment: integerValue(1) }, { fieldPath: 'lastUsedAt', setToServerValue: 'REQUEST_TIME' }] },
      currentDocument: { exists: true },
    },
    {
      transform: { document: documentName(projectId, `workspaces/${workspaceId}/apiKeys/${keyId}`), fieldTransforms: [{ fieldPath: 'usageCount', increment: integerValue(1) }, { fieldPath: 'lastUsedAt', setToServerValue: 'REQUEST_TIME' }] },
      currentDocument: { exists: true },
    },
  ]).catch(() => undefined));
  return { keyId, workspaceId, scopes, actorId: fieldString(route, 'createdBy'), rateLimit };
}
