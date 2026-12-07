import { strict as assert } from 'node:assert';
import aiHandler from '../api/agents/ai';
import { aiProviderIds, estimateProviderGenerationCost, firstUsableReply, getAiModelCatalog, probeAiCredential, type RoutedGeneration } from '../server/ai-router';
import { orinConversationPersona } from '../server/orin-persona';
import { extractKnowledgeText } from '../server/knowledge-import';
import { prismAnchorKey, qorxDocumentsFromConfig, qorxPromptBlock } from '../server/qorx-client';

assert.deepEqual(aiProviderIds, ['openai', 'anthropic', 'google', 'xai', 'openrouter', 'agentrouter', 'qwen', 'groq', 'cerebras', 'mistral', 'deepseek', 'mimo']);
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
globalThis.fetch = (async (url: RequestInfo | URL) => String(url).includes('ai-gateway')
  ? new Response(JSON.stringify({ data: ['openai/gpt-6-luna', 'openai/gpt-6-luna-fast', 'openai/gpt-5-codex', 'anthropic/claude-test'].map((id) => ({ id, name: id, type: 'language' })) }))
  : new Response(JSON.stringify({ data: [{ id: 'gpt-6-luna' }, { id: 'gpt-5-codex' }, { id: 'text-embedding-3-small' }] }), { status: openAiAnswers ? 200 : 500 })) as typeof fetch;
assert.deepEqual((await getAiModelCatalog('openai', 'test-key')).map((model) => model.id), ['openai/gpt-6-luna']);
assert.equal((await getAiModelCatalog('openai')).length, 3);
openAiAnswers = false;
assert.equal((await getAiModelCatalog('openai', 'test-key')).length, 3);
globalThis.fetch = realFetch;

console.log('Secure multi-model routing and scheduled follow-up boundaries passed.');
