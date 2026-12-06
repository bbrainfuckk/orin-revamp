import { strict as assert } from 'node:assert';
import { selectElevenLabsModel, selectElevenLabsVoice, transcribeElevenLabsVoice, validateCommunicationsCredential, voiceNoteUrl } from '../server/communications-dispatch.js';

assert.deepEqual(validateCommunicationsCredential('infobip', { baseUrl: 'https://example.api.infobip.com/', apiKey: 'app-key-long-enough', sender: 'ORIN' }), { baseUrl: 'https://example.api.infobip.com', apiKey: 'app-key-long-enough', sender: 'ORIN' });
assert.deepEqual(validateCommunicationsCredential('semaphore', { apiKey: 'semaphore-key', senderName: 'ORINAI' }), { apiKey: 'semaphore-key', senderName: 'ORINAI' });
assert.throws(() => validateCommunicationsCredential('twilio', { accountSid: 'bad', authToken: 'bad', fromNumber: '09171234567' }), /INVALID_PHONE_NUMBER|INVALID_CONNECTION/);
assert.throws(() => validateCommunicationsCredential('infobip', { baseUrl: 'http://unsafe.test', apiKey: 'long-enough-key', sender: 'ORIN' }), /INVALID_CONNECTION/);
assert.deepEqual(validateCommunicationsCredential('elevenlabs', { apiKey: 'elevenlabs-key-long-enough' }), { apiKey: 'elevenlabs-key-long-enough' });
assert.deepEqual(selectElevenLabsVoice([{ voice_id: 'v1', name: 'Default' }, { voice_id: 'v2', name: 'Preferred' }], 'v2'), { voiceId: 'v2', voiceName: 'Preferred' });
assert.deepEqual(selectElevenLabsModel([{ model_id: 'eleven_multilingual_v2', name: 'Multilingual' }, { model_id: 'eleven_flash_v2_5', name: 'Flash' }]), { modelId: 'eleven_flash_v2_5', modelName: 'Flash' });
assert.equal(voiceNoteUrl('https://cdn.fbsbx.com/v/t59/voice.mp4?x=1'), 'https://cdn.fbsbx.com/v/t59/voice.mp4?x=1');
assert.equal(voiceNoteUrl('https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1'), 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1');
assert.equal(voiceNoteUrl('http://cdn.fbsbx.com/voice.mp4'), '');
assert.equal(voiceNoteUrl('https://evil-fbsbx.com/voice.mp4'), '');
assert.equal(voiceNoteUrl('https://169.254.169.254/latest'), '');
assert.equal(voiceNoteUrl(undefined), '');

const realFetch = globalThis.fetch;
const requests: Array<{ url: string; init?: RequestInit }> = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  requests.push({ url, init });
  if (url.startsWith('https://cdn.fbsbx.com/')) return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mp4' } });
  return Response.json({ text: '  Do you deliver to Cavite?  ' });
}) as typeof fetch;
assert.equal(await transcribeElevenLabsVoice({ apiKey: 'elevenlabs-key-long-enough' } as never, 'https://cdn.fbsbx.com/v/voice.mp4'), 'Do you deliver to Cavite?');
assert.equal(requests[1].url, 'https://api.elevenlabs.io/v1/speech-to-text');
assert.equal((requests[1].init?.body as FormData).get('model_id'), 'scribe_v1');
assert.equal(((requests[1].init?.body as FormData).get('file') as Blob).size, 3);
await assert.rejects(transcribeElevenLabsVoice({ apiKey: 'elevenlabs-key-long-enough' } as never, 'https://example.com/voice.mp4'), /VOICE_NOTE_UNAVAILABLE/);
assert.equal(requests.length, 2);
globalThis.fetch = realFetch;
console.log('Communications provider validation passed.');
