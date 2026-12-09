'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { resolveStorageFile } = require('../utils/storagePath');
const costTransport = require('./costTransport');

const PROVIDER = 'qianwenai-happywan';
const MODELS = ['happywan', 'happywan-prime'];
const ratios = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];
const limits = { duration: { min: 2, max: 45, step: 1 }, resolutions: ['480p', '720p', '1080p'], aspect_ratios: ratios };
const supports = { text_to_video: true, image_reference: { max: 9 }, first_last_frame: true, output_audio: true,
  video_reference: false, video_extend: false, audio_reference: false, audio_driven: false };

function applies(provider, model) { return provider === PROVIDER && MODELS.includes(model); }
function duration(value) {
  const seconds = Number(value ?? 15);
  if (!Number.isInteger(seconds) || seconds < 2 || seconds > 45) throw new Error('HappyWan 视频时长须为 2–45 的整数秒');
  return seconds;
}

function validateInput(body) {
  duration(body.duration);
  if (body.reference_video_urls?.length || body.video_url || body.has_video_input || body.reference_audio_urls?.length || body.voice_reference_url || body.audio_url
      || ['edit', 'extend'].includes(body.reference_task_type || body.task_type)) throw new Error('当前 HappyWan 接入支持文本、首尾帧及参考图片');
  if (body.reference_image_urls?.length > supports.image_reference.max) throw new Error('HappyWan 工作台最多使用 9 张参考图');
  if (body.reference_image_urls?.length && (body.first_frame_url || body.last_frame_url || body.first_frame_local_path || body.last_frame_local_path))
    throw new Error('首尾帧不能与参考图片混用');
}

async function imageUrl(db, ownerUserId, value, opts) {
  const raw = String(value).trim();
  if (/^data:image\/[\w.+-]+;base64,/i.test(raw) || /^oss:\/\/dashscope-instant\//.test(raw)) return raw;
  if (/^https?:\/\//i.test(raw)) {
    const url = new URL(raw);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return url.href;
    if (!url.pathname.startsWith('/static/')) throw new Error('本地参考图须使用平台素材路径');
    return imageUrl(db, ownerUserId, decodeURIComponent(url.pathname), opts);
  }
  const key = raw.replace(/^\/static\//, '');
  const file = resolveStorageFile(opts.storage_local_path, key);
  const canonicalKey = path.relative(await fs.realpath(opts.storage_local_path), file).split(path.sep).join('/');
  const access = require('./mediaAuthorizationService').authorizeMediaPath(db, canonicalKey, ownerUserId, { storageRoot: opts.storage_local_path });
  if (!access.allowed) throw new Error('参考图不属于当前账号或项目');
  const mime = { '.png':'png', '.jpg':'jpeg', '.jpeg':'jpeg', '.webp':'webp', '.gif':'gif', '.bmp':'bmp', '.tiff':'tiff', '.heic':'heic', '.heif':'heif' }[path.extname(file).toLowerCase()];
  if (!mime || (await fs.stat(file)).size > 30 * 1024 * 1024) throw new Error('HappyWan 参考图格式不支持或超过 30 MB');
  return 'data:image/' + mime + ';base64,' + (await fs.readFile(file)).toString('base64');
}

async function submit(db, config, opts, ownerUserId) {
  if (!applies(config.provider, opts.model)) throw new Error('请选择 HappyWan 视频型号');
  if (!config.api_key) throw new Error('请先在千问 HappyWan 供应商连接中填写 API Key');
  const media = [];
  const frames = [[opts.first_frame_url || opts.image_url, 'first_frame'], [opts.last_frame_url, 'last_frame']];
  const sources = opts.reference_urls?.length ? opts.reference_urls.map(url => [url, 'reference_image']) : frames;
  for (const [url, type] of sources) if (url) media.push({ type, url: await imageUrl(db, ownerUserId, url, opts) });
  const input = { prompt: opts.prompt || '' };
  if (media.length) input.media = media;
  if (!input.prompt && !media.length) throw new Error('请填写提示词或选择参考图片');
  const parameters = {
    reference_task_type: media.some(m => m.type === 'reference_image') ? 'reference' : 'auto',
    resolution: (opts.resolution || '480p').toUpperCase(), ratio: opts.aspect_ratio || '16:9',
    duration: duration(opts.duration), audio: true, watermark: !!opts.watermark,
  };
  const endpoint = config.base_url.replace(/\/+$/, '') + '/api/v1/services/aigc/video-generation/video-synthesis';
  try {
    const res = await costTransport.fetchSubmission(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120000),
      headers: { Authorization: 'Bearer ' + config.api_key, 'Content-Type': 'application/json', 'X-DashScope-Async': 'enable' },
      body: JSON.stringify({ model: opts.model, input, parameters }),
    });
    const data = await res.json().catch(() => ({}));
    const requestId = data.request_id || res.headers.get('x-request-id');
    if (!res.ok || data.code) return { error: data.message || data.code || 'HappyWan HTTP ' + res.status, ambiguous: res.status >= 500 || res.status === 408, provider_request_id: requestId };
    if (!data.output?.task_id) return { error: 'HappyWan 提交回执缺少任务 ID', ambiguous: true, provider_request_id: requestId };
    return { task_id: data.output.task_id, provider_request_id: requestId };
  } catch (error) { return { error: 'HappyWan 提交结果未知：' + error.message, ambiguous: true }; }
}

function pollResult(data, snapshot) {
  const output = data.output || {};
  const receipt = { provider_request_id: data.request_id, provider_response_snapshot: snapshot };
  if (output.task_status === 'SUCCEEDED' && /^https?:\/\//i.test(output.video_url || ''))
    return { ...receipt, video_url: output.video_url, usage: data.usage };
  if (['FAILED', 'CANCELED'].includes(output.task_status)) return { ...receipt, error: output.message || data.message || output.task_status };
  if (['SUCCEEDED', 'UNKNOWN'].includes(output.task_status)) return { ...receipt, error: 'HappyWan 结果需要核对：' + output.task_status, ambiguous: true };
  return null;
}

function actualUsage(raw) {
  const seconds = raw?.output_video_duration ?? raw?.duration;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0 || seconds > 45 || Number(raw?.input_video_duration || 0) !== 0)
    throw new Error('HappyWan 缺少可核验的实际输出秒数，保留预授权等待对账');
  return { second: seconds };
}

module.exports = { PROVIDER, MODELS, limits, supports, applies, duration, validateInput, submit, pollResult, actualUsage };
