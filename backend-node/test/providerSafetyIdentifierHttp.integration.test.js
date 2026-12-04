const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const sharp = require('sharp');
const { modelCatalogFixture } = require('./helpers/modelCatalogFixture');
const configs = require('../src/services/aiConfigService');
const billing = require('../src/services/billingService');

test('image and speech business routes send the account identifier only on supported Volcengine endpoints', async (t) => {
  const f = await modelCatalogFixture();
  const calls = [];
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'blue' } }).png().toBuffer();
  const expected = createHash('sha256').update(String(f.admin.id)).digest('hex');
  const ark = 'ark.cn-beijing.volces.com';
  const openAi = 'api.openai.com';
  const doubaoSpeech = 'openspeech.bytedance.com';
  const compatibilityHost = 'compat.example.test';
  const imageCases = [
    { host: ark, basePath: '/api/v3', provider: 'volcengine', model: 'doubao-seedream-5-5-261028', expected },
    { host: ark, basePath: '/api/v3', provider: 'volcengine', model: 'doubao-seedream-5-0-pro-260628', expected },
    { host: ark, basePath: '/api/v3', provider: 'volcengine', model: 'doubao-seedream-5-0-flash-260628', expected },
    { host: ark, basePath: '/api/v3', provider: 'volcengine', model: 'doubao-seedream-4-5-251128' },
    { host: ark, basePath: '/api/v3', provider: 'volcengine', model: 'ep-fixture-unknown-architecture' },
    { host: openAi, basePath: '/v1', provider: 'openai', model: 'fixture-openai-image' },
    { host: compatibilityHost, basePath: '/v1', provider: 'openai', model: 'fixture-compatible-image' },
  ];
  const speechCases = [
    { host: doubaoSpeech, provider: 'doubao', model: 'fixture-doubao-speech', expected },
    { host: compatibilityHost, provider: 'doubao', model: 'fixture-compatible-speech', expected: 'LocalMiniDrama' },
    { host: openAi, provider: 'openai', model: 'fixture-openai-speech' },
  ];
  const supplier = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push({ host: req.headers['x-fixture-supplier'], body, path: req.url });
    if (req.url.endsWith('/images/generations')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
    } else if (req.url === '/api/v1/tts') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 3000, data: Buffer.from('isolated speech').toString('base64') }));
    } else {
      res.setHeader('Content-Type', 'audio/mpeg');
      res.end('isolated speech');
    }
  });
  try {
    supplier.listen(0, '127.0.0.1');
    await once(supplier, 'listening');
    t.mock.method(https, 'request', (options, callback) => {
      assert.ok([ark, openAi, doubaoSpeech, compatibilityHost].includes(options.hostname));
      return http.request({
        ...options, hostname: '127.0.0.1', port: supplier.address().port, agent: false,
        headers: { ...options.headers, 'x-fixture-supplier': options.hostname },
      }, callback);
    });
    for (const { host, basePath, provider, model } of imageCases) {
      configs.createConfig(f.db, f.log, { name: model, service_type: 'image', provider,
        api_protocol: provider, base_url: `https://${host}${basePath}`, api_key: 'fixture-only', model: [model] });
    }
    billing.savePriceBook(f.db, f.admin.id, {
      name: 'isolated identifier prices', status: 'published', items: [
        ...imageCases.map(({ model }) => ({ service_type: 'image', model, meter: 'image', unit_price: 1 })),
        ...speechCases.map(({ model }) => ({ service_type: 'tts', model, meter: 'character', unit_price: 1 })),
      ],
    });
    billing.adjustBalance(f.db, f.admin.id, f.admin.id, 100000, 'isolated identifier coverage');
    const { cookie } = await f.request('POST', '/auth/login', { username: f.admin.username, password: 'fixture-password' });
    assert.ok(cookie);
    const project = await f.request('POST', '/dramas', { title: 'Provider identifier fixture' }, cookie);
    assert.equal(project.status, 201, JSON.stringify(project.body));
    const ids = [];
    for (const imageCase of imageCases) {
      const before = calls.length;
      const created = await f.request('POST', '/images', {
        drama_id: project.body.data.id, model: imageCase.model, prompt: 'blue square', size: '1024x1024',
        safety_identifier: 'client-supplied', idempotency_key: imageCase.model,
      }, cookie);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const id = created.body.data.id;
      ids.push(id);
      let row;
      for (let attempt = 0; attempt < 150; attempt++) {
        row = (await f.request('GET', `/images/${id}`, undefined, cookie)).body.data;
        if (['completed', 'failed'].includes(row?.status)) break;
        await delay(20);
      }
      assert.equal(row?.status, 'completed', JSON.stringify(row));
      assert.equal(calls.length, before + 1);
      assert.equal(calls[before].host, imageCase.host);
      assert.equal(calls[before].path, imageCase.basePath + '/images/generations');
      assert.equal(calls[before].body.safety_identifier, imageCase.expected, imageCase.model);
    }
    for (const speechCase of speechCases) {
      f.db.prepare("UPDATE ai_service_configs SET is_active=0 WHERE service_type='tts'").run();
      configs.createConfig(f.db, f.log, { name: speechCase.model, service_type: 'tts', provider: speechCase.provider,
        base_url: `https://${speechCase.host}${speechCase.provider === 'openai' ? '/v1' : ''}`,
        api_key: 'fixture-only', model: [speechCase.model], is_default: true,
        settings: JSON.stringify({ appid: 'fixture-app', cluster: 'fixture-cluster' }),
      });
      const response = await f.request('POST', '/audio/extract', { text: 'Fixture speech' }, cookie);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(calls.at(-1).host, speechCase.host);
      assert.equal(calls.at(-1).body.user?.uid, speechCase.expected);
      assert.equal(calls.at(-1).body.safety_identifier, undefined);
    }
    const beforeRestart = calls.length;
    await f.restart();
    for (const id of ids) {
      const restored = await f.request('GET', `/images/${id}`, undefined, cookie);
      assert.equal(restored.status, 200);
      assert.equal(restored.body.data.status, 'completed');
      assert.match(restored.body.data.image_url, /^\/static\//);
    }
    assert.equal(calls.length, beforeRestart);
  } finally {
    await f.close();
    if (supplier.listening) await new Promise(resolve => supplier.close(resolve));
  }
});
