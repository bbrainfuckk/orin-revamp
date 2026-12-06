// server/server-data.ts
var encoder = new TextEncoder();
var firebaseApiKey = process.env.FIREBASE_WEB_API_KEY || process.env.VITE_FIREBASE_API_KEY || "AIzaSyCQenus-MpVsnfsiGMIKVr66Ag7TikasEk";
var googleTokenCache = /* @__PURE__ */ new Map();
var pendingGoogleTokens = /* @__PURE__ */ new Map();
var transientStatuses = /* @__PURE__ */ new Set([429, 500, 502, 503, 504]);
async function fetchWithTransientRetry(input, init = {}, timeoutMs = 1e4, attempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (!transientStatuses.has(response.status) || attempt === attempts - 1) return response;
      await response.body?.cancel().catch(() => void 0);
    } catch (cause) {
      lastError = cause;
      if (attempt === attempts - 1) throw cause;
    }
    await new Promise((resolve) => setTimeout(resolve, 80 * 2 ** attempt + Math.floor(Math.random() * 40)));
  }
  throw lastError || new Error("UPSTREAM_UNAVAILABLE");
}
function bytesToBase64Url(value) {
  let binary = "";
  value.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function base64ToBytes(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
function headerValue(req, name) {
  const value = req.headers?.[name] || req.headers?.[name.toLowerCase()];
  return Array.isArray(value) ? value[0] || "" : value || "";
}
function constantTimeEqual(left, right) {
  const leftBytes = encoder.encode(left);
  const rightBytes = encoder.encode(right);
  if (leftBytes.length !== rightBytes.length) return false;
  let mismatch = 0;
  for (let index = 0; index < leftBytes.length; index += 1) mismatch |= leftBytes[index] ^ rightBytes[index];
  return mismatch === 0;
}
async function stableId(...parts) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(parts.join("")));
  return bytesToBase64Url(new Uint8Array(digest)).slice(0, 40);
}
async function verifyFirebaseAccount(req) {
  const authorization = headerValue(req, "authorization");
  if (!authorization.startsWith("Bearer ")) throw new Error("UNAUTHENTICATED");
  const token = authorization.slice("Bearer ".length).trim();
  if (!token) throw new Error("UNAUTHENTICATED");
  let response;
  try {
    response = await fetchWithTransientRetry(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseApiKey)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: token })
    }, 6e3);
  } catch {
    throw new Error("AUTH_SERVICE_UNAVAILABLE");
  }
  if (!response.ok) throw new Error("UNAUTHENTICATED");
  const account = (await response.json()).users?.[0];
  if (!account?.localId || account.disabled) throw new Error("UNAUTHENTICATED");
  return account;
}
async function verifyFirebaseUid(req) {
  return (await verifyFirebaseAccount(req)).localId;
}
async function googleAccessToken(scope = "https://www.googleapis.com/auth/datastore") {
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL || "";
  const rawPrivateKey = (process.env.FIREBASE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || "orin-ai-502503";
  if (!clientEmail || !rawPrivateKey || !projectId) throw new Error("SERVER_STORAGE_NOT_CONFIGURED");
  const cacheKey = `${projectId}${clientEmail}${scope}`;
  const cached = googleTokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 5 * 6e4) return { projectId, accessToken: cached.accessToken };
  const pending = pendingGoogleTokens.get(cacheKey);
  if (pending) {
    const token = await pending;
    return { projectId: token.projectId, accessToken: token.accessToken };
  }
  const request = (async () => {
    const privateKeyBody = rawPrivateKey.replace("-----BEGIN PRIVATE KEY-----", "").replace("-----END PRIVATE KEY-----", "").replace(/\s/g, "");
    const signingKey = await crypto.subtle.importKey("pkcs8", base64ToBytes(privateKeyBody), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    const now = Math.floor(Date.now() / 1e3);
    const header = { alg: "RS256", typ: "JWT" };
    if (process.env.FIREBASE_PRIVATE_KEY_ID) header.kid = process.env.FIREBASE_PRIVATE_KEY_ID;
    const claims = { iss: clientEmail, sub: clientEmail, aud: "https://oauth2.googleapis.com/token", scope, iat: now, exp: now + 3300 };
    const unsigned = `${bytesToBase64Url(encoder.encode(JSON.stringify(header)))}.${bytesToBase64Url(encoder.encode(JSON.stringify(claims)))}`;
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signingKey, encoder.encode(unsigned));
    const assertion = `${unsigned}.${bytesToBase64Url(new Uint8Array(signature))}`;
    const response = await fetchWithTransientRetry("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion })
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.access_token) throw new Error("SERVER_STORAGE_AUTH_FAILED");
    const token = { projectId, accessToken: payload.access_token, expiresAt: Date.now() + Math.max(300, Number(payload.expires_in) || 3300) * 1e3 };
    googleTokenCache.set(cacheKey, token);
    return token;
  })();
  pendingGoogleTokens.set(cacheKey, request);
  try {
    const token = await request;
    return { projectId: token.projectId, accessToken: token.accessToken };
  } finally {
    pendingGoogleTokens.delete(cacheKey);
  }
}
function encodedPath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}
function documentName(projectId, path) {
  return `projects/${projectId}/databases/(default)/documents/${path}`;
}
async function getDocument(projectId, accessToken, path) {
  const response = await fetchWithTransientRetry(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodedPath(path)}`, {
    headers: { Authorization: `Bearer ${accessToken}` }
  }, 8e3);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("SERVER_STORAGE_READ_FAILED");
  return response.json();
}
async function requireWorkspaceRole(projectId, accessToken, workspaceId, uid, allowedRoles = ["owner", "admin", "editor"]) {
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(workspaceId) || !/^[A-Za-z0-9_-]{8,200}$/.test(uid)) throw new Error("FORBIDDEN");
  const [workspace, membership] = await Promise.all([
    getDocument(projectId, accessToken, `workspaces/${workspaceId}`),
    getDocument(projectId, accessToken, `workspaces/${workspaceId}/members/${uid}`)
  ]);
  const role = fieldString(membership, "role");
  if (!workspace || !membership || !allowedRoles.includes(role)) throw new Error("FORBIDDEN");
  return { workspace, membership, role };
}
async function listDocuments(projectId, accessToken, path, pageSize = 100) {
  const response = await fetchWithTransientRetry(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodedPath(path)}?pageSize=${Math.min(300, Math.max(1, pageSize))}`, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (response.status === 404) return [];
  if (!response.ok) throw new Error("SERVER_STORAGE_READ_FAILED");
  const payload = await response.json();
  return payload.documents || [];
}
async function queryDocuments(projectId, accessToken, parentPath, structuredQuery) {
  const queryPath = parentPath ? `/documents/${encodedPath(parentPath)}:runQuery` : "/documents:runQuery";
  const response = await fetchWithTransientRetry(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)${queryPath}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery })
  });
  if (!response.ok) throw new Error("SERVER_STORAGE_READ_FAILED");
  const payload = await response.json();
  return payload.flatMap((result) => result.document ? [result.document] : []);
}
async function commitWrites(projectId, accessToken, writes, conflictIsFalse = false) {
  const response = await fetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:commit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ writes }),
    signal: AbortSignal.timeout(1e4)
  });
  if (conflictIsFalse && response.status === 409) return false;
  if (!response.ok) throw new Error("SERVER_STORAGE_WRITE_FAILED");
  return true;
}
async function encryptJson(payload, base64Key) {
  const keyBytes = base64ToBytes(base64Key.trim());
  if (keyBytes.byteLength !== 32) throw new Error("INVALID_ENCRYPTION_KEY");
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(JSON.stringify(payload)));
  return { ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)), iv: bytesToBase64Url(iv) };
}
async function decryptJson(ciphertext, iv, base64Key) {
  const keyBytes = base64ToBytes(base64Key.trim());
  if (keyBytes.byteLength !== 32) throw new Error("INVALID_ENCRYPTION_KEY");
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: base64ToBytes(iv) }, key, base64ToBytes(ciphertext));
  return JSON.parse(new TextDecoder().decode(plaintext));
}
var stringValue = (value) => ({ stringValue: value });
var integerValue = (value) => ({ integerValue: String(Math.trunc(value)) });
var doubleValue = (value) => ({ doubleValue: value });
var timestampValue = (value) => ({ timestampValue: value });
var booleanValue = (value) => ({ booleanValue: value });
var stringArrayValue = (values) => ({ arrayValue: { values: values.map(stringValue) } });
function firestoreValueToJson(value) {
  if (!value) return null;
  if (value.stringValue !== void 0) return value.stringValue;
  if (value.booleanValue !== void 0) return value.booleanValue;
  if (value.integerValue !== void 0) return Number(value.integerValue);
  if (value.doubleValue !== void 0) return value.doubleValue;
  if (value.timestampValue !== void 0) return value.timestampValue;
  if (value.arrayValue) return (value.arrayValue.values || []).map(firestoreValueToJson);
  if (value.mapValue) return Object.fromEntries(Object.entries(value.mapValue.fields || {}).map(([key, item]) => [key, firestoreValueToJson(item)]));
  return null;
}
function firestoreDocumentToJson(document) {
  if (!document) return null;
  return {
    ...Object.fromEntries(Object.entries(document.fields || {}).map(([key, value]) => [key, firestoreValueToJson(value)])),
    id: document.name?.split("/").pop() || "",
    _createdAt: document.createTime || "",
    _updatedAt: document.updateTime || ""
  };
}
function jsonToFirestoreValue(value, depth = 0) {
  if (depth > 12) throw new Error("INVALID_REQUEST");
  if (typeof value === "string") return stringValue(value);
  if (typeof value === "boolean") return booleanValue(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("INVALID_REQUEST");
    return Number.isInteger(value) ? integerValue(value) : doubleValue(value);
  }
  if (Array.isArray(value)) {
    if (value.length > 1e3) throw new Error("INVALID_REQUEST");
    return { arrayValue: { values: value.map((item) => jsonToFirestoreValue(item, depth + 1)) } };
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length > 1e3 || entries.some(([key]) => !key || key.length > 200 || key.includes("."))) throw new Error("INVALID_REQUEST");
    return { mapValue: { fields: Object.fromEntries(entries.map(([key, item]) => [key, jsonToFirestoreValue(item, depth + 1)])) } };
  }
  return stringValue("");
}
function fieldString(document, name) {
  return document?.fields?.[name]?.stringValue || "";
}
function fieldBoolean(document, name) {
  return document?.fields?.[name]?.booleanValue === true;
}
function fieldInteger(document, name) {
  const value = Number(document?.fields?.[name]?.integerValue || 0);
  return Number.isFinite(value) ? Math.trunc(value) : 0;
}
function fieldTimestamp(document, name) {
  return document?.fields?.[name]?.timestampValue || "";
}

// server/shopify.ts
function normalizeShopDomain(value) {
  const trimmed = value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(trimmed) || trimmed.length > 120) throw new Error("INVALID_SHOP");
  return trimmed;
}

// server/shopify-callback.ts
var encoder2 = new TextEncoder();
var decoder = new TextDecoder();
function queryValue(value) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}
function parseCookie(req, name) {
  const raw = req.headers?.cookie;
  const cookieHeader = Array.isArray(raw) ? raw.join(";") : raw || "";
  const match = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : "";
}
function bytesToHex(value) {
  return [...value].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function hmacHex(message, secret) {
  const key = await crypto.subtle.importKey("raw", encoder2.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder2.encode(message))));
}
async function verifyShopifyQuery(query, secret) {
  const supplied = queryValue(query?.hmac).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(supplied)) return false;
  const pairs = Object.entries(query || {}).filter(([key]) => !["hmac", "signature"].includes(key)).map(([key, value]) => [key, queryValue(value)]).sort(([left], [right]) => left.localeCompare(right));
  const decodedMessage = pairs.map(([key, value]) => `${key}=${value}`).join("&");
  if (constantTimeEqual(await hmacHex(decodedMessage, secret), supplied)) return true;
  const encodedMessage = pairs.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
  return constantTimeEqual(await hmacHex(encodedMessage, secret), supplied);
}
async function verifyState(value, secret) {
  const [payload, signature, extra] = value.split(".");
  if (!payload || !signature || extra) throw new Error("INVALID_STATE");
  const key = await crypto.subtle.importKey("raw", encoder2.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("HMAC", key, base64ToBytes(signature), encoder2.encode(payload));
  if (!valid) throw new Error("INVALID_STATE");
  const parsed = JSON.parse(decoder.decode(base64ToBytes(payload)));
  if (parsed.provider !== "shopify" || !parsed.uid || !/^[A-Za-z0-9_-]{8,200}$/.test(parsed.workspaceId) || normalizeShopDomain(parsed.shop) !== parsed.shop || !parsed.nonce || !Number.isFinite(parsed.issuedAt) || !Number.isFinite(parsed.expiresAt) || parsed.issuedAt > Date.now() + 6e4 || parsed.expiresAt < Date.now() || parsed.expiresAt - parsed.issuedAt > 10 * 60 * 1e3) throw new Error("INVALID_STATE");
  return parsed;
}
function redirect(res, status) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Set-Cookie", "orin_shopify_oauth=; Max-Age=0; Path=/api/integrations/shopify; HttpOnly; Secure; SameSite=Lax");
  res.setHeader("Location", `https://orin.idra-ai.com/app/integrations?provider=shopify&status=${encodeURIComponent(status)}`);
  return res.status(302).end();
}
async function exchangeToken(shop, code, clientId, clientSecret) {
  const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
    signal: AbortSignal.timeout(1e4)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) throw new Error("SHOPIFY_TOKEN_EXCHANGE_FAILED");
  return payload;
}
async function shopIdentity(shop, accessToken, apiVersion) {
  const response = await fetch(`https://${shop}/admin/api/${apiVersion}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-Shopify-Access-Token": accessToken },
    body: JSON.stringify({ query: "query OrinShopIdentity { shop { id name myshopifyDomain primaryDomain { url } } }" }),
    signal: AbortSignal.timeout(1e4)
  });
  const payload = await response.json().catch(() => ({}));
  const identity = payload.data?.shop;
  if (!response.ok || payload.errors?.length || !identity?.id || !identity.name || normalizeShopDomain(identity.myshopifyDomain || "") !== shop) {
    throw new Error("SHOPIFY_IDENTITY_FAILED");
  }
  return identity;
}
async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).end("Method not allowed");
  }
  const clientId = process.env.SHOPIFY_CLIENT_ID || "";
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET || "";
  const stateSecret = process.env.OAUTH_STATE_SECRET || "";
  const encryptionKey = process.env.CONNECTOR_ENCRYPTION_KEY || "";
  if (!clientId || !clientSecret || stateSecret.length < 32 || !encryptionKey) return redirect(res, "not_configured");
  try {
    if (!await verifyShopifyQuery(req.query, clientSecret)) return redirect(res, "invalid_signature");
    const code = queryValue(req.query?.code);
    const stateValue = queryValue(req.query?.state);
    const shop = normalizeShopDomain(queryValue(req.query?.shop));
    if (!code || !stateValue) return redirect(res, "invalid_callback");
    const state = await verifyState(stateValue, stateSecret);
    if (state.shop !== shop || parseCookie(req, "orin_shopify_oauth") !== state.nonce) return redirect(res, "invalid_state");
    const token = await exchangeToken(shop, code, clientId, clientSecret);
    const apiVersion = process.env.SHOPIFY_API_VERSION || "2026-07";
    const identity = await shopIdentity(shop, token.access_token, apiVersion);
    const encrypted = await encryptJson({
      provider: "shopify",
      shop,
      accessToken: token.access_token,
      scope: token.scope || "",
      apiVersion,
      refreshToken: token.refresh_token || null,
      expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1e3).toISOString() : null,
      refreshTokenExpiresAt: token.refresh_token_expires_in ? new Date(Date.now() + token.refresh_token_expires_in * 1e3).toISOString() : null
    }, encryptionKey);
    const { projectId, accessToken } = await googleAccessToken();
    await requireWorkspaceRole(projectId, accessToken, state.workspaceId, state.uid);
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const routeId = `shopify_${await stableId("shopify-route", shop)}`;
    await commitWrites(projectId, accessToken, [
      {
        update: { name: documentName(projectId, `workspaces/${state.workspaceId}/connectorVault/shopify`), fields: {
          provider: stringValue("shopify"),
          ownerId: stringValue(state.uid),
          ciphertext: stringValue(encrypted.ciphertext),
          iv: stringValue(encrypted.iv),
          encryptionVersion: integerValue(1),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now)
        } }
      },
      {
        update: { name: documentName(projectId, `workspaces/${state.workspaceId}/connections/shopify`), fields: {
          provider: stringValue("shopify"),
          displayName: stringValue(identity.name),
          shopDomain: stringValue(shop),
          shopId: stringValue(identity.id),
          primaryDomain: stringValue(identity.primaryDomain?.url || ""),
          routeId: stringValue(routeId),
          apiVersion: stringValue(apiVersion),
          status: stringValue("configuration_required"),
          authorizationStatus: stringValue("authorized"),
          credentialState: stringValue("stored_server_side"),
          health: stringValue("webhook_pending"),
          desiredChannels: stringArrayValue(["Orders", "Customers", "Store events"]),
          authorizedBy: stringValue(state.uid),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now)
        } }
      },
      {
        update: { name: documentName(projectId, `connectorRoutes/${routeId}`), fields: {
          provider: stringValue("shopify"),
          accountType: stringValue("shop"),
          providerAccountId: stringValue(shop),
          shopDomain: stringValue(shop),
          workspaceId: stringValue(state.workspaceId),
          ownerId: stringValue(state.uid),
          active: booleanValue(true),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now)
        } }
      }
    ]);
    return redirect(res, "authorized");
  } catch (cause) {
    console.error("Shopify authorization callback failed", cause);
    return redirect(res, "error");
  }
}

// server/shopify-connect.ts
function requestBody(req) {
  try {
    return typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
  } catch {
    throw new Error("INVALID_REQUEST");
  }
}
async function handler2(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "DELETE") {
    res.setHeader("Allow", "DELETE");
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }
  try {
    const body = requestBody(req);
    const uid = await verifyFirebaseUid(req);
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
    const { projectId, accessToken } = await googleAccessToken();
    await requireWorkspaceRole(projectId, accessToken, workspaceId, uid, ["owner", "admin"]);
    const connection = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/connections/shopify`);
    const routeId = fieldString(connection, "routeId");
    const writes = [
      { delete: documentName(projectId, `workspaces/${workspaceId}/connections/shopify`) },
      { delete: documentName(projectId, `workspaces/${workspaceId}/connectorVault/shopify`) }
    ];
    if (/^shopify_[A-Za-z0-9_-]{40}$/.test(routeId)) writes.push({ delete: documentName(projectId, `connectorRoutes/${routeId}`) });
    await commitWrites(projectId, accessToken, writes);
    return res.status(200).json({ ok: true, status: "disconnected" });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "";
    if (message === "UNAUTHENTICATED") {
      res.setHeader("WWW-Authenticate", "Bearer");
      return res.status(401).json({ ok: false, error: "A valid ORIN AI session is required" });
    }
    if (message === "AUTH_SERVICE_UNAVAILABLE") return res.status(503).json({ ok: false, error: "Session verification is temporarily unavailable" });
    if (message === "FORBIDDEN") return res.status(403).json({ ok: false, error: "Only a workspace owner or admin can disconnect Shopify" });
    if (message === "INVALID_REQUEST") return res.status(400).json({ ok: false, error: "Invalid request" });
    console.error("Shopify disconnect failed", cause);
    return res.status(502).json({ ok: false, error: "The Shopify connection could not be removed." });
  }
}

// server/shopify-start.ts
var encoder3 = new TextEncoder();
function queryValue2(value) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}
async function signState(payload, secret) {
  const key = await crypto.subtle.importKey("raw", encoder3.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder3.encode(payload))));
}
async function handler3(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }
  if (process.env.SHOPIFY_PRODUCTION_APPROVED !== "true") return res.status(503).json({ ok: false, error: "Shopify production distribution is not approved yet" });
  const clientId = process.env.SHOPIFY_CLIENT_ID || "";
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET || "";
  const stateSecret = process.env.OAUTH_STATE_SECRET || "";
  if (!clientId || !clientSecret || stateSecret.length < 32 || !process.env.CONNECTOR_ENCRYPTION_KEY || !process.env.FIREBASE_CLIENT_EMAIL || !process.env.FIREBASE_PRIVATE_KEY) {
    return res.status(503).json({ ok: false, error: "Shopify authorization is not configured for this deployment yet" });
  }
  try {
    const uid = await verifyFirebaseUid(req);
    const workspaceId = queryValue2(req.query?.workspaceId);
    const { projectId, accessToken } = await googleAccessToken();
    await requireWorkspaceRole(projectId, accessToken, workspaceId, uid);
    const shop = normalizeShopDomain(queryValue2(req.query?.shop));
    const nonce = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(24)));
    const payload = bytesToBase64Url(encoder3.encode(JSON.stringify({
      provider: "shopify",
      uid,
      workspaceId,
      shop,
      nonce,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 10 * 60 * 1e3
    })));
    const state = `${payload}.${await signState(payload, stateSecret)}`;
    const redirectUri = process.env.SHOPIFY_REDIRECT_URI || "https://orin.idra-ai.com/api/integrations/shopify/callback";
    const authorizationUrl = new URL(`https://${shop}/admin/oauth/authorize`);
    authorizationUrl.search = new URLSearchParams({
      client_id: clientId,
      scope: process.env.SHOPIFY_SCOPES || "read_orders,read_customers,read_products",
      redirect_uri: redirectUri,
      state
    }).toString();
    res.setHeader("Set-Cookie", `orin_shopify_oauth=${encodeURIComponent(nonce)}; Max-Age=600; Path=/api/integrations/shopify; HttpOnly; Secure; SameSite=Lax`);
    return res.status(200).json({ ok: true, authorizationUrl: authorizationUrl.toString() });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "";
    if (message === "UNAUTHENTICATED") {
      res.setHeader("WWW-Authenticate", "Bearer");
      return res.status(401).json({ ok: false, error: "A valid ORIN AI session is required" });
    }
    if (message === "AUTH_SERVICE_UNAVAILABLE") return res.status(503).json({ ok: false, error: "Session verification is temporarily unavailable" });
    if (message === "FORBIDDEN") return res.status(403).json({ ok: false, error: "You do not have permission to connect Shopify in this workspace" });
    if (message === "INVALID_SHOP") return res.status(400).json({ ok: false, error: "Enter the permanent store domain, such as your-store.myshopify.com." });
    console.error("Shopify authorization start failed", cause);
    return res.status(500).json({ ok: false, error: "Shopify authorization could not be started" });
  }
}

// server/lazada.ts
var encoder4 = new TextEncoder();
function bytesToHex2(value) {
  return [...value].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function hmacSha256(message, secret) {
  const key = await crypto.subtle.importKey("raw", encoder4.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const input = typeof message === "string" ? encoder4.encode(message) : message;
  const data = new Uint8Array(input.byteLength);
  data.set(input);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data.buffer));
}
async function signLazadaRequest(path, parameters, secret) {
  if (!path.startsWith("/") || !secret) throw new Error("INVALID_LAZADA_SIGNING_INPUT");
  const canonical = Object.entries(parameters).filter(([key]) => key !== "sign").map(([key, value]) => [key, String(value)]).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, value]) => `${key}${value}`).join("");
  return bytesToHex2(await hmacSha256(`${path}${canonical}`, secret)).toUpperCase();
}
function cleanText(value, maximum) {
  return typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, maximum) : "";
}
function positiveNumber(value) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}
function identifier(value) {
  const normalized = typeof value === "number" && Number.isFinite(value) ? String(value) : cleanText(value, 180);
  return /^[A-Za-z0-9._:-]{1,180}$/.test(normalized) ? normalized : "";
}
function normalizedCountry(value) {
  const country = cleanText(value, 8).toLowerCase();
  return ["sg", "my", "ph", "th", "id", "vn"].includes(country) ? country : "";
}
function parseLazadaToken(value) {
  if (!value || typeof value !== "object") return null;
  const candidate = value;
  const accessToken = cleanText(candidate.access_token, 4096);
  const refreshToken = cleanText(candidate.refresh_token, 4096);
  const expiresIn = positiveNumber(candidate.expires_in);
  const refreshExpiresIn = positiveNumber(candidate.refresh_expires_in);
  const accountPlatform = cleanText(candidate.account_platform, 100);
  const country = normalizedCountry(candidate.country);
  if (accessToken.length < 20 || refreshToken.length < 20 || !expiresIn || !refreshExpiresIn) return null;
  const seen = /* @__PURE__ */ new Set();
  const shops = (Array.isArray(candidate.country_user_info) ? candidate.country_user_info : []).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry;
    const sellerId = identifier(item.seller_id);
    const userId = identifier(item.user_id);
    const shopCountry = normalizedCountry(item.country);
    const shortCode = cleanText(item.short_code, 80);
    if (!sellerId || !userId || !shopCountry || seen.has(`${shopCountry}:${sellerId}`)) return [];
    seen.add(`${shopCountry}:${sellerId}`);
    return [{ country: shopCountry, sellerId, userId, shortCode }];
  });
  if (!shops.length) return null;
  return { accessToken, refreshToken, expiresIn, refreshExpiresIn, accountPlatform, country, shops };
}

// server/lazada-callback.ts
var encoder5 = new TextEncoder();
var decoder2 = new TextDecoder();
function queryValue3(value) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}
function parseCookie2(req, name) {
  const raw = req.headers?.cookie;
  const cookieHeader = Array.isArray(raw) ? raw.join(";") : raw || "";
  const match = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : "";
}
async function verifyState2(value, secret) {
  const [payload, signature, extra] = value.split(".");
  if (!payload || !signature || extra) throw new Error("INVALID_STATE");
  const key = await crypto.subtle.importKey("raw", encoder5.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("HMAC", key, base64ToBytes(signature), encoder5.encode(payload));
  if (!valid) throw new Error("INVALID_STATE");
  const parsed = JSON.parse(decoder2.decode(base64ToBytes(payload)));
  if (parsed.provider !== "lazada" || !parsed.uid || !/^[A-Za-z0-9_-]{8,200}$/.test(parsed.workspaceId) || !/^[A-Za-z0-9_-]{8,128}$/.test(parsed.agentId) || !parsed.nonce || !Number.isFinite(parsed.issuedAt) || !Number.isFinite(parsed.expiresAt) || parsed.issuedAt > Date.now() + 6e4 || parsed.expiresAt < Date.now() || parsed.expiresAt - parsed.issuedAt > 10 * 60 * 1e3) throw new Error("INVALID_STATE");
  return parsed;
}
function redirect2(res, status) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Set-Cookie", "orin_lazada_oauth=; Max-Age=0; Path=/api/integrations/lazada; HttpOnly; Secure; SameSite=Lax");
  res.setHeader("Location", `https://orin.idra-ai.com/app/integrations?provider=lazada&status=${encodeURIComponent(status)}`);
  return res.status(302).end();
}
function readyAgent(agent) {
  const readiness = Number(agent?.fields?.readiness?.integerValue || 0);
  const channels = agent?.fields?.config?.mapValue?.fields?.channels?.arrayValue?.values || [];
  return readiness >= 6 && channels.some((channel) => channel.stringValue === "Lazada");
}
function fieldStringArray(document, name) {
  return (document?.fields?.[name]?.arrayValue?.values || []).flatMap((value) => value.stringValue ? [value.stringValue] : []);
}
async function exchangeToken2(code, appKey, appSecret) {
  const path = "/auth/token/create";
  const parameters = {
    app_key: appKey,
    code,
    sign_method: "sha256",
    timestamp: String(Date.now())
  };
  parameters.sign = await signLazadaRequest(path, parameters, appSecret);
  const response = await fetch(`https://auth.lazada.com/rest${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(parameters),
    signal: AbortSignal.timeout(1e4)
  });
  const payload = await response.json().catch(() => ({}));
  const token = parseLazadaToken(payload) || parseLazadaToken(payload.data);
  if (!response.ok || !token) throw new Error("LAZADA_TOKEN_EXCHANGE_FAILED");
  return token;
}
async function handler4(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).end("Method not allowed");
  }
  const appKey = process.env.LAZADA_APP_KEY || "";
  const appSecret = process.env.LAZADA_APP_SECRET || "";
  const stateSecret = process.env.OAUTH_STATE_SECRET || "";
  const encryptionKey = process.env.CONNECTOR_ENCRYPTION_KEY || "";
  if (!appKey || !appSecret || stateSecret.length < 32 || !encryptionKey) return redirect2(res, "not_configured");
  if (queryValue3(req.query?.error)) return redirect2(res, "cancelled");
  try {
    const code = queryValue3(req.query?.code);
    const stateValue = queryValue3(req.query?.state);
    if (!code || !stateValue || code.length > 4096) return redirect2(res, "invalid_callback");
    const state = await verifyState2(stateValue, stateSecret);
    if (parseCookie2(req, "orin_lazada_oauth") !== state.nonce) return redirect2(res, "invalid_state");
    const token = await exchangeToken2(code, appKey, appSecret);
    const { projectId, accessToken } = await googleAccessToken();
    await requireWorkspaceRole(projectId, accessToken, state.workspaceId, state.uid);
    const agent = await getDocument(projectId, accessToken, `workspaces/${state.workspaceId}/agents/${state.agentId}`);
    if (!readyAgent(agent)) return redirect2(res, "agent_not_ready");
    const existing = await getDocument(projectId, accessToken, `workspaces/${state.workspaceId}/connections/lazada`);
    const newRoutes = await Promise.all(token.shops.map(async (shop) => ({
      ...shop,
      sellerHash: await stableId("lazada-seller", shop.sellerId),
      routeId: `lazada_seller_${await stableId("lazada-seller", shop.sellerId)}`
    })));
    const routeIds = newRoutes.map((route) => route.routeId);
    const staleRouteIds = fieldStringArray(existing, "routeIds").filter((routeId) => /^lazada_seller_[A-Za-z0-9_-]{40}$/.test(routeId) && !routeIds.includes(routeId));
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const expiresAt = new Date(Date.now() + token.expiresIn * 1e3).toISOString();
    const refreshExpiresAt = new Date(Date.now() + token.refreshExpiresIn * 1e3).toISOString();
    const encrypted = await encryptJson({
      provider: "lazada",
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAt,
      refreshExpiresAt,
      accountPlatform: token.accountPlatform,
      country: token.country,
      shops: token.shops
    }, encryptionKey);
    const webhookConfigured = process.env.LAZADA_WEBHOOKS_CONFIGURED === "true";
    const countries = [...new Set(token.shops.map((shop) => shop.country.toUpperCase()))];
    const displayName = token.shops.length === 1 ? `Lazada shop \xB7 ${countries[0]}` : `${token.shops.length} Lazada shops`;
    const writes = [
      {
        update: { name: documentName(projectId, `workspaces/${state.workspaceId}/connectorVault/lazada`), fields: {
          provider: stringValue("lazada"),
          ownerId: stringValue(state.uid),
          ciphertext: stringValue(encrypted.ciphertext),
          iv: stringValue(encrypted.iv),
          encryptionVersion: integerValue(1),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now)
        } }
      },
      {
        update: { name: documentName(projectId, `workspaces/${state.workspaceId}/connections/lazada`), fields: {
          provider: stringValue("lazada"),
          displayName: stringValue(displayName),
          status: stringValue(webhookConfigured ? "connected" : "configuration_required"),
          authorizationStatus: stringValue("authorized"),
          credentialState: stringValue("stored_server_side"),
          health: stringValue(webhookConfigured ? "awaiting_first_event" : "webhook_not_configured"),
          desiredChannels: stringArrayValue(["Customer messages"]),
          countries: stringArrayValue(countries),
          sellerIdHashes: stringArrayValue(newRoutes.map((route) => route.sellerHash)),
          routeIds: stringArrayValue(routeIds),
          shopCount: integerValue(token.shops.length),
          agentId: stringValue(state.agentId),
          autoReplyEnabled: booleanValue(true),
          autoReplyChannels: stringArrayValue(["Lazada"]),
          authorizedBy: stringValue(state.uid),
          tokenExpiresAt: timestampValue(expiresAt),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now)
        } }
      },
      {
        update: { name: documentName(projectId, `workspaces/${state.workspaceId}/agents/${state.agentId}`), fields: { status: stringValue("active") } },
        updateMask: { fieldPaths: ["status"] },
        updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }],
        currentDocument: { exists: true }
      },
      ...newRoutes.map((route) => ({
        update: { name: documentName(projectId, `connectorRoutes/${route.routeId}`), fields: {
          provider: stringValue("lazada"),
          accountType: stringValue("seller"),
          providerAccountId: stringValue(route.sellerId),
          providerUserId: stringValue(route.userId),
          country: stringValue(route.country),
          workspaceId: stringValue(state.workspaceId),
          ownerId: stringValue(state.uid),
          active: booleanValue(true),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now)
        } }
      })),
      ...staleRouteIds.map((routeId) => ({ delete: documentName(projectId, `connectorRoutes/${routeId}`) }))
    ];
    await commitWrites(projectId, accessToken, writes);
    return redirect2(res, "authorized");
  } catch (cause) {
    console.error("Lazada authorization callback failed", cause);
    return redirect2(res, "error");
  }
}

// server/lazada-connect.ts
function requestBody2(req) {
  try {
    return typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
  } catch {
    throw new Error("INVALID_REQUEST");
  }
}
function fieldStringArray2(document, name) {
  return (document?.fields?.[name]?.arrayValue?.values || []).flatMap((value) => value.stringValue ? [value.stringValue] : []);
}
async function conversationRouteNames(projectId, accessToken, workspaceId) {
  const response = await fetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:runQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: "conversationRoutes" }],
      where: { compositeFilter: { op: "AND", filters: [
        { fieldFilter: { field: { fieldPath: "workspaceId" }, op: "EQUAL", value: { stringValue: workspaceId } } },
        { fieldFilter: { field: { fieldPath: "provider" }, op: "EQUAL", value: { stringValue: "lazada" } } }
      ] } },
      limit: 250
    } }),
    signal: AbortSignal.timeout(1e4)
  });
  if (!response.ok) return [];
  const rows = await response.json();
  return rows.flatMap((row) => row.document?.name ? [row.document.name] : []);
}
async function handler5(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "DELETE") {
    res.setHeader("Allow", "DELETE");
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }
  try {
    const body = requestBody2(req);
    const uid = await verifyFirebaseUid(req);
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
    const { projectId, accessToken } = await googleAccessToken();
    await requireWorkspaceRole(projectId, accessToken, workspaceId, uid, ["owner", "admin"]);
    const connection = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/connections/lazada`);
    const routeIds = fieldStringArray2(connection, "routeIds").filter((routeId) => /^lazada_seller_[A-Za-z0-9_-]{40}$/.test(routeId));
    const privateConversationRoutes = await conversationRouteNames(projectId, accessToken, workspaceId);
    await commitWrites(projectId, accessToken, [
      { delete: documentName(projectId, `workspaces/${workspaceId}/connections/lazada`) },
      { delete: documentName(projectId, `workspaces/${workspaceId}/connectorVault/lazada`) },
      ...routeIds.map((routeId) => ({ delete: documentName(projectId, `connectorRoutes/${routeId}`) })),
      ...privateConversationRoutes.map((name) => ({ delete: name }))
    ]);
    return res.status(200).json({ ok: true, status: "disconnected" });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "";
    if (message === "UNAUTHENTICATED") {
      res.setHeader("WWW-Authenticate", "Bearer");
      return res.status(401).json({ ok: false, error: "A valid ORIN AI session is required" });
    }
    if (message === "AUTH_SERVICE_UNAVAILABLE") return res.status(503).json({ ok: false, error: "Session verification is temporarily unavailable" });
    if (message === "FORBIDDEN") return res.status(403).json({ ok: false, error: "Only a workspace owner or admin can disconnect Lazada" });
    if (message === "INVALID_REQUEST") return res.status(400).json({ ok: false, error: "Invalid request" });
    console.error("Lazada disconnect failed", cause);
    return res.status(502).json({ ok: false, error: "The Lazada connection could not be removed." });
  }
}

// server/lazada-start.ts
var encoder6 = new TextEncoder();
function queryValue4(value) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}
async function signState2(payload, secret) {
  const key = await crypto.subtle.importKey("raw", encoder6.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder6.encode(payload))));
}
function lazadaReadyAgent(agent) {
  const readiness = Number(agent?.fields?.readiness?.integerValue || 0);
  const channels = agent?.fields?.config?.mapValue?.fields?.channels?.arrayValue?.values || [];
  return readiness >= 6 && channels.some((channel) => channel.stringValue === "Lazada");
}
async function handler6(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }
  if (process.env.LAZADA_PRODUCTION_APPROVED !== "true") return res.status(503).json({ ok: false, error: "Lazada production access is awaiting partner approval" });
  const appKey = process.env.LAZADA_APP_KEY || "";
  const appSecret = process.env.LAZADA_APP_SECRET || "";
  const stateSecret = process.env.OAUTH_STATE_SECRET || "";
  if (!appKey || !appSecret || stateSecret.length < 32 || !process.env.CONNECTOR_ENCRYPTION_KEY || !process.env.FIREBASE_CLIENT_EMAIL || !process.env.FIREBASE_PRIVATE_KEY) return res.status(503).json({ ok: false, error: "Lazada authorization is not configured for this deployment yet" });
  try {
    const uid = await verifyFirebaseUid(req);
    const workspaceId = queryValue4(req.query?.workspaceId);
    const agentId = queryValue4(req.query?.agentId);
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(agentId)) return res.status(400).json({ ok: false, error: "Choose a Lazada-ready ORIN AI first" });
    const { projectId, accessToken } = await googleAccessToken();
    await requireWorkspaceRole(projectId, accessToken, workspaceId, uid);
    const agent = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/agents/${agentId}`);
    if (!lazadaReadyAgent(agent)) return res.status(409).json({ ok: false, error: "Complete all six AI decisions and include Lazada before connecting the seller account" });
    const nonce = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(24)));
    const issuedAt = Date.now();
    const payload = bytesToBase64Url(encoder6.encode(JSON.stringify({
      provider: "lazada",
      uid,
      workspaceId,
      agentId,
      nonce,
      issuedAt,
      expiresAt: issuedAt + 10 * 60 * 1e3
    })));
    const state = `${payload}.${await signState2(payload, stateSecret)}`;
    const redirectUri = process.env.LAZADA_REDIRECT_URI || "https://orin.idra-ai.com/api/integrations/lazada/callback";
    const authorizationUrl = new URL("https://auth.lazada.com/oauth/authorize");
    authorizationUrl.search = new URLSearchParams({
      response_type: "code",
      force_auth: "true",
      redirect_uri: redirectUri,
      client_id: appKey,
      state
    }).toString();
    res.setHeader("Set-Cookie", `orin_lazada_oauth=${encodeURIComponent(nonce)}; Max-Age=600; Path=/api/integrations/lazada; HttpOnly; Secure; SameSite=Lax`);
    return res.status(200).json({ ok: true, authorizationUrl: authorizationUrl.toString() });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "";
    if (message === "UNAUTHENTICATED") {
      res.setHeader("WWW-Authenticate", "Bearer");
      return res.status(401).json({ ok: false, error: "A valid ORIN AI session is required" });
    }
    if (message === "AUTH_SERVICE_UNAVAILABLE") return res.status(503).json({ ok: false, error: "Session verification is temporarily unavailable" });
    if (message === "FORBIDDEN") return res.status(403).json({ ok: false, error: "You do not have permission to connect Lazada in this workspace" });
    console.error("Lazada authorization start failed", cause);
    return res.status(500).json({ ok: false, error: "Lazada authorization could not be started" });
  }
}

// server/shopee.ts
var encoder7 = new TextEncoder();
function bytesToHex3(value) {
  return [...value].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function hmacSha2562(message, secret) {
  const key = await crypto.subtle.importKey("raw", encoder7.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const input = typeof message === "string" ? encoder7.encode(message) : message;
  const data = new Uint8Array(input.byteLength);
  data.set(input);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data.buffer));
}
async function signShopeePublic(path, timestamp, partnerId, partnerKey) {
  if (!path.startsWith("/") || !/^\d{1,20}$/.test(partnerId) || !Number.isInteger(timestamp) || !partnerKey) throw new Error("INVALID_SHOPEE_SIGNING_INPUT");
  return bytesToHex3(await hmacSha2562(`${partnerId}${path}${timestamp}`, partnerKey));
}
async function signShopeeShop(path, timestamp, accessToken, shopId, partnerId, partnerKey) {
  if (!path.startsWith("/") || !/^\d{1,20}$/.test(shopId) || accessToken.length < 8) throw new Error("INVALID_SHOPEE_SIGNING_INPUT");
  return bytesToHex3(await hmacSha2562(`${partnerId}${path}${timestamp}${accessToken}${shopId}`, partnerKey));
}

// server/shopee-callback.ts
var encoder8 = new TextEncoder();
var decoder3 = new TextDecoder();
function queryValue5(value) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}
function cleanText2(value, maximum) {
  return typeof value === "string" ? value.trim().slice(0, maximum) : "";
}
function numericId(value) {
  const normalized = typeof value === "number" && Number.isFinite(value) ? String(Math.trunc(value)) : cleanText2(value, 40);
  return /^\d{1,20}$/.test(normalized) ? normalized : "";
}
function positiveInteger(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}
function parseCookie3(req, name) {
  const raw = req.headers?.cookie;
  const cookieHeader = Array.isArray(raw) ? raw.join(";") : raw || "";
  const match = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : "";
}
async function verifyState3(value, secret) {
  const [payload, signature, extra] = value.split(".");
  if (!payload || !signature || extra) throw new Error("INVALID_STATE");
  const key = await crypto.subtle.importKey("raw", encoder8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  if (!await crypto.subtle.verify("HMAC", key, base64ToBytes(signature), encoder8.encode(payload))) throw new Error("INVALID_STATE");
  const parsed = JSON.parse(decoder3.decode(base64ToBytes(payload)));
  if (parsed.provider !== "shopee" || !parsed.uid || !/^[A-Za-z0-9_-]{8,200}$/.test(parsed.workspaceId) || !/^[A-Za-z0-9_-]{8,128}$/.test(parsed.agentId) || !parsed.nonce || !Number.isFinite(parsed.issuedAt) || !Number.isFinite(parsed.expiresAt) || parsed.issuedAt > Date.now() + 6e4 || parsed.expiresAt < Date.now() || parsed.expiresAt - parsed.issuedAt > 10 * 60 * 1e3) throw new Error("INVALID_STATE");
  return parsed;
}
function redirect3(res, status) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Set-Cookie", "orin_shopee_oauth=; Max-Age=0; Path=/api/integrations/shopee; HttpOnly; Secure; SameSite=Lax");
  res.setHeader("Location", `https://orin.idra-ai.com/app/integrations?provider=shopee&status=${encodeURIComponent(status)}`);
  return res.status(302).end();
}
function readyAgent2(agent) {
  const readiness = Number(agent?.fields?.readiness?.integerValue || 0);
  const channels = agent?.fields?.config?.mapValue?.fields?.channels?.arrayValue?.values || [];
  return readiness >= 6 && channels.some((channel) => channel.stringValue === "Shopee");
}
function fieldStringArray3(document, name) {
  return (document?.fields?.[name]?.arrayValue?.values || []).flatMap((value) => value.stringValue ? [value.stringValue] : []);
}
function shopeeHost() {
  return process.env.SHOPEE_API_HOST || "https://partner.shopeemobile.com";
}
async function publicPost(path, body, partnerId, partnerKey) {
  const timestamp = Math.floor(Date.now() / 1e3);
  const sign = await signShopeePublic(path, timestamp, partnerId, partnerKey);
  const url = new URL(`${shopeeHost()}${path}`);
  url.search = new URLSearchParams({ partner_id: partnerId, timestamp: String(timestamp), sign }).toString();
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12e3)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || cleanText2(payload.error, 120)) throw new Error(`SHOPEE_API_${cleanText2(payload.error, 80) || response.status}`);
  return payload;
}
function tokenFields(payload) {
  const accessToken = cleanText2(payload.access_token, 4096);
  const refreshToken = cleanText2(payload.refresh_token, 4096);
  const expiresIn = positiveInteger(payload.expire_in);
  if (accessToken.length < 8 || refreshToken.length < 8 || !expiresIn) throw new Error("SHOPEE_TOKEN_EXCHANGE_FAILED");
  return { accessToken, refreshToken, expiresIn };
}
async function shopInfo(shopId, accessToken, partnerId, partnerKey) {
  const path = "/api/v2/shop/get_shop_info";
  const timestamp = Math.floor(Date.now() / 1e3);
  const sign = await signShopeeShop(path, timestamp, accessToken, shopId, partnerId, partnerKey);
  const url = new URL(`${shopeeHost()}${path}`);
  url.search = new URLSearchParams({ partner_id: partnerId, timestamp: String(timestamp), access_token: accessToken, shop_id: shopId, sign }).toString();
  const response = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(1e4) });
  const payload = await response.json().catch(() => ({}));
  const inner = payload.response && typeof payload.response === "object" ? payload.response : {};
  return {
    shopName: cleanText2(inner.shop_name, 160) || `Shopee shop ${shopId.slice(-4)}`,
    region: cleanText2(inner.region, 8).toUpperCase()
  };
}
async function exchangeTokens(code, shopId, mainAccountId, partnerId, partnerKey) {
  const first = await publicPost("/api/v2/auth/token/get", {
    code,
    partner_id: Number(partnerId),
    ...shopId ? { shop_id: Number(shopId) } : { main_account_id: Number(mainAccountId) }
  }, partnerId, partnerKey);
  const initial = tokenFields(first);
  const shopIds = shopId ? [shopId] : (Array.isArray(first.shop_id_list) ? first.shop_id_list : []).map(numericId).filter(Boolean);
  if (!shopIds.length) throw new Error("SHOPEE_NO_AUTHORIZED_SHOPS");
  const tokens = [];
  for (const authorizedShopId of [...new Set(shopIds)].slice(0, 100)) {
    const token = shopId ? initial : tokenFields(await publicPost("/api/v2/auth/access_token/get", {
      partner_id: Number(partnerId),
      shop_id: Number(authorizedShopId),
      refresh_token: initial.refreshToken
    }, partnerId, partnerKey));
    const info = await shopInfo(authorizedShopId, token.accessToken, partnerId, partnerKey).catch(() => ({ shopName: `Shopee shop ${authorizedShopId.slice(-4)}`, region: "" }));
    tokens.push({
      shopId: authorizedShopId,
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAt: new Date(Date.now() + token.expiresIn * 1e3).toISOString(),
      ...info
    });
  }
  return tokens;
}
async function handler7(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).end("Method not allowed");
  }
  const partnerId = process.env.SHOPEE_PARTNER_ID || "";
  const partnerKey = process.env.SHOPEE_PARTNER_KEY || "";
  const stateSecret = process.env.OAUTH_STATE_SECRET || "";
  const encryptionKey = process.env.CONNECTOR_ENCRYPTION_KEY || "";
  if (!/^\d{1,20}$/.test(partnerId) || partnerKey.length < 16 || stateSecret.length < 32 || !encryptionKey) return redirect3(res, "not_configured");
  if (queryValue5(req.query?.error)) return redirect3(res, "cancelled");
  try {
    const code = queryValue5(req.query?.code);
    const stateValue = queryValue5(req.query?.state);
    const shopId = numericId(queryValue5(req.query?.shop_id));
    const mainAccountId = numericId(queryValue5(req.query?.main_account_id));
    if (!code || code.length > 4096 || !stateValue || !shopId && !mainAccountId || shopId && mainAccountId) return redirect3(res, "invalid_callback");
    const state = await verifyState3(stateValue, stateSecret);
    if (parseCookie3(req, "orin_shopee_oauth") !== state.nonce) return redirect3(res, "invalid_state");
    const shops = await exchangeTokens(code, shopId, mainAccountId, partnerId, partnerKey);
    const { projectId, accessToken } = await googleAccessToken();
    await requireWorkspaceRole(projectId, accessToken, state.workspaceId, state.uid);
    const agent = await getDocument(projectId, accessToken, `workspaces/${state.workspaceId}/agents/${state.agentId}`);
    if (!readyAgent2(agent)) return redirect3(res, "agent_not_ready");
    const existing = await getDocument(projectId, accessToken, `workspaces/${state.workspaceId}/connections/shopee`);
    const routes = await Promise.all(shops.map(async (shop) => ({
      ...shop,
      shopHash: await stableId("shopee-shop", shop.shopId),
      routeId: `shopee_shop_${await stableId("shopee-shop", shop.shopId)}`
    })));
    const routeIds = routes.map((route) => route.routeId);
    const staleRouteIds = fieldStringArray3(existing, "routeIds").filter((routeId) => /^shopee_shop_[A-Za-z0-9_-]{40}$/.test(routeId) && !routeIds.includes(routeId));
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const encrypted = await encryptJson({ provider: "shopee", partnerId, shops }, encryptionKey);
    const webhookConfigured = process.env.SHOPEE_WEBHOOKS_CONFIGURED === "true";
    const regions = [...new Set(shops.map((shop) => shop.region).filter(Boolean))];
    const displayName = shops.length === 1 ? shops[0].shopName : `${shops.length} Shopee shops`;
    const earliestExpiry = shops.map((shop) => shop.expiresAt).sort()[0];
    const writes = [
      {
        update: { name: documentName(projectId, `workspaces/${state.workspaceId}/connectorVault/shopee`), fields: {
          provider: stringValue("shopee"),
          ownerId: stringValue(state.uid),
          ciphertext: stringValue(encrypted.ciphertext),
          iv: stringValue(encrypted.iv),
          encryptionVersion: integerValue(1),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now)
        } }
      },
      {
        update: { name: documentName(projectId, `workspaces/${state.workspaceId}/connections/shopee`), fields: {
          provider: stringValue("shopee"),
          displayName: stringValue(displayName),
          status: stringValue(webhookConfigured ? "connected" : "configuration_required"),
          authorizationStatus: stringValue("authorized"),
          credentialState: stringValue("stored_server_side"),
          health: stringValue(webhookConfigured ? "awaiting_first_event" : "webhook_not_configured"),
          desiredChannels: stringArrayValue(["Customer messages"]),
          regions: stringArrayValue(regions),
          shopIdHashes: stringArrayValue(routes.map((route) => route.shopHash)),
          routeIds: stringArrayValue(routeIds),
          shopCount: integerValue(shops.length),
          agentId: stringValue(state.agentId),
          autoReplyEnabled: booleanValue(true),
          autoReplyChannels: stringArrayValue(["Shopee"]),
          authorizedBy: stringValue(state.uid),
          tokenExpiresAt: timestampValue(earliestExpiry),
          partnerAccessStatus: stringValue("approved"),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now)
        } }
      },
      {
        update: { name: documentName(projectId, `workspaces/${state.workspaceId}/agents/${state.agentId}`), fields: { status: stringValue("active") } },
        updateMask: { fieldPaths: ["status"] },
        updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }],
        currentDocument: { exists: true }
      },
      ...routes.map((route) => ({
        update: { name: documentName(projectId, `connectorRoutes/${route.routeId}`), fields: {
          provider: stringValue("shopee"),
          accountType: stringValue("seller"),
          providerAccountId: stringValue(route.shopId),
          displayName: stringValue(route.shopName),
          country: stringValue(route.region),
          workspaceId: stringValue(state.workspaceId),
          ownerId: stringValue(state.uid),
          active: booleanValue(true),
          createdAt: timestampValue(now),
          updatedAt: timestampValue(now)
        } }
      })),
      ...staleRouteIds.map((routeId) => ({ delete: documentName(projectId, `connectorRoutes/${routeId}`) }))
    ];
    await commitWrites(projectId, accessToken, writes);
    return redirect3(res, "authorized");
  } catch (cause) {
    console.error("Shopee authorization callback failed", cause);
    return redirect3(res, "error");
  }
}

// server/shopee-connect.ts
function requestBody3(req) {
  try {
    return typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
  } catch {
    throw new Error("INVALID_REQUEST");
  }
}
function fieldStringArray4(document, name) {
  return (document?.fields?.[name]?.arrayValue?.values || []).flatMap((value) => value.stringValue ? [value.stringValue] : []);
}
async function conversationRouteNames2(projectId, accessToken, workspaceId) {
  const response = await fetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:runQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: "conversationRoutes" }],
      where: { compositeFilter: { op: "AND", filters: [
        { fieldFilter: { field: { fieldPath: "workspaceId" }, op: "EQUAL", value: { stringValue: workspaceId } } },
        { fieldFilter: { field: { fieldPath: "provider" }, op: "EQUAL", value: { stringValue: "shopee" } } }
      ] } },
      limit: 250
    } }),
    signal: AbortSignal.timeout(1e4)
  });
  if (!response.ok) return [];
  const rows = await response.json();
  return rows.flatMap((row) => row.document?.name ? [row.document.name] : []);
}
async function handler8(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "DELETE") {
    res.setHeader("Allow", "DELETE");
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }
  try {
    const body = requestBody3(req);
    const uid = await verifyFirebaseUid(req);
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
    const { projectId, accessToken } = await googleAccessToken();
    await requireWorkspaceRole(projectId, accessToken, workspaceId, uid, ["owner", "admin"]);
    const connection = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/connections/shopee`);
    const routeIds = fieldStringArray4(connection, "routeIds").filter((routeId) => /^shopee_shop_[A-Za-z0-9_-]{40}$/.test(routeId));
    const privateConversationRoutes = await conversationRouteNames2(projectId, accessToken, workspaceId);
    await commitWrites(projectId, accessToken, [
      { delete: documentName(projectId, `workspaces/${workspaceId}/connections/shopee`) },
      { delete: documentName(projectId, `workspaces/${workspaceId}/connectorVault/shopee`) },
      ...routeIds.map((routeId) => ({ delete: documentName(projectId, `connectorRoutes/${routeId}`) })),
      ...privateConversationRoutes.map((name) => ({ delete: name }))
    ]);
    return res.status(200).json({ ok: true, status: "disconnected" });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "";
    if (message === "UNAUTHENTICATED") {
      res.setHeader("WWW-Authenticate", "Bearer");
      return res.status(401).json({ ok: false, error: "A valid ORIN AI session is required" });
    }
    if (message === "AUTH_SERVICE_UNAVAILABLE") return res.status(503).json({ ok: false, error: "Session verification is temporarily unavailable" });
    if (message === "FORBIDDEN") return res.status(403).json({ ok: false, error: "Only a workspace owner or admin can disconnect Shopee" });
    if (message === "INVALID_REQUEST") return res.status(400).json({ ok: false, error: "Invalid request" });
    console.error("Shopee disconnect failed", cause);
    return res.status(502).json({ ok: false, error: "The Shopee connection could not be removed." });
  }
}

// server/shopee-start.ts
var encoder9 = new TextEncoder();
function queryValue6(value) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}
async function signState3(payload, secret) {
  const key = await crypto.subtle.importKey("raw", encoder9.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder9.encode(payload))));
}
function shopeeReadyAgent(agent) {
  const readiness = Number(agent?.fields?.readiness?.integerValue || 0);
  const channels = agent?.fields?.config?.mapValue?.fields?.channels?.arrayValue?.values || [];
  return readiness >= 6 && channels.some((channel) => channel.stringValue === "Shopee");
}
async function handler9(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }
  if (process.env.SHOPEE_PRODUCTION_APPROVED !== "true") return res.status(503).json({ ok: false, error: "Shopee production access is awaiting partner approval" });
  const partnerId = process.env.SHOPEE_PARTNER_ID || "";
  const partnerKey = process.env.SHOPEE_PARTNER_KEY || "";
  const stateSecret = process.env.OAUTH_STATE_SECRET || "";
  if (!/^\d{1,20}$/.test(partnerId) || partnerKey.length < 16 || stateSecret.length < 32 || !process.env.CONNECTOR_ENCRYPTION_KEY || !process.env.FIREBASE_CLIENT_EMAIL || !process.env.FIREBASE_PRIVATE_KEY) return res.status(503).json({ ok: false, error: "Shopee authorization is not configured for this deployment yet" });
  try {
    const uid = await verifyFirebaseUid(req);
    const workspaceId = queryValue6(req.query?.workspaceId);
    const agentId = queryValue6(req.query?.agentId);
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(agentId)) return res.status(400).json({ ok: false, error: "Choose a Shopee-ready ORIN AI first" });
    const { projectId, accessToken } = await googleAccessToken();
    await requireWorkspaceRole(projectId, accessToken, workspaceId, uid);
    const agent = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/agents/${agentId}`);
    if (!shopeeReadyAgent(agent)) return res.status(409).json({ ok: false, error: "Complete all six AI decisions and include Shopee before connecting the seller account" });
    const nonce = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(24)));
    const issuedAt = Date.now();
    const payload = bytesToBase64Url(encoder9.encode(JSON.stringify({
      provider: "shopee",
      uid,
      workspaceId,
      agentId,
      nonce,
      issuedAt,
      expiresAt: issuedAt + 10 * 60 * 1e3
    })));
    const state = `${payload}.${await signState3(payload, stateSecret)}`;
    const redirectUri = process.env.SHOPEE_REDIRECT_URI || "https://orin.idra-ai.com/api/integrations/shopee/callback";
    const authorizationUrl = new URL(process.env.SHOPEE_AUTH_URL || "https://open.shopee.com/auth");
    authorizationUrl.search = new URLSearchParams({
      partner_id: partnerId,
      auth_type: "seller",
      redirect_uri: redirectUri,
      response_type: "code",
      state
    }).toString();
    res.setHeader("Set-Cookie", `orin_shopee_oauth=${encodeURIComponent(nonce)}; Max-Age=600; Path=/api/integrations/shopee; HttpOnly; Secure; SameSite=Lax`);
    return res.status(200).json({ ok: true, authorizationUrl: authorizationUrl.toString() });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "";
    if (message === "UNAUTHENTICATED") {
      res.setHeader("WWW-Authenticate", "Bearer");
      return res.status(401).json({ ok: false, error: "A valid ORIN AI session is required" });
    }
    if (message === "AUTH_SERVICE_UNAVAILABLE") return res.status(503).json({ ok: false, error: "Session verification is temporarily unavailable" });
    if (message === "FORBIDDEN") return res.status(403).json({ ok: false, error: "You do not have permission to connect Shopee in this workspace" });
    console.error("Shopee authorization start failed", cause);
    return res.status(500).json({ ok: false, error: "Shopee authorization could not be started" });
  }
}

// server/analytics.ts
var ANALYTICS_EVENT_LIMIT = 5e3;
var ANALYTICS_DAY_OPTIONS = [7, 30, 90];
var dayMs = 864e5;
function normalizeAnalyticsDays(value) {
  const parsed = typeof value === "number" ? value : Number(value);
  return ANALYTICS_DAY_OPTIONS.includes(parsed) ? parsed : 30;
}
function normalizeTimezoneOffset(value) {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(-840, Math.min(840, Math.trunc(parsed)));
}
function buildAnalyticsRange(daysInput, timezoneOffsetInput, nowInput = /* @__PURE__ */ new Date()) {
  const days = normalizeAnalyticsDays(daysInput);
  const timezoneOffset = normalizeTimezoneOffset(timezoneOffsetInput);
  const now = Number.isFinite(nowInput.getTime()) ? nowInput : /* @__PURE__ */ new Date();
  const localNow = new Date(now.getTime() - timezoneOffset * 6e4);
  const localStart = Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()) - (days - 1) * dayMs;
  const currentStartMs = localStart + timezoneOffset * 6e4;
  const currentEndMs = now.getTime();
  const duration = Math.max(dayMs, currentEndMs - currentStartMs);
  const previousEndMs = currentStartMs;
  const previousStartMs = previousEndMs - duration;
  return {
    days,
    timezoneOffset,
    currentStart: new Date(currentStartMs).toISOString(),
    currentEnd: new Date(currentEndMs).toISOString(),
    previousStart: new Date(previousStartMs).toISOString(),
    previousEnd: new Date(previousEndMs).toISOString()
  };
}
function uniqueConversationIds(events, type) {
  return new Set(events.filter((event) => event.type === type).map((event) => event.conversationId || event.id));
}
function percentile(values, position) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil(position * sorted.length) - 1);
  return sorted[index];
}
function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
function roundMoney(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
function summarizeAnalyticsPeriod(events) {
  const conversations = uniqueConversationIds(events, "conversation.started");
  const responded = uniqueConversationIds(events, "conversation.responded");
  const explicitlyResolved = uniqueConversationIds(events, "conversation.resolved");
  const escalated = uniqueConversationIds(events, "conversation.escalated");
  const aiHandled = new Set([...responded, ...explicitlyResolved].filter((conversationId) => conversations.has(conversationId) && !escalated.has(conversationId)));
  const firstResponses = events.filter((event) => event.type === "conversation.responded" && event.firstResponseMs !== null && event.firstResponseMs >= 0).map((event) => event.firstResponseMs);
  const attributedEvents = events.filter((event) => event.type === "value.attributed" && Number.isFinite(event.value));
  const attributedValue = roundMoney(attributedEvents.reduce((total, event) => total + event.value, 0));
  const commerceEvents = events.filter((event) => event.type === "commerce.order_paid" && Number.isFinite(event.value));
  const verifiedCommerceValue = roundMoney(commerceEvents.reduce((total, event) => total + event.value, 0));
  const currencyValues = /* @__PURE__ */ new Map();
  attributedEvents.forEach((event) => {
    const currency = /^[A-Z]{3}$/.test(event.currency) ? event.currency : "PHP";
    currencyValues.set(currency, roundMoney((currencyValues.get(currency) || 0) + event.value));
  });
  const commerceCurrencyValues = /* @__PURE__ */ new Map();
  commerceEvents.forEach((event) => {
    if (!/^[A-Z]{3}$/.test(event.currency)) return;
    commerceCurrencyValues.set(event.currency, roundMoney((commerceCurrencyValues.get(event.currency) || 0) + event.value));
  });
  const channels = /* @__PURE__ */ new Map();
  const providers2 = /* @__PURE__ */ new Map();
  const eventTypes = /* @__PURE__ */ new Map();
  events.forEach((event) => {
    providers2.set(event.provider || "Unspecified", (providers2.get(event.provider || "Unspecified") || 0) + 1);
    eventTypes.set(event.type || "unknown", (eventTypes.get(event.type || "unknown") || 0) + 1);
  });
  events.filter((event) => event.type === "conversation.started").forEach((event) => {
    const channel = event.channel || "Unspecified";
    channels.set(channel, (channels.get(channel) || 0) + 1);
  });
  return {
    metrics: {
      conversations: conversations.size,
      aiHandled: aiHandled.size,
      escalated: escalated.size,
      leads: events.filter((event) => event.type === "lead.captured").length,
      attributedValue,
      verifiedCommerceValue,
      aiHandledRate: conversations.size ? Math.round(aiHandled.size / conversations.size * 100) : 0,
      escalationRate: conversations.size ? Math.round(escalated.size / conversations.size * 100) : 0,
      medianFirstResponseMs: median(firstResponses),
      p90FirstResponseMs: percentile(firstResponses, 0.9),
      automationFailures: events.filter((event) => event.type === "automation.failed").length,
      inboundMessages: events.filter((event) => event.type === "message.received").length,
      outboundMessages: events.filter((event) => ["message.sent", "message.followup_sent"].includes(event.type)).length,
      resolvedConversations: explicitlyResolved.size,
      resolutionRate: conversations.size ? Math.round(explicitlyResolved.size / conversations.size * 100) : 0,
      followUpsSent: events.filter((event) => event.type === "message.followup_sent").length,
      quotesRequested: events.filter((event) => event.type === "order.quote_requested").length,
      tasksCompleted: events.filter((event) => event.type === "task.completed").length,
      events: events.length
    },
    channels: [...channels.entries()].map(([name, count2]) => ({ name, count: count2 })).sort((left, right) => right.count - left.count || left.name.localeCompare(right.name)),
    providers: [...providers2.entries()].map(([name, count2]) => ({ name, count: count2 })).sort((left, right) => right.count - left.count || left.name.localeCompare(right.name)),
    eventTypes: [...eventTypes.entries()].map(([name, count2]) => ({ name, count: count2 })).sort((left, right) => right.count - left.count || left.name.localeCompare(right.name)),
    currencies: [...currencyValues.entries()].map(([code, value]) => ({ code, value })).sort((left, right) => right.value - left.value || left.code.localeCompare(right.code)),
    commerceCurrencies: [...commerceCurrencyValues.entries()].map(([code, value]) => ({ code, value })).sort((left, right) => right.value - left.value || left.code.localeCompare(right.code))
  };
}
function localDateKey(occurredAt, timezoneOffset) {
  const time = Date.parse(occurredAt);
  if (!Number.isFinite(time)) return "";
  return new Date(time - timezoneOffset * 6e4).toISOString().slice(0, 10);
}
function buildAnalyticsTrend(events, range) {
  const start = Date.parse(range.currentStart) - range.timezoneOffset * 6e4;
  const buckets = Array.from({ length: range.days }, (_, index) => {
    const date = new Date(start + index * dayMs).toISOString().slice(0, 10);
    return [date, { date, conversations: 0, aiResponses: 0, escalations: 0 }];
  });
  const byDate = new Map(buckets);
  events.forEach((event) => {
    const bucket = byDate.get(localDateKey(event.occurredAt, range.timezoneOffset));
    if (!bucket) return;
    if (event.type === "conversation.started") bucket.conversations += 1;
    if (event.type === "conversation.responded") bucket.aiResponses += 1;
    if (event.type === "conversation.escalated") bucket.escalations += 1;
  });
  return [...byDate.values()];
}
function summarizeAnalytics(currentEvents, previousEvents, range, truncated = { current: false, previous: false }) {
  return {
    range,
    current: summarizeAnalyticsPeriod(currentEvents),
    previous: summarizeAnalyticsPeriod(previousEvents),
    trend: buildAnalyticsTrend(currentEvents, range),
    truncated
  };
}

// server/analytics-summary.ts
function queryValue7(value) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}
function validWorkspaceId(value) {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
function fieldNumber(document, name) {
  const value = document.fields?.[name];
  const parsed = value?.doubleValue ?? (value?.integerValue === void 0 ? Number.NaN : Number(value.integerValue));
  return Number.isFinite(parsed) ? parsed : 0;
}
function fieldTimestamp2(document, name) {
  const value = document.fields?.[name]?.timestampValue || "";
  return Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : "";
}
function eventId(document) {
  return document.name?.split("/").pop() || "";
}
function toAnalyticsEvent(document) {
  const occurredAt = fieldTimestamp2(document, "occurredAt");
  if (!occurredAt) return null;
  const firstResponseValue = document.fields?.firstResponseMs;
  const firstResponseMs = firstResponseValue ? fieldNumber({ fields: { firstResponseMs: firstResponseValue } }, "firstResponseMs") : null;
  return {
    id: eventId(document),
    type: fieldString(document, "type") || "unknown",
    provider: fieldString(document, "provider") || "unknown",
    channel: fieldString(document, "channel") || "Unspecified",
    conversationId: fieldString(document, "conversationId"),
    contactId: fieldString(document, "contactId"),
    value: fieldNumber(document, "value"),
    currency: fieldString(document, "currency").toUpperCase(),
    firstResponseMs,
    occurredAt
  };
}
function timestampFilter(op, value) {
  return { fieldFilter: { field: { fieldPath: "occurredAt" }, op, value: { timestampValue: value } } };
}
async function queryEvents(projectId, accessToken, workspaceId, start, end) {
  const response = await fetch(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/workspaces/${encodeURIComponent(workspaceId)}:runQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery: {
      select: { fields: ["type", "provider", "channel", "conversationId", "contactId", "value", "currency", "firstResponseMs", "occurredAt"].map((fieldPath) => ({ fieldPath })) },
      from: [{ collectionId: "events", allDescendants: false }],
      where: { compositeFilter: { op: "AND", filters: [timestampFilter("GREATER_THAN_OR_EQUAL", start), timestampFilter("LESS_THAN", end)] } },
      orderBy: [{ field: { fieldPath: "occurredAt" }, direction: "DESCENDING" }],
      limit: ANALYTICS_EVENT_LIMIT + 1
    } }),
    signal: AbortSignal.timeout(2e4)
  });
  if (!response.ok) throw new Error("ANALYTICS_QUERY_FAILED");
  const rows = await response.json();
  const documents = rows.flatMap((row) => row.document ? [row.document] : []);
  const truncated = documents.length > ANALYTICS_EVENT_LIMIT;
  return {
    events: documents.slice(0, ANALYTICS_EVENT_LIMIT).flatMap((document) => {
      const event = toAnalyticsEvent(document);
      return event ? [event] : [];
    }),
    truncated
  };
}
async function loadAnalyticsSummary(projectId, accessToken, workspaceId, daysInput, timezoneOffsetInput) {
  const range = buildAnalyticsRange(daysInput, timezoneOffsetInput);
  const [current, previous] = await Promise.all([
    queryEvents(projectId, accessToken, workspaceId, range.currentStart, range.currentEnd),
    queryEvents(projectId, accessToken, workspaceId, range.previousStart, range.previousEnd)
  ]);
  return summarizeAnalytics(current.events, previous.events, range, { current: current.truncated, previous: previous.truncated });
}
async function handler10(req, res) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Vary", "Authorization");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }
  try {
    const uid = await verifyFirebaseUid(req);
    const workspaceId = queryValue7(req.query?.workspaceId);
    if (!validWorkspaceId(workspaceId)) return res.status(400).json({ ok: false, error: "A valid workspace is required" });
    const { projectId, accessToken } = await googleAccessToken();
    const membership = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/members/${uid}`);
    if (!membership) return res.status(403).json({ ok: false, error: "You do not have access to this workspace" });
    return res.status(200).json({
      ok: true,
      generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
      summary: await loadAnalyticsSummary(projectId, accessToken, workspaceId, queryValue7(req.query?.days), queryValue7(req.query?.timezoneOffset))
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "";
    if (message === "UNAUTHENTICATED") {
      res.setHeader("WWW-Authenticate", "Bearer");
      return res.status(401).json({ ok: false, error: "A valid ORIN AI session is required" });
    }
    if (message === "AUTH_SERVICE_UNAVAILABLE") return res.status(503).json({ ok: false, error: "Session verification is temporarily unavailable" });
    if (message.startsWith("SERVER_STORAGE_")) return res.status(503).json({ ok: false, error: "Analytics storage is temporarily unavailable" });
    console.error("Analytics summary failed", cause);
    return res.status(500).json({ ok: false, error: "Analytics could not be loaded" });
  }
}

// server/social-dispatch.ts
import { createHmac, randomBytes } from "node:crypto";

// server/social-core.ts
var socialProviders = [
  "facebook",
  "instagram",
  "tiktok",
  "youtube",
  "linkedin",
  "threads",
  "pinterest",
  "x",
  "google_business",
  "reddit",
  "bluesky",
  "mastodon",
  "telegram"
];
var socialRecurrences = ["none", "daily", "weekdays", "weekly", "monthly"];
var socialCapabilities = {
  facebook: { label: "Facebook", connection: "oauth", availability: "app_review" },
  instagram: { label: "Instagram", connection: "oauth", availability: "app_review" },
  tiktok: { label: "TikTok", connection: "oauth", availability: "app_review" },
  youtube: { label: "YouTube", connection: "oauth", availability: "app_review" },
  linkedin: { label: "LinkedIn", connection: "token", availability: "ready" },
  threads: { label: "Threads", connection: "token", availability: "ready" },
  pinterest: { label: "Pinterest", connection: "oauth", availability: "app_review" },
  x: { label: "X", connection: "token", availability: "ready" },
  google_business: { label: "Google Business Profile", connection: "oauth", availability: "app_review" },
  reddit: { label: "Reddit", connection: "oauth", availability: "written_approval" },
  bluesky: { label: "Bluesky", connection: "token", availability: "ready" },
  mastodon: { label: "Mastodon", connection: "token", availability: "ready" },
  telegram: { label: "Telegram", connection: "token", availability: "ready" }
};
function cleanText3(value, maximum) {
  return typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, maximum) : "";
}
function privateIpv4(parts) {
  return parts[0] === 0 || parts[0] === 10 || parts[0] === 127 || parts[0] === 169 && parts[1] === 254 || parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31 || parts[0] === 192 && parts[1] === 168;
}
function unsafeInstanceHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (["localhost", "local", "internal"].includes(host) || [".localhost", ".local", ".internal"].some((suffix) => host.endsWith(suffix))) return true;
  const ipv4 = host.split(".").map(Number);
  if (ipv4.length === 4 && ipv4.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) return privateIpv4(ipv4);
  if (host === "::" || host === "::1") return true;
  const firstIpv6Group = Number.parseInt(host.split(":")[0], 16);
  if (firstIpv6Group >= 64512 && firstIpv6Group <= 65023 || firstIpv6Group >= 65152 && firstIpv6Group <= 65215) return true;
  const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  return Boolean(mapped && privateIpv4([Number.parseInt(mapped[1], 16) >> 8, Number.parseInt(mapped[1], 16) & 255, Number.parseInt(mapped[2], 16) >> 8, Number.parseInt(mapped[2], 16) & 255]));
}
function validateSocialCredential(provider, input) {
  if (!socialProviders.includes(provider) || !input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_CONNECTION");
  const values = input;
  if (provider === "telegram") {
    const botToken = cleanText3(values.botToken, 200);
    const chatId = cleanText3(values.chatId, 100);
    if (!/^\d{6,12}:[A-Za-z0-9_-]{30,80}$/.test(botToken) || !/^-?[A-Za-z0-9_@-]{2,100}$/.test(chatId)) throw new Error("INVALID_CONNECTION");
    return { botToken, chatId };
  }
  if (provider === "mastodon") {
    const instanceUrl = cleanText3(values.instanceUrl, 300).replace(/\/$/, "");
    const accessToken = cleanText3(values.accessToken, 500);
    let url;
    try {
      url = new URL(instanceUrl);
    } catch {
      throw new Error("INVALID_CONNECTION");
    }
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || !accessToken || unsafeInstanceHost(url.hostname)) throw new Error("INVALID_CONNECTION");
    return { instanceUrl: url.origin, accessToken };
  }
  if (provider === "bluesky") {
    const handle = cleanText3(values.handle, 253).toLowerCase();
    const appPassword = cleanText3(values.appPassword, 100);
    if (!/^[a-z0-9][a-z0-9.-]+\.[a-z]{2,}$/.test(handle) || appPassword.length < 8) throw new Error("INVALID_CONNECTION");
    return { handle, appPassword };
  }
  if (provider === "threads" || provider === "linkedin") {
    const accessToken = cleanText3(values.accessToken, 2e3);
    if (accessToken.length < 20 || /\s/.test(accessToken)) throw new Error("INVALID_CONNECTION");
    return { accessToken };
  }
  if (provider === "x") {
    const [apiKey, apiSecret, accessToken, accessTokenSecret] = ["apiKey", "apiSecret", "accessToken", "accessTokenSecret"].map((name) => cleanText3(values[name], 300));
    if ([apiKey, apiSecret, accessToken, accessTokenSecret].some((key) => key.length < 15 || /\s/.test(key))) throw new Error("INVALID_CONNECTION");
    return { apiKey, apiSecret, accessToken, accessTokenSecret };
  }
  throw new Error("MANAGED_OAUTH_REQUIRED");
}
function validateSocialPost(input, now = Date.now()) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_POST");
  const body = input;
  const text = cleanText3(body.text, 1e4);
  const mediaUrl = cleanText3(body.mediaUrl, 2e3);
  const rawTargets = Array.isArray(body.targets) ? body.targets : [];
  if (!text && !mediaUrl || !rawTargets.length || rawTargets.length > socialProviders.length) throw new Error("INVALID_POST");
  if (mediaUrl) {
    let url;
    try {
      url = new URL(mediaUrl);
    } catch {
      throw new Error("INVALID_MEDIA_URL");
    }
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("INVALID_MEDIA_URL");
    const extension = url.pathname.match(/\.([a-z0-9]{1,8})$/i)?.[1].toLowerCase();
    if (extension && !["jpg", "jpeg", "png", "gif", "webp", "avif"].includes(extension)) throw new Error("UNSUPPORTED_MEDIA_TYPE");
  }
  const seen = /* @__PURE__ */ new Set();
  const targets = rawTargets.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("INVALID_TARGET");
    const candidate = raw;
    const provider = cleanText3(candidate.provider, 40);
    if (!socialProviders.includes(provider) || seen.has(provider)) throw new Error("INVALID_TARGET");
    seen.add(provider);
    return { provider, accountId: cleanText3(candidate.accountId, 300), variant: cleanText3(candidate.variant, 1e4) };
  });
  const scheduledAtText = cleanText3(body.scheduledAt, 50);
  let scheduledAt = "";
  if (scheduledAtText) {
    const time = Date.parse(scheduledAtText);
    if (!Number.isFinite(time) || time < now + 6e4 || time > now + 366 * 24 * 60 * 6e4) throw new Error("INVALID_SCHEDULE");
    scheduledAt = new Date(time).toISOString();
  }
  const recurrence = cleanText3(body.recurrence, 20) || "none";
  if (!socialRecurrences.includes(recurrence)) throw new Error("INVALID_RECURRENCE");
  const suppliedRuns = typeof body.maxRuns === "number" ? body.maxRuns : Number(body.maxRuns || 1);
  const maxRuns = recurrence === "none" ? 1 : Math.trunc(suppliedRuns);
  if (recurrence !== "none" && !scheduledAt) throw new Error("AUTOPOST_REQUIRES_SCHEDULE");
  if (recurrence !== "none" && (!Number.isFinite(maxRuns) || maxRuns < 2 || maxRuns > 365)) throw new Error("INVALID_RUN_COUNT");
  return { text, mediaUrl, targets, scheduledAt, recurrence, maxRuns };
}
function nextSocialOccurrence(current, recurrence) {
  const next = new Date(current);
  if (!Number.isFinite(next.getTime())) throw new Error("INVALID_SCHEDULE");
  if (recurrence === "daily" || recurrence === "weekdays") {
    next.setUTCDate(next.getUTCDate() + 1);
    if (recurrence === "weekdays") {
      while (next.getUTCDay() === 0 || next.getUTCDay() === 6) next.setUTCDate(next.getUTCDate() + 1);
    }
  } else if (recurrence === "weekly") {
    next.setUTCDate(next.getUTCDate() + 7);
  } else {
    const day = next.getUTCDate();
    next.setUTCDate(1);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
    next.setUTCDate(Math.min(day, lastDay));
  }
  return next.toISOString();
}

// server/scheduler-store.ts
var collections = {
  social: "socialScheduleJobs",
  followup: "followUpScheduleJobs"
};
function validId(value, maximum = 200) {
  return value.length >= 8 && value.length <= maximum && /^[A-Za-z0-9_-]+$/.test(value);
}
function denoSchedulerConfigured() {
  return process.env.ORIN_SCHEDULER_PROVIDER === "deno" && (process.env.ORIN_SCHEDULER_SECRET || "").length >= 32;
}
async function putScheduledJob(projectId, accessToken, kind, workspaceId, jobId, scheduledAt) {
  if (!denoSchedulerConfigured()) throw new Error(kind === "social" ? "SCHEDULER_NOT_CONFIGURED" : "FOLLOWUP_SCHEDULER_NOT_CONFIGURED");
  if (!validId(workspaceId) || !validId(jobId, 128) || !Number.isFinite(Date.parse(scheduledAt))) throw new Error("INVALID_SCHEDULED_JOB");
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await commitWrites(projectId, accessToken, [{
    update: {
      name: documentName(projectId, `${collections[kind]}/${jobId}`),
      fields: {
        workspaceId: stringValue(workspaceId),
        jobId: stringValue(jobId),
        scheduledAt: timestampValue(scheduledAt),
        updatedAt: timestampValue(now)
      }
    }
  }]);
}
async function removeScheduledJob(projectId, accessToken, kind, jobId) {
  if (!validId(jobId, 128)) return;
  await commitWrites(projectId, accessToken, [{ delete: documentName(projectId, `${collections[kind]}/${jobId}`) }]);
}
function documentId(document) {
  return document.name?.split("/").pop() || "";
}
async function listDueScheduledJobs(projectId, accessToken, kind, dueAt = (/* @__PURE__ */ new Date()).toISOString(), maximum = 50) {
  const response = await fetchWithTransientRetry(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:runQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: collections[kind] }],
        where: { fieldFilter: { field: { fieldPath: "scheduledAt" }, op: "LESS_THAN_OR_EQUAL", value: { timestampValue: dueAt } } },
        orderBy: [{ field: { fieldPath: "scheduledAt" }, direction: "ASCENDING" }],
        limit: Math.min(100, Math.max(1, maximum))
      }
    })
  });
  if (!response.ok) throw new Error("SCHEDULER_STORAGE_READ_FAILED");
  const payload = await response.json();
  return payload.flatMap(({ document }) => {
    if (!document) return [];
    const id = documentId(document);
    const workspaceId = fieldString(document, "workspaceId");
    const jobId = fieldString(document, "jobId") || id;
    const scheduledAt = fieldTimestamp(document, "scheduledAt");
    return validId(id, 128) && validId(workspaceId) && validId(jobId, 128) && scheduledAt ? [{ id, workspaceId, jobId, scheduledAt }] : [];
  });
}
async function recordSchedulerHeartbeat(projectId, accessToken) {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await commitWrites(projectId, accessToken, [{
    update: {
      name: documentName(projectId, "schedulerState/deno"),
      fields: { provider: stringValue("deno"), status: stringValue("healthy"), lastSeenAt: timestampValue(now) }
    }
  }]);
  return now;
}
async function denoSchedulerReadiness(projectId, accessToken) {
  if (!denoSchedulerConfigured()) return { ready: false, reason: "not_configured", provider: "deno" };
  try {
    const state = await getDocument(projectId, accessToken, "schedulerState/deno");
    const lastSeenAt = fieldTimestamp(state, "lastSeenAt");
    const age = Date.now() - Date.parse(lastSeenAt);
    return Number.isFinite(age) && age >= 0 && age <= 4 * 6e4 ? { ready: true, reason: "", provider: "deno", lastSeenAt } : { ready: false, reason: "heartbeat_stale", provider: "deno", lastSeenAt };
  } catch {
    return { ready: false, reason: "scheduler_unavailable", provider: "deno" };
  }
}

// server/orin-api-auth.ts
var keyPattern = /^orin_live_([A-Za-z0-9_-]{14})_([A-Za-z0-9_-]{43})$/;
var stringArray = (document, name) => (document?.fields?.[name]?.arrayValue?.values || []).flatMap((value) => value.stringValue ? [value.stringValue] : []);
function bearer(req) {
  const value = req.headers?.authorization || req.headers?.Authorization;
  const header = Array.isArray(value) ? value[0] || "" : value || "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}
async function hashOrinApiKey(key) {
  return stableId("orin-api-key-v1", key);
}
async function reserveRateLimit(projectId, accessToken, keyId) {
  const minute = Math.floor(Date.now() / 6e4);
  const bucketId = await stableId("orin-api-rate", keyId, String(minute));
  const path = `orinApiRateLimits/${bucketId}`;
  const created = await commitWrites(projectId, accessToken, [{
    update: { name: documentName(projectId, path), fields: { count: integerValue(1), expiresAt: timestampValue(new Date((minute + 3) * 6e4).toISOString()) } },
    currentDocument: { exists: false }
  }], true);
  if (created) return;
  const existing = await getDocument(projectId, accessToken, path);
  if (fieldInteger(existing, "count") >= 120) throw new Error("RATE_LIMITED");
  await commitWrites(projectId, accessToken, [{
    transform: { document: documentName(projectId, path), fieldTransforms: [{ fieldPath: "count", increment: integerValue(1) }] },
    currentDocument: { exists: true }
  }]);
}
async function authorizeOrinApiKey(req, requiredScope) {
  const key = bearer(req);
  const match = key.match(keyPattern);
  if (!match) throw new Error("UNAUTHENTICATED");
  const [, keyId] = match;
  const { projectId, accessToken } = await googleAccessToken();
  const route = await getDocument(projectId, accessToken, `orinApiKeyRoutes/${keyId}`);
  const scopes = stringArray(route, "scopes");
  if (!route || fieldBoolean(route, "revoked") || !constantTimeEqual(fieldString(route, "keyHash"), await hashOrinApiKey(key)) || !scopes.includes(requiredScope)) throw new Error("FORBIDDEN");
  await reserveRateLimit(projectId, accessToken, keyId);
  const workspaceId = fieldString(route, "workspaceId");
  await commitWrites(projectId, accessToken, [
    {
      transform: { document: documentName(projectId, `orinApiKeyRoutes/${keyId}`), fieldTransforms: [{ fieldPath: "usageCount", increment: integerValue(1) }, { fieldPath: "lastUsedAt", setToServerValue: "REQUEST_TIME" }] },
      currentDocument: { exists: true }
    },
    {
      transform: { document: documentName(projectId, `workspaces/${workspaceId}/apiKeys/${keyId}`), fieldTransforms: [{ fieldPath: "usageCount", increment: integerValue(1) }, { fieldPath: "lastUsedAt", setToServerValue: "REQUEST_TIME" }] },
      currentDocument: { exists: true }
    }
  ]).catch(() => void 0);
  return { keyId, workspaceId, scopes, actorId: fieldString(route, "createdBy") };
}

// server/social-analytics.ts
var socialMetricKeys = [
  "impressions",
  "reach",
  "engagements",
  "clicks",
  "reactions",
  "comments",
  "shares",
  "saves",
  "videoViews"
];
var analyticsWindowLimit = 150;
var metricField = (key) => `metric${key[0].toUpperCase()}${key.slice(1)}`;
var count = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : void 0;
var sumKnown = (...values) => values.some((value) => value !== void 0) ? values.reduce((total, value) => total + (value || 0), 0) : void 0;
function metricValue(document, key) {
  const field = document.fields?.[metricField(key)];
  if (!field || field.integerValue === void 0 && field.doubleValue === void 0) return void 0;
  return count(field.integerValue !== void 0 ? Number(field.integerValue) : field.doubleValue);
}
function graphInsightValue(payload, name) {
  const entry = payload?.data?.find((item) => item.name === name);
  return count(entry?.total_value?.value ?? entry?.values?.[0]?.value);
}
function normalizeFacebookMetrics(basic, insights) {
  const post = basic;
  const reactions = count(post.reactions?.summary?.total_count);
  const comments = count(post.comments?.summary?.total_count);
  const shares = count(post.shares?.count);
  return {
    ...graphInsightValue(insights, "post_impressions") !== void 0 ? { impressions: graphInsightValue(insights, "post_impressions") } : {},
    ...graphInsightValue(insights, "post_impressions_unique") !== void 0 ? { reach: graphInsightValue(insights, "post_impressions_unique") } : {},
    ...graphInsightValue(insights, "post_clicks") !== void 0 ? { clicks: graphInsightValue(insights, "post_clicks") } : {},
    ...reactions !== void 0 ? { reactions } : {},
    ...comments !== void 0 ? { comments } : {},
    ...shares !== void 0 ? { shares } : {},
    ...(graphInsightValue(insights, "post_engaged_users") ?? sumKnown(reactions, comments, shares)) !== void 0 ? { engagements: graphInsightValue(insights, "post_engaged_users") ?? sumKnown(reactions, comments, shares) } : {}
  };
}
function normalizeInstagramMetrics(basic, insights) {
  const media = basic;
  const reactions = count(media.like_count) ?? graphInsightValue(insights, "likes");
  const comments = count(media.comments_count) ?? graphInsightValue(insights, "comments");
  const shares = graphInsightValue(insights, "shares");
  const saves = graphInsightValue(insights, "saved");
  return {
    ...graphInsightValue(insights, "views") !== void 0 ? { impressions: graphInsightValue(insights, "views") } : {},
    ...graphInsightValue(insights, "reach") !== void 0 ? { reach: graphInsightValue(insights, "reach") } : {},
    ...reactions !== void 0 ? { reactions } : {},
    ...comments !== void 0 ? { comments } : {},
    ...shares !== void 0 ? { shares } : {},
    ...saves !== void 0 ? { saves } : {},
    ...["VIDEO", "REELS"].includes(String(media.media_type || "").toUpperCase()) && graphInsightValue(insights, "views") !== void 0 ? { videoViews: graphInsightValue(insights, "views") } : {},
    ...(graphInsightValue(insights, "total_interactions") ?? sumKnown(reactions, comments, shares, saves)) !== void 0 ? { engagements: graphInsightValue(insights, "total_interactions") ?? sumKnown(reactions, comments, shares, saves) } : {}
  };
}
function normalizeMastodonMetrics(payload) {
  const status = payload;
  const reactions = count(status.favourites_count);
  const comments = count(status.replies_count);
  const shares = sumKnown(count(status.reblogs_count), count(status.quotes_count));
  return {
    ...reactions !== void 0 ? { reactions } : {},
    ...comments !== void 0 ? { comments } : {},
    ...shares !== void 0 ? { shares } : {},
    ...sumKnown(reactions, comments, shares) !== void 0 ? { engagements: sumKnown(reactions, comments, shares) } : {}
  };
}
function normalizeBlueskyMetrics(payload) {
  const post = payload;
  const reactions = count(post.likeCount);
  const comments = count(post.replyCount);
  const shares = sumKnown(count(post.repostCount), count(post.quoteCount));
  return {
    ...reactions !== void 0 ? { reactions } : {},
    ...comments !== void 0 ? { comments } : {},
    ...shares !== void 0 ? { shares } : {},
    ...sumKnown(reactions, comments, shares) !== void 0 ? { engagements: sumKnown(reactions, comments, shares) } : {}
  };
}
async function readJson(url, token = "") {
  const response = await fetchWithTransientRetry(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} }, 8e3, 1);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const providerCode = Number(payload?.error?.code || 0);
    if (providerCode === 190 || response.status === 401) throw new Error("ANALYTICS_RECONNECT_REQUIRED");
    if ([10, 200].includes(providerCode) || response.status === 403) throw new Error("ANALYTICS_PERMISSION_REQUIRED");
    if ([4, 17, 32, 613].includes(providerCode) || response.status === 429) throw new Error("ANALYTICS_RATE_LIMITED");
    if (response.status === 404) throw new Error("ANALYTICS_POST_NOT_FOUND");
    if (response.status >= 500) throw new Error("ANALYTICS_PROVIDER_UNAVAILABLE");
    throw new Error("ANALYTICS_METRIC_UNAVAILABLE");
  }
  return payload;
}
function metaPage(credential, provider, accountId, externalId) {
  const pages = Array.isArray(credential.pages) ? credential.pages : [];
  const inferredPageId = provider === "facebook" && externalId.includes("_") ? externalId.split("_")[0] : "";
  const eligible = pages.filter((page) => provider === "facebook" ? Boolean(page.id) : Boolean(page.instagramBusinessAccount?.id));
  if (accountId) return eligible.find((page) => provider === "facebook" ? page.id === accountId : page.instagramBusinessAccount?.id === accountId);
  if (inferredPageId) return eligible.find((page) => page.id === inferredPageId);
  return eligible.length === 1 ? eligible[0] : void 0;
}
async function facebookMetrics(credential, externalId, accountId) {
  const page = metaPage(credential, "facebook", accountId, externalId);
  if (!page) throw new Error("ANALYTICS_ACCOUNT_REQUIRED");
  if (!page.accessToken) throw new Error("ANALYTICS_RECONNECT_REQUIRED");
  const version = /^v\d+\.\d+$/.test(String(credential.graphVersion || "")) ? String(credential.graphVersion) : "v24.0";
  const basicUrl = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(externalId)}`);
  basicUrl.searchParams.set("fields", "permalink_url,reactions.limit(0).summary(true),comments.limit(0).summary(true),shares");
  const basic = await readJson(basicUrl, page.accessToken);
  const insightsUrl = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(externalId)}/insights`);
  insightsUrl.searchParams.set("metric", "post_impressions,post_impressions_unique,post_engaged_users,post_clicks");
  try {
    const insights = await readJson(insightsUrl, page.accessToken);
    return { state: "live", source: "Meta Graph API", metrics: normalizeFacebookMetrics(basic, insights), externalUrl: basic.permalink_url };
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : "ANALYTICS_PROVIDER_UNAVAILABLE";
    return { state: "partial", source: "Meta Graph API", metrics: normalizeFacebookMetrics(basic), externalUrl: basic.permalink_url, error };
  }
}
async function instagramMetrics(credential, externalId, accountId) {
  const page = metaPage(credential, "instagram", accountId, externalId);
  if (!page) throw new Error("ANALYTICS_ACCOUNT_REQUIRED");
  if (!page.accessToken) throw new Error("ANALYTICS_RECONNECT_REQUIRED");
  const version = /^v\d+\.\d+$/.test(String(credential.graphVersion || "")) ? String(credential.graphVersion) : "v24.0";
  const basicUrl = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(externalId)}`);
  basicUrl.searchParams.set("fields", "permalink,like_count,comments_count,media_type,timestamp");
  const basic = await readJson(basicUrl, page.accessToken);
  const insightsUrl = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(externalId)}/insights`);
  insightsUrl.searchParams.set("metric", "views,reach,total_interactions,likes,comments,shares,saved");
  try {
    const insights = await readJson(insightsUrl, page.accessToken);
    return { state: "live", source: "Instagram Graph API", metrics: normalizeInstagramMetrics(basic, insights), externalUrl: basic.permalink };
  } catch (cause) {
    const fallbackUrl = new URL(insightsUrl);
    fallbackUrl.searchParams.set("metric", "reach,total_interactions");
    try {
      const fallback = await readJson(fallbackUrl, page.accessToken);
      return { state: "partial", source: "Instagram Graph API", metrics: normalizeInstagramMetrics(basic, fallback), externalUrl: basic.permalink, error: "SOME_METRICS_UNAVAILABLE" };
    } catch {
      const error = cause instanceof Error ? cause.message : "ANALYTICS_PROVIDER_UNAVAILABLE";
      return { state: "partial", source: "Instagram Graph API", metrics: normalizeInstagramMetrics(basic), externalUrl: basic.permalink, error };
    }
  }
}
async function mastodonMetrics(credential, externalId) {
  const instanceUrl = String(credential.instanceUrl || "").replace(/\/$/, "");
  const accessToken = String(credential.accessToken || "");
  if (!instanceUrl || !accessToken) throw new Error("ANALYTICS_RECONNECT_REQUIRED");
  const status = await readJson(`${instanceUrl}/api/v1/statuses/${encodeURIComponent(externalId)}`, accessToken);
  return { state: "live", source: "Mastodon API", metrics: normalizeMastodonMetrics(status), externalUrl: status.url };
}
async function blueskyMetrics(externalId) {
  const url = new URL("https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts");
  url.searchParams.append("uris", externalId);
  const payload = await readJson(url);
  const post = payload.posts?.find((item) => item.uri === externalId) || payload.posts?.[0];
  if (!post) throw new Error("ANALYTICS_POST_NOT_FOUND");
  const rkey = externalId.split("/").pop() || "";
  const externalUrl = post.author?.handle && rkey ? `https://bsky.app/profile/${encodeURIComponent(post.author.handle)}/post/${encodeURIComponent(rkey)}` : void 0;
  return { state: "live", source: "Bluesky AppView API", metrics: normalizeBlueskyMetrics(post), externalUrl };
}
async function fetchDeliveryMetrics(provider, credential, externalId, accountId) {
  if (provider === "facebook") return facebookMetrics(credential || {}, externalId, accountId);
  if (provider === "instagram") return instagramMetrics(credential || {}, externalId, accountId);
  if (provider === "mastodon") return mastodonMetrics(credential || {}, externalId);
  if (provider === "bluesky") return blueskyMetrics(externalId);
  if (provider === "telegram") return { state: "delivery_only", source: "Telegram Bot API", metrics: {} };
  return { state: "unsupported", source: "Delivery receipt only", metrics: {} };
}
async function credentialFor(projectId, accessToken, workspaceId, provider) {
  if (!["facebook", "instagram", "mastodon"].includes(provider)) return null;
  const vaultId = provider === "facebook" || provider === "instagram" ? "meta" : `social_${provider}`;
  const vault = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/connectorVault/${vaultId}`);
  if (!vault) throw new Error("ANALYTICS_RECONNECT_REQUIRED");
  return decryptJson(fieldString(vault, "ciphertext"), fieldString(vault, "iv"), process.env.CONNECTOR_ENCRYPTION_KEY || "");
}
function deliveryMetrics(document) {
  return Object.fromEntries(socialMetricKeys.flatMap((key) => {
    const value = metricValue(document, key);
    return value === void 0 ? [] : [[key, value]];
  }));
}
function aggregateAnalytics(deliveries, posts) {
  const postMap = new Map(posts.map((post) => [post.name?.split("/").pop() || "", firestoreDocumentToJson(post)]));
  const delivered = deliveries.filter((item) => fieldString(item, "status") === "delivered");
  const tracked = delivered.filter((item) => ["live", "partial"].includes(fieldString(item, "analyticsState")));
  const eligibleProviders = /* @__PURE__ */ new Set(["facebook", "instagram", "mastodon", "bluesky"]);
  const eligible = delivered.filter((item) => eligibleProviders.has(fieldString(item, "provider"))).length;
  const metricCoverage = Object.fromEntries(socialMetricKeys.map((key) => [key, tracked.filter((item) => metricValue(item, key) !== void 0).length]));
  const metricTotals = Object.fromEntries(socialMetricKeys.map((key) => [key, metricCoverage[key] ? tracked.reduce((sum, item) => sum + (metricValue(item, key) || 0), 0) : null]));
  const totals = { published: delivered.length, tracked: tracked.length, ...metricTotals };
  const rateRows = tracked.filter((item) => metricValue(item, "impressions") !== void 0 && metricValue(item, "engagements") !== void 0);
  const rateImpressions = rateRows.reduce((sum, item) => sum + (metricValue(item, "impressions") || 0), 0);
  const rateEngagements = rateRows.reduce((sum, item) => sum + (metricValue(item, "engagements") || 0), 0);
  const channelMap = /* @__PURE__ */ new Map();
  for (const item of delivered) {
    const provider = fieldString(item, "provider");
    const channel = channelMap.get(provider) || { provider, deliveries: 0, tracked: 0, metrics: Object.fromEntries(socialMetricKeys.map((key) => [key, 0])), metricCoverage: Object.fromEntries(socialMetricKeys.map((key) => [key, 0])), lastSyncedAt: "", states: /* @__PURE__ */ new Set(), errors: /* @__PURE__ */ new Set() };
    channel.deliveries += 1;
    const state = fieldString(item, "analyticsState") || "not_synced";
    channel.states.add(state);
    if (fieldString(item, "analyticsError")) channel.errors.add(fieldString(item, "analyticsError"));
    if (["live", "partial"].includes(state)) {
      channel.tracked += 1;
      for (const key of socialMetricKeys) {
        const value = metricValue(item, key);
        if (value !== void 0) {
          channel.metrics[key] += value;
          channel.metricCoverage[key] += 1;
        }
      }
    }
    const syncedAt = fieldTimestamp(item, "analyticsUpdatedAt");
    if (syncedAt > channel.lastSyncedAt) channel.lastSyncedAt = syncedAt;
    channelMap.set(provider, channel);
  }
  const postRows = delivered.sort((a, b) => (fieldTimestamp(b, "publishedAt") || fieldTimestamp(b, "updatedAt")).localeCompare(fieldTimestamp(a, "publishedAt") || fieldTimestamp(a, "updatedAt"))).slice(0, 50).map((item) => {
    const postId = fieldString(item, "postId");
    const post = postMap.get(postId) || {};
    return {
      id: item.name?.split("/").pop() || "",
      deliveryId: item.name?.split("/").pop() || "",
      postId,
      provider: fieldString(item, "provider"),
      accountId: fieldString(item, "accountId"),
      status: "delivered",
      externalId: fieldString(item, "externalId"),
      externalUrl: fieldString(item, "externalUrl"),
      state: fieldString(item, "analyticsState") || "not_synced",
      source: fieldString(item, "analyticsSource"),
      error: fieldString(item, "analyticsError"),
      publishedAt: fieldTimestamp(item, "publishedAt") || fieldTimestamp(item, "updatedAt"),
      syncedAt: fieldTimestamp(item, "analyticsUpdatedAt"),
      lastSyncedAt: fieldTimestamp(item, "analyticsUpdatedAt"),
      metrics: deliveryMetrics(item),
      text: String(post.text || "").slice(0, 280),
      mediaUrl: String(post.mediaUrl || "").slice(0, 2e3)
    };
  });
  const lastSyncedAt = tracked.reduce((latest, item) => Math.max(latest, Date.parse(fieldTimestamp(item, "analyticsUpdatedAt")) || 0), 0);
  return {
    ok: true,
    generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    windowed: true,
    windowLimit: analyticsWindowLimit,
    window: { type: "recent_deliveries", limit: analyticsWindowLimit, label: `Latest ${analyticsWindowLimit} deliveries` },
    lastSyncedAt: lastSyncedAt ? new Date(lastSyncedAt).toISOString() : "",
    coverage: { delivered: delivered.length, total: delivered.length, eligible, tracked: tracked.length, percent: eligible ? Math.round(tracked.length / eligible * 100) : 0 },
    totals,
    metricCoverage,
    engagementRate: rateImpressions > 0 ? rateEngagements / rateImpressions * 100 : null,
    engagementRateCoverage: rateRows.length,
    channels: [...channelMap.values()].map((channel) => {
      const states = [...channel.states];
      const state = states.includes("partial") ? "partial" : states.includes("live") ? "live" : states.includes("error") ? "error" : states.includes("delivery_only") ? "delivery_only" : states[0] || "not_synced";
      const metrics = Object.fromEntries(socialMetricKeys.map((key) => [key, channel.metricCoverage[key] ? channel.metrics[key] : null]));
      return { ...channel, posts: channel.deliveries, state, states, metrics, error: [...channel.errors][0] || "", errors: [...channel.errors] };
    }).sort((a, b) => Number(b.metrics.engagements || 0) - Number(a.metrics.engagements || 0)),
    posts: postRows
  };
}
async function computeSocialAnalytics(projectId, accessToken, workspaceId) {
  const [deliveries, posts] = await Promise.all([
    queryDocuments(projectId, accessToken, `workspaces/${workspaceId}`, { from: [{ collectionId: "socialDeliveries" }], orderBy: [{ field: { fieldPath: "updatedAt" }, direction: "DESCENDING" }], limit: analyticsWindowLimit }),
    queryDocuments(projectId, accessToken, `workspaces/${workspaceId}`, { from: [{ collectionId: "socialPosts" }], orderBy: [{ field: { fieldPath: "createdAt" }, direction: "DESCENDING" }], limit: analyticsWindowLimit })
  ]);
  return aggregateAnalytics(deliveries, posts);
}
async function readSocialAnalytics(projectId, accessToken, workspaceId) {
  const cached = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/socialAnalyticsState/summary`);
  if (cached) {
    try {
      const payload = JSON.parse(fieldString(cached, "payloadJson"));
      if (payload?.ok === true) return { ...payload, cached: true };
    } catch {
    }
  }
  const analytics = await computeSocialAnalytics(projectId, accessToken, workspaceId);
  await commitWrites(projectId, accessToken, [{ update: { name: documentName(projectId, `workspaces/${workspaceId}/socialAnalyticsState/summary`), fields: { payloadJson: stringValue(JSON.stringify(analytics)), updatedAt: timestampValue((/* @__PURE__ */ new Date()).toISOString()) } } }]);
  return { ...analytics, cached: false };
}
async function refreshSocialAnalytics(projectId, accessToken, workspaceId) {
  const requestedAt = /* @__PURE__ */ new Date();
  const leaseId = `refresh_${Math.floor(requestedAt.getTime() / (5 * 6e4))}`;
  const leasePath = `workspaces/${workspaceId}/socialAnalyticsState/${leaseId}`;
  const acquired = await commitWrites(projectId, accessToken, [{
    update: { name: documentName(projectId, leasePath), fields: { status: stringValue("running"), requestedAt: timestampValue(requestedAt.toISOString()), expiresAt: timestampValue(new Date(requestedAt.getTime() + 5 * 6e4).toISOString()) } },
    currentDocument: { exists: false }
  }], true);
  if (!acquired) return { ...await readSocialAnalytics(projectId, accessToken, workspaceId), refresh: { attempted: 0, refreshed: 0, failed: 0, busy: true, retryAfterSeconds: 300 } };
  const freshnessCutoff = Date.now() - 5 * 6e4;
  const deliveries = (await queryDocuments(projectId, accessToken, `workspaces/${workspaceId}`, { from: [{ collectionId: "socialDeliveries" }], orderBy: [{ field: { fieldPath: "updatedAt" }, direction: "DESCENDING" }], limit: analyticsWindowLimit })).filter((item) => fieldString(item, "status") === "delivered" && fieldString(item, "externalId")).filter((item) => (Date.parse(fieldTimestamp(item, "analyticsUpdatedAt")) || 0) < freshnessCutoff).sort((a, b) => (fieldTimestamp(b, "publishedAt") || fieldTimestamp(b, "updatedAt")).localeCompare(fieldTimestamp(a, "publishedAt") || fieldTimestamp(a, "updatedAt"))).slice(0, 30);
  const credentials = /* @__PURE__ */ new Map();
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const writes = [];
  let refreshed = 0;
  let failed = 0;
  for (let index = 0; index < deliveries.length; index += 10) {
    await Promise.all(deliveries.slice(index, index + 10).map(async (delivery) => {
      const deliveryId = delivery.name?.split("/").pop() || "";
      const provider = fieldString(delivery, "provider");
      const externalId = fieldString(delivery, "externalId");
      const accountId = fieldString(delivery, "accountId");
      const path = `workspaces/${workspaceId}/socialDeliveries/${deliveryId}`;
      try {
        const credentialKey = provider === "facebook" || provider === "instagram" ? "meta" : provider;
        if (!credentials.has(credentialKey)) credentials.set(credentialKey, credentialFor(projectId, accessToken, workspaceId, provider));
        const result = await fetchDeliveryMetrics(provider, await credentials.get(credentialKey), externalId, accountId);
        const fields = {
          analyticsState: stringValue(result.state),
          analyticsSource: stringValue(result.source),
          analyticsError: stringValue(result.error || ""),
          analyticsUpdatedAt: timestampValue(now),
          externalUrl: stringValue(result.externalUrl || fieldString(delivery, "externalUrl"))
        };
        const fieldPaths = [...Object.keys(fields), ...socialMetricKeys.map(metricField)];
        for (const [key, value] of Object.entries(result.metrics)) {
          fields[metricField(key)] = integerValue(value);
        }
        writes.push({ update: { name: documentName(projectId, path), fields }, updateMask: { fieldPaths } });
        if (result.state === "live" || result.state === "partial") {
          const snapshotId = await stableId("social-metric-snapshot", deliveryId, now.slice(0, 10), result.state);
          const snapshotFields = {
            deliveryId: stringValue(deliveryId),
            postId: stringValue(fieldString(delivery, "postId")),
            provider: stringValue(provider),
            observedDate: stringValue(now.slice(0, 10)),
            observedAt: timestampValue(now),
            source: stringValue(result.source)
          };
          for (const [key, value] of Object.entries(result.metrics)) snapshotFields[metricField(key)] = integerValue(value);
          writes.push({ update: { name: documentName(projectId, `workspaces/${workspaceId}/socialMetricSnapshots/${snapshotId}`), fields: snapshotFields } });
        }
        refreshed += 1;
      } catch (cause) {
        failed += 1;
        const error = cause instanceof Error ? cause.message.split(":")[0].slice(0, 80) : "ANALYTICS_PROVIDER_FAILED";
        writes.push({ update: { name: documentName(projectId, path), fields: { analyticsState: stringValue("error"), analyticsError: stringValue(error), analyticsUpdatedAt: timestampValue(now) } }, updateMask: { fieldPaths: ["analyticsState", "analyticsError", "analyticsUpdatedAt"] } });
      }
    }));
  }
  for (let index = 0; index < writes.length; index += 400) await commitWrites(projectId, accessToken, writes.slice(index, index + 400));
  const analytics = await computeSocialAnalytics(projectId, accessToken, workspaceId);
  const completedAt = (/* @__PURE__ */ new Date()).toISOString();
  await commitWrites(projectId, accessToken, [
    { update: { name: documentName(projectId, leasePath), fields: { status: stringValue("complete"), completedAt: timestampValue(completedAt) } }, updateMask: { fieldPaths: ["status", "completedAt"] } },
    { update: { name: documentName(projectId, `workspaces/${workspaceId}/socialAnalyticsState/summary`), fields: { payloadJson: stringValue(JSON.stringify(analytics)), updatedAt: timestampValue(completedAt) } } }
  ]);
  return { ...analytics, cached: false, refresh: { attempted: deliveries.length, refreshed, failed, busy: false } };
}

// server/social-dispatch.ts
function bodyOf(req) {
  const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("INVALID_REQUEST");
  return body;
}
function clean(value, maximum = 200) {
  return typeof value === "string" ? value.trim().slice(0, maximum) : "";
}
async function requireEditor(projectId, accessToken, workspaceId, uid) {
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(workspaceId)) throw new Error("INVALID_REQUEST");
  const [workspace, membership] = await Promise.all([
    getDocument(projectId, accessToken, `workspaces/${workspaceId}`),
    getDocument(projectId, accessToken, `workspaces/${workspaceId}/members/${uid}`)
  ]);
  const role = fieldString(membership, "role");
  if (!workspace || !["owner", "admin", "editor"].includes(role)) throw new Error("FORBIDDEN");
  return fieldString(workspace, "ownerId") || uid;
}
function xAuthorization(method, url, credential, nonce = randomBytes(16).toString("hex"), timestamp = Math.floor(Date.now() / 1e3)) {
  const encode = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  const oauth = {
    oauth_consumer_key: credential.apiKey,
    oauth_nonce: nonce,
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(timestamp),
    oauth_token: credential.accessToken,
    oauth_version: "1.0"
  };
  const target = new URL(url);
  const parameters = [...Object.entries(oauth), ...target.searchParams.entries()].map(([key, value]) => [encode(key), encode(value)]).sort(([leftKey, leftValue], [rightKey, rightValue]) => leftKey === rightKey ? leftValue < rightValue ? -1 : 1 : leftKey < rightKey ? -1 : 1);
  const base = [method.toUpperCase(), encode(target.origin + target.pathname), encode(parameters.map(([key, value]) => `${key}=${value}`).join("&"))].join("&");
  oauth.oauth_signature = createHmac("sha1", `${encode(credential.apiSecret)}&${encode(credential.accessTokenSecret)}`).update(base).digest("base64");
  return `OAuth ${Object.entries(oauth).map(([key, value]) => `${encode(key)}="${encode(value)}"`).join(", ")}`;
}
async function testCredential(provider, credential) {
  if (provider === "threads") {
    const response = await fetch(`https://graph.threads.net/v1.0/me?${new URLSearchParams({ fields: "id,username", access_token: credential.accessToken })}`, { signal: AbortSignal.timeout(8e3) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.id) throw new Error("PROVIDER_REJECTED_CREDENTIALS");
    return { userId: data.id };
  }
  if (provider === "linkedin") {
    const response = await fetch("https://api.linkedin.com/v2/userinfo", { headers: { Authorization: `Bearer ${credential.accessToken}` }, signal: AbortSignal.timeout(8e3) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.sub) throw new Error("PROVIDER_REJECTED_CREDENTIALS");
    return { userId: data.sub };
  }
  if (provider === "x") {
    const url = "https://api.x.com/2/users/me";
    const response = await fetch(url, { headers: { Authorization: xAuthorization("GET", url, credential) }, signal: AbortSignal.timeout(8e3) });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.data?.id) throw new Error("PROVIDER_REJECTED_CREDENTIALS");
    return { userId: payload.data.id };
  }
  if (provider === "telegram") {
    const response = await fetch(`https://api.telegram.org/bot${credential.botToken}/getChat?chat_id=${encodeURIComponent(credential.chatId)}`, { signal: AbortSignal.timeout(8e3) });
    if (!response.ok || !(await response.json()).ok) throw new Error("PROVIDER_REJECTED_CREDENTIALS");
  } else if (provider === "mastodon") {
    const response = await fetch(`${credential.instanceUrl}/api/v1/accounts/verify_credentials`, { headers: { Authorization: `Bearer ${credential.accessToken}` }, signal: AbortSignal.timeout(8e3) });
    if (!response.ok) throw new Error("PROVIDER_REJECTED_CREDENTIALS");
  } else if (provider === "bluesky") {
    const response = await fetch("https://bsky.social/xrpc/com.atproto.server.createSession", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ identifier: credential.handle, password: credential.appPassword }), signal: AbortSignal.timeout(8e3) });
    if (!response.ok) throw new Error("PROVIDER_REJECTED_CREDENTIALS");
  }
  return {};
}
async function publish(provider, credential, text, mediaUrl, idempotencyKey, accountId = "") {
  if (provider === "facebook" || provider === "instagram") {
    const meta = credential;
    const eligiblePages = meta.pages.filter((item) => provider === "facebook" ? Boolean(item.id) : Boolean(item.instagramBusinessAccount?.id));
    const page = accountId ? eligiblePages.find((item) => provider === "facebook" ? item.id === accountId : item.instagramBusinessAccount?.id === accountId) : eligiblePages.length === 1 ? eligiblePages[0] : void 0;
    if (!page?.id || !page.accessToken) throw new Error("PROVIDER_ACCOUNT_NOT_FOUND");
    const version = /^v\d+\.\d+$/.test(meta.graphVersion) ? meta.graphVersion : "v23.0";
    if (provider === "facebook") {
      const endpoint = mediaUrl ? `${page.id}/photos` : `${page.id}/feed`;
      const form = new URLSearchParams(mediaUrl ? { url: mediaUrl, caption: text } : { message: text });
      const response2 = await fetch(`https://graph.facebook.com/${version}/${endpoint}`, { method: "POST", headers: { Authorization: `Bearer ${page.accessToken}`, "Content-Type": "application/x-www-form-urlencoded" }, body: form, signal: AbortSignal.timeout(2e4) });
      const data2 = await response2.json().catch(() => ({}));
      if (!response2.ok || !data2.id && !data2.post_id) throw new Error(`PROVIDER_DELIVERY_FAILED:${response2.status}`);
      return data2.post_id || data2.id || "";
    }
    if (!mediaUrl) throw new Error("INSTAGRAM_MEDIA_REQUIRED");
    const instagramId = page.instagramBusinessAccount?.id || "";
    const container = await fetch(`https://graph.facebook.com/${version}/${instagramId}/media`, { method: "POST", headers: { Authorization: `Bearer ${page.accessToken}`, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ image_url: mediaUrl, caption: text }), signal: AbortSignal.timeout(2e4) });
    const containerData = await container.json().catch(() => ({}));
    if (!container.ok || !containerData.id) throw new Error(`PROVIDER_DELIVERY_FAILED:${container.status}`);
    const response = await fetch(`https://graph.facebook.com/${version}/${instagramId}/media_publish`, { method: "POST", headers: { Authorization: `Bearer ${page.accessToken}`, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ creation_id: containerData.id }), signal: AbortSignal.timeout(2e4) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.id) throw new Error(`PROVIDER_DELIVERY_FAILED:${response.status}`);
    return data.id;
  }
  if (provider === "threads") {
    if (!text || text.length > 500) throw new Error("THREADS_TEXT_LIMIT");
    if (!credential.userId) throw new Error("PROVIDER_REAUTH_REQUIRED");
    const userPath = encodeURIComponent(credential.userId);
    const container = await fetch(`https://graph.threads.net/v1.0/${userPath}/threads`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ media_type: mediaUrl ? "IMAGE" : "TEXT", text, access_token: credential.accessToken, ...mediaUrl ? { image_url: mediaUrl } : {} }), signal: AbortSignal.timeout(2e4) });
    const containerData = await container.json().catch(() => ({}));
    if (!container.ok || !containerData.id) throw new Error(`PROVIDER_DELIVERY_FAILED:${container.status}`);
    const response = await fetch(`https://graph.threads.net/v1.0/${userPath}/threads_publish`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ creation_id: containerData.id, access_token: credential.accessToken }), signal: AbortSignal.timeout(2e4) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.id) throw new Error(`PROVIDER_DELIVERY_FAILED:${response.status}`);
    return data.id;
  }
  if (mediaUrl && provider !== "telegram") throw new Error("MEDIA_UPLOAD_NOT_READY");
  if (provider === "x") {
    const url = "https://api.x.com/2/tweets";
    const authorization = credential.apiKey ? xAuthorization("POST", url, credential) : `Bearer ${credential.accessToken}`;
    const response = await fetch(url, { method: "POST", headers: { Authorization: authorization, "Content-Type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(2e4) });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.data?.id) throw new Error(`PROVIDER_DELIVERY_FAILED:${response.status}`);
    return payload.data.id;
  }
  if (provider === "linkedin") {
    if (!credential.userId) throw new Error("PROVIDER_REAUTH_REQUIRED");
    const response = await fetch("https://api.linkedin.com/v2/ugcPosts", {
      method: "POST",
      headers: { Authorization: `Bearer ${credential.accessToken}`, "Content-Type": "application/json", "X-Restli-Protocol-Version": "2.0.0" },
      body: JSON.stringify({
        author: `urn:li:person:${credential.userId}`,
        lifecycleState: "PUBLISHED",
        specificContent: { "com.linkedin.ugc.ShareContent": { shareCommentary: { text }, shareMediaCategory: "NONE" } },
        visibility: { "com.linkedin.ugc.MemberNetworkVisibility": "PUBLIC" }
      }),
      signal: AbortSignal.timeout(2e4)
    });
    const externalId = (await response.json().catch(() => ({}))).id || response.headers.get("x-restli-id") || "";
    if (!response.ok || !externalId) throw new Error(`PROVIDER_DELIVERY_FAILED:${response.status}`);
    return externalId;
  }
  if (provider === "telegram") {
    const endpoint = mediaUrl ? "sendPhoto" : "sendMessage";
    const payload = mediaUrl ? { chat_id: credential.chatId, photo: mediaUrl, caption: text } : { chat_id: credential.chatId, text };
    const response = await fetch(`https://api.telegram.org/bot${credential.botToken}/${endpoint}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15e3) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok || !data.result?.message_id) throw new Error(`PROVIDER_DELIVERY_FAILED:${data.description || response.status}`);
    return String(data.result.message_id);
  }
  if (provider === "mastodon") {
    const response = await fetch(`${credential.instanceUrl}/api/v1/statuses`, { method: "POST", headers: { Authorization: `Bearer ${credential.accessToken}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey }, body: JSON.stringify({ status: text }), signal: AbortSignal.timeout(15e3) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.id) throw new Error(`PROVIDER_DELIVERY_FAILED:${response.status}`);
    return data.id;
  }
  if (provider === "bluesky") {
    const sessionResponse = await fetch("https://bsky.social/xrpc/com.atproto.server.createSession", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ identifier: credential.handle, password: credential.appPassword }), signal: AbortSignal.timeout(8e3) });
    const session = await sessionResponse.json().catch(() => ({}));
    if (!sessionResponse.ok || !session.accessJwt || !session.did) throw new Error("PROVIDER_REJECTED_CREDENTIALS");
    const response = await fetch("https://bsky.social/xrpc/com.atproto.repo.createRecord", { method: "POST", headers: { Authorization: `Bearer ${session.accessJwt}`, "Content-Type": "application/json" }, body: JSON.stringify({ repo: session.did, collection: "app.bsky.feed.post", record: { $type: "app.bsky.feed.post", text, createdAt: (/* @__PURE__ */ new Date()).toISOString() } }), signal: AbortSignal.timeout(15e3) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.uri) throw new Error(`PROVIDER_DELIVERY_FAILED:${response.status}`);
    return data.uri;
  }
  throw new Error("PROVIDER_NOT_CONNECTED");
}
async function refreshCredential(provider, credential) {
  const expiresAt = Date.parse(credential.expiresAt || "");
  if (!Number.isFinite(expiresAt)) return credential;
  if (provider === "threads" && expiresAt < Date.now() + 7 * 24 * 60 * 60 * 1e3) {
    const response = await fetch(`https://graph.threads.net/refresh_access_token?${new URLSearchParams({ grant_type: "th_refresh_token", access_token: credential.accessToken })}`, { signal: AbortSignal.timeout(1e4) });
    const token = await response.json().catch(() => ({}));
    if (!response.ok || !token.access_token) throw new Error("PROVIDER_REAUTH_REQUIRED");
    return { ...credential, accessToken: token.access_token, expiresAt: new Date(Date.now() + (Number(token.expires_in) || 5184e3) * 1e3).toISOString() };
  }
  if (provider === "x" && !credential.apiKey && expiresAt < Date.now() + 5 * 60 * 1e3) {
    const clientId = process.env.X_CLIENT_ID || "";
    if (!clientId || !credential.refreshToken) throw new Error("PROVIDER_REAUTH_REQUIRED");
    const headers = { "Content-Type": "application/x-www-form-urlencoded" };
    if (process.env.X_CLIENT_SECRET) headers.Authorization = `Basic ${Buffer.from(`${clientId}:${process.env.X_CLIENT_SECRET}`).toString("base64")}`;
    const response = await fetch("https://api.x.com/2/oauth2/token", { method: "POST", headers, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: credential.refreshToken, client_id: clientId }), signal: AbortSignal.timeout(1e4) });
    const token = await response.json().catch(() => ({}));
    if (!response.ok || !token.access_token) throw new Error("PROVIDER_REAUTH_REQUIRED");
    return { ...credential, accessToken: token.access_token, refreshToken: token.refresh_token || credential.refreshToken, expiresAt: new Date(Date.now() + (Number(token.expires_in) || 7200) * 1e3).toISOString() };
  }
  if (provider === "linkedin" && expiresAt < Date.now() + 5 * 60 * 1e3) throw new Error("PROVIDER_REAUTH_REQUIRED");
  return credential;
}
async function credentialFor2(projectId, accessToken, workspaceId, provider) {
  const vaultId = provider === "facebook" || provider === "instagram" ? "meta" : `social_${provider}`;
  const vault = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/connectorVault/${vaultId}`);
  if (!vault) throw new Error("PROVIDER_NOT_CONNECTED");
  const credential = await decryptJson(fieldString(vault, "ciphertext"), fieldString(vault, "iv"), process.env.CONNECTOR_ENCRYPTION_KEY || "");
  const refreshed = await refreshCredential(provider, credential);
  if (refreshed !== credential) {
    const encrypted = await encryptJson(refreshed, process.env.CONNECTOR_ENCRYPTION_KEY || "");
    await commitWrites(projectId, accessToken, [{
      update: { name: documentName(projectId, `workspaces/${workspaceId}/connectorVault/${vaultId}`), fields: { ciphertext: stringValue(encrypted.ciphertext), iv: stringValue(encrypted.iv), updatedAt: timestampValue((/* @__PURE__ */ new Date()).toISOString()) } },
      updateMask: { fieldPaths: ["ciphertext", "iv", "updatedAt"] }
    }]);
  }
  return refreshed;
}
async function deliverStoredPost(projectId, accessToken, workspaceId, postId, post, retryFailedOnly = false) {
  const text = fieldString(post, "text");
  const mediaUrl = fieldString(post, "mediaUrl");
  let targets;
  try {
    targets = JSON.parse(fieldString(post, "targetsJson"));
  } catch {
    throw new Error("INVALID_STORED_POST");
  }
  const deliveries = await Promise.all(targets.map(async (target) => {
    const deliveryId = await stableId("social-delivery", postId, target.provider);
    const deliveryPath = `workspaces/${workspaceId}/socialDeliveries/${deliveryId}`;
    if (retryFailedOnly) {
      const existing = await getDocument(projectId, accessToken, deliveryPath);
      if (fieldString(existing, "status") === "delivered" && fieldString(existing, "externalId")) {
        return { provider: target.provider, status: "delivered", externalId: fieldString(existing, "externalId"), error: "", reused: true };
      }
    }
    let deliveryStatus = "failed";
    let externalId = "";
    let error = "";
    try {
      externalId = await publish(target.provider, await credentialFor2(projectId, accessToken, workspaceId, target.provider), target.variant || text, mediaUrl, deliveryId, target.accountId || "");
      deliveryStatus = "delivered";
    } catch (cause) {
      error = cause instanceof Error ? cause.message.slice(0, 300) : "DELIVERY_FAILED";
    }
    const deliveredAt = (/* @__PURE__ */ new Date()).toISOString();
    await commitWrites(projectId, accessToken, [{ update: { name: documentName(projectId, deliveryPath), fields: { postId: stringValue(postId), provider: stringValue(target.provider), accountId: stringValue(target.accountId || ""), status: stringValue(deliveryStatus), externalId: stringValue(externalId), error: stringValue(error), requestCount: integerValue(1), bytesSent: integerValue(new TextEncoder().encode(target.variant || text).byteLength), ...deliveryStatus === "delivered" ? { publishedAt: timestampValue(deliveredAt) } : {}, updatedAt: timestampValue(deliveredAt) } } }]);
    return { provider: target.provider, status: deliveryStatus, externalId, error };
  }));
  const delivered = deliveries.filter((delivery) => delivery.status === "delivered").length;
  const status = delivered === targets.length ? "delivered" : delivered ? "partially_delivered" : "failed";
  await commitWrites(projectId, accessToken, [{ update: { name: documentName(projectId, `workspaces/${workspaceId}/socialPosts/${postId}`), fields: { status: stringValue(status), deliveredCount: integerValue(delivered), updatedAt: timestampValue((/* @__PURE__ */ new Date()).toISOString()), completed: booleanValue(true) } }, updateMask: { fieldPaths: ["status", "deliveredCount", "updatedAt", "completed"] } }]);
  await commitWrites(projectId, accessToken, [{ delete: documentName(projectId, `workspaces/${workspaceId}/socialAnalyticsState/summary`) }]);
  return { status, deliveries };
}
async function enqueuePost(projectId, accessToken, workspaceId, postId, scheduledAt) {
  await putScheduledJob(projectId, accessToken, "social", workspaceId, postId, scheduledAt);
}
async function reserveScheduledPost(projectId, accessToken, workspaceId, postId, post) {
  if (!post.updateTime) return false;
  return commitWrites(projectId, accessToken, [{
    update: {
      name: documentName(projectId, `workspaces/${workspaceId}/socialPosts/${postId}`),
      fields: { status: stringValue("publishing"), updatedAt: timestampValue((/* @__PURE__ */ new Date()).toISOString()) }
    },
    updateMask: { fieldPaths: ["status", "updatedAt"] },
    currentDocument: { updateTime: post.updateTime }
  }], true);
}
async function scheduleNextAutopost(projectId, accessToken, workspaceId, postId, post) {
  const recurrence = fieldString(post, "recurrence");
  const runNumber = Math.max(1, fieldInteger(post, "runNumber"));
  const maxRuns = Math.max(1, fieldInteger(post, "maxRuns"));
  if (recurrence === "none" || !recurrence || runNumber >= maxRuns) return null;
  const nextAt = nextSocialOccurrence(fieldTimestamp(post, "scheduledAt"), recurrence);
  const seriesId = fieldString(post, "seriesId") || postId;
  const nextPostId = await stableId("social-post-run", seriesId, nextAt);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await commitWrites(projectId, accessToken, [{
    update: {
      name: documentName(projectId, `workspaces/${workspaceId}/socialPosts/${nextPostId}`),
      fields: {
        text: stringValue(fieldString(post, "text")),
        mediaUrl: stringValue(fieldString(post, "mediaUrl")),
        targetsJson: stringValue(fieldString(post, "targetsJson")),
        status: stringValue("scheduled"),
        scheduledAt: timestampValue(nextAt),
        recurrence: stringValue(recurrence),
        seriesId: stringValue(seriesId),
        runNumber: integerValue(runNumber + 1),
        maxRuns: integerValue(maxRuns),
        createdBy: stringValue(fieldString(post, "createdBy")),
        createdAt: timestampValue(now),
        updatedAt: timestampValue(now),
        completed: booleanValue(false)
      }
    },
    currentDocument: { exists: false }
  }], true);
  await enqueuePost(projectId, accessToken, workspaceId, nextPostId, nextAt);
  return { postId: nextPostId, scheduledAt: nextAt, runNumber: runNumber + 1, maxRuns };
}
async function runScheduledPost(projectId, accessToken, workspaceId, postId) {
  const post = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/socialPosts/${postId}`);
  if (!post) return { ok: true, duplicate: true };
  const status = fieldString(post, "status");
  if (status === "publishing" && !fieldBoolean(post, "completed")) return { ok: true, busy: true };
  if (status !== "scheduled") {
    const next2 = fieldBoolean(post, "completed") ? await scheduleNextAutopost(projectId, accessToken, workspaceId, postId, post) : null;
    return { ok: true, duplicate: true, next: next2 };
  }
  if (!await reserveScheduledPost(projectId, accessToken, workspaceId, postId, post)) return { ok: true, busy: true };
  const outcome = await deliverStoredPost(projectId, accessToken, workspaceId, postId, post);
  const next = await scheduleNextAutopost(projectId, accessToken, workspaceId, postId, post);
  return { ok: true, postId, ...outcome, next };
}
async function sweepScheduledPosts(projectId, accessToken) {
  const jobs = await listDueScheduledJobs(projectId, accessToken, "social", (/* @__PURE__ */ new Date()).toISOString(), 100);
  const outcomes = [];
  const startedAt = Date.now();
  for (let index = 0; index < jobs.length && Date.now() - startedAt < 45e3; index += 10) {
    outcomes.push(...await Promise.all(jobs.slice(index, index + 10).map(async (job) => {
      try {
        const result = await runScheduledPost(projectId, accessToken, job.workspaceId, job.jobId);
        if (!result.busy) await removeScheduledJob(projectId, accessToken, "social", job.id);
        return { jobId: job.jobId, ok: true, busy: result.busy === true, duplicate: result.duplicate === true };
      } catch (cause) {
        return { jobId: job.jobId, ok: false, error: cause instanceof Error ? cause.message.slice(0, 120) : "SOCIAL_JOB_FAILED" };
      }
    })));
  }
  return { ok: outcomes.every((item) => item.ok), checked: outcomes.length, deferred: jobs.length - outcomes.length, outcomes };
}
async function handleSocial(req, action) {
  if (req.method !== "POST") throw new Error("METHOD_NOT_ALLOWED");
  const body = bodyOf(req);
  if (action === "run_scheduled") {
    const supplied = typeof req.headers?.["x-orin-scheduler"] === "string" ? req.headers["x-orin-scheduler"] : "";
    if (!process.env.ORIN_SCHEDULER_SECRET || !constantTimeEqual(supplied, process.env.ORIN_SCHEDULER_SECRET)) throw new Error("UNAUTHENTICATED");
    const workspaceId2 = clean(body.workspaceId);
    const postId = clean(body.postId, 80);
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(workspaceId2) || !/^[A-Za-z0-9_-]{20,80}$/.test(postId)) throw new Error("INVALID_REQUEST");
    const { projectId: projectId2, accessToken: accessToken2 } = await googleAccessToken();
    const result = await runScheduledPost(projectId2, accessToken2, workspaceId2, postId);
    if (!result.busy) await removeScheduledJob(projectId2, accessToken2, "social", postId);
    return result;
  }
  if (action === "sweep") {
    const supplied = typeof req.headers?.["x-orin-scheduler"] === "string" ? req.headers["x-orin-scheduler"] : "";
    if (!process.env.ORIN_SCHEDULER_SECRET || !constantTimeEqual(supplied, process.env.ORIN_SCHEDULER_SECRET)) throw new Error("UNAUTHENTICATED");
    const { projectId: projectId2, accessToken: accessToken2 } = await googleAccessToken();
    const lastSeenAt = await recordSchedulerHeartbeat(projectId2, accessToken2);
    return { ...await sweepScheduledPosts(projectId2, accessToken2), provider: "deno", lastSeenAt };
  }
  const authorization = Array.isArray(req.headers?.authorization) ? req.headers?.authorization[0] || "" : req.headers?.authorization || "";
  if (!authorization.startsWith("Bearer ")) throw new Error("UNAUTHENTICATED");
  const { projectId, accessToken } = await googleAccessToken();
  const analyticsRead = action === "analytics";
  const apiScope = ["connect", "disconnect"].includes(action) ? "integrations:write" : analyticsRead ? "publishing:read" : "publishing:write";
  const apiPrincipal = authorization.startsWith("Bearer orin_live_") ? await authorizeOrinApiKey(req, apiScope) : null;
  const account = apiPrincipal ? null : await verifyFirebaseAccount(req);
  const workspaceId = apiPrincipal?.workspaceId || clean(body.workspaceId);
  if (apiPrincipal && body.workspaceId && clean(body.workspaceId) !== workspaceId) throw new Error("FORBIDDEN");
  const workspace = await getDocument(projectId, accessToken, `workspaces/${workspaceId}`);
  const actorId = account?.localId || `api_${apiPrincipal?.keyId}`;
  let ownerId = apiPrincipal ? fieldString(workspace, "ownerId") : "";
  if (account && analyticsRead) {
    await requireWorkspaceRole(projectId, accessToken, workspaceId, actorId, ["owner", "admin", "editor", "viewer"]);
    ownerId = fieldString(workspace, "ownerId") || actorId;
  } else if (account) {
    ownerId = await requireEditor(projectId, accessToken, workspaceId, actorId);
  }
  if (!workspace || !ownerId) throw new Error("FORBIDDEN");
  const now = (/* @__PURE__ */ new Date()).toISOString();
  if (action === "scheduler_status") return { ok: true, scheduler: await denoSchedulerReadiness(projectId, accessToken) };
  if (action === "analytics") return readSocialAnalytics(projectId, accessToken, workspaceId);
  if (action === "refresh_analytics") return refreshSocialAnalytics(projectId, accessToken, workspaceId);
  if (action === "disconnect") {
    const provider = clean(body.provider, 40);
    if (!socialCapabilities[provider] || socialCapabilities[provider].connection !== "token") throw new Error("INVALID_CONNECTION");
    await commitWrites(projectId, accessToken, [
      { delete: documentName(projectId, `workspaces/${workspaceId}/connectorVault/social_${provider}`) },
      { delete: documentName(projectId, `workspaces/${workspaceId}/connections/social_${provider}`) }
    ]);
    return { ok: true, provider, disconnected: true };
  }
  if (action === "cancel" || action === "retry") {
    const postId = clean(body.postId, 80);
    if (!/^[A-Za-z0-9_-]{20,80}$/.test(postId)) throw new Error("INVALID_REQUEST");
    const postPath = `workspaces/${workspaceId}/socialPosts/${postId}`;
    const post = await getDocument(projectId, accessToken, postPath);
    if (!post) throw new Error("POST_NOT_FOUND");
    const currentStatus = fieldString(post, "status");
    if (action === "cancel") {
      if (!["scheduled", "schedule_failed"].includes(currentStatus)) throw new Error("POST_NOT_CANCELLABLE");
      await commitWrites(projectId, accessToken, [{ update: { name: documentName(projectId, postPath), fields: { status: stringValue("cancelled"), completed: booleanValue(true), cancelledBy: stringValue(actorId), updatedAt: timestampValue(now) } }, updateMask: { fieldPaths: ["status", "completed", "cancelledBy", "updatedAt"] }, ...post.updateTime ? { currentDocument: { updateTime: post.updateTime } } : {} }]);
      return { ok: true, postId, status: "cancelled" };
    }
    if (!["failed", "partially_delivered"].includes(currentStatus)) throw new Error("POST_NOT_RETRYABLE");
    const reserved = await commitWrites(projectId, accessToken, [{ update: { name: documentName(projectId, postPath), fields: { status: stringValue("publishing"), completed: booleanValue(false), updatedAt: timestampValue(now) } }, updateMask: { fieldPaths: ["status", "completed", "updatedAt"] }, ...post.updateTime ? { currentDocument: { updateTime: post.updateTime } } : {} }], true);
    if (!reserved) throw new Error("POST_CHANGED");
    return { ok: true, postId, ...await deliverStoredPost(projectId, accessToken, workspaceId, postId, post, true) };
  }
  if (action === "connect") {
    const provider = clean(body.provider, 40);
    const submitted = validateSocialCredential(provider, body.credential);
    const credential = { ...submitted, ...await testCredential(provider, submitted) };
    const encrypted = await encryptJson(credential, process.env.CONNECTOR_ENCRYPTION_KEY || "");
    await commitWrites(projectId, accessToken, [{ update: { name: documentName(projectId, `workspaces/${workspaceId}/connectorVault/social_${provider}`), fields: { provider: stringValue(provider), ownerId: stringValue(ownerId), ciphertext: stringValue(encrypted.ciphertext), iv: stringValue(encrypted.iv), encryptionVersion: integerValue(1), updatedAt: timestampValue(now) } } }, { update: { name: documentName(projectId, `workspaces/${workspaceId}/connections/social_${provider}`), fields: { provider: stringValue(provider), category: stringValue("social_publishing"), displayName: stringValue(socialCapabilities[provider].label), status: stringValue("connected"), health: stringValue("healthy"), credentialState: stringValue("stored_server_side"), connectionMode: stringValue("byok"), connectedBy: stringValue(actorId), updatedAt: timestampValue(now) } } }]);
    return { ok: true, provider };
  }
  if (action === "create" || action === "publish") {
    const post = validateSocialPost(body);
    const requestId = clean(body.requestId, 128);
    if (!/^[A-Za-z0-9_-]{12,128}$/.test(requestId)) throw new Error("INVALID_REQUEST");
    const postId = await stableId("social-post", workspaceId, actorId, requestId);
    const postPath = `workspaces/${workspaceId}/socialPosts/${postId}`;
    if (await getDocument(projectId, accessToken, postPath)) return { ok: true, postId, duplicate: true };
    const status = post.scheduledAt ? "scheduled" : "publishing";
    await commitWrites(projectId, accessToken, [{ update: { name: documentName(projectId, postPath), fields: { text: stringValue(post.text), mediaUrl: stringValue(post.mediaUrl), targetsJson: stringValue(JSON.stringify(post.targets)), status: stringValue(status), scheduledAt: post.scheduledAt ? timestampValue(post.scheduledAt) : timestampValue(now), recurrence: stringValue(post.recurrence), seriesId: stringValue(postId), runNumber: integerValue(1), maxRuns: integerValue(post.maxRuns), createdBy: stringValue(actorId), createdAt: timestampValue(now), updatedAt: timestampValue(now), completed: booleanValue(false) } }, currentDocument: { exists: false } }]);
    if (post.scheduledAt) {
      try {
        await enqueuePost(projectId, accessToken, workspaceId, postId, post.scheduledAt);
      } catch (cause) {
        await commitWrites(projectId, accessToken, [{ update: { name: documentName(projectId, postPath), fields: { status: stringValue("schedule_failed"), updatedAt: timestampValue((/* @__PURE__ */ new Date()).toISOString()) } }, updateMask: { fieldPaths: ["status", "updatedAt"] } }]);
        throw cause;
      }
      return { ok: true, postId, status: "scheduled", recurrence: post.recurrence, maxRuns: post.maxRuns };
    }
    const stored = await getDocument(projectId, accessToken, postPath);
    return { ok: true, postId, ...await deliverStoredPost(projectId, accessToken, workspaceId, postId, stored) };
  }
  throw new Error("INVALID_REQUEST");
}

// server/communications-dispatch.ts
var providers = /* @__PURE__ */ new Set(["twilio", "semaphore", "infobip", "elevenlabs"]);
var clean2 = (value, maximum = 500) => typeof value === "string" ? value.trim().slice(0, maximum) : "";
var e164 = (value) => {
  const result = clean2(value, 20);
  if (!/^\+[1-9]\d{7,14}$/.test(result)) throw new Error("INVALID_PHONE_NUMBER");
  return result;
};
function bodyOf2(req) {
  const value = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_REQUEST");
  return value;
}
async function requireEditor2(projectId, accessToken, workspaceId, uid) {
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(workspaceId)) throw new Error("INVALID_REQUEST");
  const [workspace, member] = await Promise.all([getDocument(projectId, accessToken, `workspaces/${workspaceId}`), getDocument(projectId, accessToken, `workspaces/${workspaceId}/members/${uid}`)]);
  if (!workspace || !["owner", "admin", "editor"].includes(fieldString(member, "role"))) throw new Error("FORBIDDEN");
  return fieldString(workspace, "ownerId") || uid;
}
function validateCommunicationsCredential(provider, raw) {
  if (!providers.has(provider) || !raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("INVALID_CONNECTION");
  const value = raw;
  if (provider === "twilio") {
    const accountSid = clean2(value.accountSid);
    const authToken = clean2(value.authToken);
    const fromNumber = e164(value.fromNumber);
    if (!/^AC[a-fA-F0-9]{32}$/.test(accountSid) || authToken.length < 20) throw new Error("INVALID_CONNECTION");
    return { accountSid, authToken, fromNumber };
  }
  if (provider === "semaphore") {
    const apiKey2 = clean2(value.apiKey);
    const senderName = clean2(value.senderName, 11);
    if (apiKey2.length < 10 || !senderName) throw new Error("INVALID_CONNECTION");
    return { apiKey: apiKey2, senderName };
  }
  if (provider === "infobip") {
    const baseUrl = clean2(value.baseUrl, 300).replace(/\/$/, "");
    const apiKey2 = clean2(value.apiKey);
    const sender = clean2(value.sender, 20);
    let url;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new Error("INVALID_CONNECTION");
    }
    if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || apiKey2.length < 10 || !sender) throw new Error("INVALID_CONNECTION");
    return { baseUrl: url.origin, apiKey: apiKey2, sender };
  }
  const apiKey = clean2(value.apiKey);
  const voiceId = clean2(value.voiceId, 100);
  if (apiKey.length < 20) throw new Error("INVALID_CONNECTION");
  return { apiKey, ...voiceId ? { voiceId } : {} };
}
async function credentialFor3(projectId, accessToken, workspaceId, provider) {
  const vault = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/connectorVault/comms_${provider}`);
  if (!vault) throw new Error("PROVIDER_NOT_CONNECTED");
  return decryptJson(fieldString(vault, "ciphertext"), fieldString(vault, "iv"), process.env.CONNECTOR_ENCRYPTION_KEY || "");
}
function selectElevenLabsVoice(voices, preferredVoiceId = "") {
  const available = voices.filter((voice2) => voice2.voice_id && voice2.name);
  const voice = available.find((candidate) => candidate.voice_id === preferredVoiceId) || available[0];
  if (!voice?.voice_id) throw new Error("PROVIDER_VOICE_SETUP_REQUIRED");
  return { voiceId: voice.voice_id, voiceName: voice.name || "ElevenLabs voice" };
}
function selectElevenLabsModel(models) {
  const available = models.filter((model2) => model2.model_id && model2.can_do_text_to_speech !== false);
  const model = available.find((candidate) => candidate.model_id === "eleven_flash_v2_5") || available.find((candidate) => candidate.model_id === "eleven_multilingual_v2") || available[0];
  if (!model?.model_id) throw new Error("PROVIDER_VOICE_SETUP_REQUIRED");
  return { modelId: model.model_id, modelName: model.name || model.model_id };
}
async function testCommunicationsCredential(provider, credential) {
  let responses = [];
  if (provider === "twilio") {
    responses = [await fetch(`https://api.twilio.com/2010-04-01/Accounts/${credential.accountSid}/Balance.json`, {
      headers: { Authorization: `Basic ${btoa(`${credential.accountSid}:${credential.authToken}`)}` },
      signal: AbortSignal.timeout(1e4)
    })];
  } else if (provider === "semaphore") {
    const query = new URLSearchParams({ apikey: credential.apiKey });
    responses = await Promise.all([
      fetch(`https://api.semaphore.co/api/v4/account?${query}`, { signal: AbortSignal.timeout(1e4) }),
      fetch(`https://api.semaphore.co/api/v4/account/sendernames?${query}`, { signal: AbortSignal.timeout(1e4) })
    ]);
  } else if (provider === "infobip") {
    responses = [await fetch(`${credential.baseUrl}/account/1/balance`, {
      headers: { Authorization: `App ${credential.apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(1e4)
    })];
  } else if (provider === "elevenlabs") {
    const headers = { "xi-api-key": credential.apiKey, Accept: "application/json" };
    responses = await Promise.all([
      fetch("https://api.elevenlabs.io/v2/voices?page_size=100", { headers, signal: AbortSignal.timeout(1e4) }),
      fetch("https://api.elevenlabs.io/v1/models", { headers, signal: AbortSignal.timeout(1e4) })
    ]);
  }
  if (!responses.length || responses.some((response) => !response.ok)) throw new Error("PROVIDER_REJECTED_CREDENTIALS");
  if (provider === "semaphore") {
    const senders = await responses[1].json().catch(() => []);
    const sender = senders.find((item) => item.name?.toLowerCase() === credential.senderName.toLowerCase());
    if (!sender || !["active", "approved"].includes(String(sender.status || "").toLowerCase())) throw new Error("PROVIDER_SENDER_NOT_APPROVED");
  }
  if (provider === "elevenlabs") {
    const [voicePayload, models] = await Promise.all([
      responses[0].json().catch(() => ({})),
      responses[1].json().catch(() => [])
    ]);
    return {
      ...credential,
      ...selectElevenLabsVoice(voicePayload.voices || [], credential.voiceId),
      ...selectElevenLabsModel(Array.isArray(models) ? models : [])
    };
  }
  return credential;
}
async function sendSms(provider, credential, to, message) {
  let response;
  if (provider === "twilio") response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${credential.accountSid}/Messages.json`, { method: "POST", headers: { Authorization: `Basic ${btoa(`${credential.accountSid}:${credential.authToken}`)}`, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ To: to, From: credential.fromNumber, Body: message }), signal: AbortSignal.timeout(15e3) });
  else if (provider === "semaphore") response = await fetch("https://api.semaphore.co/api/v4/messages", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ apikey: credential.apiKey, number: to, message, sendername: credential.senderName }), signal: AbortSignal.timeout(15e3) });
  else if (provider === "infobip") response = await fetch(`${credential.baseUrl}/sms/2/text/advanced`, { method: "POST", headers: { Authorization: `App ${credential.apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ messages: [{ destinations: [{ to }], from: credential.sender, text: message }] }), signal: AbortSignal.timeout(15e3) });
  else throw new Error("INVALID_SMS_PROVIDER");
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`PROVIDER_DELIVERY_FAILED:${response.status}`);
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const first = Array.isArray(payload) ? payload[0] : messages[0];
  return String(payload.sid || first?.messageId || first?.message_id || crypto.randomUUID());
}
async function handleCommunications(req, action) {
  if (req.method !== "POST") throw new Error("METHOD_NOT_ALLOWED");
  const body = bodyOf2(req);
  const authorization = Array.isArray(req.headers?.authorization) ? req.headers.authorization[0] || "" : req.headers?.authorization || "";
  const apiPrincipal = authorization.startsWith("Bearer orin_live_") ? await authorizeOrinApiKey(req, "communications:write") : null;
  const account = apiPrincipal ? { localId: `api_${apiPrincipal.keyId}` } : await verifyFirebaseAccount(req);
  const { projectId, accessToken } = await googleAccessToken();
  const workspaceId = apiPrincipal?.workspaceId || clean2(body.workspaceId, 200);
  if (apiPrincipal && body.workspaceId && clean2(body.workspaceId, 200) !== workspaceId) throw new Error("FORBIDDEN");
  const ownerId = apiPrincipal ? fieldString(await getDocument(projectId, accessToken, `workspaces/${workspaceId}`), "ownerId") : await requireEditor2(projectId, accessToken, workspaceId, account.localId);
  if (!ownerId) throw new Error("FORBIDDEN");
  const now = (/* @__PURE__ */ new Date()).toISOString();
  if (action === "disconnect") {
    const provider = clean2(body.provider, 30);
    if (!providers.has(provider)) throw new Error("INVALID_CONNECTION");
    await commitWrites(projectId, accessToken, [
      { delete: documentName(projectId, `workspaces/${workspaceId}/connectorVault/comms_${provider}`) },
      { delete: documentName(projectId, `workspaces/${workspaceId}/connections/comms_${provider}`) }
    ]);
    return { ok: true, provider, disconnected: true };
  }
  if (action === "connect") {
    const provider = clean2(body.provider, 30);
    const submitted = validateCommunicationsCredential(provider, body.credential);
    const credential = await testCommunicationsCredential(provider, submitted);
    const encrypted = await encryptJson(credential, process.env.CONNECTOR_ENCRYPTION_KEY || "");
    const unitCost = typeof body.estimatedUnitCostUsd === "number" && body.estimatedUnitCostUsd >= 0 && body.estimatedUnitCostUsd <= 100 ? body.estimatedUnitCostUsd : 0;
    await commitWrites(projectId, accessToken, [{ update: { name: documentName(projectId, `workspaces/${workspaceId}/connectorVault/comms_${provider}`), fields: { provider: stringValue(provider), ownerId: stringValue(ownerId), ciphertext: stringValue(encrypted.ciphertext), iv: stringValue(encrypted.iv), updatedAt: timestampValue(now) } } }, { update: { name: documentName(projectId, `workspaces/${workspaceId}/connections/comms_${provider}`), fields: { provider: stringValue(provider), category: stringValue(provider === "elevenlabs" ? "voice" : "sms"), displayName: stringValue(provider === "elevenlabs" ? "ElevenLabs Voice" : provider.charAt(0).toUpperCase() + provider.slice(1)), status: stringValue("connected"), health: stringValue("healthy"), credentialState: stringValue("stored_server_side"), connectionMode: stringValue("byok"), estimatedUnitCostUsd: doubleValue(unitCost), connectedBy: stringValue(account.localId), connectionTestedAt: timestampValue(now), ...provider === "elevenlabs" ? { externalVoiceName: stringValue(credential.voiceName), externalModelName: stringValue(credential.modelName) } : {}, updatedAt: timestampValue(now) } } }]);
    return { ok: true, provider, ...provider === "elevenlabs" ? { voiceName: credential.voiceName, modelName: credential.modelName } : {} };
  }
  if (action === "send_sms") {
    const provider = clean2(body.provider, 30);
    const to = e164(body.to);
    const message = clean2(body.message, 1600);
    if (body.consentConfirmed !== true) throw new Error("CONSENT_REQUIRED");
    if (!["twilio", "semaphore", "infobip"].includes(provider) || !message) throw new Error("INVALID_MESSAGE");
    const connection = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/connections/comms_${provider}`);
    if (!connection) throw new Error("PROVIDER_NOT_CONNECTED");
    const externalId = await sendSms(provider, await credentialFor3(projectId, accessToken, workspaceId, provider), to, message);
    const deliveryId = await stableId("communication-delivery", workspaceId, provider, externalId);
    const unitCost = Number(connection.fields?.estimatedUnitCostUsd?.doubleValue || 0);
    await commitWrites(projectId, accessToken, [{ update: { name: documentName(projectId, `workspaces/${workspaceId}/communicationDeliveries/${deliveryId}`), fields: { provider: stringValue(provider), type: stringValue("sms"), destinationMasked: stringValue(`${to.slice(0, 4)}\u2022\u2022\u2022\u2022${to.slice(-3)}`), status: stringValue("accepted"), externalId: stringValue(externalId), units: integerValue(1), estimatedCostUsd: doubleValue(unitCost), providerBilledCostUsd: doubleValue(0), costState: stringValue("estimated"), consentConfirmed: stringValue("user_attested"), consentConfirmedAt: timestampValue(now), createdBy: stringValue(account.localId), createdAt: timestampValue(now), updatedAt: timestampValue(now) } } }]);
    return { ok: true, deliveryId, externalId };
  }
  throw new Error("INVALID_REQUEST");
}

// server/commerce.ts
var encoder10 = new TextEncoder();
var decoder4 = new TextDecoder();
var clean3 = (value, maximum = 500) => typeof value === "string" ? value.replace(/[\u0000-\u001f]/g, "").trim().slice(0, maximum) : "";
var safeId = (value) => {
  const result = clean3(value, 128);
  return /^[A-Za-z0-9_-]{1,128}$/.test(result) ? result : "";
};
function bodyOf3(req) {
  const value = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_REQUEST");
  return value;
}
function documentId2(document) {
  return document.name?.split("/").pop() || "";
}
function commerceOrderFromDocument(document) {
  if (!document) return null;
  const id = documentId2(document);
  const itemKind = fieldString(document, "itemKind");
  if (!safeId(id) || !["service", "product", "material"].includes(itemKind)) return null;
  return {
    id,
    reference: fieldString(document, "reference"),
    itemId: fieldString(document, "itemId"),
    itemName: fieldString(document, "itemName"),
    itemKind,
    variant: fieldString(document, "variant"),
    quantity: Math.max(1, fieldInteger(document, "quantity")),
    unitPriceCentavos: Math.max(0, fieldInteger(document, "unitPriceCentavos")),
    totalCentavos: Math.max(0, fieldInteger(document, "totalCentavos")),
    quoteOnly: fieldBoolean(document, "quoteOnly"),
    status: fieldString(document, "status"),
    contactId: fieldString(document, "contactId"),
    contactName: fieldString(document, "contactName"),
    conversationId: fieldString(document, "conversationId")
  };
}
function validateCatalogInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_CATALOG_ITEM");
  const item = value;
  const name = clean3(item.name, 80);
  const kind = clean3(item.kind, 20);
  const description = clean3(item.description, 240);
  const quoteOnly = item.quoteOnly === true;
  const price = Number(item.priceCentavos);
  const stock = item.stock === null || item.stock === "" || item.stock === void 0 ? -1 : Number(item.stock);
  const variants = Array.isArray(item.variants) ? item.variants.map((variant) => clean3(variant, 40)).filter(Boolean).slice(0, 3) : [];
  const imageUrl = clean3(item.imageUrl, 500);
  if (!name || !["service", "product", "material"].includes(kind)) throw new Error("INVALID_CATALOG_ITEM");
  if (!quoteOnly && (!Number.isInteger(price) || price < 100 || price > 1e8)) throw new Error("INVALID_CATALOG_PRICE");
  if (!Number.isInteger(stock) || stock < -1 || stock > 1e7) throw new Error("INVALID_CATALOG_STOCK");
  if (imageUrl) {
    let parsed;
    try {
      parsed = new URL(imageUrl);
    } catch {
      throw new Error("INVALID_CATALOG_IMAGE");
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error("INVALID_CATALOG_IMAGE");
  }
  return {
    name,
    kind,
    description,
    priceCentavos: quoteOnly ? 0 : Math.trunc(price),
    quoteOnly,
    stock: Math.trunc(stock),
    variants: [...new Set(variants)],
    imageUrl,
    active: item.active !== false
  };
}
function buildMessengerText(recipientId, text) {
  return { recipient: { id: recipientId }, messaging_type: "RESPONSE", message: { text: text.slice(0, 2e3) } };
}
function validatePayMongoCredential(value) {
  const secretKey = clean3(value.secretKey, 200);
  const webhookSecret = clean3(value.webhookSecret, 300);
  const rawNumber = clean3(value.gcashNumber, 20).replace(/[\s-]/g, "");
  const gcashNumber = rawNumber.startsWith("+63") ? `0${rawNumber.slice(3)}` : rawNumber;
  const gcashAccountName = clean3(value.gcashAccountName, 100);
  if (!/^sk_(?:test|live)_[A-Za-z0-9_-]{16,}$/.test(secretKey) || webhookSecret.length < 16) throw new Error("INVALID_PAYMONGO_CREDENTIALS");
  if ((gcashNumber || gcashAccountName) && (!/^09\d{9}$/.test(gcashNumber) || !gcashAccountName)) throw new Error("INVALID_GCASH_ACCOUNT");
  return { provider: "paymongo", secretKey, webhookSecret, liveMode: secretKey.startsWith("sk_live_"), gcashNumber, gcashAccountName };
}
async function testPayMongoSecret(secretKey) {
  const response = await fetch("https://api.paymongo.com/v1/webhooks", {
    headers: { Authorization: `Basic ${btoa(`${secretKey}:`)}`, Accept: "application/json" },
    signal: AbortSignal.timeout(1e4)
  });
  if (!response.ok) throw new Error(response.status === 401 ? "PAYMONGO_REJECTED_CREDENTIALS" : "PAYMONGO_UNAVAILABLE");
}
async function sendPaidConfirmation(projectId, accessToken, workspaceId, order) {
  if (!order.conversationId) return false;
  const [route, vault] = await Promise.all([
    getDocument(projectId, accessToken, `conversationRoutes/meta_${order.conversationId}`),
    getDocument(projectId, accessToken, `workspaces/${workspaceId}/connectorVault/meta`)
  ]);
  const pageId = fieldString(route, "providerAccountId");
  const userId = fieldString(route, "providerUserId");
  if (!pageId || !userId || !vault) return false;
  const credential = await decryptJson(fieldString(vault, "ciphertext"), fieldString(vault, "iv"), process.env.CONNECTOR_ENCRYPTION_KEY || "");
  const page = credential.pages?.find((candidate) => candidate.id === pageId);
  if (credential.provider !== "meta" || !/^v\d+\.\d+$/.test(credential.graphVersion || "") || !page?.accessToken) return false;
  const text = `Payment confirmed for ${order.reference}. Thank you\u2014your order is now recorded and the team can begin processing it.`;
  const response = await fetch(`https://graph.facebook.com/${credential.graphVersion}/${encodeURIComponent(pageId)}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${page.accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(buildMessengerText(userId, text)),
    signal: AbortSignal.timeout(1e4)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.message_id) return false;
  const messageId = await stableId("commerce-paid-message", workspaceId, order.id);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await commitWrites(projectId, accessToken, [
    { update: { name: documentName(projectId, `workspaces/${workspaceId}/conversations/${order.conversationId}/messages/${messageId}`), fields: {
      body: stringValue(text),
      senderType: stringValue("agent"),
      senderName: stringValue("ORIN AI"),
      provider: stringValue("meta"),
      channel: stringValue("Messenger"),
      sentAt: timestampValue(now),
      externalIdHash: stringValue(await stableId("meta-provider-message", result.message_id))
    } }, currentDocument: { exists: false } },
    { update: { name: documentName(projectId, `workspaces/${workspaceId}/conversations/${order.conversationId}`), fields: { preview: stringValue(text.slice(0, 180)) } }, updateMask: { fieldPaths: ["preview"] }, updateTransforms: [{ fieldPath: "lastMessageAt", setToServerValue: "REQUEST_TIME" }, { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }], currentDocument: { exists: true } },
    { update: { name: documentName(projectId, `workspaces/${workspaceId}/orders/${order.id}`), fields: { confirmationSent: booleanValue(true) } }, updateMask: { fieldPaths: ["confirmationSent"] }, updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }], currentDocument: { exists: true } }
  ]).catch(() => false);
  return true;
}
async function confirmOrderPaid(projectId, accessToken, workspaceId, orderId, source, evidence) {
  const orderDocument = await getDocument(projectId, accessToken, `workspaces/${workspaceId}/orders/${orderId}`);
  const order = commerceOrderFromDocument(orderDocument);
  if (!order) throw new Error("ORDER_NOT_FOUND");
  if (order.status === "paid") return { order, alreadyPaid: true, confirmationSent: false };
  const allowed = source === "paymongo_qrph" ? order.status === "pending_payment" : order.status === "pending_gcash";
  if (!allowed) throw new Error("ORDER_STATUS_INVALID");
  const eventId2 = await stableId("commerce-payment", workspaceId, orderId, source, evidence);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const saved = await commitWrites(projectId, accessToken, [
    { update: { name: documentName(projectId, `workspaces/${workspaceId}/providerEvents/payment_${eventId2}`), fields: { provider: stringValue(source === "paymongo_qrph" ? "paymongo" : "gcash"), type: stringValue("order.paid"), sourceEventHash: stringValue(eventId2), receivedAt: timestampValue(now) } }, currentDocument: { exists: false } },
    { update: { name: documentName(projectId, `workspaces/${workspaceId}/orders/${orderId}`), fields: { status: stringValue("paid"), paymentMethod: stringValue(source), paidAt: timestampValue(now), paymentEvidenceHash: stringValue(await stableId("payment-evidence", evidence)) } }, updateMask: { fieldPaths: ["status", "paymentMethod", "paidAt", "paymentEvidenceHash"] }, updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }], currentDocument: { exists: true } },
    { update: { name: documentName(projectId, `workspaces/${workspaceId}/events/order_paid_${eventId2}`), fields: { type: stringValue("order.paid"), provider: stringValue(source === "paymongo_qrph" ? "paymongo" : "gcash"), channel: stringValue("Messenger"), conversationId: stringValue(order.conversationId), contactId: stringValue(order.contactId), occurredAt: timestampValue(now), value: integerValue(order.totalCentavos) } }, currentDocument: { exists: false } }
  ], true);
  const confirmationSent = saved ? await sendPaidConfirmation(projectId, accessToken, workspaceId, { ...order, status: "paid" }).catch(() => false) : false;
  return { order: { ...order, status: "paid" }, alreadyPaid: !saved, confirmationSent };
}
async function handleCommerce(req, action) {
  if (req.method !== "POST") throw new Error("METHOD_NOT_ALLOWED");
  const body = bodyOf3(req);
  const authorization = Array.isArray(req.headers?.authorization) ? req.headers.authorization[0] || "" : req.headers?.authorization || "";
  const apiPrincipal = authorization.startsWith("Bearer orin_live_") ? await authorizeOrinApiKey(req, "commerce:write") : null;
  const account = apiPrincipal ? { localId: `api_${apiPrincipal.keyId}` } : await verifyFirebaseAccount(req);
  const { projectId, accessToken } = await googleAccessToken();
  const workspaceId = apiPrincipal?.workspaceId || safeId(body.workspaceId);
  if (!workspaceId) throw new Error("INVALID_REQUEST");
  if (apiPrincipal && body.workspaceId && safeId(body.workspaceId) !== workspaceId) throw new Error("FORBIDDEN");
  const adminOnly = ["disconnect", "item_delete"].includes(action);
  if (!apiPrincipal) await requireWorkspaceRole(projectId, accessToken, workspaceId, account.localId, adminOnly ? ["owner", "admin"] : ["owner", "admin", "editor"]);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  if (action === "connect") {
    const credential = validatePayMongoCredential(body);
    await testPayMongoSecret(credential.secretKey);
    const encrypted = await encryptJson(credential, process.env.CONNECTOR_ENCRYPTION_KEY || "");
    await commitWrites(projectId, accessToken, [
      { update: { name: documentName(projectId, `workspaces/${workspaceId}/connectorVault/paymongo`), fields: { provider: stringValue("paymongo"), ciphertext: stringValue(encrypted.ciphertext), iv: stringValue(encrypted.iv), updatedAt: timestampValue(now) } } },
      { update: { name: documentName(projectId, `workspaces/${workspaceId}/connections/paymongo`), fields: {
        provider: stringValue("paymongo"),
        displayName: stringValue("PayMongo QRPh"),
        status: stringValue("connected"),
        health: stringValue("healthy"),
        credentialState: stringValue("stored_server_side"),
        mode: stringValue(credential.liveMode ? "live" : "test"),
        qrphEnabled: booleanValue(true),
        nativeGcashEnabled: booleanValue(Boolean(credential.gcashNumber)),
        gcashAccountHint: stringValue(credential.gcashNumber ? `${credential.gcashNumber.slice(0, 4)}\u2022\u2022\u2022\u2022${credential.gcashNumber.slice(-3)}` : ""),
        connectedBy: stringValue(account.localId),
        connectionTestedAt: timestampValue(now),
        updatedAt: timestampValue(now)
      } } }
    ]);
    return { ok: true, connected: true, mode: credential.liveMode ? "live" : "test", nativeGcashEnabled: Boolean(credential.gcashNumber) };
  }
  if (action === "disconnect") {
    await commitWrites(projectId, accessToken, [
      { delete: documentName(projectId, `workspaces/${workspaceId}/connectorVault/paymongo`) },
      { delete: documentName(projectId, `workspaces/${workspaceId}/connections/paymongo`) }
    ]);
    return { ok: true, disconnected: true };
  }
  if (action === "item_upsert") {
    const item = validateCatalogInput(body.item);
    const suppliedId = safeId(body.item?.id);
    const itemId = suppliedId || `item_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
    await commitWrites(projectId, accessToken, [{ update: { name: documentName(projectId, `workspaces/${workspaceId}/catalogItems/${itemId}`), fields: {
      name: stringValue(item.name),
      kind: stringValue(item.kind),
      description: stringValue(item.description),
      priceCentavos: integerValue(item.priceCentavos),
      quoteOnly: booleanValue(item.quoteOnly),
      stock: integerValue(item.stock),
      variants: stringArrayValue(item.variants),
      imageUrl: stringValue(item.imageUrl),
      active: booleanValue(item.active),
      updatedBy: stringValue(account.localId),
      updatedAt: timestampValue(now)
    } } }]);
    return { ok: true, itemId };
  }
  if (action === "item_delete") {
    const itemId = safeId(body.itemId);
    if (!itemId) throw new Error("INVALID_REQUEST");
    await commitWrites(projectId, accessToken, [{ delete: documentName(projectId, `workspaces/${workspaceId}/catalogItems/${itemId}`) }]);
    return { ok: true, itemId, deleted: true };
  }
  if (action === "mark_paid") {
    const orderId = safeId(body.orderId);
    if (!orderId) throw new Error("INVALID_REQUEST");
    const result = await confirmOrderPaid(projectId, accessToken, workspaceId, orderId, "gcash_manual", `${account.localId}:${now}`);
    return { ok: true, paid: true, confirmationSent: result.confirmationSent };
  }
  throw new Error("INVALID_REQUEST");
}

// server/control-plane.ts
var resources = {
  workspace: { mutable: ["update"], description: "Workspace identity and plan metadata." },
  agents: { collection: "agents", mutable: ["upsert"], description: "AI agents and their complete behavior configuration." },
  connections: { collection: "connections", description: "Sanitized provider and channel connection health." },
  contacts: { collection: "contacts", mutable: ["upsert"], description: "CRM customer profiles and tags." },
  conversations: { collection: "conversations", description: "Inbox conversations, assignment, state, and response metadata." },
  messages: { collection: "messages", parent: "conversation", description: "Messages inside one conversation. Requires parentId." },
  notes: { collection: "notes", parent: "conversation", description: "Internal notes inside one conversation. Requires parentId." },
  automations: { collection: "automations", mutable: ["upsert", "delete"], description: "Built-in automation definitions." },
  automationRuns: { collection: "automationRuns", description: "Automation execution outcomes." },
  tasks: { collection: "tasks", mutable: ["update"], description: "CRM follow-up tasks." },
  followUps: { collection: "followUps", description: "Scheduled agent follow-up messages." },
  socialPosts: { collection: "socialPosts", description: "Publishing campaigns and schedules." },
  socialDeliveries: { collection: "socialDeliveries", description: "Per-channel social publishing delivery records." },
  communicationDeliveries: { collection: "communicationDeliveries", description: "SMS and voice delivery records." },
  catalogItems: { collection: "catalogItems", mutable: ["upsert", "delete"], description: "Commerce products, services, materials, and inventory." },
  orders: { collection: "orders", description: "Orders, quotations, and payment state." },
  members: { collection: "members", description: "Workspace members and roles." },
  apiKeys: { collection: "apiKeys", description: "Masked developer-key metadata. Secret values are never returned." },
  usageMeters: { collection: "usageMeters", description: "Provider, model, token, and estimated-cost meters." },
  events: { collection: "events", description: "Sanitized operational and audit events." },
  knowledgeSources: { collection: "knowledgeSources", parent: "agent", description: "Knowledge sources attached to one agent. Requires parentId." },
  notifications: { collection: "notifications", description: "Workspace team notifications." }
};
var secretField = /^(?:accessToken|refreshToken|apiKey|secret|token|ciphertext|iv|keyHash|password|privateKey|clientSecret|webhookSecret)$/i;
var idPattern = /^[A-Za-z0-9_-]{1,200}$/;
var triggerOptions = /* @__PURE__ */ new Set(["New conversation", "Lead captured", "Human escalation", "Conversation resolved", "Order or booking attributed"]);
var actionOptions = /* @__PURE__ */ new Set(["Send to n8n", "Add a contact tag", "Create a follow-up task", "Notify a team member", "Call a verified webhook"]);
var automationStatuses = /* @__PURE__ */ new Set(["draft", "active", "paused"]);
function cleanText4(value, maximum, required = false) {
  const result = typeof value === "string" ? value.replace(/[\u0000-\u001f]/g, "").trim().slice(0, maximum) : "";
  if (required && !result) throw new Error("INVALID_REQUEST");
  return result;
}
function safeId2(value, required = true) {
  const id = cleanText4(value, 200);
  if (required && !id || id && !idPattern.test(id)) throw new Error("INVALID_REQUEST");
  return id;
}
function object(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_REQUEST");
  return value;
}
function assertAllowedKeys(value, allowed) {
  const allowedSet = new Set(allowed);
  if (Object.keys(value).some((key) => !allowedSet.has(key))) throw new Error("INVALID_REQUEST");
}
function assertNoSecrets(value, depth = 0) {
  if (depth > 12) throw new Error("INVALID_REQUEST");
  if (Array.isArray(value)) return value.forEach((item) => assertNoSecrets(item, depth + 1));
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (secretField.test(key)) throw new Error("SECRET_FIELD_FORBIDDEN");
    assertNoSecrets(item, depth + 1);
  }
}
function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !secretField.test(key)).map(([key, item]) => [key, redact(item)]));
}
function documentJson(document) {
  return redact(firestoreDocumentToJson(document));
}
function resourcePath(workspaceId, resource, id = "", parentId = "") {
  const definition = resources[resource];
  if (!definition) throw new Error("RESOURCE_NOT_FOUND");
  if (resource === "workspace") return `workspaces/${workspaceId}`;
  if (definition.parent === "conversation") return `workspaces/${workspaceId}/conversations/${safeId2(parentId)}/${definition.collection}${id ? `/${safeId2(id)}` : ""}`;
  if (definition.parent === "agent") return `workspaces/${workspaceId}/agents/${safeId2(parentId)}/${definition.collection}${id ? `/${safeId2(id)}` : ""}`;
  return `workspaces/${workspaceId}/${definition.collection}${id ? `/${safeId2(id)}` : ""}`;
}
var controlPlaneManifest = {
  version: "2026-07-19",
  safety: {
    credentials: "write-only through typed connection actions; never readable",
    changes: "plan first, then apply with an idempotency key and optimistic concurrency",
    audit: "every applied batch creates sanitized workspace events"
  },
  resources: Object.entries(resources).map(([name, definition]) => ({ name, ...definition })),
  externalActions: [
    { name: "inbox.reply", endpoint: "/api/widget/message", method: "POST", mode: "team_reply" },
    { name: "inbox.crm.update", endpoint: "/api/widget/message", method: "POST", mode: "crm_update" },
    { name: "inbox.ai.resume", endpoint: "/api/widget/message", method: "POST", mode: "resume_ai" },
    { name: "agents.test", endpoint: "/api/widget/message", method: "POST", mode: "studio_test" },
    { name: "agents.knowledge", endpoint: "/api/agents/ai", method: "POST" },
    { name: "agents.credentials", endpoint: "/api/agents/ai", method: "POST" },
    { name: "team.access", endpoint: "/api/widget/message", method: "POST", mode: "team_access" },
    { name: "publishing.create", endpoint: "/api/social/create", method: "POST" },
    { name: "publishing.publish", endpoint: "/api/social/publish", method: "POST" },
    { name: "publishing.cancel", endpoint: "/api/social/cancel", method: "POST" },
    { name: "publishing.retry", endpoint: "/api/social/retry", method: "POST" },
    { name: "commerce.catalog.upsert", endpoint: "/api/commerce/item_upsert", method: "POST" },
    { name: "commerce.catalog.delete", endpoint: "/api/commerce/item_delete", method: "POST" },
    { name: "commerce.order.markPaid", endpoint: "/api/commerce/mark_paid", method: "POST" },
    { name: "communications.sms.send", endpoint: "/api/communications/send_sms", method: "POST" }
  ]
};
async function readControlResource(projectId, accessToken, workspaceId, resource, id = "", parentId = "", requestedLimit = 100) {
  safeId2(workspaceId);
  const definition = resources[resource];
  if (!definition) throw new Error("RESOURCE_NOT_FOUND");
  if (definition.parent && !parentId) throw new Error("PARENT_REQUIRED");
  const path = resourcePath(workspaceId, resource, id, parentId);
  if (resource === "workspace" || id) return { resource, item: documentJson(await getDocument(projectId, accessToken, path)) };
  const limit = Math.min(200, Math.max(1, Number(requestedLimit) || 100));
  const documents = await listDocuments(projectId, accessToken, path, limit);
  return { resource, items: documents.map(documentJson), count: documents.length, limit };
}
function timestampOrEmpty(value) {
  if (value === void 0 || value === "") throw new Error("INVALID_REQUEST");
  const parsed = new Date(String(value));
  if (!Number.isFinite(parsed.getTime())) throw new Error("INVALID_REQUEST");
  return parsed.toISOString();
}
function stringList(value, maximumItems = 100, maximumLength = 200) {
  if (!Array.isArray(value) || value.length > maximumItems) throw new Error("INVALID_REQUEST");
  return [...new Set(value.map((item) => cleanText4(item, maximumLength, true)))];
}
function validateAgent(data, exists) {
  assertAllowedKeys(data, ["name", "businessName", "purpose", "readiness", "status", "config"]);
  assertNoSecrets(data);
  const result = {};
  if ("name" in data || !exists) result.name = cleanText4(data.name, 120, true);
  if ("businessName" in data) result.businessName = cleanText4(data.businessName, 160);
  if ("purpose" in data) result.purpose = cleanText4(data.purpose, 2e3);
  if ("readiness" in data) {
    const readiness = Number(data.readiness);
    if (!Number.isInteger(readiness) || readiness < 0 || readiness > 9) throw new Error("INVALID_REQUEST");
    result.readiness = readiness;
  }
  if ("status" in data) {
    const status = cleanText4(data.status, 20);
    if (!["draft", "active", "paused"].includes(status)) throw new Error("INVALID_REQUEST");
    result.status = status;
  }
  if ("config" in data) result.config = object(data.config);
  return result;
}
function validateAutomation(data, exists) {
  assertAllowedKeys(data, ["name", "trigger", "action", "actionConfig", "status"]);
  const result = {};
  if ("name" in data || !exists) result.name = cleanText4(data.name, 120, true);
  if ("trigger" in data || !exists) {
    const trigger = cleanText4(data.trigger, 100, true);
    if (!triggerOptions.has(trigger)) throw new Error("INVALID_REQUEST");
    result.trigger = trigger;
  }
  if ("action" in data || !exists) {
    const action = cleanText4(data.action, 100, true);
    if (!actionOptions.has(action)) throw new Error("INVALID_REQUEST");
    result.action = action;
  }
  if ("actionConfig" in data || !exists) {
    const config = data.actionConfig === void 0 ? {} : object(data.actionConfig);
    assertAllowedKeys(config, ["tag", "taskTitle", "delayMinutes", "memberId", "memberName", "notificationTitle"]);
    assertNoSecrets(config);
    result.actionConfig = config;
  }
  if ("status" in data || !exists) {
    const status = cleanText4(data.status ?? "draft", 20, true);
    if (!automationStatuses.has(status)) throw new Error("INVALID_REQUEST");
    result.status = status;
  }
  return result;
}
function validateContact(data, exists) {
  assertAllowedKeys(data, ["name", "handle", "profilePhotoUrl", "locale", "timezone", "sourceProvider", "channels", "tags", "customFields"]);
  assertNoSecrets(data);
  const result = {};
  if ("name" in data || !exists) result.name = cleanText4(data.name, 160, true);
  for (const key of ["handle", "profilePhotoUrl", "locale", "timezone", "sourceProvider"]) if (key in data) result[key] = cleanText4(data[key], key === "profilePhotoUrl" ? 2e3 : 200);
  if ("channels" in data) result.channels = stringList(data.channels, 30, 100);
  if ("tags" in data) result.tags = stringList(data.tags, 100, 80);
  if ("customFields" in data) result.customFields = object(data.customFields);
  return result;
}
function validateCatalogItem(data, exists) {
  assertAllowedKeys(data, ["name", "kind", "description", "priceCentavos", "quoteOnly", "stock", "variants", "imageUrl", "active"]);
  const result = {};
  if ("name" in data || !exists) result.name = cleanText4(data.name, 120, true);
  if ("kind" in data || !exists) {
    const kind = cleanText4(data.kind, 20, true);
    if (!["service", "product", "material"].includes(kind)) throw new Error("INVALID_REQUEST");
    result.kind = kind;
  }
  for (const key of ["priceCentavos", "stock"]) if (key in data) {
    const number = Number(data[key]);
    if (!Number.isInteger(number) || number < (key === "stock" ? -1 : 0) || number > 1e9) throw new Error("INVALID_REQUEST");
    result[key] = number;
  }
  for (const key of ["quoteOnly", "active"]) if (key in data) {
    if (typeof data[key] !== "boolean") throw new Error("INVALID_REQUEST");
    result[key] = data[key];
  }
  if ("description" in data) result.description = cleanText4(data.description, 5e3);
  if ("variants" in data) result.variants = stringList(data.variants, 50, 120);
  if ("imageUrl" in data) {
    const imageUrl = cleanText4(data.imageUrl, 2e3);
    if (imageUrl && !/^https:\/\//i.test(imageUrl)) throw new Error("INVALID_REQUEST");
    result.imageUrl = imageUrl;
  }
  return result;
}
function validateTask(data) {
  assertAllowedKeys(data, ["status", "dueAt", "title"]);
  const result = {};
  if ("status" in data) {
    const status = cleanText4(data.status, 20, true);
    if (!["open", "completed"].includes(status)) throw new Error("INVALID_REQUEST");
    result.status = status;
  }
  if ("dueAt" in data) result.dueAt = timestampOrEmpty(data.dueAt);
  if ("title" in data) result.title = cleanText4(data.title, 160, true);
  if (!Object.keys(result).length) throw new Error("INVALID_REQUEST");
  return result;
}
function validatedData(resource, data, exists) {
  const value = object(data);
  if (resource === "workspace") {
    assertAllowedKeys(value, ["name"]);
    return { name: cleanText4(value.name, 120, true) };
  }
  if (resource === "agents") return validateAgent(value, exists);
  if (resource === "automations") return validateAutomation(value, exists);
  if (resource === "contacts") return validateContact(value, exists);
  if (resource === "catalogItems") return validateCatalogItem(value, exists);
  if (resource === "tasks") return validateTask(value);
  throw new Error("RESOURCE_READ_ONLY");
}
function firestoreFields(value) {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonToFirestoreValue(item)]));
}
async function planOperation(projectId, accessToken, workspaceId, operation) {
  const definition = resources[operation.resource];
  if (!definition || !definition.mutable?.includes(operation.action)) throw new Error(definition ? "RESOURCE_READ_ONLY" : "RESOURCE_NOT_FOUND");
  const id = operation.resource === "workspace" ? workspaceId : safeId2(operation.id);
  const path = resourcePath(workspaceId, operation.resource, operation.resource === "workspace" ? "" : id);
  const current = await getDocument(projectId, accessToken, path);
  if (operation.action === "delete") {
    if (!current) throw new Error("RESOURCE_NOT_FOUND");
    return { resource: operation.resource, action: operation.action, id, effect: "delete", path, current: documentJson(current), desired: null, updateTime: current.updateTime || "" };
  }
  if (operation.action === "update" && !current) throw new Error("RESOURCE_NOT_FOUND");
  const desired = validatedData(operation.resource, operation.data, Boolean(current));
  return { resource: operation.resource, action: operation.action, id, effect: current ? "update" : "create", path, current: documentJson(current), desired, updateTime: current?.updateTime || "" };
}
async function planControlChanges(projectId, accessToken, workspaceId, operations) {
  if (!Array.isArray(operations) || !operations.length || operations.length > 20) throw new Error("INVALID_REQUEST");
  if (JSON.stringify(operations).length > 9e5) throw new Error("REQUEST_TOO_LARGE");
  const planned = [];
  for (const rawOperation of operations) planned.push(await planOperation(projectId, accessToken, workspaceId, object(rawOperation)));
  return { valid: true, operations: planned.map(({ path: _path, updateTime: _updateTime, ...operation }) => operation), creates: planned.filter((item) => item.effect === "create").length, updates: planned.filter((item) => item.effect === "update").length, deletes: planned.filter((item) => item.effect === "delete").length, _planned: planned };
}
async function applyControlChanges(projectId, accessToken, workspaceId, actorId, requestIdValue, operations) {
  const requestId = cleanText4(requestIdValue, 128);
  if (!/^[A-Za-z0-9_-]{12,128}$/.test(requestId)) throw new Error("INVALID_REQUEST");
  const plan = await planControlChanges(projectId, accessToken, workspaceId, operations);
  const fingerprint = await stableId("orin-control-v1", workspaceId, JSON.stringify(operations));
  const mutationId = await stableId("orin-control-mutation", workspaceId, actorId, requestId);
  const reservationPath = `outboundRequests/control_${mutationId}`;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const writes = [{
    update: { name: documentName(projectId, reservationPath), fields: { workspaceId: stringValue(workspaceId), actorId: stringValue(actorId), fingerprint: stringValue(fingerprint), state: stringValue("applied"), createdAt: timestampValue(now), updatedAt: timestampValue(now) } },
    currentDocument: { exists: false }
  }];
  for (const [index, operation] of plan._planned.entries()) {
    if (operation.effect === "delete") {
      writes.push({ delete: documentName(projectId, operation.path), ...operation.updateTime ? { currentDocument: { updateTime: operation.updateTime } } : {} });
    } else {
      const fields = firestoreFields(operation.desired || {});
      fields.updatedBy = stringValue(actorId);
      fields.updatedAt = timestampValue(now);
      if (operation.effect === "create") {
        fields.createdBy = stringValue(actorId);
        fields.createdAt = timestampValue(now);
      }
      writes.push({
        update: { name: documentName(projectId, operation.path), fields },
        ...operation.effect === "update" ? { updateMask: { fieldPaths: Object.keys(fields) } } : {},
        currentDocument: operation.effect === "create" ? { exists: false } : operation.updateTime ? { updateTime: operation.updateTime } : { exists: true }
      });
    }
    const eventId2 = await stableId("orin-control-event", mutationId, String(index));
    writes.push({ update: { name: documentName(projectId, `workspaces/${workspaceId}/events/control_${eventId2}`), fields: { type: stringValue("control.applied"), status: stringValue("succeeded"), resource: stringValue(operation.resource), action: stringValue(operation.action), resourceId: stringValue(operation.id), actorUserId: stringValue(actorId), occurredAt: timestampValue(now), value: integerValue(0) } }, currentDocument: { exists: false } });
  }
  const accepted = await commitWrites(projectId, accessToken, writes, true);
  if (!accepted) {
    const existing = await getDocument(projectId, accessToken, reservationPath);
    if (existing?.fields?.fingerprint?.stringValue === fingerprint && existing.fields?.state?.stringValue === "applied") return { ok: true, duplicate: true, requestId, ...withoutPrivatePlan(plan) };
    throw new Error("CONTROL_CONFLICT");
  }
  return { ok: true, duplicate: false, requestId, ...withoutPrivatePlan(plan) };
}
function withoutPrivatePlan(plan) {
  const { _planned: _ignored, ...result } = plan;
  return result;
}

// server/orin-api.ts
var readScopes = ["workspace:read", "inbox:read", "analytics:read", "publishing:read"];
var automationScopes = [...readScopes, "publishing:write"];
var developerScopes = [
  ...automationScopes,
  "workspace:write",
  "agents:read",
  "agents:write",
  "contacts:read",
  "contacts:write",
  "inbox:write",
  "automations:read",
  "automations:write",
  "commerce:read",
  "commerce:write",
  "communications:read",
  "communications:write",
  "integrations:read",
  "integrations:write",
  "team:read",
  "team:write"
];
var queryValue8 = (value) => Array.isArray(value) ? value[0] || "" : value || "";
var clean4 = (value, maximum = 500) => typeof value === "string" ? value.trim().slice(0, maximum) : "";
var stringArray2 = (document, name) => (document?.fields?.[name]?.arrayValue?.values || []).flatMap((value) => value.stringValue ? [value.stringValue] : []);
var fieldNumber2 = (document, name) => {
  const value = Number(document?.fields?.[name]?.doubleValue ?? document?.fields?.[name]?.integerValue ?? 0);
  return Number.isFinite(value) ? value : 0;
};
function bodyOf4(req) {
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
}
async function requireOwner(req, workspaceId) {
  const account = await verifyFirebaseAccount(req);
  const { projectId, accessToken } = await googleAccessToken();
  await requireWorkspaceRole(projectId, accessToken, workspaceId, account.localId, ["owner"]);
  return { account, projectId, accessToken };
}
async function listKeys(req, workspaceId) {
  const { projectId, accessToken } = await requireOwner(req, workspaceId);
  const documents = await listDocuments(projectId, accessToken, `workspaces/${workspaceId}/apiKeys`, 50);
  return documents.map((document) => ({
    id: document.name?.split("/").pop() || "",
    name: fieldString(document, "name"),
    hint: fieldString(document, "hint"),
    scopes: stringArray2(document, "scopes"),
    revoked: fieldBoolean(document, "revoked"),
    createdAt: fieldTimestamp(document, "createdAt"),
    lastUsedAt: fieldTimestamp(document, "lastUsedAt"),
    usageCount: fieldInteger(document, "usageCount")
  })).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}
async function createKey(req, workspaceId, body) {
  const { account, projectId, accessToken } = await requireOwner(req, workspaceId);
  const name = clean4(body.name, 80) || "ORIN CLI";
  const mode = body.mode === "developer" ? "developer" : body.mode === "automation" ? "automation" : "read";
  const scopes = mode === "developer" ? developerScopes : mode === "automation" ? automationScopes : readScopes;
  const idBytes = crypto.getRandomValues(new Uint8Array(10));
  const secretBytes = crypto.getRandomValues(new Uint8Array(32));
  const keyId = bytesToBase64Url(idBytes);
  const apiKey = `orin_live_${keyId}_${bytesToBase64Url(secretBytes)}`;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const fields = {
    keyId: stringValue(keyId),
    name: stringValue(name),
    mode: stringValue(mode),
    hint: stringValue(`orin_live_${keyId.slice(0, 6)}\u2026${apiKey.slice(-4)}`),
    scopes: stringArrayValue(scopes),
    revoked: booleanValue(false),
    createdBy: stringValue(account.localId),
    createdAt: timestampValue(now),
    updatedAt: timestampValue(now),
    usageCount: integerValue(0)
  };
  await commitWrites(projectId, accessToken, [
    { update: { name: documentName(projectId, `workspaces/${workspaceId}/apiKeys/${keyId}`), fields }, currentDocument: { exists: false } },
    { update: { name: documentName(projectId, `orinApiKeyRoutes/${keyId}`), fields: { ...fields, keyHash: stringValue(await hashOrinApiKey(apiKey)), workspaceId: stringValue(workspaceId) } }, currentDocument: { exists: false } }
  ], true);
  return { id: keyId, name, apiKey, hint: fields.hint.stringValue, scopes, createdAt: now };
}
async function revokeKey(req, workspaceId, body) {
  const { projectId, accessToken } = await requireOwner(req, workspaceId);
  const keyId = clean4(body.keyId, 32);
  if (!/^[A-Za-z0-9_-]{12,24}$/.test(keyId)) throw new Error("INVALID_REQUEST");
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await commitWrites(projectId, accessToken, [
    { update: { name: documentName(projectId, `workspaces/${workspaceId}/apiKeys/${keyId}`), fields: { revoked: booleanValue(true), updatedAt: timestampValue(now) } }, updateMask: { fieldPaths: ["revoked", "updatedAt"] }, currentDocument: { exists: true } },
    { update: { name: documentName(projectId, `orinApiKeyRoutes/${keyId}`), fields: { revoked: booleanValue(true), updatedAt: timestampValue(now) } }, updateMask: { fieldPaths: ["revoked", "updatedAt"] }, currentDocument: { exists: true } }
  ]);
  return { revoked: keyId };
}
async function workspaceStatus(projectId, accessToken, workspaceId) {
  const [workspace, agents, connections] = await Promise.all([
    getDocument(projectId, accessToken, `workspaces/${workspaceId}`),
    listDocuments(projectId, accessToken, `workspaces/${workspaceId}/agents`, 100),
    listDocuments(projectId, accessToken, `workspaces/${workspaceId}/connections`, 100)
  ]);
  if (!workspace) throw new Error("FORBIDDEN");
  return {
    id: workspaceId,
    name: fieldString(workspace, "name") || "ORIN AI workspace",
    plan: fieldString(workspace, "plan") || "starter",
    agents: agents.map((agent) => ({ id: agent.name?.split("/").pop() || "", name: fieldString(agent, "name"), status: fieldString(agent, "status"), readiness: fieldInteger(agent, "readiness") })),
    connections: connections.map((connection) => ({ provider: fieldString(connection, "provider"), name: fieldString(connection, "displayName"), status: fieldString(connection, "status"), health: fieldString(connection, "health") }))
  };
}
async function inbox(projectId, accessToken, workspaceId) {
  const conversations = await listDocuments(projectId, accessToken, `workspaces/${workspaceId}/conversations`, 100);
  return conversations.map((conversation) => ({
    id: conversation.name?.split("/").pop() || "",
    customer: fieldString(conversation, "contactName") || "Customer",
    channel: fieldString(conversation, "channel"),
    account: fieldString(conversation, "accountName"),
    preview: fieldString(conversation, "preview"),
    status: fieldString(conversation, "status") || "open",
    priority: fieldString(conversation, "priority") || "normal",
    unreadCount: fieldInteger(conversation, "unreadCount"),
    updatedAt: fieldTimestamp(conversation, "updatedAt")
  })).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}
async function campaigns(projectId, accessToken, workspaceId) {
  const posts = await listDocuments(projectId, accessToken, `workspaces/${workspaceId}/socialPosts`, 100);
  return posts.map((post) => ({
    id: post.name?.split("/").pop() || "",
    text: fieldString(post, "text"),
    mediaUrl: fieldString(post, "mediaUrl"),
    status: fieldString(post, "status"),
    scheduledAt: fieldTimestamp(post, "scheduledAt"),
    recurrence: fieldString(post, "recurrence") || "none",
    runNumber: fieldInteger(post, "runNumber") || 1,
    maxRuns: fieldInteger(post, "maxRuns") || 1,
    targets: (() => {
      try {
        return JSON.parse(fieldString(post, "targetsJson"));
      } catch {
        return [];
      }
    })()
  })).sort((left, right) => right.scheduledAt.localeCompare(left.scheduledAt));
}
async function logs(projectId, accessToken, workspaceId, requestedLimit) {
  const maximum = Math.min(200, Math.max(1, Number(requestedLimit) || 50));
  const events = await queryDocuments(projectId, accessToken, `workspaces/${workspaceId}`, {
    from: [{ collectionId: "events" }],
    orderBy: [{ field: { fieldPath: "occurredAt" }, direction: "DESCENDING" }],
    limit: maximum
  });
  return events.map((event) => ({
    id: event.name?.split("/").pop() || "",
    type: fieldString(event, "type") || "activity",
    status: fieldString(event, "status"),
    provider: fieldString(event, "provider"),
    channel: fieldString(event, "channel"),
    model: fieldString(event, "model"),
    feature: fieldString(event, "feature"),
    errorCode: fieldString(event, "errorCode"),
    agentId: fieldString(event, "agentId"),
    conversationId: fieldString(event, "conversationId"),
    contactId: fieldString(event, "contactId"),
    inputTokens: fieldInteger(event, "inputTokens"),
    outputTokens: fieldInteger(event, "outputTokens"),
    latencyMs: fieldInteger(event, "latencyMs"),
    estimatedCostUsd: fieldNumber2(event, "estimatedCostUsd"),
    costStatus: fieldString(event, "costStatus"),
    occurredAt: fieldTimestamp(event, "occurredAt")
  }));
}
async function handleOrinApi(req) {
  const action = clean4(queryValue8(req.query?.action), 40) || "status";
  const body = bodyOf4(req);
  const workspaceId = clean4(body.workspaceId || queryValue8(req.query?.workspaceId), 200);
  if (action === "keys") {
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(workspaceId)) throw new Error("INVALID_REQUEST");
    if (req.method === "GET") return { ok: true, keys: await listKeys(req, workspaceId) };
    if (req.method === "POST") return { ok: true, key: await createKey(req, workspaceId, body) };
    if (req.method === "DELETE") return { ok: true, ...await revokeKey(req, workspaceId, body) };
    throw new Error("METHOD_NOT_ALLOWED");
  }
  const resource = clean4(queryValue8(req.query?.resource), 60);
  const resourceScope = {
    agents: "agents:read",
    knowledgeSources: "agents:read",
    contacts: "contacts:read",
    conversations: "inbox:read",
    messages: "inbox:read",
    notes: "inbox:read",
    automations: "automations:read",
    automationRuns: "automations:read",
    tasks: "automations:read",
    followUps: "automations:read",
    catalogItems: "commerce:read",
    orders: "commerce:read",
    communicationDeliveries: "communications:read",
    connections: "integrations:read",
    members: "team:read",
    notifications: "team:read",
    socialPosts: "publishing:read",
    socialDeliveries: "publishing:read",
    usageMeters: "analytics:read",
    events: "analytics:read",
    apiKeys: "workspace:write",
    workspace: "workspace:read"
  };
  const requiredScope = action === "resource" ? resourceScope[resource] || "workspace:read" : action === "plan" || action === "apply" ? "workspace:write" : action === "inbox" ? "inbox:read" : action === "analytics" || action === "logs" ? "analytics:read" : action === "campaigns" ? "publishing:read" : "workspace:read";
  const principal = await authorizeOrinApiKey(req, requiredScope);
  const { projectId, accessToken } = await googleAccessToken();
  if (action === "schema" && req.method === "GET") return { ok: true, controlPlane: controlPlaneManifest };
  if (action === "resource" && req.method === "GET") return {
    ok: true,
    ...await readControlResource(projectId, accessToken, principal.workspaceId, resource, clean4(queryValue8(req.query?.id), 200), clean4(queryValue8(req.query?.parentId), 200), Number(queryValue8(req.query?.limit)) || 100)
  };
  if (action === "plan" && req.method === "POST") {
    const plan = await planControlChanges(projectId, accessToken, principal.workspaceId, body.operations);
    const { _planned: _private, ...result } = plan;
    return { ok: true, plan: result };
  }
  if (action === "apply" && req.method === "POST") return applyControlChanges(projectId, accessToken, principal.workspaceId, `api_${principal.keyId}`, body.requestId, body.operations);
  if (action === "status" && req.method === "GET") return { ok: true, workspace: await workspaceStatus(projectId, accessToken, principal.workspaceId) };
  if (action === "inbox" && req.method === "GET") return { ok: true, conversations: await inbox(projectId, accessToken, principal.workspaceId) };
  if (action === "campaigns" && req.method === "GET") return { ok: true, campaigns: await campaigns(projectId, accessToken, principal.workspaceId) };
  if (action === "analytics" && req.method === "GET") return { ok: true, summary: await loadAnalyticsSummary(projectId, accessToken, principal.workspaceId, queryValue8(req.query?.days), queryValue8(req.query?.timezoneOffset)) };
  if (action === "logs" && req.method === "GET") return { ok: true, logs: await logs(projectId, accessToken, principal.workspaceId, queryValue8(req.query?.limit)) };
  throw new Error("METHOD_NOT_ALLOWED");
}

// server/shopify-dispatch.ts
function queryValue9(value) {
  return Array.isArray(value) ? value[0] || "" : value || "";
}
async function handler11(req, res) {
  const action = queryValue9(req.query?.action);
  const provider = queryValue9(req.query?.provider);
  if (provider === "orin") {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      return res.status(200).json(await handleOrinApi(req));
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : "REQUEST_FAILED";
      const status = error === "UNAUTHENTICATED" ? 401 : error === "FORBIDDEN" ? 403 : error === "RATE_LIMITED" ? 429 : error === "METHOD_NOT_ALLOWED" ? 405 : error === "RESOURCE_NOT_FOUND" ? 404 : error === "CONTROL_CONFLICT" ? 409 : error === "REQUEST_TOO_LARGE" ? 413 : ["INVALID_REQUEST", "RESOURCE_READ_ONLY", "PARENT_REQUIRED", "SECRET_FIELD_FORBIDDEN"].includes(error) ? 400 : error.startsWith("SERVER_") ? 503 : 500;
      return res.status(status).json({ ok: false, error });
    }
  }
  if (provider === "commerce") {
    res.setHeader("Cache-Control", "no-store");
    try {
      return res.status(200).json(await handleCommerce(req, action));
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : "COMMERCE_REQUEST_FAILED";
      if (error === "UNAUTHENTICATED") return res.status(401).json({ ok: false, error: "Sign in again to continue." });
      if (error === "FORBIDDEN") return res.status(403).json({ ok: false, error: "Your workspace role cannot make this change." });
      if (error === "PAYMONGO_REJECTED_CREDENTIALS") return res.status(400).json({ ok: false, error: "PayMongo rejected that secret API key." });
      if (["PAYMONGO_UNAVAILABLE", "AUTH_SERVICE_UNAVAILABLE", "SERVER_STORAGE_NOT_CONFIGURED", "SERVER_STORAGE_AUTH_FAILED"].includes(error)) return res.status(503).json({ ok: false, error: "The secure connection service is temporarily unavailable." });
      if (error === "ORDER_NOT_FOUND") return res.status(404).json({ ok: false, error: "That order no longer exists." });
      const messages = {
        INVALID_CATALOG_PRICE: "Enter a price of at least \u20B11, or choose quotation only.",
        INVALID_CATALOG_STOCK: "Stock must be blank for unlimited or a whole number of zero or more.",
        INVALID_CATALOG_IMAGE: "Use a public HTTPS image URL.",
        INVALID_PAYMONGO_CREDENTIALS: "Enter a PayMongo secret API key and the signing secret for this webhook.",
        INVALID_GCASH_ACCOUNT: "Enter both the GCash account name and an 11-digit Philippine mobile number.",
        ORDER_STATUS_INVALID: "Only a pending native GCash order can be manually marked paid."
      };
      return res.status(error === "METHOD_NOT_ALLOWED" ? 405 : 400).json({ ok: false, error: messages[error] || "Check the submitted commerce details." });
    }
  }
  if (provider === "communications") {
    res.setHeader("Cache-Control", "no-store");
    try {
      return res.status(200).json(await handleCommunications(req, action));
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : "COMMUNICATIONS_REQUEST_FAILED";
      const status = error === "UNAUTHENTICATED" ? 401 : error === "FORBIDDEN" ? 403 : error === "METHOD_NOT_ALLOWED" ? 405 : error.includes("PROVIDER_") ? 422 : 400;
      return res.status(status).json({ ok: false, error });
    }
  }
  if (provider === "social") {
    res.setHeader("Cache-Control", "no-store");
    try {
      return res.status(200).json(await handleSocial(req, action));
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : "SOCIAL_REQUEST_FAILED";
      const status = error === "UNAUTHENTICATED" ? 401 : error === "FORBIDDEN" ? 403 : error === "METHOD_NOT_ALLOWED" ? 405 : error.includes("PROVIDER_") || error.includes("MEDIA_") ? 422 : 400;
      return res.status(status).json({ ok: false, error });
    }
  }
  if (provider === "analytics") {
    if (action === "summary") return handler10(req, res);
    res.setHeader("Cache-Control", "no-store");
    return res.status(404).json({ ok: false, error: "Analytics route not found" });
  }
  if (provider === "lazada") {
    if (action === "start") return handler6(req, res);
    if (action === "callback") return handler4(req, res);
    if (action === "connect") return handler5(req, res);
    res.setHeader("Cache-Control", "no-store");
    return res.status(404).json({ ok: false, error: "Lazada route not found" });
  }
  if (provider === "shopee") {
    if (action === "start") return handler9(req, res);
    if (action === "callback") return handler7(req, res);
    if (action === "connect") return handler8(req, res);
    res.setHeader("Cache-Control", "no-store");
    return res.status(404).json({ ok: false, error: "Shopee route not found" });
  }
  if (action === "start") return handler3(req, res);
  if (action === "callback") return handler(req, res);
  if (action === "connect") return handler2(req, res);
  res.setHeader("Cache-Control", "no-store");
  return res.status(404).json({ ok: false, error: "Shopify route not found" });
}
export {
  handler11 as default
};
