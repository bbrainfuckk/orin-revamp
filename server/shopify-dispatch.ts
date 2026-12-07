import callback from './shopify-callback';
import connect from './shopify-connect';
import start from './shopify-start';
import lazadaCallback from './lazada-callback';
import lazadaConnect from './lazada-connect';
import lazadaStart from './lazada-start';
import shopeeCallback from './shopee-callback';
import shopeeConnect from './shopee-connect';
import shopeeStart from './shopee-start';
import analyticsSummary from './analytics-summary';
import { handleSocial } from './social-dispatch';
import { handleCommunications } from './communications-dispatch';
import { handleCommerce } from './commerce';
import { handleOrinApi } from './orin-api';
import { handleConnectionHealth, runDailyConnectionCheck, siteStatus } from './connection-health';

type ApiRequest = {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
};

type ApiResponse = {
  setHeader: (name: string, value: string) => void;
  status: (code: number) => ApiResponse;
  json: (payload: unknown) => void;
  end: (payload?: string) => void;
};

function queryValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] || '' : value || '';
}

// What each ORIN API error means, in words a developer can act on.
const orinErrors: Record<string, [number, string]> = {
  UNAUTHENTICATED: [401, 'The key is missing, wrong or revoked. Send it as "Authorization: Bearer orin_live_...".'],
  FORBIDDEN: [403, 'This key does not have the permission this request needs.'],
  RATE_LIMITED: [429, 'Too many requests for this key. Wait the number of seconds in Retry-After, then try again.'],
  METHOD_NOT_ALLOWED: [405, 'This address does not accept that method.'],
  RESOURCE_NOT_FOUND: [404, 'Nothing was found with that name or id.'],
  CONTROL_CONFLICT: [409, 'The record changed since it was read, or this requestId was already used for different changes.'],
  CONTACT_CONFLICT: [409, 'The email and the phone belong to two different contacts.'],
  REQUEST_TOO_LARGE: [413, 'The request body is too large.'],
  INVALID_REQUEST: [400, 'A field is missing, misspelled or has a value that is not allowed.'],
  RESOURCE_READ_ONLY: [400, 'This resource can be read but not changed through the API.'],
  PARENT_REQUIRED: [400, 'This resource needs a parentId.'],
  SECRET_FIELD_FORBIDDEN: [400, 'Secrets cannot be stored through this endpoint.'],
};

export default async function handler(req: ApiRequest, res: ApiResponse) {
  const action = queryValue(req.query?.action);
  const provider = queryValue(req.query?.provider);
  if (provider === 'orin') {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Every reply carries an id, so one failed call can be traced when a customer reports it.
    const requestId = queryValue(req.headers?.['x-vercel-id']) || crypto.randomUUID();
    res.setHeader('X-Request-Id', requestId);
    try { return res.status(200).json(await handleOrinApi(req, (name, value) => res.setHeader(name, value))); }
    catch (cause) {
      const known = cause instanceof Error && (cause.message in orinErrors || cause.message.startsWith('SERVER_') || cause.message === 'AUTH_SERVICE_UNAVAILABLE');
      const error = known ? (cause as Error).message : 'REQUEST_FAILED';
      const unavailable = error.startsWith('SERVER_') || error === 'AUTH_SERVICE_UNAVAILABLE';
      const [status, message] = orinErrors[error] || (unavailable ? [503, 'ORIN could not reach its storage. Try again in a moment.'] : [500, 'Something went wrong on our side. Send us the requestId.']);
      const rateLimit = (cause as { rateLimit?: { limit: number; remaining: number; resetSeconds: number } }).rateLimit;
      if (rateLimit) {
        res.setHeader('Retry-After', String(rateLimit.resetSeconds));
        res.setHeader('X-RateLimit-Limit', String(rateLimit.limit));
        res.setHeader('X-RateLimit-Remaining', '0');
        res.setHeader('X-RateLimit-Reset', String(rateLimit.resetSeconds));
      }
      return res.status(status).json({ ok: false, error, message, requestId });
    }
  }
  if (provider === 'health') {
    // Tests every connected service with its saved sign-in and says which ones still work.
    if (req.method === 'GET') {
      // Public and holds nothing private. The short cache keeps a flood of calls away from the database.
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=30');
      const status = await siteStatus().catch(() => ({ ok: false, scheduler: 'storage_unavailable', checkedAt: new Date().toISOString() }));
      return res.status(status.ok ? 200 : 503).json(status);
    }
    res.setHeader('Cache-Control', 'no-store');
    try { return res.status(200).json(await handleConnectionHealth(req)); }
    catch (cause) {
      const error = cause instanceof Error ? cause.message : '';
      const status = error === 'UNAUTHENTICATED' ? 401 : error === 'FORBIDDEN' ? 403 : error === 'METHOD_NOT_ALLOWED' ? 405 : error === 'INVALID_REQUEST' ? 400 : 503;
      return res.status(status).json({ ok: false, error: status === 401 ? 'Sign in again to continue.' : status === 403 ? 'Your workspace role cannot test connections.' : 'The connection test could not run. Try again in a moment.' });
    }
  }
  if (provider === 'commerce') {
    res.setHeader('Cache-Control', 'no-store');
    try { return res.status(200).json(await handleCommerce(req, action)); }
    catch (cause) {
      const error = cause instanceof Error ? cause.message : 'COMMERCE_REQUEST_FAILED';
      if (error === 'UNAUTHENTICATED') return res.status(401).json({ ok: false, error: 'Sign in again to continue.' });
      if (error === 'FORBIDDEN') return res.status(403).json({ ok: false, error: 'Your workspace role cannot make this change.' });
      if (error === 'PAYMONGO_REJECTED_CREDENTIALS') return res.status(400).json({ ok: false, error: 'PayMongo rejected that secret API key.' });
      if (['PAYMONGO_UNAVAILABLE', 'AUTH_SERVICE_UNAVAILABLE', 'SERVER_STORAGE_NOT_CONFIGURED', 'SERVER_STORAGE_AUTH_FAILED'].includes(error)) return res.status(503).json({ ok: false, error: 'The secure connection service is temporarily unavailable.' });
      if (error === 'ORDER_NOT_FOUND') return res.status(404).json({ ok: false, error: 'That order no longer exists.' });
      const messages: Record<string, string> = {
        INVALID_CATALOG_PRICE: 'Enter a price of at least ₱1, or choose quotation only.',
        INVALID_CATALOG_STOCK: 'Stock must be blank for unlimited or a whole number of zero or more.',
        INVALID_CATALOG_IMAGE: 'Use a public HTTPS image URL.',
        INVALID_PAYMONGO_CREDENTIALS: 'Enter a PayMongo secret API key and the signing secret for this webhook.',
        INVALID_GCASH_ACCOUNT: 'Enter both the GCash account name and an 11-digit Philippine mobile number.',
        ORDER_STATUS_INVALID: 'Only a pending native GCash order can be manually marked paid.',
      };
      return res.status(error === 'METHOD_NOT_ALLOWED' ? 405 : 400).json({ ok: false, error: messages[error] || 'Check the submitted commerce details.' });
    }
  }
  if (provider === 'communications') {
    res.setHeader('Cache-Control', 'no-store');
    try { return res.status(200).json(await handleCommunications(req, action)); }
    catch (cause) { const error = cause instanceof Error ? cause.message : 'COMMUNICATIONS_REQUEST_FAILED'; const status = error === 'UNAUTHENTICATED' ? 401 : error === 'FORBIDDEN' ? 403 : error === 'METHOD_NOT_ALLOWED' ? 405 : error.includes('PROVIDER_') ? 422 : 400; return res.status(status).json({ ok: false, error }); }
  }
  if (provider === 'social') {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const startedAt = Date.now();
      const result = await handleSocial(req, action);
      // The scheduler's once-a-minute call (its secret was checked just above) also runs the daily connection test,
      // unless sending the due posts already used up most of this call's time.
      if (action === 'sweep' && Date.now() - startedAt < 20_000) await runDailyConnectionCheck().catch(() => undefined);
      return res.status(200).json(result);
    }
    catch (cause) {
      const error = cause instanceof Error ? cause.message : 'SOCIAL_REQUEST_FAILED';
      const status = error === 'UNAUTHENTICATED' ? 401 : error === 'FORBIDDEN' ? 403 : error === 'METHOD_NOT_ALLOWED' ? 405 : error.includes('PROVIDER_') || error.includes('MEDIA_') ? 422 : 400;
      return res.status(status).json({ ok: false, error });
    }
  }
  if (provider === 'analytics') {
    if (action === 'summary') return analyticsSummary(req, res);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).json({ ok: false, error: 'Analytics route not found' });
  }
  if (provider === 'lazada') {
    if (action === 'start') return lazadaStart(req, res);
    if (action === 'callback') return lazadaCallback(req, res);
    if (action === 'connect') return lazadaConnect(req, res);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).json({ ok: false, error: 'Lazada route not found' });
  }
  if (provider === 'shopee') {
    if (action === 'start') return shopeeStart(req, res);
    if (action === 'callback') return shopeeCallback(req, res);
    if (action === 'connect') return shopeeConnect(req, res);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).json({ ok: false, error: 'Shopee route not found' });
  }
  if (action === 'start') return start(req, res);
  if (action === 'callback') return callback(req, res);
  if (action === 'connect') return connect(req, res);
  res.setHeader('Cache-Control', 'no-store');
  return res.status(404).json({ ok: false, error: 'Shopify route not found' });
}
