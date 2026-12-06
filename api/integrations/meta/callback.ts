import { whatsappCallback } from '../../../server/whatsapp-onboarding.js';
import { decryptJson } from '../../../server/server-data.js';

type ApiRequest = {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
};

type ApiResponse = {
  setHeader: (name: string, value: string) => void;
  status: (code: number) => ApiResponse;
  end: (payload?: string) => void;
  json: (payload: unknown) => void;
};

type MetaOAuthState = {
  provider: 'meta';
  uid: string;
  workspaceId: string;
  agentId: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
};

type TikTokOAuthState = {
  provider: 'tiktok';
  uid: string;
  workspaceId: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
};

type MetaTokenResponse = { access_token?: string; token_type?: string; expires_in?: number };
type MetaPage = {
  id?: string;
  name?: string;
  access_token?: string;
  tasks?: string[];
  picture?: { data?: { url?: string } };
  instagram_business_account?: { id?: string; username?: string; name?: string; profile_picture_url?: string };
};
type MetaPageResponse = { data?: MetaPage[]; paging?: { cursors?: { after?: string }; next?: string } };
type MetaDebugTokenResponse = { data?: { is_valid?: boolean; app_id?: string; scopes?: string[] } };
type MetaSubscriptionResponse = { success?: boolean };
export type StoredMetaPage = {
  id: string;
  name: string;
  accessToken: string;
  tasks: string[];
  avatarUrl?: string;
  instagramBusinessAccount: { id: string; username?: string; name?: string; avatarUrl?: string } | null;
};
type StoredMetaCredential = {
  provider: 'meta';
  graphVersion: string;
  userAccessToken?: string;
  expiresAt: string | null;
  pages: StoredMetaPage[];
};
type TikTokTokenResponse = {
  access_token?: string;
  expires_in?: number;
  open_id?: string;
  refresh_expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
};
type TikTokUserResponse = {
  data?: { user?: { open_id?: string; union_id?: string; avatar_url?: string; display_name?: string } };
  error?: { code?: string; message?: string; log_id?: string };
};
type GoogleTokenResponse = { access_token?: string; expires_in?: number; token_type?: string };
type FirestoreValue = {
  stringValue?: string;
  booleanValue?: boolean;
  arrayValue?: { values?: FirestoreValue[] };
  mapValue?: { fields?: Record<string, FirestoreValue> };
};
type FirestoreDocument = { fields?: Record<string, FirestoreValue> };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function stringQuery(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] || '' : value || '';
}

function validMetaId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function mergeMetaPages(existing: StoredMetaPage[], incoming: StoredMetaPage[]) {
  const merged = new Map<string, StoredMetaPage>();
  for (const page of [...existing, ...incoming]) {
    if (!validMetaId(page?.id) || typeof page.name !== 'string' || typeof page.accessToken !== 'string' || page.accessToken.length < 20) continue;
    const previous = merged.get(page.id);
    merged.set(page.id, {
      ...page,
      name: page.name.slice(0, 200),
      tasks: Array.isArray(page.tasks) ? [...new Set(page.tasks.filter((task): task is string => typeof task === 'string'))] : [],
      instagramBusinessAccount: page.instagramBusinessAccount && validMetaId(page.instagramBusinessAccount.id)
        ? {
          id: page.instagramBusinessAccount.id,
          ...(page.instagramBusinessAccount.username ? { username: page.instagramBusinessAccount.username.slice(0, 128) } : {}),
          ...(page.instagramBusinessAccount.name ? { name: page.instagramBusinessAccount.name.slice(0, 200) } : {}),
          ...(page.instagramBusinessAccount.avatarUrl && /^https:\/\//.test(page.instagramBusinessAccount.avatarUrl) ? { avatarUrl: page.instagramBusinessAccount.avatarUrl.slice(0, 1_000) } : {}),
        }
        : previous?.instagramBusinessAccount || null,
    });
  }
  return [...merged.values()];
}

export function mergeMetaSubscriptionIds(previousReady: string[], previousFailed: string[], refreshed: string[], ready: string[], failed: string[]) {
  const refreshedIds = new Set(refreshed);
  return {
    ready: [...new Set([...previousReady.filter((id) => !refreshedIds.has(id)), ...ready])],
    failed: [...new Set([...previousFailed.filter((id) => !refreshedIds.has(id)), ...failed])],
  };
}

export async function collectMetaPages(fetchPage: (after: string) => Promise<MetaPageResponse>) {
  const pages: MetaPage[] = [];
  const seenCursors = new Set<string>();
  let after = '';
  for (let pageNumber = 0; pageNumber < 10; pageNumber += 1) {
    const response = await fetchPage(after);
    pages.push(...(response.data || []));
    const next = response.paging?.next ? response.paging.cursors?.after || '' : '';
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    after = next;
  }
  return pages;
}

function fieldStringArray(document: FirestoreDocument | null, name: string) {
  return (document?.fields?.[name]?.arrayValue?.values || []).flatMap((value) => value.stringValue ? [value.stringValue] : []);
}

function fieldBoolean(document: FirestoreDocument | null, name: string) {
  return document?.fields?.[name]?.booleanValue === true;
}

function fieldStringMap(document: FirestoreDocument | null, name: string) {
  return Object.fromEntries(Object.entries(document?.fields?.[name]?.mapValue?.fields || {})
    .flatMap(([key, value]) => value.stringValue ? [[key, value.stringValue]] : []));
}

function bytesToBase64Url(value: Uint8Array) {
  let binary = '';
  value.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64ToBytes(value: string) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function parseCookie(req: ApiRequest, name: string) {
  const raw = req.headers?.cookie;
  const cookieHeader = Array.isArray(raw) ? raw.join(';') : raw || '';
  const match = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : '';
}

async function verifySignedState(state: string, secret: string) {
  const [payload, signature, extra] = state.split('.');
  if (!payload || !signature || extra) throw new Error('INVALID_STATE');
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('HMAC', key, base64ToBytes(signature), encoder.encode(payload));
  if (!valid) throw new Error('INVALID_STATE');
  return JSON.parse(decoder.decode(base64ToBytes(payload))) as Record<string, unknown>;
}

function validStateLifetime(parsed: Record<string, unknown>) {
  return typeof parsed.uid === 'string'
    && typeof parsed.workspaceId === 'string'
    && /^[A-Za-z0-9_-]{8,200}$/.test(parsed.workspaceId)
    && typeof parsed.nonce === 'string'
    && Boolean(parsed.nonce)
    && typeof parsed.issuedAt === 'number'
    && Number.isFinite(parsed.issuedAt)
    && typeof parsed.expiresAt === 'number'
    && Number.isFinite(parsed.expiresAt)
    && parsed.issuedAt <= Date.now() + 60_000
    && parsed.expiresAt >= Date.now()
    && parsed.expiresAt - parsed.issuedAt <= 10 * 60 * 1000;
}

async function verifyMetaState(state: string, secret: string): Promise<MetaOAuthState> {
  const parsed = await verifySignedState(state, secret);
  if (
    parsed.provider !== 'meta'
    || !validStateLifetime(parsed)
    || typeof parsed.agentId !== 'string'
    || !/^[A-Za-z0-9_-]{8,128}$/.test(parsed.agentId)
  ) throw new Error('INVALID_STATE');
  return parsed as MetaOAuthState;
}

async function verifyTikTokState(state: string, secret: string): Promise<TikTokOAuthState> {
  const parsed = await verifySignedState(state, secret);
  if (parsed.provider !== 'tiktok' || !validStateLifetime(parsed)) throw new Error('INVALID_STATE');
  return parsed as TikTokOAuthState;
}

function redirectMeta(res: ApiResponse, status: string) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Set-Cookie', 'orin_meta_oauth=; Max-Age=0; Path=/api/integrations/meta; HttpOnly; Secure; SameSite=Lax');
  res.setHeader('Location', `https://orin.idra-ai.com/app/integrations?provider=meta&status=${encodeURIComponent(status)}`);
  return res.status(302).end();
}

function redirectTikTok(res: ApiResponse, status: string) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Set-Cookie', 'orin_tiktok_oauth=; Max-Age=0; Path=/api/integrations/tiktok; HttpOnly; Secure; SameSite=Lax');
  res.setHeader('Location', `https://orin.idra-ai.com/app/integrations?provider=tiktok&status=${encodeURIComponent(status)}`);
  return res.status(302).end();
}

async function fetchJson<T>(url: URL, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  const payload = await response.json().catch(() => ({})) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(payload.error?.message || `Provider request failed with HTTP ${response.status}`);
  return payload;
}

type SubscriptionResult = {
  accountId: string;
  accountType: 'page' | 'instagram';
  subscribed: boolean;
};

async function subscribeAccount(
  graphVersion: string,
  accountId: string,
  accountType: SubscriptionResult['accountType'],
  accessToken: string,
): Promise<SubscriptionResult> {
  const host = accountType === 'instagram' ? 'graph.instagram.com' : 'graph.facebook.com';
  const url = new URL(`https://${host}/${graphVersion}/${encodeURIComponent(accountId)}/subscribed_apps`);
  try {
    const result = await fetchJson<MetaSubscriptionResponse>(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ subscribed_fields: 'messages,messaging_postbacks' }),
    });
    return { accountId, accountType, subscribed: result.success === true };
  } catch {
    console.warn(`Meta ${accountType} subscription was not accepted`);
    return { accountId, accountType, subscribed: false };
  }
}

async function encryptCredential(payload: unknown, base64Key: string) {
  const keyBytes = base64ToBytes(base64Key.trim());
  if (keyBytes.byteLength !== 32) throw new Error('INVALID_ENCRYPTION_KEY');
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(payload)));
  return { ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)), iv: bytesToBase64Url(iv) };
}

async function stableId(...parts: string[]) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(parts.join('\u001f')));
  return bytesToBase64Url(new Uint8Array(digest)).slice(0, 40);
}

async function googleAccessToken() {
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL || '';
  const rawPrivateKey = (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || 'orin-ai-502503';
  if (!clientEmail || !rawPrivateKey || !projectId) throw new Error('FIREBASE_ADMIN_NOT_CONFIGURED');

  const privateKeyBody = rawPrivateKey
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\s/g, '');
  const signingKey = await crypto.subtle.importKey(
    'pkcs8',
    base64ToBytes(privateKeyBody),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const now = Math.floor(Date.now() / 1000);
  const header: Record<string, string> = { alg: 'RS256', typ: 'JWT' };
  if (process.env.FIREBASE_PRIVATE_KEY_ID) header.kid = process.env.FIREBASE_PRIVATE_KEY_ID;
  const claims = {
    iss: clientEmail,
    sub: clientEmail,
    aud: 'https://oauth2.googleapis.com/token',
    scope: 'https://www.googleapis.com/auth/datastore',
    iat: now,
    exp: now + 3_300,
  };
  const unsigned = `${bytesToBase64Url(encoder.encode(JSON.stringify(header)))}.${bytesToBase64Url(encoder.encode(JSON.stringify(claims)))}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signingKey, encoder.encode(unsigned));
  const assertion = `${unsigned}.${bytesToBase64Url(new Uint8Array(signature))}`;
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(10_000),
  });
  const payload = await response.json().catch(() => ({})) as GoogleTokenResponse;
  if (!response.ok || !payload.access_token) throw new Error('FIREBASE_ADMIN_AUTH_FAILED');
  return { accessToken: payload.access_token, projectId };
}

const stringValue = (value: string) => ({ stringValue: value });
const integerValue = (value: number) => ({ integerValue: String(Math.trunc(value)) });
const timestampValue = (value: string) => ({ timestampValue: value });
const stringArrayValue = (values: string[]) => ({ arrayValue: { values: values.map(stringValue) } });
const booleanValue = (value: boolean) => ({ booleanValue: value });

async function commitFirestoreDocuments(
  projectId: string,
  accessToken: string,
  documents: Array<{ path: string; fields: Record<string, unknown>; updateMask?: string[]; updateTime?: boolean; mustExist?: boolean }>,
  deletePaths: string[] = [],
) {
  const baseName = `projects/${projectId}/databases/(default)/documents`;
  const response = await fetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:commit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      writes: [
        ...documents.map((document) => ({
          update: { name: `${baseName}/${document.path}`, fields: document.fields },
          ...(document.updateMask ? { updateMask: { fieldPaths: document.updateMask } } : {}),
          ...(document.updateTime ? { updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }] } : {}),
          ...(document.mustExist ? { currentDocument: { exists: true } } : {}),
        })),
        ...deletePaths.map((path) => ({ delete: `${baseName}/${path}` })),
      ],
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const payload = await response.text();
    throw new Error(`FIRESTORE_COMMIT_FAILED:${response.status}:${payload.slice(0, 160)}`);
  }
}

async function getFirestoreDocument(projectId: string, accessToken: string, path: string) {
  const response = await fetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${path.split('/').map(encodeURIComponent).join('/')}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(8_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`FIRESTORE_READ_FAILED:${response.status}`);
  return response.json() as Promise<FirestoreDocument>;
}

async function fetchTikTokToken(code: string, redirectUri: string, clientKey: string, clientSecret: string) {
  const response = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' },
    body: new URLSearchParams({ client_key: clientKey, client_secret: clientSecret, code, grant_type: 'authorization_code', redirect_uri: redirectUri }),
    signal: AbortSignal.timeout(10_000),
  });
  const payload = await response.json().catch(() => ({})) as TikTokTokenResponse;
  if (
    !response.ok
    || payload.error
    || typeof payload.access_token !== 'string'
    || payload.access_token.length < 20
    || typeof payload.refresh_token !== 'string'
    || payload.refresh_token.length < 20
    || typeof payload.open_id !== 'string'
    || !payload.open_id
    || typeof payload.scope !== 'string'
    || typeof payload.expires_in !== 'number'
    || !Number.isFinite(payload.expires_in)
    || payload.expires_in <= 0
    || typeof payload.refresh_expires_in !== 'number'
    || !Number.isFinite(payload.refresh_expires_in)
    || payload.refresh_expires_in <= 0
    || payload.token_type?.toLowerCase() !== 'bearer'
  ) {
    throw new Error(payload.error_description || payload.error || `TikTok token request failed with HTTP ${response.status}`);
  }
  return payload;
}

async function fetchTikTokUser(accessToken: string) {
  const url = new URL('https://open.tiktokapis.com/v2/user/info/');
  url.searchParams.set('fields', 'open_id,union_id,avatar_url,display_name');
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10_000),
  });
  const payload = await response.json().catch(() => ({})) as TikTokUserResponse;
  if (!response.ok || payload.error?.code !== 'ok' || !payload.data?.user?.open_id) {
    throw new Error(payload.error?.message || `TikTok account request failed with HTTP ${response.status}`);
  }
  return payload.data.user;
}

async function handleTikTokCallback(req: ApiRequest, res: ApiResponse) {
  const clientKey = process.env.TIKTOK_CLIENT_KEY || '';
  const clientSecret = process.env.TIKTOK_CLIENT_SECRET || '';
  const stateSecret = process.env.OAUTH_STATE_SECRET || '';
  const encryptionKey = process.env.CONNECTOR_ENCRYPTION_KEY || '';
  if (!clientKey || !clientSecret || stateSecret.length < 32 || !encryptionKey) return redirectTikTok(res, 'not_configured');

  try {
    const providerError = stringQuery(req.query?.error);
    if (providerError) return redirectTikTok(res, providerError === 'access_denied' ? 'cancelled' : 'provider_error');
    const code = stringQuery(req.query?.code);
    const stateValue = stringQuery(req.query?.state);
    if (!code || !stateValue) return redirectTikTok(res, 'invalid_callback');
    const state = await verifyTikTokState(stateValue, stateSecret);
    if (parseCookie(req, 'orin_tiktok_oauth') !== state.nonce) return redirectTikTok(res, 'invalid_state');

    const redirectUri = process.env.TIKTOK_REDIRECT_URI || 'https://orin.idra-ai.com/api/integrations/tiktok/callback';
    const token = await fetchTikTokToken(code, redirectUri, clientKey, clientSecret);
    const grantedScopes = (token.scope || '').split(',').map((scope) => scope.trim()).filter(Boolean);
    if (!grantedScopes.includes('user.info.basic')) return redirectTikTok(res, 'scope_missing');
    const user = await fetchTikTokUser(token.access_token!);
    if (user.open_id !== token.open_id) throw new Error('TIKTOK_ACCOUNT_MISMATCH');

    const openIdHash = await stableId('tiktok-account', token.open_id!);
    const unionIdHash = user.union_id ? await stableId('tiktok-union', user.union_id) : '';
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + Math.max(0, token.expires_in || 0) * 1000).toISOString();
    const refreshExpiresAt = new Date(Date.now() + Math.max(0, token.refresh_expires_in || 0) * 1000).toISOString();
    const encrypted = await encryptCredential({
      provider: 'tiktok',
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      openId: token.open_id,
      unionId: user.union_id || null,
      avatarUrl: user.avatar_url || null,
      grantedScopes,
      expiresAt,
      refreshExpiresAt,
    }, encryptionKey);
    const { accessToken: googleToken, projectId } = await googleAccessToken();
    const previousConnection = await getFirestoreDocument(projectId, googleToken, `workspaces/${state.workspaceId}/connections/tiktok`);
    const previousOpenIdHash = previousConnection?.fields?.openIdHash?.stringValue || '';
    const staleRoute = previousOpenIdHash && previousOpenIdHash !== openIdHash && /^[A-Za-z0-9_-]{20,64}$/.test(previousOpenIdHash)
      ? [`connectorRoutes/tiktok_user_${previousOpenIdHash}`]
      : [];
    const webhookConfigured = process.env.TIKTOK_WEBHOOKS_CONFIGURED === 'true';

    await commitFirestoreDocuments(projectId, googleToken, [
      {
        path: `workspaces/${state.workspaceId}/connectorVault/tiktok`,
        fields: {
          provider: stringValue('tiktok'),
          ownerId: stringValue(state.uid),
          ciphertext: stringValue(encrypted.ciphertext),
          iv: stringValue(encrypted.iv),
          encryptionVersion: integerValue(1),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now),
        },
      },
      {
        path: `workspaces/${state.workspaceId}/connections/tiktok`,
        fields: {
          provider: stringValue('tiktok'),
          displayName: stringValue(user.display_name?.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120) || 'TikTok account'),
          status: stringValue('access_review'),
          authorizationStatus: stringValue('authorized'),
          credentialState: stringValue('stored_server_side'),
          health: stringValue('identity_verified'),
          identityAccess: stringValue('connected'),
          messagingAccess: stringValue('partner_approval_required'),
          shopAccess: stringValue('separate_partner_product_required'),
          webhookConfigured: booleanValue(webhookConfigured),
          desiredChannels: stringArrayValue(['TikTok account identity']),
          grantedScopes: stringArrayValue(grantedScopes),
          openIdHash: stringValue(openIdHash),
          unionIdHash: stringValue(unionIdHash),
          expiresAt: timestampValue(expiresAt),
          refreshExpiresAt: timestampValue(refreshExpiresAt),
          authorizedBy: stringValue(state.uid),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now),
        },
      },
      {
        path: `connectorRoutes/tiktok_user_${openIdHash}`,
        fields: {
          provider: stringValue('tiktok'),
          accountType: stringValue('user'),
          providerAccountId: stringValue(token.open_id!),
          workspaceId: stringValue(state.workspaceId),
          ownerId: stringValue(state.uid),
          active: booleanValue(true),
          updatedAt: timestampValue(now),
        },
      },
    ], staleRoute);
    return redirectTikTok(res, 'authorized');
  } catch (cause) {
    console.error('TikTok authorization callback failed', cause);
    return redirectTikTok(res, 'error');
  }
}

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (stringQuery(req.query?.provider) === 'whatsapp') return whatsappCallback(req, res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).end('Method not allowed');
  }

  if (stringQuery(req.query?.provider) === 'tiktok') return handleTikTokCallback(req, res);

  const appId = process.env.META_APP_ID || '';
  const appSecret = process.env.META_APP_SECRET || '';
  const stateSecret = process.env.OAUTH_STATE_SECRET || '';
  const encryptionKey = process.env.CONNECTOR_ENCRYPTION_KEY || '';
  if (!appId || !appSecret || stateSecret.length < 32 || !encryptionKey) return redirectMeta(res, 'not_configured');
  if (process.env.META_PRODUCTION_APPROVED !== 'true' && !(process.env.META_TEST_MODE === 'true' && process.env.META_TEST_PAGE_ID)) return redirectMeta(res, 'not_configured');

  try {
    const providerError = stringQuery(req.query?.error);
    if (providerError) return redirectMeta(res, providerError === 'access_denied' ? 'cancelled' : 'provider_error');

    const code = stringQuery(req.query?.code);
    const stateValue = stringQuery(req.query?.state);
    if (!code || !stateValue) return redirectMeta(res, 'invalid_callback');
    const state = await verifyMetaState(stateValue, stateSecret);
    if (parseCookie(req, 'orin_meta_oauth') !== state.nonce) return redirectMeta(res, 'invalid_state');

    const graphVersion = process.env.META_GRAPH_VERSION || 'v24.0';
    const redirectUri = process.env.META_REDIRECT_URI || 'https://orin.idra-ai.com/api/integrations/meta/callback';
    const shortTokenUrl = new URL(`https://graph.facebook.com/${graphVersion}/oauth/access_token`);
    shortTokenUrl.search = new URLSearchParams({ client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code }).toString();
    const shortToken = await fetchJson<MetaTokenResponse>(shortTokenUrl);
    if (!shortToken.access_token) throw new Error('META_TOKEN_MISSING');

    let userToken = shortToken.access_token;
    let expiresIn = shortToken.expires_in || 0;
    try {
      const longTokenUrl = new URL(`https://graph.facebook.com/${graphVersion}/oauth/access_token`);
      longTokenUrl.search = new URLSearchParams({
        grant_type: 'fb_exchange_token',
        client_id: appId,
        client_secret: appSecret,
        fb_exchange_token: shortToken.access_token,
      }).toString();
      const longToken = await fetchJson<MetaTokenResponse>(longTokenUrl);
      if (longToken.access_token) {
        userToken = longToken.access_token;
        expiresIn = longToken.expires_in || expiresIn;
      }
    } catch (cause) {
      console.warn('Meta long-lived token exchange was unavailable; retaining the short-lived token', cause);
    }

    const debugUrl = new URL(`https://graph.facebook.com/${graphVersion}/debug_token`);
    debugUrl.search = new URLSearchParams({ input_token: userToken, access_token: `${appId}|${appSecret}` }).toString();
    const debugToken = await fetchJson<MetaDebugTokenResponse>(debugUrl);
    const grantedScopes = debugToken.data?.is_valid && debugToken.data.app_id === appId ? debugToken.data.scopes || [] : [];

    const discoveredPages = await collectMetaPages(async (after) => {
      const pagesUrl = new URL(`https://graph.facebook.com/${graphVersion}/me/accounts`);
      pagesUrl.search = new URLSearchParams({
        fields: 'id,name,access_token,tasks,picture{url},instagram_business_account{id,username,name,profile_picture_url}',
        limit: '100',
        ...(after ? { after } : {}),
      }).toString();
      return fetchJson<MetaPageResponse>(pagesUrl, { headers: { Authorization: `Bearer ${userToken}` } });
    });
    const pages = discoveredPages.filter((page) => page.id && page.name && page.access_token);
    if (!pages.length) return redirectMeta(res, 'no_pages');

    const subscriptionResults = await Promise.all(pages.flatMap((page) => {
      const pageSubscription = subscribeAccount(graphVersion, page.id!, 'page', page.access_token!);
      const instagramId = page.instagram_business_account?.id;
      return instagramId
        ? [pageSubscription, subscribeAccount(graphVersion, instagramId, 'instagram', page.access_token!)]
        : [pageSubscription];
    }));
    const incomingSubscribedPageIds = subscriptionResults.filter((result) => result.accountType === 'page' && result.subscribed).map((result) => result.accountId);
    const incomingFailedPageIds = subscriptionResults.filter((result) => result.accountType === 'page' && !result.subscribed).map((result) => result.accountId);
    const incomingSubscribedInstagramIds = subscriptionResults.filter((result) => result.accountType === 'instagram' && result.subscribed).map((result) => result.accountId);
    const incomingFailedInstagramIds = subscriptionResults.filter((result) => result.accountType === 'instagram' && !result.subscribed).map((result) => result.accountId);
    const webhookConfigured = Boolean(process.env.META_WEBHOOK_VERIFY_TOKEN);
    const incomingPages: StoredMetaPage[] = pages.map((page) => ({
      id: page.id!,
      name: page.name!,
      accessToken: page.access_token!,
      tasks: Array.isArray(page.tasks) ? page.tasks : [],
      ...(page.picture?.data?.url && /^https:\/\//.test(page.picture.data.url) ? { avatarUrl: page.picture.data.url.slice(0, 1_000) } : {}),
      instagramBusinessAccount: page.instagram_business_account?.id
        ? {
          id: page.instagram_business_account.id,
          ...(page.instagram_business_account.username ? { username: page.instagram_business_account.username } : {}),
          ...(page.instagram_business_account.name ? { name: page.instagram_business_account.name } : {}),
          ...(page.instagram_business_account.profile_picture_url && /^https:\/\//.test(page.instagram_business_account.profile_picture_url) ? { avatarUrl: page.instagram_business_account.profile_picture_url.slice(0, 1_000) } : {}),
        }
        : null,
    }));

    const { accessToken: googleToken, projectId } = await googleAccessToken();
    const [workspaceDocument, membershipDocument, existingVault, existingConnection] = await Promise.all([
      fetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/workspaces/${encodeURIComponent(state.workspaceId)}`, { headers: { Authorization: `Bearer ${googleToken}` }, signal: AbortSignal.timeout(8_000) }),
      fetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/workspaces/${encodeURIComponent(state.workspaceId)}/members/${encodeURIComponent(state.uid)}`, { headers: { Authorization: `Bearer ${googleToken}` }, signal: AbortSignal.timeout(8_000) }),
      getFirestoreDocument(projectId, googleToken, `workspaces/${state.workspaceId}/connectorVault/meta`),
      getFirestoreDocument(projectId, googleToken, `workspaces/${state.workspaceId}/connections/meta`),
    ]);
    if (!workspaceDocument.ok || !membershipDocument.ok) return redirectMeta(res, 'access_revoked');
    const membership = await membershipDocument.json() as FirestoreDocument;
    if (!['owner', 'admin', 'editor'].includes(membership.fields?.role?.stringValue || '')) return redirectMeta(res, 'access_revoked');
    const agentResponse = await fetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/workspaces/${encodeURIComponent(state.workspaceId)}/agents/${encodeURIComponent(state.agentId)}`, {
      headers: { Authorization: `Bearer ${googleToken}` },
      signal: AbortSignal.timeout(8_000),
    });
    if (!agentResponse.ok) return redirectMeta(res, 'agent_not_ready');
    const agentDocument = await agentResponse.json() as {
      fields?: {
        readiness?: { integerValue?: string };
        config?: { mapValue?: { fields?: { channels?: { arrayValue?: { values?: Array<{ stringValue?: string }> } } } } };
      };
    };
    const readiness = Number(agentDocument.fields?.readiness?.integerValue || 0);
    const autoReplyChannels = (agentDocument.fields?.config?.mapValue?.fields?.channels?.arrayValue?.values || [])
      .flatMap((value) => value.stringValue && ['Messenger', 'Instagram'].includes(value.stringValue) ? [value.stringValue] : []);
    if (readiness < 6 || !autoReplyChannels.length) return redirectMeta(res, 'agent_not_ready');

    let existingCredential: StoredMetaCredential | null = null;
    if (existingVault) {
      const ciphertext = existingVault.fields?.ciphertext?.stringValue || '';
      const iv = existingVault.fields?.iv?.stringValue || '';
      if (!ciphertext || !iv) throw new Error('META_VAULT_INVALID');
      existingCredential = await decryptJson<StoredMetaCredential>(ciphertext, iv, encryptionKey);
      if (existingCredential.provider !== 'meta' || !Array.isArray(existingCredential.pages)) throw new Error('META_VAULT_INVALID');
    }
    const mergedPages = mergeMetaPages(existingCredential?.pages || [], incomingPages);
    if (!mergedPages.length) throw new Error('META_PAGES_INVALID');

    const now = new Date().toISOString();
    const pageIds = mergedPages.map((page) => page.id);
    const existingPageAgentIds = fieldStringMap(existingConnection, 'pageAgentIds');
    const pageAgentIds = Object.fromEntries(pageIds.map((pageId) => [pageId, existingPageAgentIds[pageId] || state.agentId]));
    const pageNames = mergedPages.map((page) => page.name);
    const pageAvatars = mergedPages.map((page) => page.avatarUrl || '');
    const instagramAccountIds = mergedPages.map((page) => page.instagramBusinessAccount?.id).filter((value): value is string => Boolean(value));
    const instagramUsernames = mergedPages.map((page) => page.instagramBusinessAccount?.username).filter((value): value is string => Boolean(value));
    const instagramAccountLabels = mergedPages.flatMap((page) => page.instagramBusinessAccount
      ? [page.instagramBusinessAccount.name || (page.instagramBusinessAccount.username ? `@${page.instagramBusinessAccount.username.replace(/^@/, '')}` : `Linked to ${page.name}`)]
      : []);
    const instagramAvatars = mergedPages.flatMap((page) => page.instagramBusinessAccount ? [page.instagramBusinessAccount.avatarUrl || ''] : []);
    const refreshedPageIds = incomingPages.map((page) => page.id);
    const refreshedInstagramIds = incomingPages.map((page) => page.instagramBusinessAccount?.id).filter((value): value is string => Boolean(value));
    const pageSubscriptions = mergeMetaSubscriptionIds(
      fieldStringArray(existingConnection, 'subscribedPageIds'),
      fieldStringArray(existingConnection, 'failedPageIds'),
      refreshedPageIds,
      incomingSubscribedPageIds,
      incomingFailedPageIds,
    );
    const instagramSubscriptions = mergeMetaSubscriptionIds(
      fieldStringArray(existingConnection, 'subscribedInstagramAccountIds'),
      fieldStringArray(existingConnection, 'failedInstagramAccountIds'),
      refreshedInstagramIds,
      incomingSubscribedInstagramIds,
      incomingFailedInstagramIds,
    );
    const subscribedPageIds = pageSubscriptions.ready.filter((id) => pageIds.includes(id));
    const failedPageIds = pageSubscriptions.failed.filter((id) => pageIds.includes(id));
    const subscribedInstagramIds = instagramSubscriptions.ready.filter((id) => instagramAccountIds.includes(id));
    const failedInstagramIds = instagramSubscriptions.failed.filter((id) => instagramAccountIds.includes(id));
    const everyAccountSubscribed = pageIds.every((id) => subscribedPageIds.includes(id))
      && instagramAccountIds.every((id) => subscribedInstagramIds.includes(id));
    const subscriptionStatus = everyAccountSubscribed ? 'subscribed' : [...subscribedPageIds, ...subscribedInstagramIds].length ? 'partial' : 'failed';
    const mergedScopes = [...new Set([...fieldStringArray(existingConnection, 'grantedScopes'), ...grantedScopes])];
    const desiredChannels = ['Facebook Pages', 'Messenger', ...(instagramAccountIds.length ? ['Instagram'] : [])];
    const facebookPublishingReady = fieldBoolean(existingConnection, 'facebookPublishingReady') || grantedScopes.includes('pages_manage_posts');
    const instagramPublishingReady = instagramAccountIds.length > 0
      && (fieldBoolean(existingConnection, 'instagramPublishingReady') || grantedScopes.includes('instagram_content_publish'));
    const facebookAnalyticsReady = grantedScopes.includes('pages_read_engagement');
    const facebookInsightsReady = facebookAnalyticsReady && grantedScopes.includes('read_insights');
    const instagramAnalyticsReady = instagramAccountIds.length > 0
      && grantedScopes.includes('instagram_basic')
      && grantedScopes.includes('instagram_manage_insights');
    const encrypted = await encryptCredential({
      provider: 'meta',
      graphVersion,
      userAccessToken: userToken,
      expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : existingCredential?.expiresAt || null,
      pages: mergedPages,
    }, encryptionKey);

    const routeDocuments = mergedPages.flatMap((page) => {
      const pageRoute = {
        path: `connectorRoutes/meta_page_${page.id}`,
        fields: {
          provider: stringValue('meta'),
          accountType: stringValue('page'),
          providerAccountId: stringValue(page.id!),
          pageId: stringValue(page.id!),
          accountName: stringValue(page.name),
          accountAvatarUrl: stringValue(page.avatarUrl || ''),
          workspaceId: stringValue(state.workspaceId),
          ownerId: stringValue(state.uid),
          active: booleanValue(true),
          updatedAt: timestampValue(now),
        },
      };
      const instagramId = page.instagramBusinessAccount?.id;
      return instagramId ? [pageRoute, {
        path: `connectorRoutes/meta_instagram_${instagramId}`,
        fields: {
          provider: stringValue('meta'),
          accountType: stringValue('instagram'),
          providerAccountId: stringValue(instagramId),
          pageId: stringValue(page.id!),
          accountName: stringValue(page.instagramBusinessAccount?.name || page.instagramBusinessAccount?.username || page.name),
          accountAvatarUrl: stringValue(page.instagramBusinessAccount?.avatarUrl || ''),
          workspaceId: stringValue(state.workspaceId),
          ownerId: stringValue(state.uid),
          active: booleanValue(true),
          updatedAt: timestampValue(now),
        },
      }] : [pageRoute];
    });

    await commitFirestoreDocuments(projectId, googleToken, [
      {
        path: `workspaces/${state.workspaceId}/connectorVault/meta`,
        fields: {
          provider: stringValue('meta'),
          ownerId: stringValue(state.uid),
          ciphertext: stringValue(encrypted.ciphertext),
          iv: stringValue(encrypted.iv),
          encryptionVersion: integerValue(1),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now),
        },
      },
      {
        path: `workspaces/${state.workspaceId}/connections/meta`,
        fields: {
          provider: stringValue('meta'),
          displayName: stringValue(pageNames.length === 1 ? pageNames[0] : `${pageNames.length} Meta Pages`),
          status: stringValue(everyAccountSubscribed && webhookConfigured ? 'connected' : 'attention_required'),
          authorizationStatus: stringValue('authorized'),
          credentialState: stringValue('stored_server_side'),
          health: stringValue(!webhookConfigured ? 'webhook_not_configured' : everyAccountSubscribed ? 'awaiting_first_event' : 'subscription_partial'),
          subscriptionStatus: stringValue(subscriptionStatus),
          subscribedPageIds: stringArrayValue(subscribedPageIds),
          failedPageIds: stringArrayValue(failedPageIds),
          subscribedInstagramAccountIds: stringArrayValue(subscribedInstagramIds),
          failedInstagramAccountIds: stringArrayValue(failedInstagramIds),
          desiredChannels: stringArrayValue(desiredChannels),
          pageIds: stringArrayValue(pageIds),
          pageAgentIds: { mapValue: { fields: Object.fromEntries(Object.entries(pageAgentIds).map(([pageId, agentId]) => [pageId, stringValue(agentId)])) } },
          pageNames: stringArrayValue(pageNames),
          pageAvatars: stringArrayValue(pageAvatars),
          instagramAccountIds: stringArrayValue(instagramAccountIds),
          instagramUsernames: stringArrayValue(instagramUsernames),
          instagramAccountLabels: stringArrayValue(instagramAccountLabels),
          instagramAvatars: stringArrayValue(instagramAvatars),
          grantedScopes: stringArrayValue(mergedScopes),
          facebookPublishingReady: booleanValue(facebookPublishingReady),
          instagramPublishingReady: booleanValue(instagramPublishingReady),
          facebookAnalyticsReady: booleanValue(facebookAnalyticsReady),
          facebookInsightsReady: booleanValue(facebookInsightsReady),
          instagramAnalyticsReady: booleanValue(instagramAnalyticsReady),
          graphVersion: stringValue(graphVersion),
          agentId: stringValue(state.agentId),
          autoReplyEnabled: booleanValue(true),
          autoReplyChannels: stringArrayValue(autoReplyChannels),
          authorizedBy: stringValue(state.uid),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now),
        },
      },
      {
        path: `workspaces/${state.workspaceId}/agents/${state.agentId}`,
        fields: { status: stringValue('active') },
        updateMask: ['status'],
        updateTime: true,
        mustExist: true,
      },
      ...routeDocuments,
    ]);

    return redirectMeta(res, 'authorized');
  } catch (cause) {
    console.error('Meta authorization callback failed', cause);
    return redirectMeta(res, 'error');
  }
}
