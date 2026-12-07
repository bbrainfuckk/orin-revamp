import { strict as assert } from 'node:assert';
import aiHandler from '../api/agents/ai';
import { aiProviderIds, customEndpoint, estimateProviderGenerationCost, firstUsableReply, generateRoutedAgentReply, getAiModelCatalog, probeAiCredential, type RoutedGeneration } from '../server/ai-router';
import { encryptJson } from '../server/server-data';
import { orinConversationPersona } from '../server/orin-persona';
import { extractKnowledgeText } from '../server/knowledge-import';
import { prismAnchorKey, qorxDocumentsFromConfig, qorxPromptBlock } from '../server/qorx-client';

assert.deepEqual(aiProviderIds, ['openai', 'anthropic', 'google', 'xai', 'openrouter', 'agentrouter', 'qwen', 'groq', 'cerebras', 'mistral', 'deepseek', 'mimo', 'custom']);
assert.equal((await getAiModelCatalog('cerebras'))[0]?.id, 'cerebras/gpt-oss-120b');
assert.equal(estimateProviderGenerationCost('qwen', 'qwen/qwen3.6-flash', 1_000_000, 1_000_000), 5);
assert.equal(estimateProviderGenerationCost('qwen', 'qwen/qwen3.6-flash', 1_000, 1_000), 0.00175);
assert.match(orinConversationPersona(), /Match the customer’s latest language/);
assert.match(orinConversationPersona(), /Never deceive, pressure/);
assert.equal(qorxDocumentsFromConfig({ knowledgeNotes: 'Approved fact', qorxDocumentation: 'Current catalog' }).length, 2);
assert.equal(prismAnchorKey('openai', 'gpt-test', 'stable'), prismAnchorKey('openai', 'gpt-test', 'stable'));
assert.notEqual(prismAnchorKey('openai', 'gpt-test', 'stable'), prismAnchorKey('anthropic', 'gpt-test', 'stable'));
assert.equal(qorxPromptBlock(null), '');
assert.match(qorxPromptBlock({ engine: 'qorx-og-void-rust', coverage: 'not_found', context: '', contextKey: '', indexedTokens: 10, usedTokens: 2, omittedTokens: 8, contextReductionX: 5, quarksUsed: 0, latencyMs: 1 }), /Do not guess/);
assert.equal(extractKnowledgeText('<title>Ignore</title><script>steal()</script><p>Approved price: ₱500</p>', 'text/html'), 'Ignore\nApproved price: ₱500');
assert.match(extractKnowledgeText('{"policy":"verified"}', 'application/json'), /"verified"/);

function responseCapture() {
  let code = 0;
  let payload: unknown;
  const response = {
    setHeader: () => undefined,
    status(value: number) { code = value; return response; },
    json(value: unknown) { payload = value; },
  };
  return { response, read: () => ({ code, payload }) };
}

const ai = responseCapture();
await aiHandler({ method: 'GET', headers: {}, query: { action: 'status', workspaceId: 'personal_attacker', agentId: 'agent_12345678' } }, ai.response);
assert.equal(ai.read().code, 401);
assert.deepEqual(ai.read().payload, { ok: false, error: 'Sign in again to manage AI models.' });

const followUp = responseCapture();
await aiHandler({ method: 'POST', headers: {}, query: { action: 'followup' }, body: { workspaceId: 'personal_attacker', followUpId: 'followup_12345678' } }, followUp.response);
assert.equal(followUp.read().code, 403);
assert.deepEqual(followUp.read().payload, { ok: false, error: 'Forbidden' });

const sweep = responseCapture();
await aiHandler({ method: 'POST', headers: {}, query: { action: 'sweep' }, body: {} }, sweep.response);
assert.equal(sweep.read().code, 403);
assert.deepEqual(sweep.read().payload, { ok: false, error: 'Forbidden' });

// An OpenAI model is told not to think, gets the reply limit under the name it accepts, and a setting it refuses is dropped and remembered.
const realFetch = globalThis.fetch;
const sent: Array<Record<string, unknown>> = [];
globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body));
  sent.push(body);
  return 'temperature' in body
    ? new Response(JSON.stringify({ error: { param: 'temperature', code: 'unsupported_value' } }), { status: 400 })
    : new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 });
}) as typeof fetch;
await probeAiCredential({ provider: 'openai', apiKey: 'test-key' }, 'openai/gpt-6-luna');
await probeAiCredential({ provider: 'openai', apiKey: 'test-key' }, 'openai/gpt-6-luna');
globalThis.fetch = realFetch;
assert.deepEqual(sent.map((body) => [body.model, body.max_completion_tokens, body.max_tokens, body.reasoning_effort, 'temperature' in body]), [
  ['gpt-6-luna', 16, undefined, 'none', true],
  ['gpt-6-luna', 16, undefined, 'none', false],
  ['gpt-6-luna', 16, undefined, 'none', false],
]);

// The route an AI was set to use gets one more try after a reply that is not the required JSON or a dropped request,
// only one, and none after a rate limit.
const usable = '{"reply":"Hi","needs_handoff":false,"reason":""}';
const called: string[] = [];
const route = (name: string, ...results: Array<string | Error>) => async (): Promise<RoutedGeneration> => {
  called.push(name);
  const next = results.shift();
  if (next instanceof Error) throw next;
  return { text: next || '', provider: 'qwen', model: name, inputTokens: 1, outputTokens: 1, latencyMs: 1, estimatedCostUsd: 0, priceKnown: true };
};
const quiet = console.warn;
console.warn = () => undefined;
assert.equal((await firstUsableReply([route('set', 'Sure! Here you go', usable), route('fallback', usable)])).generation?.model, 'set');
const dropped = await firstUsableReply([route('set', new Error('fetch failed'), new Error('fetch failed')), route('fallback', usable)]);
assert.deepEqual([dropped.generation?.model, dropped.lastError], ['fallback', 'fetch failed']);
assert.equal((await firstUsableReply([route('set', new Error('AI_RATE_LIMITED'), usable), route('fallback', usable)])).generation?.model, 'fallback');
assert.deepEqual(await firstUsableReply([route('set', 'no', 'no')]), { generation: null, parsed: null, lastError: '' });
console.warn = quiet;
assert.deepEqual(called, ['set', 'set', 'set', 'set', 'fallback', 'set', 'fallback', 'set', 'set']);

// With the workspace's own OpenAI key the model list holds only what that key can call in chat; without the key, or
// when OpenAI does not answer, it is the whole shared list.
let openAiAnswers = true;
const ownLists: Record<string, Array<Record<string, unknown>>> = {
  'api.openai.com': [{ id: 'gpt-6-luna' }, { id: 'gpt-5-codex' }, { id: 'text-embedding-3-small' }],
  'generativelanguage.googleapis.com': [{ id: 'models/gemini-test' }, { id: 'models/gemini-embedding-test' }],
  'api.anthropic.com': [{ id: 'claude-real-20260101', display_name: 'Claude Real' }],
  'api.x.ai': [{ id: 'grok-priced' }, { id: 'grok-own-only' }, { id: 'grok-2-image' }],
  'api.groq.com': [{ id: 'openai/gpt-oss-120b', context_window: 131_072 }, { id: 'whisper-large-v3' }, { id: 'meta-llama/llama-guard-4-12b' }],
  'api.mistral.ai': [{ id: 'mistral-small-latest', capabilities: { completion_chat: true } }, { id: 'mistral-small-latest', capabilities: { completion_chat: true } }, { id: 'mistral-embed', capabilities: { completion_chat: false } }],
  'api.deepseek.com': [{ id: 'deepseek-chat' }],
  '8.8.8.8': [{ id: 'llama-test' }],
};
const listHeaders: Record<string, Headers> = {};
globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
  const host = new URL(String(url)).host;
  listHeaders[host] = new Headers(init?.headers);
  if (host.includes('ai-gateway')) return new Response(JSON.stringify({ data: ['openai/gpt-6-luna', 'openai/gpt-6-luna-fast', 'openai/gpt-5-codex', 'anthropic/claude-test', 'google/gemini-test', 'google/gemini-gateway-only', 'xai/grok-priced'].map((id) => ({ id, name: id, type: 'language', pricing: { input: '0.000002' } })) }));
  return new Response(JSON.stringify({ data: ownLists[host] }), { status: host === 'api.openai.com' && !openAiAnswers ? 500 : 200 });
}) as typeof fetch;
const ids = async (provider: string, key = 'test-key', baseUrl = '') => (await getAiModelCatalog(provider, key, baseUrl)).map((model) => model.id);
assert.deepEqual(await ids('openai'), ['openai/gpt-6-luna']);
assert.equal((await ids('openai', '')).length, 3);
openAiAnswers = false;
assert.equal((await ids('openai')).length, 3);

// The other providers with their own key. Google keeps the shared entries the key lists; Anthropic, xAI, Groq, Mistral
// and DeepSeek show the provider's own chat models under the provider's own ids, with the shared price where one matches.
assert.deepEqual(await ids('google'), ['google/gemini-test']);
assert.deepEqual(await getAiModelCatalog('anthropic', 'test-key'), [{ id: 'anthropic/claude-real-20260101', name: 'Claude Real', provider: 'anthropic', contextWindow: 0, inputPrice: 0, outputPrice: 0 }]);
assert.deepEqual([listHeaders['api.anthropic.com'].get('x-api-key'), listHeaders['api.anthropic.com'].get('authorization')], ['test-key', null]);
assert.deepEqual((await getAiModelCatalog('xai', 'test-key')).map((model) => [model.id, model.inputPrice]), [['xai/grok-priced', 0.000002], ['xai/grok-own-only', 0]]);
assert.deepEqual(await getAiModelCatalog('groq', 'test-key'), [{ id: 'groq/openai/gpt-oss-120b', name: 'openai/gpt-oss-120b', provider: 'groq', contextWindow: 131_072, inputPrice: 0, outputPrice: 0 }]);
assert.deepEqual(await ids('mistral'), ['mistral/mistral-small-latest']);
assert.deepEqual(await ids('deepseek'), ['deepseek/deepseek-chat']);
assert.deepEqual(await ids('anthropic', ''), ['anthropic/claude-test']);

// A custom endpoint is only ever a public https address, and its models are the ones it lists.
for (const address of ['http://8.8.8.8/v1', 'https://localhost/v1', 'https://127.0.0.1/v1', 'https://10.0.0.5/v1', 'https://169.254.169.254/v1', 'https://user:secret@8.8.8.8/v1', 'https://8.8.8.8:8443/v1', 'https://8.8.8.8/v1?next=1', 'https://[::1]/v1', '']) {
  await assert.rejects(customEndpoint(address), /AI_ENDPOINT_INVALID/, address);
}
assert.equal(await customEndpoint(' https://8.8.8.8/v1/chat/completions/ '), 'https://8.8.8.8/v1');
assert.deepEqual(await ids('custom', 'test-key', 'https://8.8.8.8/v1'), ['custom/llama-test']);
await assert.rejects(ids('custom', '', 'https://8.8.8.8/v1'), /AI_CREDENTIAL_REQUIRED/);

// Its chat call goes to that address, refuses a redirect, and is asked once more without the JSON setting after a 400.
const customCalls: Array<[string, string | undefined, string, boolean, number]> = [];
globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body));
  customCalls.push([String(url), init?.redirect, body.model, 'response_format' in body, body.max_tokens]);
  return customCalls.length === 1 ? new Response('{}', { status: 400 }) : new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
}) as typeof fetch;
console.warn = () => undefined;
await probeAiCredential({ provider: 'custom', apiKey: 'test-key', baseUrl: 'https://8.8.8.8/v1' }, 'custom/llama-test');
assert.deepEqual(customCalls, [['https://8.8.8.8/v1/chat/completions', 'error', 'llama-test', true, 16], ['https://8.8.8.8/v1/chat/completions', 'error', 'llama-test', false, 16]]);

// A backup model on another connected key: when the first provider fails, the reply comes from the backup, sent with
// the backup provider's own key.
process.env.CONNECTOR_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
delete process.env.CEREBRAS_API_KEY;
const keysUsed: Array<string | null> = [];
globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
  const address = String(url);
  const vault = address.match(/connectorVault\/ai_([a-z]+)/);
  if (vault) {
    const sealed = await encryptJson({ provider: vault[1], apiKey: `${vault[1]}-key` }, process.env.CONNECTOR_ENCRYPTION_KEY!);
    return new Response(JSON.stringify({ fields: { ciphertext: { stringValue: sealed.ciphertext }, iv: { stringValue: sealed.iv } } }));
  }
  if (address.includes('/connections/ai_')) return new Response(JSON.stringify({ fields: { status: { stringValue: 'connected' } } }));
  if (address.includes('firestore')) return address.endsWith(':commit') ? new Response('{}') : new Response('{}', { status: 404 });
  keysUsed.push(new Headers(init?.headers).get('authorization'));
  if (address.includes('dashscope')) return new Response(JSON.stringify({ choices: [{ message: { content: usable } }] }));
  return new Response('{}', { status: address.includes('api.openai.com') ? 500 : 404 });
}) as typeof fetch;
const backedUp = await generateRoutedAgentReply({
  projectId: 'test-project', accessToken: 'test-token', workspaceId: 'workspace_12345678', agentId: 'agent_12345678', conversationId: 'conversation_1', feature: 'self-test',
  config: { aiMode: 'byok', aiProvider: 'openai', aiModel: 'openai/gpt-6-luna', aiFallbackModels: ['qwen/qwen3.6-flash'], aiAllowManagedFallback: false, aiDailyTokenLimit: 0 },
  system: 'Reply in JSON.', history: [], message: 'Hi',
});
assert.deepEqual([backedUp?.reply, backedUp?.route?.provider, backedUp?.route?.model], ['Hi', 'qwen', 'qwen/qwen3.6-flash']);
assert.deepEqual(keysUsed, ['Bearer openai-key', 'Bearer openai-key', 'Bearer qwen-key']);
await new Promise((resolve) => setTimeout(resolve, 100));
console.warn = quiet;
globalThis.fetch = realFetch;

console.log('Secure multi-model routing and scheduled follow-up boundaries passed.');
