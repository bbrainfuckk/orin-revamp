import {
  commitWrites,
  documentName,
  firestoreDocumentToJson,
  getDocument,
  googleAccessToken,
  headerValue,
  integerValue,
  queryDocuments,
  stableId,
  stringValue,
  timestampValue,
  verifyFirebaseAccount,
} from '../server/server-data.js';

type LeadBody = {
  name?: string;
  business_name?: string;
  email?: string;
  ai_role?: string;
  configuration?: string;
  company_website?: string;
};

type ApiRequest = {
  method?: string;
  body?: LeadBody | string;
  headers?: Record<string, string | string[] | undefined>;
};

type ApiResponse = {
  setHeader: (name: string, value: string) => void;
  status: (code: number) => ApiResponse;
  json: (payload: unknown) => void;
};

type Lead = {
  name: string;
  business_name: string;
  email: string;
  ai_role: string;
  configuration: string;
  source: string;
  submitted_at: string;
};

const OWNER_EMAIL = 'msarvillan@gmail.com';
const LEADS_PER_HOUR = 5;

const clean = (value: unknown, maxLength: number) =>
  typeof value === 'string' ? value.trim().slice(0, maxLength) : '';

// Leads are kept in Firestore so a brief is never lost, even with no sheet
// webhook configured. Only the server and the workspace owner can read them.
async function storeLead(req: ApiRequest, lead: Lead) {
  const { projectId, accessToken } = await googleAccessToken();
  const ip = headerValue(req, 'x-forwarded-for').split(',')[0].trim() || 'unknown';
  const hour = Math.floor(Date.now() / 3_600_000);
  const ratePath = `outboundRateLimits/lead_${await stableId('site-lead-rate', ip, String(hour))}`;
  const firstThisHour = await commitWrites(projectId, accessToken, [{
    update: { name: documentName(projectId, ratePath), fields: {
      count: integerValue(1),
      expiresAt: timestampValue(new Date((hour + 2) * 3_600_000).toISOString()),
    } },
    currentDocument: { exists: false },
  }], true);
  if (!firstThisHour) {
    const bucket = await getDocument(projectId, accessToken, ratePath);
    if (Number(bucket?.fields?.count?.integerValue || 0) >= LEADS_PER_HOUR) throw new Error('RATE_LIMIT');
    await commitWrites(projectId, accessToken, [{
      transform: { document: documentName(projectId, ratePath), fieldTransforms: [{ fieldPath: 'count', increment: integerValue(1) }] },
    }]);
  }
  // One document per email per day: a resubmitted brief replaces the earlier one.
  const leadId = await stableId('site-lead', lead.email, lead.submitted_at.slice(0, 10));
  await commitWrites(projectId, accessToken, [{
    update: { name: documentName(projectId, `siteLeads/${leadId}`), fields: {
      name: stringValue(lead.name),
      businessName: stringValue(lead.business_name),
      email: stringValue(lead.email),
      aiRole: stringValue(lead.ai_role),
      configuration: stringValue(lead.configuration),
      source: stringValue(lead.source),
      submittedAt: timestampValue(lead.submitted_at),
    } },
  }]);
}

async function forwardLead(lead: Lead) {
  const webhookUrl = process.env.SHEET_WEBHOOK_URL;
  if (!webhookUrl) return false;
  const delivery = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(lead),
    signal: AbortSignal.timeout(8_000),
  });
  if (!delivery.ok) throw new Error(`Lead webhook returned ${delivery.status}`);
  return true;
}

async function listLeads(req: ApiRequest, res: ApiResponse) {
  try {
    const account = await verifyFirebaseAccount(req);
    if (account.emailVerified !== true || (account.email || '').trim().toLowerCase() !== OWNER_EMAIL) {
      return res.status(403).json({ ok: false, error: 'Forbidden' });
    }
    const { projectId, accessToken } = await googleAccessToken();
    const documents = await queryDocuments(projectId, accessToken, '', {
      from: [{ collectionId: 'siteLeads' }],
      orderBy: [{ field: { fieldPath: 'submittedAt' }, direction: 'DESCENDING' }],
      limit: 50,
    });
    return res.status(200).json({ ok: true, leads: documents.map(firestoreDocumentToJson) });
  } catch (error) {
    const unauthenticated = error instanceof Error && error.message === 'UNAUTHENTICATED';
    return res.status(unauthenticated ? 401 : 424).json({ ok: false, error: unauthenticated ? 'Sign in first' : 'Leads could not be loaded' });
  }
}

export default async function handler(req: ApiRequest, res: ApiResponse) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'GET') return listLeads(req, res);

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  let body: LeadBody;
  try {
    body = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) ?? {};
  } catch {
    return res.status(400).json({ ok: false, error: 'Name and email are required' });
  }
  const name = clean(body.name, 120);
  const email = clean(body.email, 180).toLowerCase();

  // Honeypot field. Real visitors never see or fill this.
  if (clean(body.company_website, 200)) {
    return res.status(200).json({ ok: true });
  }

  if (!name || !email) {
    return res.status(400).json({ ok: false, error: 'Name and email are required' });
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'Enter a valid email address' });
  }

  const lead: Lead = {
    name,
    business_name: clean(body.business_name, 160),
    email,
    ai_role: clean(body.ai_role, 160),
    configuration: clean(body.configuration, 5000),
    source: 'orin.idra-ai.com',
    submitted_at: new Date().toISOString(),
  };

  const [stored, forwarded] = await Promise.allSettled([storeLead(req, lead), forwardLead(lead)]);
  if (stored.status === 'rejected' && stored.reason instanceof Error && stored.reason.message === 'RATE_LIMIT') {
    return res.status(429).json({ ok: false, error: 'Too many briefs from this connection. Please book a walkthrough instead.' });
  }
  const delivered = stored.status === 'fulfilled' || (forwarded.status === 'fulfilled' && forwarded.value);
  if (!delivered) {
    console.error('Lead delivery failed', stored.status === 'rejected' ? stored.reason : '', forwarded.status === 'rejected' ? forwarded.reason : '');
    return res.status(424).json({ ok: false, error: 'Lead delivery failed' });
  }
  return res.status(200).json({ ok: true });
}
