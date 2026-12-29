const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_AUDIO_BYTES,
  MAX_AUDIO_DURATION_SECONDS,
  TRANSCRIPTION_TIMEOUT_MS,
  TranscriptionError,
  detectAudioMediaType,
  normalizeText,
  safeProviderReason,
  transcribeAudio,
} = require('../transcription');

test('normalizes usable transcription text', () => {
  assert.equal(normalizeText('  Доброго\n\n дня,   є номер?  '), 'Доброго дня, є номер?');
});

test('never calls a provider when transcription is not configured', async () => {
  let calls = 0;
  await assert.rejects(
    transcribeAudio({ audio: Buffer.from('voice'), mediaType: 'audio/ogg', fetchImpl: async () => { calls++; } }),
    error => error instanceof TranscriptionError && error.code === 'TRANSCRIPTION_NOT_CONFIGURED'
  );
  assert.equal(calls, 0);
});

test('sends valid audio to an OpenAI-compatible endpoint without exposing it in the result', async () => {
  let request;
  const text = await transcribeAudio({
    audio: Buffer.from('voice-bytes'),
    mediaType: 'audio/ogg',
    filename: 'guest voice.ogg',
    language: 'uk',
    endpoint: 'https://transcriber.example/v1/audio/transcriptions',
    apiKey: 'test-key',
    model: 'test-model',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => ({ text: '  Вітаю, потрібен номер. ' }) };
    },
  });

  assert.equal(text, 'Вітаю, потрібен номер.');
  assert.equal(request.url, 'https://transcriber.example/v1/audio/transcriptions');
  assert.equal(request.options.headers.Authorization, 'Bearer test-key');
  assert.equal(request.options.body.get('model'), 'test-model');
  assert.equal(request.options.body.get('response_format'), 'json');
  assert.equal(request.options.body.get('language'), 'uk');
  assert.equal(request.options.body.get('file').type, 'audio/ogg');
});

test('rejects unsupported and oversize uploads before contacting the provider', async () => {
  const configured = { apiKey: 'test-key', fetchImpl: async () => { throw new Error('must not call'); } };
  await assert.rejects(
    transcribeAudio({ ...configured, audio: Buffer.from('x'), mediaType: 'text/plain' }),
    error => error.code === 'UNSUPPORTED_MEDIA_TYPE'
  );
  await assert.rejects(
    transcribeAudio({ ...configured, audio: Buffer.alloc(MAX_AUDIO_BYTES + 1), mediaType: 'audio/ogg' }),
    error => error.code === 'AUDIO_TOO_LARGE'
  );
  await assert.rejects(
    transcribeAudio({ ...configured, audio: Buffer.from('x'), mediaType: 'audio/ogg', durationSeconds: MAX_AUDIO_DURATION_SECONDS + 1 }),
    error => error.code === 'AUDIO_TOO_LONG'
  );
});

test('recognizes a valid voice container when Meta labels it octet-stream', async () => {
  let request;
  const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.from('voice-bytes')]);
  await transcribeAudio({
    audio: ogg,
    mediaType: 'application/octet-stream',
    filename: 'attachment.bin',
    apiKey: 'test-key',
    fetchImpl: async (_url, options) => {
      request = options;
      return { ok: true, json: async () => ({ text: 'Привіт' }) };
    },
  });
  assert.equal(detectAudioMediaType(ogg), 'audio/ogg');
  assert.equal(request.body.get('file').type, 'audio/ogg');
  assert.equal(request.body.get('file').name, 'attachment.ogg');
});

test('converts provider failures into safe customer-facing errors', async () => {
  await assert.rejects(
    transcribeAudio({
      audio: Buffer.from('voice'), mediaType: 'audio/ogg', apiKey: 'test-key',
      fetchImpl: async () => ({ status: 429, ok: false, json: async () => ({ error: { message: 'secret provider detail quota exceeded' } }) }),
    }),
    error => error.code === 'TRANSCRIPTION_PROVIDER_ERROR'
      && error.providerStatus === 429
      && error.providerReason === 'provider_quota'
      && !error.message.includes('secret')
  );
});

test('classifies a provider failure without retaining its message', () => {
  assert.equal(
    safeProviderReason({ error: { type: 'invalid_request_error', message: 'Invalid file format: secret URL omitted' } }),
    'invalid_audio_payload'
  );
});

test('aborts a stalled provider request instead of leaving the channel webhook waiting forever', async () => {
  let receivedSignal;
  await assert.rejects(
    transcribeAudio({
      audio: Buffer.from('voice'),
      mediaType: 'audio/ogg',
      apiKey: 'test-key',
      timeoutMs: 5,
      fetchImpl: async (_url, options) => new Promise((_, reject) => {
        receivedSignal = options.signal;
        options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    }),
    error => error instanceof TranscriptionError && error.code === 'TRANSCRIPTION_TIMEOUT'
  );
  assert.ok(receivedSignal?.aborted);
  assert.equal(TRANSCRIPTION_TIMEOUT_MS, 45 * 1000);
});

test('Cloudflare sends base64 JSON and reads the nested Workers AI result', async () => {
  const raw = Buffer.from('OggS-exact-voice-content');
  let request;
  const text = await transcribeAudio({
    audio: raw, mediaType: 'audio/ogg', language: 'uk',
    provider: 'cloudflare', cloudflareAccountId: '0d9988f4660d9c0eeb4c4ff1b2ea93e6',
    cloudflareApiToken: 'mock-secret',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { status: 200, ok: true, json: async () => ({
        success: true, result: { text: '  Доброго дня, є вільні номери? ' }
      }) };
    },
  });
  assert.equal(text, 'Доброго дня, є вільні номери?');
  assert.match(request.url, /\/ai\/run\/@cf\/openai\/whisper-large-v3-turbo$/);
  assert.equal(request.options.headers.Authorization, 'Bearer mock-secret');
  assert.equal(request.options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(request.options.body), {
    audio: raw.toString('base64'), task: 'transcribe', language: 'uk'
  });
});

test('Cloudflare missing API credentials fails closed without fallback to OpenAI', async () => {
  let calls = 0;
  await assert.rejects(
    transcribeAudio({
      provider: 'cloudflare', apiKey: 'even-when-openai-key-exists',
      cloudflareAccountId: '0d9988f4660d9c0eeb4c4ff1b2ea93e6',
      cloudflareApiToken: '',
      audio: Buffer.from('OggS-voice'), mediaType: 'audio/ogg',
      fetchImpl: async () => { calls++; },
    }),
    error => error.code === 'TRANSCRIPTION_NOT_CONFIGURED'
  );
  assert.equal(calls, 0);
});

test('Cloudflare provider failures are sanitized and preserve HTTP status', async () => {
  await assert.rejects(transcribeAudio({
    provider: 'cloudflare', cloudflareAccountId: '0d9988f4660d9c0eeb4c4ff1b2ea93e6',
    cloudflareApiToken: 'mock-secret',
    audio: Buffer.from('OggS-test'), mediaType: 'audio/ogg',
    fetchImpl: async () => ({
      status: 401, ok: false,
      json: async () => ({ success: false, errors: [{ code: 10000, message: 'Authentication error, secret hidden' }] }),
    }),
  }), error => error.code === 'TRANSCRIPTION_PROVIDER_ERROR'
    && error.providerStatus === 401
    && !error.message.includes('secret'));
});


test('demo Auto keeps ASR on original-language transcription with no forced locale; tenant calls remain unchanged', async () => {
  const bodies=[];
  for (const [language,expected] of [[undefined,'Доброго дня, чи є вільна кімната?'],['uk','Я хочу забронювати номер.'],['ru','Я хочу забронировать номер.'],['en','Is the room available?']]) {
    const text=await transcribeAudio({
      demo:true, language, audio:Buffer.from('OggS-test'),mediaType:'audio/ogg',provider:'cloudflare',
      cloudflareAccountId:'0d9988f4660d9c0eeb4c4ff1b2ea93e6',cloudflareApiToken:'test-key',
      fetchImpl:async (_url, options)=>{
        const body=JSON.parse(options.body);bodies.push(body);
        assert.equal(body.language,language);
        assert.equal(body.task,'transcribe');
        assert.equal(body.vad_filter,true);
        assert.match(body.initial_prompt,/Україна/);
        assert.match(body.initial_prompt,/do not translate/);
        return {status:200,ok:true,json:async()=>({success:true,result:{text:expected}})};
      }
    });
    assert.equal(text,expected);
  }
  assert.equal(bodies.length,4);
  assert.ok(!Object.hasOwn(bodies[0],'language'));
  await transcribeAudio({
    audio:Buffer.from('OggS-test'),mediaType:'audio/ogg',provider:'cloudflare',
    cloudflareAccountId:'0d9988f4660d9c0eeb4c4ff1b2ea93e6',cloudflareApiToken:'test-key',
    fetchImpl:async (_url, options)=>{
      const body=JSON.parse(options.body);
      assert.deepEqual(Object.keys(body).sort(),['audio','task']);
      return {status:200,ok:true,json:async()=>({success:true,result:{text:'English'}})};
    }
  });
});

test('demo OpenAI-compatible fallback keeps original-language endpoint and optional locale only on request', async () => {
  const calls=[];
  for(const [language,expected] of [[undefined,'Доброго дня'],['en','Hello']]){
    const result=await transcribeAudio({
      demo:true,language,audio:Buffer.from('OggS-test'),mediaType:'audio/ogg',provider:'openai',apiKey:'test-key',
      fetchImpl:async (url, options)=>{
        assert.match(url,/\/audio\/transcriptions$/);
        const form=options.body;calls.push(form);
        assert.equal(form.get('language'),language||null);
        assert.match(form.get('prompt'),/do not translate/);
        return {status:200,ok:true,json:async()=>({text:expected})};
      }
    });
    assert.equal(result,expected);
  }
  assert.equal(calls.length,2);
});
