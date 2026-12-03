const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { getDb, closeDb } = require('../src/db');
const { runMigrationsAndEnsure } = require('../src/db/migrate');
const auth = require('../src/services/authService');
const aiConfigs = require('../src/services/aiConfigService');
const tenants = require('../src/services/tenantService');
const billing = require('../src/services/billingService');
const videoService = require('../src/services/videoService');
const config = require('../src/config');
const MODEL = 'doubao-seedance-2-0-fast-260128';
const FLASH = 'doubao-seedance-2-5-flash-261115';
const log = { info() {}, warn() {}, error() {} };

test('authenticated submissions reject invalid assets before billing and preserve history across restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seedance-submit-'));
  const filename = path.join(root, 'test.db');
  const originalConfig = config.loadConfig;
  const originalProcess = videoService.processVideoGeneration;
  const originalAuthorization = billing.createAuthorization;
  let authorizationCalls = 0;
  const processed = [];
  let server;
  let provider;
  let db;
  // Use a local provider recorder, temporary storage, and a dummy key.
  config.loadConfig = () => ({ storage: { type: 'local', local_path: root, base_url: '/static' }, image_proxy: { use_for_video: false } });
  videoService.processVideoGeneration = (_db, _log, id) => { processed.push(id); };
  billing.createAuthorization = (...args) => { authorizationCalls++; return originalAuthorization(...args); };
  try {
    const upstream = [];
    provider = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      upstream.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'fixture: reject after recording the request' } }));
    });
    provider.listen(0, '127.0.0.1');
    await new Promise(resolve => provider.once('listening', resolve));
    db = getDb({ path: filename, type: 'sqlite' });
    runMigrationsAndEnsure(db);
    const admin = auth.ensureBootstrapAdmin(db, log);
    const password = 'isolated-input-validation-test';
    const user = auth.createUser(db, { username: 'input-validation', password }, admin.id);
    const tenant = tenants.tenantForUser(db, user.id);
    const aiConfig = aiConfigs.createConfig(db, log, {
      service_type: 'video', provider: 'volcengine', api_protocol: 'volcengine_omni', name: 'input-validation-test',
      base_url: `http://127.0.0.1:${provider.address().port}/api/v3`, endpoint: '/contents/generations/tasks',
      api_key: 'dummy-key', model: [MODEL, 'doubao-seedance-2-5-260628', FLASH], default_model: MODEL, is_default: true,
      settings: JSON.stringify({ billing_reserve_output_tokens: 1000000 }), owner_tenant_id: tenant.id,
    });
    tenants.bindOwnedConfig(db, tenant.id, aiConfig, { is_default: true });
    billing.adjustBalance(db, admin.id, user.id, 100000, 'test balance');
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO billing_price_book_items (price_book_id,service_type,model,meter,unit_price_micro,is_free,conditions_json,created_at,updated_at)
      SELECT price_book_id,'video',?,'output_token',46000000,0,?,?,? FROM billing_price_book_items WHERE service_type='video' AND model=? AND meter='output_token'`)
      .run(FLASH, JSON.stringify({ unit_size: 1000000, default_rate_id: 'no_video_input', rates: [
        { id: 'with_video_input', when: { has_video_input: true }, unit_price_points: 2800, unit_size: 1000000 },
        { id: 'no_video_input', when: { has_video_input: false }, unit_price_points: 4600, unit_size: 1000000 },
      ] }), now, now, MODEL);
    const dramaId = Number(db.prepare('INSERT INTO dramas (title,owner_user_id,created_at,updated_at) VALUES (?,?,?,?)')
      .run('输入校验测试', user.id, now, now).lastInsertRowid);
    const addAsset = (name, type, duration, size = 1000) => Number(db.prepare(`INSERT INTO assets
      (name,type,owner_user_id,url,width,height,file_size,duration,processing_status,created_at,updated_at)
      VALUES (?,?,?, ?,1280,720,?,?,'ready',?,?)`).run(name, type, user.id, `/static/${name}`, size, duration, now, now).lastInsertRowid);
    const imageId = addAsset('image.png', 'image', null);
    const audioId = addAsset('西西.wav', 'audio', 1.416417, 249934);
    const audio2 = addAsset('second.wav', 'audio', 2);
    const historyId = Number(db.prepare(`INSERT INTO video_generations
      (drama_id,owner_user_id,provider,model,status,local_path,created_at,updated_at)
      VALUES (?,?,'volcengine',?,'completed','history/original.mp4',?,?)`).run(dramaId, user.id, MODEL, now, now).lastInsertRowid);
    const history = db.prepare('SELECT * FROM video_generations WHERE id=?').get(historyId);
    const serve = async () => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.requestId = req.headers['x-request-id']; next(); });
      app.post('/api/v1/auth/login', require('../src/routes/auth')(db).login);
      const authenticate = require('../src/middleware/auth').requireAuth(db);
      const omni = require('../src/routes/omniVideo')(db, log, config.loadConfig());
      const videos = require('../src/routes/videos')(db, log);
      app.post('/api/v1/omni-video/jobs', authenticate, omni.create);
      app.get('/api/v1/omni-video/jobs/:id', authenticate, omni.get);
      app.post('/api/v1/videos', authenticate, videos.create);
      server = app.listen(0, '127.0.0.1');
      await new Promise((resolve) => server.once('listening', resolve));
      return `http://127.0.0.1:${server.address().port}`;
    };
    let base = await serve();
    const login = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user.username, password }) });
    const token = (await login.json()).data.token;
    const post = async (route, body, authenticated = true) => {
      const result = await fetch(`${base}${route}`, { method: 'POST', headers: {
        'Content-Type': 'application/json', 'X-Request-Id': 'input-validation-test', ...(authenticated ? { Authorization: `Bearer ${token}` } : {}),
      }, body: JSON.stringify(body) });
      return { status: result.status, json: await result.json() };
    };
    const input = { model: MODEL, prompt: '测试镜头', resolution: '480p', duration: 5, drama_id: dramaId,
      idempotency_key: 'validation-test-1', assets: [{ asset_id: imageId }, { asset_id: audioId }] };
    const baseline = () => ({
      generations: db.prepare('SELECT COUNT(*) n FROM video_generations').get().n,
      tasks: db.prepare('SELECT COUNT(*) n FROM async_tasks').get().n,
      transactions: db.prepare('SELECT COUNT(*) n FROM billing_transactions').get().n,
      account: billing.account(db, user.id),
    });
    const before = baseline();
    for (const [type, max, name] of [['image', 10, 'png'], ['audio', 5, 'wav']]) {
      const assets = Array.from({ length: max + 1 }, (_, index) => ({ asset_id: addAsset(`flash-${type}-${index}.${name}`, type, type === 'audio' ? 2 : null) }));
      const invalid = await post('/api/v1/omni-video/jobs', { ...input, model: FLASH, assets });
      assert.equal(invalid.status, 400, JSON.stringify(invalid.json));
      assert.equal(authorizationCalls, 0);
      assert.deepEqual(baseline(), before, 'Flash over-limit assets must fail before queueing and billing');
    }
    const invalidResolution = await post('/api/v1/omni-video/jobs', { ...input, model: FLASH, assets: [], resolution: '1080p' });
    assert.equal(invalidResolution.status, 400);
    assert.deepEqual(baseline(), before);
    assert.equal((await post('/api/v1/omni-video/jobs', input, false)).status, 401);
    const failed = await post('/api/v1/omni-video/jobs', input);
    assert.equal(failed.status, 400); assert.match(failed.json.error.message, /西西.wav.*1.416417.*2–15/);
    assert.equal(authorizationCalls, 0); assert.deepEqual(processed, []); assert.deepEqual(baseline(), before);

    const legacy = await post('/api/v1/videos', { ...input, assets: undefined, reference_image_urls: ['/static/image.png', '/static/missing.svg'] });
    assert.equal(legacy.status, 400); assert.match(legacy.json.error.message, /格式 svg/);
    assert.equal(authorizationCalls, 0); assert.deepEqual(baseline(), before);
    const large1 = addAsset('large1.png', 'image', null, 29 * 1024 * 1024);
    const large2 = addAsset('large2.png', 'image', null, 29 * 1024 * 1024);
    const tooLarge = await post('/api/v1/omni-video/jobs', { ...input, assets: [{ asset_id: large1 }, { asset_id: large2 }] });
    assert.equal(tooLarge.status, 400); assert.match(tooLarge.json.error.message, /64 MB/);
    assert.equal(authorizationCalls, 0); assert.deepEqual(baseline(), before);
    const characterId = db.prepare(`INSERT INTO characters (drama_id,name,seedance2_voice_asset,created_at,updated_at)
      VALUES (?,'参考角色',?,?,?)`).run(dramaId, JSON.stringify({ status: 'active', url: '/static/西西.wav' }), now, now).lastInsertRowid;
    for (const [route, body] of [
      ['/api/v1/videos', { ...input, assets: undefined, image_url: '/static/image.png' }],
      ['/api/v1/omni-video/jobs', { ...input, assets: [{ asset_id: imageId }] }],
    ]) {
      const voiceFailure = await post(route, body);
      assert.equal(voiceFailure.status, 400); assert.match(voiceFailure.json.error.message, /西西.wav.*2–15/);
    }
    assert.equal(authorizationCalls, 0); assert.deepEqual(baseline(), before);
    db.prepare('UPDATE characters SET deleted_at=? WHERE id=?').run(now, characterId);
    const skipped = await post('/api/v1/omni-video/jobs', { ...input, assets: [{ asset_id: imageId }, { asset_id: audioId, send_to_model: false }] });
    assert.equal(skipped.status, 201, JSON.stringify(skipped.json));
    await new Promise(setImmediate);
    assert.equal(processed.length, 1);
    assert.equal(authorizationCalls, 1);
    db.prepare("UPDATE video_generations SET status='failed' WHERE id=?").run(skipped.json.data.video_generation_id);

    db.prepare('UPDATE assets SET duration=2 WHERE id=?').run(audioId);
    const valid = await post('/api/v1/omni-video/jobs', { ...input, idempotency_key: 'validation-test-valid', assets: [{ asset_id: imageId }, { asset_id: audioId }, { asset_id: audio2 }] });
    assert.equal(valid.status, 201, JSON.stringify(valid.json));
    await new Promise(setImmediate);
    assert.equal(processed.length, 2);
    const jobId = valid.json.data.omni_job_id;
    const snapshot = db.prepare('SELECT request_snapshot_json FROM omni_video_jobs WHERE id=?').get(jobId).request_snapshot_json;
    assert.equal(JSON.parse(snapshot).input_validation.version, 1);

    const episode = db.prepare('INSERT INTO episodes (drama_id,episode_number,title,created_at,updated_at) VALUES (?,1,?,?,?)')
      .run(dramaId, '第一集', now, now).lastInsertRowid;
    const addVoice = db.prepare('INSERT INTO characters (drama_id,name,seedance2_voice_asset,created_at,updated_at) VALUES (?,?,?,?,?)');
    const bind = (name, filename) => Number(addVoice.run(dramaId, name, JSON.stringify({
      status: 'active', url: `/static/${filename}`, certified_at: now,
    }), now, now).lastInsertRowid);
    const lin = bind('林老师', '西西.wav');
    const zhou = bind('小周', 'second.wav');
    bind('本镜未选角色', 'other.wav');
    const shot = Number(db.prepare('INSERT INTO storyboards (episode_id,storyboard_number,title,characters,created_at,updated_at) VALUES (?,1,?,?,?,?)')
      .run(episode, '对话', JSON.stringify([{ id: zhou }, lin, lin]), now, now).lastInsertRowid);
    const bindings = [{ character_id: zhou, name: '小周', revision: now }, { character_id: lin, name: '林老师', revision: now }];
    const manualAudio = addAsset('manual.wav', 'audio', 2);
    const voiceInput = {
      ...input, model: 'doubao-seedance-2-5-260628', storyboard_id: shot, idempotency_key: 'multi-character-voices',
      assets: [{ asset_id: imageId }, { asset_id: manualAudio }], storyboard_voice_bindings: bindings,
    };
    const stale = await post('/api/v1/omni-video/jobs', { ...voiceInput, storyboard_voice_bindings: bindings.slice(0, 1) });
    assert.equal(stale.status, 400);
    assert.match(stale.json.error.message, /音色已更新/);
    db.prepare('UPDATE assets SET duration=16 WHERE id IN (?,?)').run(audioId, audio2);
    const overLimit = await post('/api/v1/omni-video/jobs', voiceInput);
    assert.equal(overLimit.status, 400);
    assert.match(overLimit.json.error.message, /参考音频总时长 34 秒/);
    assert.equal(authorizationCalls, 2);
    db.prepare('UPDATE assets SET duration=2 WHERE id IN (?,?)').run(audioId, audio2);
    const multi = await post('/api/v1/omni-video/jobs', voiceInput);
    assert.equal(multi.status, 201, JSON.stringify(multi.json));
    await new Promise(setImmediate);
    assert.equal(processed.length, 3);
    const multiJobId = multi.json.data.omni_job_id;
    const multiSnapshot = db.prepare('SELECT request_snapshot_json FROM omni_video_jobs WHERE id=?').get(multiJobId).request_snapshot_json;
    assert.match(JSON.parse(multiSnapshot).prompt, /小周.*@音频2[\s\S]*林老师.*@音频3/);

    const emptyShot = Number(db.prepare('INSERT INTO storyboards (episode_id,storyboard_number,title,characters,created_at,updated_at) VALUES (?,2,?,?,?,?)')
      .run(episode, '无角色', '[]', now, now).lastInsertRowid);
    const noVoices = await post('/api/v1/omni-video/jobs', {
      ...voiceInput, storyboard_id: emptyShot, idempotency_key: 'empty-character-voices',
      assets: [{ asset_id: imageId }], storyboard_voice_bindings: [],
    });
    assert.equal(noVoices.status, 201, JSON.stringify(noVoices.json));
    const noVoiceSnapshot = JSON.parse(db.prepare('SELECT request_snapshot_json FROM omni_video_jobs WHERE id=?')
      .get(noVoices.json.data.omni_job_id).request_snapshot_json);
    assert.equal(noVoiceSnapshot.input_validation.automatic_voice_url, null);
    assert.deepEqual(noVoiceSnapshot.storyboard_voices, []);

    const tailId = addAsset('last.png', 'image', null);
    for (const [id, name] of [[imageId, 'image.png'], [tailId, 'last.png']]) {
      fs.writeFileSync(path.join(root, name), Buffer.from(name));
      db.prepare('UPDATE assets SET local_path=? WHERE id=?').run(name, id);
    }
    const frame = { asset_id: imageId, usage: 'first_frame' };
    const tail = { asset_id: tailId, usage: 'last_frame' };
    const frameRequest = { ...input, drama_id: dramaId, creation_mode: 'first_last_frame', aspect_ratio: '9:16' };
    const skippedFirst = await post('/api/v1/omni-video/jobs', {
      ...frameRequest, idempotency_key: 'skipped-first', assets: [{ ...frame, send_to_model: false }, tail],
    });
    assert.equal(skippedFirst.status, 400);
    assert.match(skippedFirst.json.error.message, /选中一张首帧/);
    assert.equal(authorizationCalls, 4);
    const frameJobs = [];
    for (const [key, fields] of [
      ['first-only', { assets: [frame] }],
      ['first-and-last', { model: 'doubao-seedance-2-5-260628', assets: [tail, frame] }],
      ['pre-fix-queue', { assets: [frame] }],
      ['flash-first-and-last', { model: FLASH, duration: 30, assets: [tail, frame] }],
    ]) {
      const response = await post('/api/v1/omni-video/jobs', { ...frameRequest, ...fields, idempotency_key: key });
      assert.equal(response.status, 201, JSON.stringify(response.json));
      const job = response.json.data;
      const saved = JSON.parse(db.prepare('SELECT request_snapshot_json FROM omni_video_jobs WHERE id=?').get(job.omni_job_id).request_snapshot_json);
      assert.equal(saved.input_validation.automatic_voice_url, null);
      assert.equal(saved.ark_frame_roles_version, 1);
      if (key === 'pre-fix-queue') {
        delete saved.ark_frame_roles_version;
        db.prepare('UPDATE omni_video_jobs SET request_snapshot_json=? WHERE id=?').run(JSON.stringify(saved), job.omni_job_id);
      }
      frameJobs.push(job);
    }
    assert.equal(upstream.length, 0, 'Both quoting and queueing must leave provider submission to the worker');

    await new Promise((resolve) => server.close(resolve)); server = null; closeDb();
    db = getDb({ path: filename, type: 'sqlite' }); runMigrationsAndEnsure(db); base = await serve();
    const read = await fetch(`${base}/api/v1/omni-video/jobs/${jobId}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(read.status, 200);
    const restored = await read.json();
    assert.equal(restored.data.assets.filter((asset) => asset.media_type === 'audio').length, 2);
    assert.equal(db.prepare('SELECT request_snapshot_json FROM omni_video_jobs WHERE id=?').get(jobId).request_snapshot_json, snapshot);
    assert.deepEqual(db.prepare('SELECT * FROM video_generations WHERE id=?').get(historyId), history);
    const multiRead = await fetch(`${base}/api/v1/omni-video/jobs/${multiJobId}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(multiRead.status, 200);
    const restoredMulti = (await multiRead.json()).data;
    assert.deepEqual(restoredMulti.assets.filter(asset => asset.media_type === 'audio')
      .map(asset => [asset.alias, asset.send_to_model]), [['manual.wav', 1], ['小周 · 角色音色', 1], ['林老师 · 角色音色', 1]]);
    assert.deepEqual(restoredMulti.request_snapshot.storyboard_voice_bindings, bindings);
    assert.equal(db.prepare('SELECT request_snapshot_json FROM omni_video_jobs WHERE id=?').get(multiJobId).request_snapshot_json, multiSnapshot);
    assert.equal(processed.length, 8);
    for (const { video_generation_id } of frameJobs) await originalProcess(db, log, video_generation_id);
    assert.equal(upstream.length, 4);
    const expectedIdentifier = createHash('sha256').update(`neibumanju:${user.id}`).digest('hex');
    for (const capture of upstream) {
      assert.equal(capture.path, '/api/v3/contents/generations/tasks');
      assert.equal(capture.body.safety_identifier, expectedIdentifier);
    }
    const media = ({ body }) => body.content.filter(item => item.type !== 'text').map(item => [
      item.role, Buffer.from(item.image_url.url.split(',')[1], 'base64').toString('utf8'),
    ]);
    assert.deepEqual(media(upstream[0]), [['first_frame', 'image.png']]);
    assert.equal(upstream[0].body.ratio, '9:16');
    assert.deepEqual(media(upstream[1]), [['first_frame', 'image.png'], ['last_frame', 'last.png']]);
    assert.equal(upstream[1].body.ratio, 'adaptive');
    assert.deepEqual(media(upstream[2]), [['reference_image', 'image.png']]);
    assert.deepEqual(media(upstream[3]), [['first_frame', 'image.png'], ['last_frame', 'last.png']]);
    assert.equal(upstream[3].body.model, FLASH);
    assert.equal(upstream[3].body.duration, 30);
    assert.equal(upstream[3].body.ratio, 'adaptive');
    for (const { video_generation_id } of frameJobs) {
      const row = db.prepare('SELECT status,billing_authorization_id FROM video_generations WHERE id=?').get(video_generation_id);
      assert.equal(row.status, 'failed');
      const transactions = db.prepare('SELECT type FROM billing_transactions WHERE authorization_id=? ORDER BY type').all(row.billing_authorization_id);
      assert.deepEqual(transactions.map(transaction => transaction.type), ['authorization', 'void']);
    }
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (provider) await new Promise(resolve => provider.close(resolve));
    closeDb(); config.loadConfig = originalConfig; videoService.processVideoGeneration = originalProcess;
    billing.createAuthorization = originalAuthorization;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
