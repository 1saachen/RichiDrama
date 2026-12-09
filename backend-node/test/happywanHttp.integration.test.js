const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { modelCatalogFixture } = require('./helpers/modelCatalogFixture');
const billing = require('../src/services/billingService');

test('HappyWan receipts distinguish terminal failures from uncertain paid results', () => {
  const { pollResult, actualUsage } = require('../src/services/happywanVideo');
  assert.equal(pollResult({ output:{ task_status:'RUNNING' } }, {}), null);
  const canceled = pollResult({ output:{ task_status:'CANCELED', message:'canceled' } }, {});
  assert.equal(canceled.error,'canceled');
  for (const status of ['UNKNOWN','SUCCEEDED']) {
    const result = pollResult({ request_id:'query-id', output:{ task_status:status } }, {});
    assert.equal(result.ambiguous,true);
    assert.equal(result.provider_request_id,'query-id');
  }
  assert.throws(() => actualUsage({input_video_duration:2,duration:8}),/核验/);
  assert.throws(() => actualUsage({}),/核验/);
});

test('HappyWan shared credential, paid async HTTP flow and durable results for both models', { timeout: 90000 }, async () => {
  const f = await modelCatalogFixture();
  const storage = path.join(f.root, 'storage');
  fs.mkdirSync(storage, { recursive: true });
  const previous = process.env.CFG_STORAGE__LOCAL_PATH;
  process.env.CFG_STORAGE__LOCAL_PATH = storage;
  const calls = [];
  let rejectedDownloads = 0;
  let upstream;
  const videoClient = require('../src/services/videoClient');
  const poll = videoClient.pollVideoTask;
  try {
    const clip = path.join(f.root, 'fixture.mp4');
    const encoded = spawnSync(require('../src/utils/ffmpegPath').getFfmpegPath(), [
      '-v','error','-y','-f','lavfi','-i','color=c=blue:s=1280x720:r=24:d=1','-c:v','libx264','-threads','1','-pix_fmt','yuv420p',clip,
    ], { encoding: 'utf8' });
    assert.equal(encoded.status, 0, encoded.error?.message || encoded.stderr);
    const bytes = fs.readFileSync(clip);
    upstream = http.createServer(async (req, res) => {
      if (req.url === '/recover.mp4') {
        if (++rejectedDownloads <= 3) { res.writeHead(503); res.end(); return; }
        res.writeHead(200, { 'content-type':'video/mp4' }); res.end(bytes); return;
      }
      if (req.url === '/result.mp4') { res.writeHead(200, { 'content-type':'video/mp4' }); res.end(bytes); return; }
      res.setHeader('content-type', 'application/json');
      if (req.headers.authorization !== 'Bearer fixture-only') { res.writeHead(401); res.end('{}'); return; }
      if (req.method === 'POST' && req.url === '/api/v1/services/aigc/video-generation/video-synthesis' && req.headers['x-dashscope-async'] === 'enable') {
        let body = ''; for await (const chunk of req) body += chunk;
        const index = calls.push(JSON.parse(body));
        res.end(JSON.stringify({ request_id: 'submit-' + index, output: { task_id: 'task-' + index, task_status: 'PENDING' } }));
        return;
      }
      const index = Number(/^\/api\/v1\/tasks\/task-(\d+)$/.exec(req.url)?.[1]);
      if (!index) { res.writeHead(404); res.end('{}'); return; }
      const prompt = calls[index - 1].input.prompt;
      const output = prompt === 'reject' ? { task_status: 'FAILED', message: 'fixture rejected' }
        : { task_status: 'SUCCEEDED', video_url: 'http://127.0.0.1:' + upstream.address().port + (prompt === 'resume' ? '/recover.mp4' : '/result.mp4') };
      res.end(JSON.stringify({ output, request_id: 'poll-' + index, usage: prompt === 'missing' ? {} : { duration: 3.25, input_video_duration: 0, output_video_duration: 3.25 } }));
    });
    upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
    const models = ['happywan', 'happywan-prime'];
    const cookie = (await f.request('POST','/auth/login',{ username:'catalog-admin', password:'fixture-password' })).cookie;
    const api = (method, route, body) => f.request(method, route, body, cookie);
    const connections = await api('GET', '/admin/provider-connections');
    const conn = connections.body.data.find(item => item.provider === 'qianwenai-happywan');
    assert.equal(conn.base_url, 'https://maas.qianwenaiapi.com');
    assert.equal(conn.has_api_key, false);
    assert.deepEqual(conn.bindings, []);
    const saved = await api('PATCH', '/admin/provider-connections/' + conn.id, { base_url: 'http://127.0.0.1:' + upstream.address().port, api_key: 'fixture-only' });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.data.bindings[0].model, models);
    assert.ok(!JSON.stringify(saved.body).includes('fixture-only'));
    const spec = { model: models[0], duration: 4, resolution: '720p', aspect_ratio: '16:9' };
    assert.equal((await api('POST', '/omni-video-jobs/quote', spec)).status, 400);
    billing.savePriceBook(f.db, f.admin.id, { name:'Trial price', provider:conn.provider, status:'published', items:models.map(model => ({ service_type:'video', model, meter:'second', unit_price:1 })) });
    for (const model of models) {
      const listed = await api('POST','/admin/model-catalog',{ service_type:'video', model, status:'active' });
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
    }
    const project = (await api('POST','/dramas',{ title:'isolated HappyWan trial' })).body.data.id;
    const quote = await api('POST','/omni-video-jobs/quote',{ ...spec, duration:45 });
    assert.equal(quote.status, 200, JSON.stringify(quote.body));
    assert.equal(quote.body.data.usage.second, 45);
    const request = { ...spec, drama_id:project, prompt:'frames', first_frame_url:'https://media.invalid/first.png', last_frame_url:'https://media.invalid/last.jpg', idempotency_key:'trial-frames' };
    for (const invalid of [{ duration:46 },{ service_type:'image' },{ ai_config_id:f.config.id },{ reference_image_urls:['https://media.invalid/ref.png'] },{ reference_video_urls:['https://media.invalid/a.mp4'] }]) {
      assert.equal((await api('POST','/videos',{ ...request, ...invalid })).status, 400);
    }
    const first = await api('POST','/videos',request);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal((await api('POST','/videos',request)).body.data.id, first.body.data.id);
    const ids = [first.body.data.id];
    for (const prompt of ['text','missing','reject']) {
      const body = { ...spec, model:models[1], duration:2, source_context:'single_video_tool', prompt, idempotency_key:'trial-' + prompt };
      const result = await api('POST','/omni-video-jobs',body);
      assert.equal(result.status, 201, JSON.stringify(result.body));
      const id = result.body.data.video_generation_id;
      assert.equal((await api('POST','/omni-video-jobs',body)).body.data.video_generation_id, id);
      ids.push(id);
    }
    const deadline = Date.now() + 50000;
    const row = id => f.db.prepare('SELECT * FROM video_generations WHERE id=?').get(id);
    while (ids.some(id => row(id).status === 'processing') && Date.now() < deadline) await delay(150);
    assert.equal(calls.length, 4);
    const frames = calls.find(call => call.input.prompt === 'frames');
    assert.deepEqual(frames.input.media.map(item => item.type), ['first_frame','last_frame']);
    assert.equal(frames.parameters.reference_task_type, 'auto');
    assert.equal(frames.model, models[0]);
    const text = calls.find(call => call.input.prompt === 'text');
    assert.equal(text.model, models[1]);
    assert.equal(text.input.media, undefined);
    assert.deepEqual(text.parameters,{ reference_task_type:'auto', resolution:'720P', ratio:'16:9', duration:2, audio:true, watermark:false });
    for (const id of ids.slice(0,3)) {
      const result = row(id);
      assert.equal(result.status, 'completed', result.error_msg);
      assert.ok(fs.existsSync(path.join(storage,result.local_path)));
      assert.ok(result.video_url.startsWith('/static/'));
      const charge = f.db.prepare('SELECT usage_json FROM billing_usage_logs WHERE authorization_id=?').get(result.billing_authorization_id);
      if (id === ids[2]) {
        assert.equal(charge, undefined);
        assert.equal(f.db.prepare('SELECT status FROM billing_reconciliation_cases WHERE authorization_id=?').get(result.billing_authorization_id).status,'pending');
      } else assert.equal(JSON.parse(charge.usage_json).second, 3.25);
    }
    assert.equal(row(ids[3]).status, 'failed');
    assert.ok(f.db.prepare("SELECT 1 FROM billing_transactions WHERE type='void' AND authorization_id=?").get(row(ids[3]).billing_authorization_id));
    // Model a process exit after the receipt was persisted but before the first poll.
    videoClient.pollVideoTask = async () => ({ stopped: true, local_status: 'processing' });
    const pending = await api('POST','/videos',{ ...request, prompt:'resume', first_frame_url:null, last_frame_url:null,
      reference_image_urls:['https://media.invalid/ref-1.png','https://media.invalid/ref-2.png'], idempotency_key:'resume-trial' });
    assert.equal(pending.status, 201, JSON.stringify(pending.body));
    const pendingId = pending.body.data.id;
    const receiptDeadline = Date.now() + 5000;
    while (!row(pendingId).provider_task_id && Date.now() < receiptDeadline) await delay(50);
    assert.ok(row(pendingId).provider_task_id);
    assert.equal(row(pendingId).status,'processing');
    const referenceCall = calls.find(call => call.input.prompt === 'resume');
    assert.equal(referenceCall.parameters.reference_task_type, 'reference');
    assert.deepEqual(referenceCall.input.media, [{type:'reference_image',url:'https://media.invalid/ref-1.png'}, {type:'reference_image',url:'https://media.invalid/ref-2.png'}]);
    videoClient.pollVideoTask = poll;
    const legacy = f.db.prepare("INSERT INTO video_generations(owner_user_id,model,status,created_at,updated_at) VALUES(?, 'previous-model','failed',?,?)").run(f.admin.id, new Date().toISOString(), new Date().toISOString());
    await f.restart();
    require('../src/services/videoService').resumeProcessingVideoGenerations(f.db, f.log);
    const recoveryDeadline = Date.now() + 30000;
    while (row(pendingId).status === 'processing' && Date.now() < recoveryDeadline) await delay(150);
    assert.equal(row(pendingId).status, 'failed');
    assert.equal(rejectedDownloads, 3);
    const recovery = { confirm:true, recover_provider_result:true, reason:'recover fixture download', idempotency_key:'recover-receipt' };
    const archiveRoute = '/admin/production/' + pendingId + '/retry-archive';
    const retry = await api('POST', archiveRoute, recovery);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal((await api('POST', archiveRoute, recovery)).body.data.status, 'processing');
    const downloadDeadline = Date.now() + 25000;
    while (row(pendingId).status === 'processing' && Date.now() < downloadDeadline) await delay(150);
    assert.equal(row(pendingId).status,'completed',row(pendingId).error_msg);
    assert.equal((await api('POST', archiveRoute, recovery)).body.data.status, 'completed');
    assert.equal(f.db.prepare('SELECT status FROM billing_reconciliation_cases WHERE authorization_id=?').get(row(pendingId).billing_authorization_id).status, 'resolved');
    assert.equal(rejectedDownloads, 4);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM billing_usage_logs WHERE authorization_id=?').get(row(pendingId).billing_authorization_id).n,1);
    assert.equal((await api('GET','/videos/' + legacy.lastInsertRowid)).body.data.model, 'previous-model');
    const history = await api('GET','/omni-video-jobs?tool_only=1');
    assert.equal(history.status, 200);
    const archived = history.body.data.find(item => item.video_generation_id === ids[1]);
    assert.equal(archived.updated_at, row(ids[1]).updated_at);
    assert.notEqual(archived.updated_at, archived.created_at);
    for (const id of ids.slice(0,3)) assert.equal((await api('GET','/videos/' + id)).body.data.local_path,row(id).local_path);
    assert.equal((await api('GET','/admin/provider-connections')).body.data.filter(item => item.provider === conn.provider).length,1);
    assert.equal((await api('POST','/videos',request)).body.data.id, ids[0]);
    assert.equal(calls.length,5);

    // An early trial could void the hold after a confirmed output download failed.
    // Restore its bytes, preserving the closed ledger and the pending usage evidence.
    rejectedDownloads = 0;
    const older = await api('POST','/videos',{ ...request, prompt:'resume', idempotency_key:'trial-released-download' });
    assert.equal(older.status, 201);
    const olderId = older.body.data.id;
    const olderDeadline = Date.now() + 30000;
    while (row(olderId).status === 'processing' && Date.now() < olderDeadline) await delay(150);
    assert.equal(row(olderId).status, 'failed');
    const oldAuth = row(olderId).billing_authorization_id;
    billing.voidAuthorization(f.db, f.admin, oldAuth, '视频下载失败');
    const restore = await api('POST','/admin/production/' + olderId + '/retry-archive', { ...recovery, idempotency_key:'restore-released-receipt' });
    assert.equal(restore.status, 200, JSON.stringify(restore.body));
    const restoredDeadline = Date.now() + 25000;
    while (row(olderId).status === 'processing' && Date.now() < restoredDeadline) await delay(150);
    assert.equal(row(olderId).status, 'completed');
    assert.ok(fs.existsSync(path.join(storage, row(olderId).local_path)));
    const openCase = f.db.prepare('SELECT status,observed_usage_json FROM billing_reconciliation_cases WHERE authorization_id=?').get(oldAuth);
    assert.equal(openCase.status, 'pending');
    assert.equal(JSON.parse(openCase.observed_usage_json).second, 3.25);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM billing_usage_logs WHERE authorization_id=?').get(oldAuth).n, 0);
    assert.equal(calls.length,6);
  } finally {
    videoClient.pollVideoTask = poll;
    if (upstream) await new Promise(resolve => upstream.close(resolve));
    if (previous === undefined) delete process.env.CFG_STORAGE__LOCAL_PATH; else process.env.CFG_STORAGE__LOCAL_PATH = previous;
    await f.close();
  }
});
