import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const loadVoiceAi = async () => import('../src/voice-ai.mjs');

test('validateVoiceBaseUrl allows https and explicit loopback http, and blocks SSRF/unsafe schemes', async () => {
  const { validateVoiceBaseUrl } = await loadVoiceAi();

  // Valid URLs
  assert.equal(validateVoiceBaseUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1');
  assert.equal(validateVoiceBaseUrl('https://openrouter.ai/api/v1/chat/completions'), 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(validateVoiceBaseUrl('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1');
  assert.equal(validateVoiceBaseUrl('http://localhost:8080/v1/'), 'http://localhost:8080/v1');
  assert.equal(validateVoiceBaseUrl('http://[::1]:11434/v1'), 'http://[::1]:11434/v1');

  // Invalid / SSRF URLs
  const rejected = [
    '',
    '   ',
    null,
    'not-a-url',
    'file:///etc/passwd',
    'ftp://example.com/v1',
    'javascript:alert(1)',
    'https://user:pass@api.openai.com/v1',
    'http://api.openai.com/v1', // non-loopback plain http
    'http://192.168.1.10:8080/v1',
    'https://192.168.1.10/v1',
    'https://10.0.0.5/v1',
    'https://172.16.0.1/v1',
    'https://169.254.169.254/latest/meta-data/',
    'http://169.254.169.254/latest/meta-data/',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://100.100.100.200/latest/meta-data/',
    'https://0.0.0.0/v1',
    'https://[::ffff:169.254.169.254]/v1',
    'https://[fd00:ec2::254]/latest/meta-data/',
    'https://[fe80::1]/v1',
  ];

  for (const url of rejected) {
    assert.throws(
      () => validateVoiceBaseUrl(url),
      (err) => err && err.status === 400,
      `Expected rejection for URL: ${String(url)}`
    );
  }
});

test('VoiceAiStore encrypts apiKey with HKDF+AES-256-GCM, respects env priority, and preserves/clears key properly', async () => {
  const { VoiceAiStore } = await loadVoiceAi();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-voice-store-'));
  const filePath = path.join(dir, 'voice-ai.json');
  const sessionSecret = 'voice-ai-test-session-secret-0123456789abcdef';

  try {
    // 1. Env defaults take effect before user saves overrides
    const store = new VoiceAiStore(filePath, {
      sessionSecret,
      envDefaults: {
        apiKey: 'sk-env-secret-9988',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        enabled: true,
      },
    });

    const pub0 = store.getPublicConfig();
    assert.equal(pub0.configured, true);
    assert.equal(pub0.source, 'env');
    assert.equal(pub0.enabled, true);
    assert.equal(pub0.baseUrl, 'https://api.openai.com/v1');
    assert.equal(pub0.model, 'gpt-4o-mini');
    assert.equal(pub0.apiKeyMasked, 'sk-••••9988');
    assert.equal('apiKey' in pub0, false);

    // 2. User saves override key + custom model/baseUrl -> encrypted on disk, overrides env
    const pub1 = store.saveConfig({
      baseUrl: 'http://127.0.0.1:11434/v1/',
      model: 'qwen2.5:7b',
      apiKey: 'sk-user-custom-1234',
      enabled: true,
      autoPolish: false,
    });
    assert.equal(pub1.configured, true);
    assert.equal(pub1.source, 'store');
    assert.equal(pub1.baseUrl, 'http://127.0.0.1:11434/v1');
    assert.equal(pub1.model, 'qwen2.5:7b');
    assert.equal(pub1.autoPolish, false);
    assert.equal(pub1.apiKeyMasked, 'sk-••••1234');
    assert.equal('apiKey' in pub1, false);

    const diskRaw = fs.readFileSync(filePath, 'utf8');
    assert.equal(diskRaw.includes('sk-user-custom-1234'), false, 'Plaintext API key must never be persisted');
    const diskJson = JSON.parse(diskRaw);
    assert.ok(typeof diskJson.apiKeyEnc === 'string' && diskJson.apiKeyEnc.startsWith('enc:v1:'));

    // 3. Reloading decrypts stored key properly
    const reloaded = new VoiceAiStore(filePath, {
      sessionSecret,
      envDefaults: {
        apiKey: 'sk-env-secret-9988',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        enabled: true,
      },
    });
    assert.equal(reloaded.getEffectiveConfig().apiKey, 'sk-user-custom-1234');
    assert.equal(reloaded.getPublicConfig().source, 'store');
    assert.equal(reloaded.getPublicConfig().autoPolish, false);

    // 4. Saving with empty/undefined apiKey and clearApiKey !== true preserves stored key
    reloaded.saveConfig({ model: 'qwen2.5:14b', apiKey: '' });
    assert.equal(reloaded.getEffectiveConfig().apiKey, 'sk-user-custom-1234');
    assert.equal(reloaded.getEffectiveConfig().model, 'qwen2.5:14b');

    // 5. clearApiKey === true clears stored key and falls back to env key if present
    const pubCleared = reloaded.saveConfig({ clearApiKey: true });
    assert.equal(pubCleared.source, 'env');
    assert.equal(pubCleared.apiKeyMasked, 'sk-••••9988');
    assert.equal(reloaded.getEffectiveConfig().apiKey, 'sk-env-secret-9988');

    // 6. Invalid baseUrl throws 400 and does not corrupt store
    assert.throws(
      () => reloaded.saveConfig({ baseUrl: 'http://169.254.169.254/v1' }),
      (err) => err && err.status === 400
    );
    assert.equal(reloaded.getPublicConfig().baseUrl, 'http://127.0.0.1:11434/v1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('polishVoiceText handles empty, disabled, missing key, normal completion, /chat/completions suffix, and graceful degradation', async () => {
  const { polishVoiceText } = await loadVoiceAi();

  // Empty / whitespace / non-string
  assert.deepEqual(await polishVoiceText('', { apiKey: 'sk-1', enabled: true }), {
    ok: true,
    configured: true,
    polished: false,
    text: '',
  });
  assert.deepEqual(await polishVoiceText(null, { apiKey: '', enabled: true }), {
    ok: true,
    configured: false,
    polished: false,
    text: '',
  });

  // Disabled
  const disabledRes = await polishVoiceText('嗯帮我检查一下', { apiKey: 'sk-1', enabled: false });
  assert.deepEqual(disabledRes, {
    ok: true,
    configured: true,
    polished: false,
    text: '嗯帮我检查一下',
    reason: 'DISABLED',
  });

  // Missing API key
  const noKeyRes = await polishVoiceText('帮我修一下按住端登录', { apiKey: '', enabled: true });
  assert.deepEqual(noKeyRes, {
    ok: true,
    configured: false,
    polished: false,
    text: '帮我修一下按住端登录',
    reason: 'API_KEY_NOT_CONFIGURED',
  });

  // Successful call with standard baseUrl + temperature 0.2 + Authorization header
  const calls = [];
  const mockFetchOk = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '帮我修复安卓端登录问题' } }],
      }),
    };
  };

  const okRes = await polishVoiceText(
    '嗯，就是然后我想一下，帮我修一下按住端登录问题',
    {
      apiKey: 'sk-test-key',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      enabled: true,
    },
    { fetchFn: mockFetchOk }
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.configured, true);
  assert.equal(okRes.polished, true);
  assert.equal(okRes.text, '帮我修复安卓端登录问题');
  assert.equal(okRes.originalText, '嗯，就是然后我想一下，帮我修一下按住端登录问题');
  assert.equal(okRes.model, 'gpt-4o-mini');
  assert.equal(calls[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test-key');
  const sentBody = JSON.parse(calls[0].init.body);
  assert.equal(sentBody.temperature, 0.2);
  assert.equal(sentBody.model, 'gpt-4o-mini');
  assert.ok(sentBody.messages[0].role === 'system' && sentBody.messages[0].content.includes('口头禅'));

  // BaseUrl already ending with /chat/completions should not double-append
  calls.length = 0;
  await polishVoiceText(
    '测试一下',
    {
      apiKey: 'sk-test-key',
      baseUrl: 'https://proxy.example.com/v1/chat/completions',
      model: 'gpt-4o-mini',
      enabled: true,
    },
    { fetchFn: mockFetchOk }
  );
  assert.equal(calls[0].url, 'https://proxy.example.com/v1/chat/completions');

  // Graceful degradation on HTTP 500
  const err500 = await polishVoiceText(
    '保留原话不丢失',
    { apiKey: 'sk-test-key', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', enabled: true },
    { fetchFn: async () => ({ ok: false, status: 502, json: async () => ({}) }) }
  );
  assert.equal(err500.ok, true);
  assert.equal(err500.configured, true);
  assert.equal(err500.polished, false);
  assert.equal(err500.text, '保留原话不丢失');
  assert.ok(typeof err500.error === 'string' && err500.error.length > 0);

  // Graceful degradation on timeout / network error
  const errNet = await polishVoiceText(
    '超时也要保留原话',
    { apiKey: 'sk-test-key', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', enabled: true },
    {
      fetchFn: async () => {
        const e = new Error('The operation was aborted due to timeout');
        e.name = 'TimeoutError';
        throw e;
      },
    }
  );
  assert.equal(errNet.ok, true);
  assert.equal(errNet.polished, false);
  assert.equal(errNet.text, '超时也要保留原话');
  assert.ok(errNet.error.length > 0);

  // Graceful degradation on empty AI output & 8000 char clamp
  const longText = 'A'.repeat(8500);
  const emptyChoice = await polishVoiceText(
    longText,
    { apiKey: 'sk-test-key', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', enabled: true },
    { fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '   ' } }] }) }) }
  );
  assert.equal(emptyChoice.ok, true);
  assert.equal(emptyChoice.polished, false);
  assert.equal(emptyChoice.text.length, 8000);
});

test('transcribeWithCloudStt handles unconfigured key, SSRF block, and multipart OpenAI-compatible transcription', async () => {
  const { transcribeWithCloudStt } = await loadVoiceAi();
  const sampleWavB64 = Buffer.from('RIFFdemoWAVE').toString('base64');

  const noKey = await transcribeWithCloudStt(
    { audioBase64: sampleWavB64, mimeType: 'audio/wav', language: 'zh' },
    { apiKey: '', baseUrl: 'https://api.openai.com/v1', enabled: false }
  );
  assert.equal(noKey.ok, false);
  assert.equal(noKey.reason, 'API_KEY_NOT_CONFIGURED');

  const badUrl = await transcribeWithCloudStt(
    { audioBase64: sampleWavB64, mimeType: 'audio/wav', language: 'zh' },
    { apiKey: 'sk-test', baseUrl: 'http://169.254.169.254/v1', enabled: true }
  );
  assert.equal(badUrl.ok, false);
  assert.ok(badUrl.error);

  const calls = [];
  const okRes = await transcribeWithCloudStt(
    { audioBase64: sampleWavB64, mimeType: 'audio/wav', language: 'zh', durationMs: 900 },
    { apiKey: 'sk-cloud-stt', baseUrl: 'https://api.openai.com/v1', sttModel: 'whisper-1', enabled: true },
    {
      fetchFn: async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 200,
          json: async () => ({ text: '你好世界' }),
        };
      },
    }
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.text, '你好世界');
  assert.equal(okRes.engine, 'cloud-whisper');
  assert.equal(okRes.durationMs, 900);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-cloud-stt');
});
