// E2E：数字人 → 短视频（v1.20.0）
// 覆盖：/dh/video-meta、首帧图库 CRUD（含拒绝非图/引用保护）、生成校验（空台词/MOSS 音色不存在）、
//       builtin 全链（mock Vivix：上传图 → 提交 → 轮询 processing→succeeded → HLS 夹具 → MP4 落盘 →
//       file 端点 ftyp 魔数 + ?dl=1 附件头）、AI 随机台词（mock OpenAI）、分页、删除链、
//       以及 mux.js 纯 JS 转封装路线（parseM3U8 + remuxWithMuxJs 直测，不依赖重启服务）。
// mock 桩严格按真实 Vivix 信封形状：{code,message,data}、上传回 data.url、生成回 data.video_id、
// 轮询回 data.items[0]（.status/.playback_url/.video_duration_ms）——key 用假值，不碰真实额度。
// 用法：node scripts/e2e-dh-video.mjs  （会临时拉起 PORT=3987 的服务进程，用完即杀）
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

const PORT = 3987;
const B = `http://localhost:${PORT}/api`;
const MOCK_PORT = 19640;
const MOCK = `http://localhost:${MOCK_PORT}`;
const FIXT = path.resolve('scripts/fixtures/dh-video');
const ROOT = path.resolve('data/e2e-dh-video-root');

// ---------- 工具 ----------
let pass = 0, fail = 0;
const ck = (n, c, x = '') => { c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, x)); };
const j = (r) => r.json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitPort(port, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const ok = await new Promise((res) => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); });
    if (ok) return true;
    await sleep(300);
  }
  return false;
}

// ---------- mock Vivix + mock OpenAI ----------
const mockState = { submits: [], pollCount: 0, aiCalls: 0 };
const mockSrv = http.createServer((req, res) => {
  const send = (obj, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const auth = req.headers.authorization || '';
    if (req.method === 'POST' && (req.url === '/v1/files/images' || req.url === '/v1/files/audios')) {
      if (auth !== 'Bearer mock-key') return send({ code: 10003, message: 'invalid api key' }, 401);
      if (!/multipart\/form-data/i.test(req.headers['content-type'] || '')) return send({ code: 20008, message: 'upload type mismatch' }, 400);
      if (!body.length) return send({ code: 20008, message: 'empty upload' }, 400);
      // 真实信封：code=0 + data.url（服务端 vivixUpload 校验的就是 d.url）
      return send({ code: 0, message: 'ok', data: { url: `${MOCK}/mock/file-${mockState.pollCount}-${crypto.randomBytes(3).toString('hex')}` } });
    }
    if (req.method === 'POST' && req.url === '/v1/videos/generations') {
      let p = {}; try { p = JSON.parse(body.toString('utf8')); } catch {}
      mockState.submits.push({ auth, p });
      if (auth !== 'Bearer mock-key') return send({ code: 10003, message: 'invalid api key' }, 401);
      return send({ code: 0, message: 'ok', data: { video_id: 'mockvid-1' } });
    }
    if (req.method === 'GET' && req.url === '/v1/voices') {
      if (auth !== 'Bearer mock-key') return send({ code: 10003, message: 'invalid api key' }, 401);
      return send({ code: 0, message: 'success', data: { voices: [
        { voice_id: 'voice_1166827d', name: 'Prod Verify Dual Region 0826', language: 'en' },
        { voice_id: 'voice_cdae56d6', name: 'TEST-aishell3-SSB0005-tts-eval', language: 'zh' },
        { voice_id: 'voice_f1725147', name: 'AlleBrean-4du9-clone-20261009', language: 'en' },
      ] } });
    }
    if (req.method === 'GET' && req.url === '/v1/videos/generations/mockvid-1') {
      mockState.pollCount += 1;
      if (mockState.pollCount <= 2) return send({ code: 0, data: { items: [{ status: 'processing' }] } });
      return send({ code: 0, data: { items: [{ status: 'succeeded', playback_url: `${MOCK}/hls/clip.m3u8`, video_duration_ms: 18680 }] } });
    }
    if (req.method === 'GET' && req.url === '/hls/clip.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(fs.readFileSync(path.join(FIXT, 'clip.m3u8')));
    }
    if (req.method === 'GET' && req.url.startsWith('/hls/')) {
      const f = path.join(FIXT, path.basename(req.url));
      if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      return res.end(fs.readFileSync(f));
    }
    if (req.method === 'POST' && req.url === '/openai/chat/completions') { // mock 工作台总 AI（ai-script 用）
      mockState.aiCalls += 1;
      return send({ choices: [{ message: { content: '大家好呀，我是允初，美术系大一新生，最爱蹲在画室画水彩。' } }], model: 'mock-gpt', usage: { total_tokens: 66 } });
    }
    if (req.method === 'GET' && req.url.startsWith('/mock/')) { res.writeHead(200); return res.end('mock'); }
    res.writeHead(404); res.end('{}');
  });
});

// ---------- 夹具用户/角色（真库直写，finally 全清） ----------
const db = new DatabaseSync('data/workbench.sqlite');
db.exec('PRAGMA busy_timeout = 8000');
const { getTenantDb, closeTenantDb } = await import('../server/db.js');
const svc = await import('../server/services/dhVideoService.js');

db.prepare("INSERT INTO users(username,password_hash,role,allowed_pages,is_bot) VALUES('e2e_tmp_dhv','','user','[]',0)").run();
const uid = db.prepare('SELECT id FROM users WHERE username=?').get('e2e_tmp_dhv').id;
const mkTok = (u) => { const t = crypto.randomBytes(24).toString('hex'); db.prepare("INSERT INTO sessions(token,user_id,expires_at) VALUES(?,?,datetime('now','localtime','+30 minutes'))").run(t, u); return t; };
const tU = mkTok(uid);
// 第二个空租户用户（一个配 Key 的数字人角色都没有——测「Vivix API 未配置」分支）
db.prepare("INSERT INTO users(username,password_hash,role,allowed_pages,is_bot) VALUES('e2e_tmp_dhv2','','user','[]',0)").run();
const uid2 = db.prepare('SELECT id FROM users WHERE username=?').get('e2e_tmp_dhv2').id;
const tU2 = mkTok(uid2);
const admin = db.prepare("SELECT id FROM users WHERE role='admin' AND is_bot=0 ORDER BY id LIMIT 1").get();
const tA = mkTok(admin.id);
const H = (t) => ({ Authorization: 'Bearer ' + t });
const HJ = (t) => ({ ...H(t), 'Content-Type': 'application/json' });

let child = null;
let personaId = 0, imgId = 0, vidId = 0;
let aiBak = null; // ai_config 备份（主库与租户库都备份）

// 01.png（1088×1920 竖版，真实 Vivix 测试用图）——缺席则退回 1×1 PNG（魔数嗅探照样走）
const FIRST_PNG = fs.existsSync('D:/CC/vivix/01.png')
  ? fs.readFileSync('D:/CC/vivix/01.png')
  : Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

try {
  // ===== 0. 拉起 mock + 服务 =====
  await new Promise((r) => mockSrv.listen(MOCK_PORT, '127.0.0.1', r));
  child = spawn(process.execPath, ['--no-warnings', 'server/index.js'], { cwd: process.cwd(), env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', () => {}); child.stderr.on('data', () => {});
  ck('服务进程起来（3987）', await waitPort(PORT), '20s 内未监听');
  const tdb = getTenantDb(uid);

  // ===== 1. video-meta =====
  const meta = await j(await fetch(B + '/dh/video-meta', { headers: H(tU) }));
  ck('meta：分辨率档位', JSON.stringify(meta.resolutions) === JSON.stringify(['480p', '720p']), JSON.stringify(meta.resolutions));
  ck('meta：台词上限 500', meta.max_dialogue === 500);
  ck('meta：moss 音色结构在', meta.moss && Array.isArray(meta.moss.voices), JSON.stringify(meta.moss).slice(0, 80));
  ck('meta：租户没配 Vivix Key 时 vivix.ok=false', meta.vivix && meta.vivix.ok === false, JSON.stringify(meta.vivix));

  // ===== 2. 上传根目录（管理员） =====
  const setRoot = await j(await fetch(B + '/settings/upload-root', { method: 'POST', headers: HJ(tA), body: JSON.stringify({ dir: ROOT }) }));
  ck('配置上传根目录', setRoot.ok === true, JSON.stringify(setRoot));

  // ===== 3. 首帧图库 =====
  const badUp = await fetch(B + '/dh/video-images', { method: 'POST', headers: H(tU), body: (() => { const fd = new FormData(); fd.append('file', new Blob([Buffer.from('hello')], { type: 'text/plain' }), 'x.txt'); return fd; })() });
  ck('非图片被拒 400', badUp.status === 400, String(badUp.status));
  const fd = new FormData();
  fd.append('file', new Blob([FIRST_PNG], { type: 'image/png' }), '首帧01.png');
  const up = await j(await fetch(B + '/dh/video-images', { method: 'POST', headers: H(tU), body: fd }));
  imgId = Number(up.id);
  ck('上传返回 id', imgId > 0, JSON.stringify(up));
  const imgRow = tdb.prepare('SELECT * FROM dh_video_images WHERE id=?').get(imgId);
  ck('像素嗅探 1088×1920（→9:16）', imgRow && imgRow.width === 1088 && imgRow.height === 1920, JSON.stringify(imgRow && [imgRow.width, imgRow.height]));
  ck('图片落磁盘（无 base64 残留）', !!imgRow.storage_path && !imgRow.data, imgRow && imgRow.storage_path);
  const imgs = await j(await fetch(B + '/dh/video-images', { headers: H(tU) }));
  ck('图库列表含新图 + url', (imgs.items || []).some((i) => i.id === imgId && /video-images\/\d+\/raw$/.test(i.url)));
  const raw = Buffer.from(await (await fetch(B + `/dh/video-images/${imgId}/raw`, { headers: H(tU) })).arrayBuffer());
  ck('raw 端点回 PNG 魔数', raw.length > 8 && raw[0] === 0x89 && raw.slice(1, 4).toString() === 'PNG');

  // ===== 4. 角色（api_base 指 mock） =====
  const mkPersona = await j(await fetch(B + '/dh/personas', { method: 'POST', headers: HJ(tU), body: JSON.stringify({
    name: 'E2E短视频角色', type: '女友', api_base: MOCK, api_key: 'mock-key', model: 'vivix-a1-stream',
    voice_id: 'voice_cdae56d6', persona: JSON.stringify({ personaLine: '美术系大一新生允初，爱画水彩' }),
  }) }));
  personaId = Number(mkPersona.id);
  ck('建角色（Vivix 指向 mock）', personaId > 0, JSON.stringify(mkPersona));

  // ===== 4b. 该 Key 真实音色列表（新路由；必须不被 /dh/videos/:id 吃掉） =====
  // v1.21.0：路由不收 persona_id——Vivix 配置由服务端 resolveVivix 解析（页面无角色概念）
  const vlist = await fetch(B + '/dh/videos/voices', { headers: H(tU) });
  const vj = vlist.status === 200 ? await vlist.json() : {};
  ck('音色列表路由 200（未被 :id 抢走）', vlist.status === 200, String(vlist.status) + ' ' + JSON.stringify(vj).slice(0, 80));
  ck('音色列表 = mock /v1/voices 映射（zh 标中文）', (vj.voices || []).length === 3
    && vj.voices.some((v) => v.id === 'voice_cdae56d6' && v.label.includes('中文')), JSON.stringify(vj.voices || []).slice(0, 120));
  const meta2 = await j(await fetch(B + '/dh/video-meta', { headers: H(tU) }));
  ck('meta：配 Key 后 vivix.ok=true + api_base 脱敏', meta2.vivix && meta2.vivix.ok === true && /localhost|127\.0\.0\.1/.test(meta2.vivix.api_base || ''), JSON.stringify(meta2.vivix));
  const vNoCfg = await fetch(B + '/dh/videos/voices', { headers: H(tU2) });
  ck('空租户（没配 Vivix Key）音色列表 400 指路设置', vNoCfg.status === 400 && /未配置/.test((await vNoCfg.json()).error || ''), String(vNoCfg.status));

  // ===== 5. 生成前校验 =====
  const g1 = await fetch(B + '/dh/videos/generate', { method: 'POST', headers: HJ(tU), body: JSON.stringify({ image_id: imgId, dialogue: '   ' }) });
  ck('空台词被拒 400', g1.status === 400, String(g1.status));
  const g2 = await fetch(B + '/dh/videos/generate', { method: 'POST', headers: HJ(tU), body: JSON.stringify({ image_id: imgId, dialogue: '你好', voice_mode: 'moss', moss_voice_id: 999999 }) });
  ck('MOSS 音色不存在被拒 400', g2.status === 400, String(g2.status));
  const g3 = await fetch(B + '/dh/videos/generate', { method: 'POST', headers: HJ(tU2), body: JSON.stringify({ image_id: imgId, dialogue: '你好' }) });
  const g3j = await g3.json().catch(() => ({}));
  ck('租户没配 Vivix Key 被拒 400（指路设置）', g3.status === 400 && /未配置/.test(g3j.error || ''), String(g3.status) + ' ' + String(g3j.error || '').slice(0, 40));

  // ===== 6. builtin 全链（ffmpeg 或 mux.js，机器上有哪个走哪个） =====
  const gen = await j(await fetch(B + '/dh/videos/generate', { method: 'POST', headers: HJ(tU), body: JSON.stringify({
    image_id: imgId, dialogue: '学长好呀，我叫允初，是美术系的大一新生，平时最喜欢画水彩。',
    // 故意不带 prompt：复现生产翻车场景（空提示），载荷仍必须带默认 prompt（A1 必填）
    resolution: '720p', voice_mode: 'builtin', voice_id: 'voice_cdae56d6',
  }) }));
  vidId = Number(gen.id);
  ck('生成受理返回 id', gen.ok === true && vidId > 0, JSON.stringify(gen));

  const seenStages = [];
  let finalV = null;
  for (let i = 0; i < 60; i++) { // 轮询进度（服务端 5s 一拍，夹具两拍 processing → succeeded）
    await sleep(1500);
    finalV = await j(await fetch(B + `/dh/videos/${vidId}`, { headers: H(tU) }));
    if (finalV.stage) seenStages.push(finalV.stage + '@' + finalV.percent);
    if (finalV.status !== 'running') break;
  }
  ck('任务走到 succeeded', finalV && finalV.status === 'succeeded', JSON.stringify(finalV && { s: finalV.status, e: finalV.error }));
  ck('进度阶段有过程文案（进度条不空转）', seenStages.length >= 2 && seenStages.some((s) => /上传首帧|提交|生成中/.test(s)), seenStages.slice(0, 6).join(' | '));
  ck('时长/体积落库', finalV.duration_s > 5 && finalV.file_size > 50000, JSON.stringify({ d: finalV.duration_s, b: finalV.file_size }));
  ck('has_file=true', finalV.has_file === true);
  // mock 收到的提交载荷（真实信封字段名对得上）
  const sub = mockState.submits[0];
  ck('提交载荷字段（model/first_frame_image/video_ratio/resolution/dialogue/voice_id）+ 空提示也带默认 prompt（A1 必填）',
    sub && sub.p.model === 'vivix-a1' && !!sub.p.first_frame_image && sub.p.video_ratio === '9:16'
    && sub.p.resolution === '720p' && sub.p.dialogue && sub.p.voice_id === 'voice_cdae56d6' && !sub.p.audio
    && typeof sub.p.prompt === 'string' && sub.p.prompt.length > 0,
    JSON.stringify(sub && { keys: Object.keys(sub.p), prompt: sub.p.prompt }));

  // ===== 7. 成片端点 =====
  const fileRes = await fetch(B + `/dh/videos/${vidId}/file`, { headers: H(tU) });
  const mp4 = Buffer.from(await fileRes.arrayBuffer());
  ck('file 端点 200 + video/mp4', fileRes.status === 200 && /video\/mp4/.test(fileRes.headers.get('content-type') || ''), fileRes.headers.get('content-type'));
  ck('MP4 魔数 ftyp', mp4.slice(4, 8).toString() === 'ftyp' && mp4.length > 50000, `${mp4.length}B`);
  const dlRes = await fetch(B + `/dh/videos/${vidId}/file?dl=1`, { headers: H(tU) });
  ck('?dl=1 出附件头（文件名 URL 编码）', /attachment/.test(dlRes.headers.get('content-disposition') || '') && /短视频-/.test(decodeURIComponent(dlRes.headers.get('content-disposition') || '')), dlRes.headers.get('content-disposition'));

  // ===== 8. 分页 =====
  const page1 = await j(await fetch(B + `/dh/videos?page=1&pageSize=1`, { headers: H(tU) }));
  ck('分页 pageSize=1 生效', page1.pageSize === 1 && page1.items.length === 1 && page1.total >= 1, JSON.stringify({ p: page1.pageSize, n: page1.items.length, t: page1.total }));
  const pageBig = await j(await fetch(B + `/dh/videos?page=1&pageSize=500`, { headers: H(tU) }));
  ck('pageSize 上限夹到 100', pageBig.pageSize === 100, String(pageBig.pageSize));

  // ===== 9. AI 随机台词（总 AI 指向 mock OpenAI） =====
  const aiCfgCols = { model: 'mock-gpt', base_url: `${MOCK}/openai`, api_key: 'mock-ai-key' };
  const dbs = { main: db, tenant: tdb };
  aiBak = {};
  for (const [k, d] of Object.entries(dbs)) {
    try {
      aiBak[k] = d.prepare('SELECT * FROM ai_config WHERE id=1').get();
      d.prepare('UPDATE ai_config SET model=?, base_url=?, api_key=? WHERE id=1').run(aiCfgCols.model, aiCfgCols.base_url, aiCfgCols.api_key);
    } catch { aiBak[k] = null; } // 该库没这张表就算了
  }
  const ai = await j(await fetch(B + '/dh/videos/ai-script', { method: 'POST', headers: HJ(tU), body: JSON.stringify({}) }));
  ck('AI 随机台词返回文本', ai.ok === true && (ai.text || '').length > 10 && ai.style, JSON.stringify(ai).slice(0, 100));
  ck('AI 台词不超上限', (ai.text || '').length <= 500);
  ck('mock OpenAI 真被调用', mockState.aiCalls >= 1, String(mockState.aiCalls));

  // ===== 10. 引用保护 + 删除链 =====
  const delImgBusy = await fetch(B + `/dh/video-images/${imgId}`, { method: 'DELETE', headers: H(tU) });
  ck('被视频引用的首图不可删 400', delImgBusy.status === 400, String(delImgBusy.status));
  const list1 = await j(await fetch(B + '/dh/videos', { headers: H(tU) }));
  ck('视频列表 DTO 无角色信息（v1.21.0）+ image_url 配齐', (list1.items || []).some((v) => v.id === vidId
    && !('persona_name' in v) && !('persona_id' in v) && /video-images\/\d+\/raw$/.test(v.image_url || '')));
  const delV = await fetch(B + `/dh/videos/${vidId}`, { method: 'DELETE', headers: H(tU) });
  ck('删除视频 200', delV.ok, String(delV.status));
  const gone = await fetch(B + `/dh/videos/${vidId}`, { headers: H(tU) });
  ck('删除后详情 404', gone.status === 404, String(gone.status));
  const delImg = await fetch(B + `/dh/video-images/${imgId}`, { method: 'DELETE', headers: H(tU) });
  ck('引用清掉后首图可删', delImg.ok, String(delImg.status));

  // ===== 11. mux.js 纯 JS 转封装路线（Docker 无 ffmpeg 的兜底，直测函数） =====
  const m3u8Text = fs.readFileSync(path.join(FIXT, 'clip.m3u8'), 'utf8');
  const { segs, duration } = svc.parseM3U8(m3u8Text, `${MOCK}/hls/clip.m3u8`);
  ck('parseM3U8：4 段 + 总时长≈18.7s', segs.length === 4 && Math.abs(duration - 18.68) < 0.5, JSON.stringify({ n: segs.length, d: duration.toFixed(2) }));
  const tsBufs = segs.map((s) => fs.readFileSync(path.join(FIXT, path.basename(new URL(s).pathname))));
  const fm4 = await svc.remuxWithMuxJs(tsBufs);
  ck('mux.js 转 fMP4：ftyp 魔数 + 体积合理', fm4.slice(4, 8).toString() === 'ftyp' && fm4.length > 100000, `${fm4.length}B`);

  // ===== 12. wavToMono16：立体声折叠（MOSS 产 48k 立体声，A1 只吃单声道） =====
  const mkWav = (ch, sr, frames) => { // 16bit PCM wav 构造器（fmt16 标准 44 字节头）
    const b = Buffer.alloc(44 + frames * ch * 2);
    b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(36 + frames * ch * 2, 4); b.write('WAVE', 8, 'latin1');
    b.write('fmt ', 12, 'latin1'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(ch, 22);
    b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * ch * 2, 28); b.writeUInt16LE(ch * 2, 32); b.writeUInt16LE(16, 34);
    b.write('data', 36, 'latin1'); b.writeUInt32LE(frames * ch * 2, 40);
    return b;
  };
  const stereo = mkWav(2, 48000, 100);
  for (let f = 0; f < 100; f++) { stereo.writeInt16LE(1000 + f, 44 + f * 4); stereo.writeInt16LE(2000 + f, 44 + f * 4 + 2); }
  const mono = svc.wavToMono16(stereo);
  ck('立体声折叠成单声道（长度减半+头正确）', mono.readUInt16LE(22) === 1 && mono.length === 44 + 100 * 2
    && mono.readUInt32LE(24) === 48000 && mono.readUInt32LE(40) === 200, `${mono.readUInt16LE(22)}ch ${mono.length}B`);
  ck('样本 = 左右平均（(1000+2000)/2=1500）', mono.readInt16LE(44) === 1500 && mono.readInt16LE(52) === 1504, String(mono.readInt16LE(44)));
  ck('已单声道原样返回', svc.wavToMono16(mono) === mono);
  const prodWav = fs.readFileSync('D:/CC/vivix/moss-voice4.wav'); // 生产真身（48k 立体声 2.6MB）
  const prodMono = svc.wavToMono16(prodWav);
  ck('生产 MOSS wav 折叠：2ch→1ch、48k 保留、时长不变', prodWav.readUInt16LE(22) === 2 && prodMono.readUInt16LE(22) === 1
    && prodMono.readUInt32LE(24) === 48000 && Math.abs(prodMono.length - prodWav.length / 2) < 128, `${prodMono.length}B`);

  // ===== 13. 依赖状态 + 拉取（v1.21.0 设置页「短视频依赖」按钮） =====
  const deps = await j(await fetch(B + '/dh/video-deps', { headers: H(tU) }));
  ck('依赖状态：结构在（ffmpeg.available 布尔 + platform）', deps && typeof deps.ffmpeg.available === 'boolean' && !!deps.platform, JSON.stringify(deps).slice(0, 120));
  ck('依赖状态：mux.js vendor 可加载', deps.muxjs === true);
  const fetchNoAdmin = await fetch(B + '/dh/video-deps/fetch', { method: 'POST', headers: HJ(tU), body: '{}' });
  ck('拉取依赖：非管理员 403', fetchNoAdmin.status === 403, String(fetchNoAdmin.status));
  if (process.platform === 'win32') { // Linux 上会真启动下载，只在 Windows 断言拒绝分支
    const fetchWin = await fetch(B + '/dh/video-deps/fetch', { method: 'POST', headers: HJ(tA), body: '{}' });
    const fwj = await fetchWin.json().catch(() => ({}));
    ck('拉取依赖：Windows 拒绝 400（只支持 Linux 容器）', fetchWin.status === 400 && /Linux/.test(fwj.error || ''), String(fetchWin.status) + ' ' + String(fwj.error || '').slice(0, 50));
  }

  console.log(`\n${pass} 通过, ${fail} 失败`);
  if (fail) process.exitCode = 1;
} catch (e) {
  fail++;
  console.error('E2E 异常:', e);
  process.exitCode = 1;
} finally {
  // 清理：ai_config 还原 → 角色/用户/会话 → 租户库 → mock/服务进程 → 落盘目录
  try {
    if (aiBak) {
      for (const [k, bak] of Object.entries(aiBak)) {
        if (!bak) continue;
        const d = k === 'main' ? db : getTenantDb(uid);
        d.prepare('UPDATE ai_config SET model=?, base_url=?, api_key=?, updated_at=? WHERE id=1')
          .run(bak.model || '', bak.base_url || '', bak.api_key || '', bak.updated_at || null);
      }
    }
  } catch (e) { console.error('ai_config 还原失败（要手动看一眼）:', e.message); }
  try { if (personaId) await fetch(B + `/dh/personas/${personaId}`, { method: 'DELETE', headers: H(tU) }); } catch {}
  try { getTenantDb(uid).prepare('DELETE FROM dh_video_images WHERE id>?').run(0); } catch {} // 租户级首帧图全清（夹具用户专属）
  try { getTenantDb(uid).prepare('DELETE FROM dh_videos').run(); } catch {}
  try {
    // 兜底删残留角色（noKey 那个若上面 persona 删除失败也在此清）
    getTenantDb(uid).prepare("DELETE FROM dh_personas WHERE name LIKE 'E2E%'").run();
  } catch {}
  try { db.prepare('DELETE FROM sessions WHERE user_id=?').run(uid); } catch {}
  try { db.prepare('DELETE FROM sessions WHERE user_id=?').run(uid2); } catch {}
  try { db.prepare('DELETE FROM sessions WHERE token=?').run(tA); } catch {}
  try { db.prepare('DELETE FROM users WHERE id=?').run(uid); } catch {}
  try { db.prepare('DELETE FROM users WHERE id=?').run(uid2); } catch {}
  try { closeTenantDb(uid); } catch {}
  try { closeTenantDb(uid2); } catch {}
  try { db.close(); } catch {}
  try { mockSrv.close(); } catch {}
  if (child) { try { child.kill(); } catch {} try { const { execSync } = await import('node:child_process'); if (process.platform === 'win32') execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' }); } catch {} }
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
}
