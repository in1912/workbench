// 数字人·短视频（v1.20.0，「数字人 → 短视频」tab）：首帧图 + 台词 → Vivix A1 → MP4 落地。
//
// 与实时会话（dhService）的关系：只复用「数字人 → 设置 → API 接入（Vivix 实时数字人）」里配的
// api_base/api_key（v1.21.0 用户定调：短视频页面只认这份 API 配置，不出现任何角色信息；
// 配置载体仍是 dh_personas 行，经 resolveVivix 内部解析，字段不出服务端）。模型固定 vivix-a1
//（异步视频生成，非 -stream 流式），其余链路独立：
//   选图 → [MOSS-TTS-Nano 合成 wav →] 上传 Vivix → POST /v1/videos/generations →
//   轮询 → 下载 HLS 分段 → 转封装 MP4 → 落盘 → 历史列表在线播放/下载
//
// 声音两路（2026-10-30 D:\CC\vivix 实测定案）：
//   builtin：dialogue + voice_id 走 Vivix 服务端 TTS。音色只认该 Key GET /v1/voices 里的
//            voice_* 克隆音色（前端下拉即从此接口拉）；dh.VOICES 的 long* 内置 Qwen 音色会被
//            判 invalid request——被拒时报错文案提示换克隆音色或改走 MOSS；
//   moss：MOSS-TTS-Nano 本地合成 wav → 折叠单声道（体积减半）→ /v1/files/audios → audio 驱动
//         （口型同步）。合成走 ttsService.synthesize（带缓存，同文同色秒回）。
//   注意：prompt 必填（见 DEFAULT_PROMPT）——表演提示为空也要发默认舞台指令，否则整单被拒。
//
// MP4 落地双路：本机有 ffmpeg → 转码成 H.264 Constrained Baseline（标准 MP4，兼容性最好）；
// 没有（Docker 容器默认不带）→ mux.js 纯 JS 转封装成 fMP4（videojs 同款库，浏览器/主流播放器可播，
// 引擎已 vendor 进 server/vendor/，随升级包走 server/ 白名单，容器无需 npm install）。
// ffmpeg 也可由设置页「短视频依赖」一键拉静态单文件到 <data>/bin/（fetchFfmpegDep，v1.21.0）。
// v1.21.3 起 -c copy 转封装改为转码：Vivix 出片是 H.264 High，iPhone（微信/Safari 全 WebKit）解这批
// High 片「有声无画」、桌面 Chrome 软解正常（2026-10-30 meet 项目实锤，转 Baseline 即愈）——
// 转封装把 High 原样带进成片，必须在源头这一步换掉。转码烧 CPU：preset 用 veryfast（弱 CPU 的 NAS
// 容器也能在超时内跑完，超时随之 5→10 分钟），音频本来就是 AAC，直接 copy 不动它。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { getSetting } = require('../db');
const storagePaths = require('./storagePaths');
const aiService = require('./aiService');
const tts = require('./ttsService');

const MODEL = 'vivix-a1';        // A1 异步视频生成（720p 上限；分辨率另由 resolution 控制）
// A1 的 prompt 是必填字段：载荷里没有它整个请求会被判 "The generation request is invalid"
// （2026-10-30 实测定位：媒体/音色/声道全排除后，脚本注入的这句默认 prompt 是唯一差异）。
// 用户没填表演提示时就用这句已验证的默认舞台指令。
const DEFAULT_PROMPT = 'Character delivers the line naturally to camera, subtle head motion and blinks.';
const MAX_DIALOGUE = 500;        // 台词上限：MOSS 合成 wav ≈ 每百字 1.4MB，500 字仍 <10MB 上传限
const RESOLUTIONS = ['480p', '720p'];
const SUBMIT_RETRIES = 3;        // 提交撞 429（30008 容量不足）时的重试次数
const POLL_MS = 5000;
const JOB_TIMEOUT_MS = 15 * 60 * 1000;

function httpErr(msg, status = 500) { return Object.assign(new Error(msg), { status }); }

// ---------- 图片魔数 + 像素尺寸嗅探（png / jpeg / webp；出 video_ratio 用） ----------
function sniffImage(buf) {
  if (!buf || buf.length < 24) return null;
  // PNG：IHDR 固定在 16~23 字节
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mime: 'image/png', w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  // JPEG：逐段找 SOF0/2（C0/C2），取第 5~8 字节的高宽
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xc0 || m === 0xc2) return { mime: 'image/jpeg', h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return { mime: 'image/jpeg', w: 0, h: 0 };
  }
  // WEBP：VP8X(30bit)/VP8(同步码后)/VP8L 首部
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') {
    const tag = buf.slice(12, 16).toString('latin1');
    if (tag === 'VP8X') return { mime: 'image/webp', w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
    if (tag === 'VP8 ') return { mime: 'image/webp', w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
    if (tag === 'VP8L') {
      const b = buf.readUInt32LE(21);
      return { mime: 'image/webp', w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 };
    }
    return { mime: 'image/webp', w: 0, h: 0 };
  }
  return null;
}

// ---------- 首帧图库存取（租户级；口径同 dh_images：磁盘优先，回退 base64 入库） ----------
function listImages(tdb) {
  return tdb.prepare(
    'SELECT * FROM dh_video_images ORDER BY id DESC'
  ).all().map((im) => ({
    id: im.id, orig_name: im.orig_name, mime: im.mime, size: im.size,
    width: im.width, height: im.height,
    where: im.storage_path ? 'disk' : 'db',
    storage_path: im.storage_path || '',
    url: `/api/dh/video-images/${im.id}/raw`,
    created_at: im.created_at,
  }));
}
function getImage(tdb, id) { return tdb.prepare('SELECT * FROM dh_video_images WHERE id=?').get(Number(id) || -1); }
function imageBuffer(im) {
  if (im.storage_path && fs.existsSync(im.storage_path)) return fs.readFileSync(im.storage_path);
  if (im.data) return Buffer.from(im.data, 'base64');
  return null;
}
function storeImage(tdb, { originalname, mimetype, buffer }) {
  const sniffed = sniffImage(buffer);
  if (!sniffed) throw httpErr('仅支持 PNG / JPG / WEBP 图片', 400);
  if (buffer.length > 10 * 1024 * 1024) throw httpErr('图片超过 10MB 上限', 400);
  const uid = require('../db').tenantIdOf(tdb);
  const p = storagePaths.bestEffortSave('dh-video-images', originalname, buffer, uid != null ? `t${uid}_` : '');
  if (!p && buffer.length > 4 * 1024 * 1024) {
    throw httpErr('未配置上传目录，无法保存大于 4MB 的图片（设置 → 存储路径）', 400);
  }
  const r = tdb.prepare(
    'INSERT INTO dh_video_images(orig_name,mime,size,storage_path,data,width,height) VALUES(?,?,?,?,?,?,?)'
  ).run(String(originalname || 'image').slice(0, 120), sniffed.mime, buffer.length, p || '',
    p ? '' : buffer.toString('base64'), sniffed.w || 0, sniffed.h || 0);
  return { id: Number(r.lastInsertRowid), width: sniffed.w, height: sniffed.h };
}
function deleteImage(tdb, id) {
  const im = getImage(tdb, id);
  if (!im) return;
  if (im.storage_path) { try { fs.unlinkSync(im.storage_path); } catch { /* 文件不在就算了 */ } }
  // 有视频引用时保留记录（封面还要用），只删没有引用的
  const used = tdb.prepare('SELECT COUNT(*) AS c FROM dh_videos WHERE image_id=?').get(im.id).c;
  if (!used) tdb.prepare('DELETE FROM dh_video_images WHERE id=?').run(im.id);
  else throw httpErr('这张首图已被历史视频引用，先删对应视频才能删除', 400);
}

// ---------- Vivix A1 客户端（信封 {code,message,data}；提交另有业务层 data.error_code） ----------
async function vivixFetch(p, apiPath, { method = 'GET', body, formData, timeoutMs = 60000 } = {}) {
  const base = String(p.api_base || '').replace(/\/+$/, '');
  const res = await fetch(`${base}/v1/${apiPath}`, {
    method,
    headers: { Authorization: `Bearer ${p.api_key}`, ...(formData ? {} : body ? { 'Content-Type': 'application/json' } : {}) },
    ...(formData ? { body: formData } : body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.code !== 0) {
    // Vivix 错误信封：10003=key 无效、10008/30008=限流或容量不足、20008=上传类型不符
    throw httpErr(String((data && (data.message || data.error)) || `HTTP ${res.status}`), 400);
  }
  return data.data;
}

async function vivixUpload(p, kind, buf, mime, filename) {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: mime }), filename);
  const d = await vivixFetch(p, `files/${kind}`, { method: 'POST', formData: fd, timeoutMs: 120000 });
  if (!d || !d.url) throw httpErr(`Vivix ${kind} 上传未返回 url`, 502);
  return d.url;
}

// ---------- HLS → MP4：ffmpeg 优先（标准 MP4），缺席时 mux.js 纯 JS 转封装（fMP4） ----------
// ffmpeg 两个来源：① PATH 里的（本机装过/镜像自带）② <data>/bin/ffmpeg——设置页「短视频依赖」
// 按钮拉的静态单文件（生产容器无包管理器；data 卷持久，容器重建也不丢，见 fetchFfmpegDep）。
const FFMPEG_CANDIDATES = [path.join(require('../db').dataDir, 'bin', 'ffmpeg'), 'ffmpeg'];
// 能力探测（v1.21.6 两段式）：-version 只证明二进制能加载，一段式 lavfi 假流也吃过亏——
// NAS 容器里 7.0.2 与 4.4.1 两个静态构建都「-version 过、假流转码过、真实 TS 一喂就 SIGSEGV」
// （2026-10-31 生产 stage 轨迹实锤）。所以探测必须复刻真实形状：先造一段 H.264 High + AAC 的
// mpegts（正是 Vivix HLS 的形状），再用与真实封装完全相同的 ENC_ARGS 转 Baseline MP4——
// mpegts demux / High 解码 / aac_adtstoasc / x264 重编全走一遍，坏构建当场现形。
function probeFfmpeg(p) {
  try {
    const r = spawnSync(p, ['-version'], { timeout: 8000, windowsHide: true });
    if (r.status !== 0) return null;
    const m = /ffmpeg version (\S+)/.exec(String((r.stdout || '') + (r.stderr || '')));
    let probeDir;
    try { probeDir = path.join(require('../db').dataDir, 'tmp'); fs.mkdirSync(probeDir, { recursive: true }); }
    catch { probeDir = require('os').tmpdir(); }
    const probeFile = path.join(probeDir, `ffcap-${process.pid}-${Date.now()}.mp4`);
    const tsFile = probeFile.replace(/\.mp4$/, '.ts');
    let failWhy = '';
    const mk = spawnSync(p, ['-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=0.4:size=320x180:rate=12',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4',
      '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-f', 'mpegts', '-y', tsFile],
      { timeout: 20000, windowsHide: true });
    if (!(mk.status === 0 && fs.existsSync(tsFile) && fs.statSync(tsFile).size > 2000)) {
      failWhy = `造流失败（H.264 High+AAC 编进 mpegts${mk.signal ? ' sig=' + mk.signal : ''}）`;
    } else {
      const cap = spawnSync(p, ['-y', '-v', 'error', '-i', tsFile, ...ENC_ARGS, probeFile],
        { timeout: 20000, windowsHide: true });
      if (!(cap.status === 0 && fs.existsSync(probeFile) && fs.statSync(probeFile).size > 1000)) {
        failWhy = `真实形状转码失败（TS→Baseline${cap.signal ? ' sig=' + cap.signal : ''}）`;
      }
    }
    for (const f of [probeFile, tsFile]) { try { fs.unlinkSync(f); } catch { /* 临时文件清不掉无碍 */ } }
    if (failWhy) {
      // 安全模式再试一把：纯 C 解码（-cpuflags 0 关全部汇编优化）+ 单线程——NAS 容器两个版本的
      // 静态构建都「编码没事、一吃真实 TS 就 SIGSEGV」，解码器汇编路径在老 CPU/老内核上是头号嫌疑。
      // 安全模式能过就收下这个二进制（真实封装 A2 有同款安全模式兜底），不行才判死。
      const safeMk = spawnSync(p, ['-v', 'error', '-threads', '1',
        '-f', 'lavfi', '-i', 'testsrc=duration=0.4:size=320x180:rate=12',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4',
        '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-f', 'mpegts', '-y', tsFile + '.safe.ts'],
        { timeout: 30000, windowsHide: true });
      let safeOk = safeMk.status === 0 && fs.existsSync(tsFile + '.safe.ts') && fs.statSync(tsFile + '.safe.ts').size > 2000;
      if (safeOk) {
        const safeCap = spawnSync(p, ['-y', '-v', 'error', '-threads', '1', '-cpuflags', '0', '-i', tsFile + '.safe.ts',
          ...ENC_VIDEO, '-threads', '1', ...ENC_AUDIO_TRANS, probeFile + '.safe.mp4'],
          { timeout: 30000, windowsHide: true });
        safeOk = safeCap.status === 0 && fs.existsSync(probeFile + '.safe.mp4') && fs.statSync(probeFile + '.safe.mp4').size > 1000;
      }
      for (const f of [probeFile + '.safe.mp4', tsFile + '.safe.ts']) { try { fs.unlinkSync(f); } catch { /* 同上 */ } }
      if (safeOk) {
        console.warn(`[dh-video] ffmpeg 常规探测未过（${failWhy}）但安全模式（纯C解码+单线程）能过，收下 ${p}——真实封装走 A2 安全模式兜底`);
        return { path: p, version: m ? m[1] : '' };
      }
      console.warn(`[dh-video] ffmpeg 能力探测未过（常规：${failWhy}；安全模式也未过），不采用 ${p}`);
      return { fail: failWhy + '；安全模式（纯C+单线程）也未过' };
    }
    return { path: p, version: m ? m[1] : '' };
  } catch { return null; }
}
let ffmpegCache = undefined;   // undefined=未探测 / null=没有 / {path,version}=找到
function findFfmpeg() {
  if (process.env.DH_VIDEO_NO_FFMPEG === '1') return null; // 测试桩：强制走 mux.js 路
  // 注意 probeFfmpeg 可能回 {fail:原因}（探测失败的对象）——必须挑 .path 存在的，别 find(Boolean)
  if (ffmpegCache === undefined) ffmpegCache = FFMPEG_CANDIDATES.map(probeFfmpeg).find((r) => r && r.path) || null;
  return ffmpegCache;
}
function hasFfmpeg() { return !!findFfmpeg(); }

function parseM3U8(text, m3u8Url) {
  const lines = String(text).split('\n').map((s) => s.trim()).filter(Boolean);
  const segs = [];
  let duration = 0;
  for (const l of lines) {
    if (l.startsWith('#EXTINF:')) duration += parseFloat(l.slice(8)) || 0;
    else if (!l.startsWith('#')) segs.push(new URL(l, m3u8Url).toString());
  }
  return { segs, duration };
}

// mux.js 转封装：TS 段序列 → fMP4（init + 分段连写，浏览器/主流播放器可播）。
// mux.js 的 Transmuxer 每段回调里带 initSegment（首段才需要落一次）+ 该段 data。
// 引擎随包 vendor 在 server/vendor/mux-mp4.min.js（仅 MP4 的官方 UMD 构建，73KB）：
// 生产容器没有 ffmpeg 也没有 npm 环境，node_modules 不在升级白名单里——所以不 require('mux.js')，
// 直接认这份文件（mp4-only 构建的 Transmuxer 挂在顶层，全量构建挂在 .mp4 下，两种形状都认）。
function remuxWithMuxJs(tsBuffers) {
  let muxjs;
  try { muxjs = require('../vendor/mux-mp4.min.js'); }
  catch (e) {
    // 带上真实原因（2026-10-30 生产实锤：browserify 构建还要 require('global/window') 等
    // shim 包，容器没 node_modules 就加载失败——不是文件缺，是依赖缺）。
    throw httpErr(`mux.js 引擎不可用（${e.message}）`, 500);
  }
  const Transmuxer = (muxjs.mp4 && muxjs.mp4.Transmuxer) || muxjs.Transmuxer;
  if (!Transmuxer) throw httpErr('mux.js 构建异常（找不到 Transmuxer）', 500);
  return new Promise((resolve, reject) => {
    const tx = new Transmuxer();
    const parts = [];
    let initDone = false;
    tx.on('data', (seg) => {
      if (seg.initSegment && !initDone) { parts.push(Buffer.from(seg.initSegment)); initDone = true; }
      if (seg.data && seg.data.length) parts.push(Buffer.from(seg.data));
    });
    tx.on('done', () => (parts.length ? resolve(Buffer.concat(parts)) : reject(httpErr('mux.js 转封装输出为空', 500))));
    try {
      for (const b of tsBuffers) tx.push(new Uint8Array(b));
      tx.flush();
    } catch (e) { reject(httpErr('mux.js 转封装失败：' + e.message, 500)); }
  });
}

// 视频流转码参数（H.264 Constrained Baseline + yuv420p = iPhone 安全档）：fps/分辨率跟源走，
// 不硬编码 -r/-level（meet 教训：对任意批次硬编码会出事，x264 按源自动选 level 最稳）。
// 音频 copy + aac_adtstoasc：HLS 里的 ADTS AAC 进 MP4 容器要剥 ADTS 头，本来就有的处理。
const ENC_ARGS = ['-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p',
  '-crf', '23', '-preset', 'veryfast', '-c:a', 'copy', '-bsf:a', 'aac_adtstoasc',
  '-movflags', '+faststart'];
// 音频降级参数：A2 流拷贝失败时改转 AAC——个别老静态构建的 aac_adtstoasc 比特流过滤器
// 吃不了真实 TS 里的音频（能力探测的 lavfi 假流没有音轨，测不到这一层）
const ENC_VIDEO = ENC_ARGS.slice(0, 10); // -c:v libx264 … -preset veryfast
const ENC_AUDIO_TRANS = ['-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart'];

function errTailOf(r) {
  return String(r.stderr || r.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean).slice(-4).join(' | ').slice(0, 300);
}

async function downloadAndRemux(p, m3u8Url, onStage) {
  const t0 = Date.now();
  // 路线 A：本机 ffmpeg 直接从 HLS 拉流并转码（自带下载，标准 MP4 + faststart + Baseline）。
  // 临时文件落 data 卷 tmp/（容器 /tmp 不保证可写）；失败原因（退出码/信号/stderr 尾部）
  // 带进后续报错——生产没 SSH，ffmpeg 到底怎么死的必须让用户在页面上看得见。
  let ffFail = '';
  const ff = findFfmpeg();
  if (ff) {
    onStage('封装 MP4（ffmpeg 转码 Baseline）', 96);
    const tmpDir = path.join(require('../db').dataDir, 'tmp');
    try { fs.mkdirSync(tmpDir, { recursive: true }); } catch { /* 已在或不可建，后面写不进会走失败分支 */ }
    const tmp = path.join(tmpDir, `dh-video-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.mp4`);
    const r = spawnSync(ff.path, ['-y', '-v', 'error', '-i', m3u8Url, ...ENC_ARGS, tmp], { timeout: 600000, windowsHide: true });
    const outSize = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0;
    if (r.status === 0 && outSize > 1024) {
      const buf = fs.readFileSync(tmp);
      try { fs.unlinkSync(tmp); } catch { /* 临时文件清不掉无碍 */ }
      return { buf, duration: 0, by: 'ffmpeg' };
    }
    const errTail = errTailOf(r);
    ffFail = `ffmpeg 转码失败（code=${r.status}${r.signal ? ' sig=' + r.signal : ''}${r.error ? ' spawn=' + r.error.code : ''}，出文件 ${outSize}B${errTail ? '：' + errTail : ''}）`;
    console.warn(`[dh-video] ${ffFail}，回落 mux.js`);
  }
  // 路线 B：手工下载分段 + mux.js 纯 JS 转封装
  onStage('下载视频分段', 92);
  const text = await (await fetch(m3u8Url, { signal: AbortSignal.timeout(60000) })).text();
  const { segs, duration } = parseM3U8(text, m3u8Url);
  if (!segs.length) throw httpErr('HLS 播放列表里没有分段', 502);
  const bufs = [];
  for (let i = 0; i < segs.length; i++) {
    onStage(`下载视频分段（${i + 1}/${segs.length}）`, Math.min(95, 92 + (i / segs.length) * 3));
    const r = await fetch(segs[i], { signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw httpErr(`分段 ${i + 1} 下载失败 HTTP ${r.status}`, 502);
    bufs.push(Buffer.from(await r.arrayBuffer()));
  }
  // 路线 A2：分段已在本地，ffmpeg 吃本地 TS 文件再转码 MP4——绕开「静态构建直连 https」
  // 的能力差异（路线 A 是 ffmpeg 自己去拉 m3u8，A2 是我们拉好喂给它）。
  // 两次尝试：先音频流拷贝（快、无损）；没成再音频改转 AAC（老静态构建的 aac_adtstoasc
  // 可能吃不了真实 TS，探测的假流没有音轨探不出）。
  let a2Fail = '';
  if (ff) {
    onStage('封装 MP4（ffmpeg 本地转码 Baseline）', 96);
    const tmpDir = path.join(require('../db').dataDir, 'tmp');
    try { fs.mkdirSync(tmpDir, { recursive: true }); } catch { /* 同上，写不进走失败分支 */ }
    const ts = path.join(tmpDir, `dh-video-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.ts`);
    const out = ts.replace(/\.ts$/, '.mp4');
    const tails = [];
    try {
      fs.writeFileSync(ts, Buffer.concat(bufs));
      // 第三段安全模式：纯 C 解码（-cpuflags 0）+ 单线程 + 音频转 AAC——静态构建在老容器上
      // 「编码没事、吃真实 TS 就崩」时（2026-10-31 NAS 两个版本都这样）的最后生路
      const attempts = [
        { args: ENC_ARGS, why: '流拷贝' },
        { args: [...ENC_VIDEO, ...ENC_AUDIO_TRANS], why: '音频转AAC' },
        { in: ['-threads', '1', '-cpuflags', '0'], args: [...ENC_VIDEO, '-threads', '1', ...ENC_AUDIO_TRANS], why: '安全模式' },
      ];
      for (let ai = 0; ai < attempts.length; ai++) {
        const a = attempts[ai];
        const r = spawnSync(ff.path, ['-y', '-v', 'error', ...(a.in || []), '-i', ts, ...a.args, out], { timeout: 600000, windowsHide: true });
        const outSize = fs.existsSync(out) ? fs.statSync(out).size : 0;
        if (r.status === 0 && outSize > 1024) {
          const buf = fs.readFileSync(out);
          for (const f of [ts, out]) { try { fs.unlinkSync(f); } catch { /* 清不掉无碍 */ } }
          return { buf, duration, by: 'ffmpeg-local' };
        }
        const errTail = errTailOf(r);
        tails.push(`${a.why}：code=${r.status}${r.signal ? ' sig=' + r.signal : ''}${r.error ? ' spawn=' + r.error.code : ''}，出文件 ${outSize}B${errTail ? '：' + errTail : ''}`);
      }
      a2Fail = `ffmpeg 本地转码失败（${tails.join(' ⇢ ')}）`;
      console.warn(`[dh-video] ${a2Fail}，回落 mux.js`);
    } catch (e) {
      a2Fail = `ffmpeg 本地转码异常（${e.message}）`;
      console.warn(`[dh-video] ${a2Fail}，回落 mux.js`);
    }
    try { fs.unlinkSync(ts); } catch { /* 清不掉无碍 */ }
  }
  onStage('封装 MP4（mux.js 转封装）', 96);
  try {
    const buf = await remuxWithMuxJs(bufs);
    return { buf, duration, by: 'mux.js', note: [ffFail, a2Fail].filter(Boolean).join('；') };
  } catch (e) {
    // 兜底也倒下时，把 A / A2 的失败原因一并带出（每条路死在哪，页面上看得见）
    const why = [ffFail, a2Fail].filter(Boolean).map((s) => s + '；').join('');
    throw httpErr(`${why}mux.js 兜底也失败：${e.message}`, e.status || 500);
  }
}

// ---------- 任务进度落库（前端 2s 轮询展示） ----------
function update(tdb, id, patch) {
  const sets = Object.keys(patch).map((k) => `${k}=?`).join(',');
  tdb.prepare(`UPDATE dh_videos SET ${sets}, updated_at=datetime('now','localtime') WHERE id=?`)
    .run(...Object.values(patch), id);
}

// 生成中的行：进程重启后不再有人推进——列表查询时收尸（updated_at 超 20 分钟判失败）
function reapStale(tdb) {
  tdb.prepare(`UPDATE dh_videos SET status='failed', error='服务重启导致生成中断，请重新生成',
    stage='中断' WHERE status='running' AND updated_at < datetime('now','localtime','-20 minutes')`).run();
}

// ---------- wav 声道折叠（立体声 → 单声道，纯 JS：容器没有 ffmpeg） ----------
// MOSS-TTS-Nano 产出 48kHz 立体声 wav。A1 实测立体声也能过（2026-10-30 T8），这里折叠成单声道
// 只是顺手的优化：上传体积减半、成片音轨即单声道语音。只处理 16bit PCM（MOSS 的产出格式）；
// 已单声道/非 16bit/非 wav 原样返回。
function wavToMono16(buf) {
  if (!buf || buf.length < 44 || buf.slice(0, 4).toString('latin1') !== 'RIFF' || buf.slice(8, 12).toString('latin1') !== 'WAVE') return buf;
  let off = 12, fmtOff = -1, dataOff = -1, dataLen = 0;
  while (off + 8 <= buf.length) {
    const id = buf.slice(off, off + 4).toString('latin1');
    const sz = buf.readUInt32LE(off + 4);
    if (id === 'fmt ' && fmtOff < 0) fmtOff = off + 8;
    else if (id === 'data' && dataOff < 0) { dataOff = off + 8; dataLen = sz; }
    off += 8 + sz + (sz & 1); // chunk 按 2 字节对齐补齐
  }
  if (fmtOff < 0 || dataOff < 0) return buf;
  const audioFormat = buf.readUInt16LE(fmtOff);
  const ch = buf.readUInt16LE(fmtOff + 2);
  const sampleRate = buf.readUInt32LE(fmtOff + 4);
  const bits = buf.readUInt16LE(fmtOff + 14);
  if (audioFormat !== 1 || bits !== 16 || ch <= 1) return buf;
  const avail = Math.min(dataLen, buf.length - dataOff) >> 1; // 实际可用的 16bit 样本数
  const frames = Math.floor(avail / ch);
  const out = Buffer.alloc(44 + frames * 2);
  out.write('RIFF', 0, 'latin1'); out.writeUInt32LE(36 + frames * 2, 4); out.write('WAVE', 8, 'latin1');
  out.write('fmt ', 12, 'latin1'); out.writeUInt32LE(16, 16);      // fmt 块 16 字节 PCM
  out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);              // PCM / 单声道
  out.writeUInt32LE(sampleRate, 24); out.writeUInt32LE(sampleRate * 2, 28); // byteRate = sr×1ch×2B
  out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);             // blockAlign / bits
  out.write('data', 36, 'latin1'); out.writeUInt32LE(frames * 2, 40);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < ch; c++) sum += buf.readInt16LE(dataOff + (f * ch + c) * 2);
    out.writeInt16LE(Math.round(sum / ch), 44 + f * 2); // 各声道平均（均值必在 int16 范围内）
  }
  return out;
}

// ---------- Vivix API 配置解析（v1.21.0 用户定调）----------
// 短视频只复用「数字人 → 设置 → API 接入」里配的 api_base/api_key（存在 dh_personas 行上），
// 页面不出现任何角色信息：默认角色配了 Key 用默认，否则用第一个配了 Key 的；一个都没有就报错指路。
function resolveVivix(tdb) {
  const rows = tdb.prepare('SELECT * FROM dh_personas ORDER BY is_default DESC, id ASC').all();
  const hit = rows.find((p) => p.is_default === 1 && p.api_key) || rows.find((p) => p.api_key);
  if (!hit) throw httpErr('Vivix API 未配置——到「数字人 → 设置 → API 接入」填写并保存', 400);
  return hit;
}
// meta 用：只暴露接入状态和 api_base 主机名（API 信息，不是角色信息）
function vivixStatus(tdb) {
  try {
    const p = resolveVivix(tdb);
    const host = String(p.api_base || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
    return { ok: true, api_base: host };
  } catch { return { ok: false, api_base: '' }; }
}

// ---------- 生成主流程（进程内异步跑；进度写库，前端轮询） ----------
async function runJob(tdb, rowId) {
  const row0 = tdb.prepare('SELECT * FROM dh_videos WHERE id=?').get(rowId);
  if (!row0) return;
  const persona = tdb.prepare('SELECT * FROM dh_personas WHERE id=?').get(row0.persona_id);
  const image = getImage(tdb, row0.image_id);
  const stage = (s, pct) => update(tdb, rowId, { stage: s, percent: pct });
  const fail = (msg, s) => update(tdb, rowId, { status: 'failed', error: String(msg).slice(0, 500), stage: s || '失败' });
  const t0 = Date.now();

  try {
    if (!persona || !persona.api_key) throw httpErr('Vivix API 未配置（到「数字人 → 设置 → API 接入」填写并保存）', 400);
    if (!image) throw httpErr('首帧图不存在（可能已被删除）', 400);

    // 1. 读图上传
    stage('读取首帧图', 3);
    const imgBuf = imageBuffer(image);
    if (!imgBuf) throw httpErr('首帧图内容已丢失', 400);
    stage('上传首帧图到 Vivix', 10);
    const imgUrl = await vivixUpload(persona, 'images', imgBuf, image.mime || 'image/png',
      'first.' + String(image.mime || 'image/png').split('/')[1]);

    // 2. 组装载荷（两路声音）。prompt 永远带上：空提示用 DEFAULT_PROMPT（A1 必填，缺了判 invalid）
    const payload = {
      model: MODEL,
      first_frame_image: imgUrl,
      resolution: row0.resolution,
      video_ratio: row0.ratio,
      prompt: row0.prompt || DEFAULT_PROMPT,
    };
    if (row0.voice_mode === 'moss') {
      stage('MOSS-TTS-Nano 合成语音', 20);
      const wavPath = await tts.synthesize(row0.moss_voice_id || undefined, row0.dialogue);
      stage('上传驱动音频到 Vivix', 30);
      const wav = wavToMono16(fs.readFileSync(wavPath)); // MOSS 产立体声，A1 只吃单声道（见 wavToMono16 注释）
      const magic = wav.slice(0, 12).toString('latin1');
      const aMime = magic.startsWith('RIFF') ? 'audio/wav' : magic.startsWith('ID3') || (wav[0] === 0xff && (wav[1] & 0xe0) === 0xe0) ? 'audio/mpeg' : 'audio/wav';
      payload.audio = await vivixUpload(persona, 'audios', wav, aMime, 'drive.' + aMime.split('/')[1]);
    } else {
      payload.dialogue = row0.dialogue;
      payload.voice_id = row0.voice_id;
    }

    // 3. 提交（429 容量不足重试；提交被拒不烧额度，可直接报错）
    let submitted = null;
    for (let attempt = 1; attempt <= SUBMIT_RETRIES; attempt++) {
      stage(attempt > 1 ? `提交生成任务（限流重试 ${attempt - 1}/${SUBMIT_RETRIES - 1}）` : '提交生成任务', 38);
      try {
        submitted = await vivixFetch(persona, 'videos/generations', { method: 'POST', body: payload, timeoutMs: 60000 });
        break;
      } catch (e) {
        const retriable = /429|30008|capacity|限流/i.test(e.message) || e.name === 'TimeoutError';
        if (attempt >= SUBMIT_RETRIES || !retriable) {
          const hint = row0.voice_mode === 'builtin' && (/音色|voice|audio/i.test(e.message)
            ? '——内置音色在部分 Key 上不可用于视频生成，改选「MOSS-TTS-Nano 合成」再试' : '');
          throw httpErr(e.message + hint, 400);
        }
        await new Promise((r) => setTimeout(r, 45000));
      }
    }
    if (!submitted || !submitted.video_id) throw httpErr('Vivix 未返回 video_id', 502);
    if (submitted.error_code !== undefined && submitted.error_code !== 0) {
      throw httpErr(`Vivix 拒绝任务 error_code=${submitted.error_code} ${submitted.error_msg || submitted.message || ''}`, 400);
    }
    update(tdb, rowId, { api_video_id: submitted.video_id, playback_url: '' });

    // 4. 轮询：queued → ready → succeeded/failed/timeout；进度按时长估算爬坡（40%→88%）
    stage('Vivix 生成中', 40);
    const estSec = Math.max(20, row0.dialogue.length / 3.7 + 8);
    let strikes = 0;
    for (;;) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      let info;
      try {
        const d = await vivixFetch(persona, `videos/generations/${submitted.video_id}`, { timeoutMs: 30000 });
        info = (d && Array.isArray(d.items) && d.items[0]) || d;
        strikes = 0;
      } catch (e) {
        if (++strikes >= 3) throw httpErr('查询生成状态连续失败：' + e.message, 502);
        continue;
      }
      const st = info && info.status;
      const elapsed = (Date.now() - t0) / 1000;
      if (st === 'succeeded' && info.playback_url) {
        update(tdb, rowId, { playback_url: info.playback_url, duration_s: Number(info.video_duration_ms) / 1000 || 0 });
        break;
      }
      if (st === 'failed' || st === 'timeout') {
        const why = `Vivix 生成${st === 'timeout' ? '超时' : '失败'}：${info.watch_error || info.error || '未给出原因'}`;
        // invalid request + builtin 路 ≈ 音色不被这个 Key 的 A1 接受（long* 内置音色实测秒拒）——
        // 给出路的提示，别让用户对着英文报错干瞪眼
        const hint = st === 'failed' && row0.voice_mode === 'builtin' && /invalid|音色|voice/i.test(String(info.watch_error || info.error || ''))
          ? '——该音色不被此 Key 的视频生成接受：换「音色列表」里的克隆音色（voice_* 开头），或改选「MOSS-TTS-Nano 合成」'
          : '';
        throw httpErr(why + hint, 502);
      }
      const pct = st === 'ready' || st === 'processing'
        ? Math.max(60, Math.min(88, 40 + (48 * elapsed) / estSec))
        : Math.min(88, 40 + (48 * elapsed) / estSec);
      stage(`Vivix 生成中（${st || '排队'}，约 ${Math.max(1, Math.round(estSec - elapsed))}s）`, Math.round(pct));
      if (Date.now() - t0 > JOB_TIMEOUT_MS) throw httpErr('生成超时（15 分钟）', 504);
    }

    // 5. 下载 + 转封装 + 落盘（完成态标注由哪条路产出；mux.js 兜底时把 ffmpeg 两路失败原因
    // 记进 stage——生产容器没 SSH，ffmpeg 到底怎么死的必须让用户在页面上看得见）
    const remux = await downloadAndRemux(persona, tdb.prepare('SELECT playback_url FROM dh_videos WHERE id=?').get(rowId).playback_url, stage);
    const { buf, duration } = remux;
    const uid = require('../db').tenantIdOf(tdb);
    const file = storagePaths.bestEffortSave('dh-videos', `短视频-${rowId}.mp4`, buf, uid != null ? `t${uid}_` : '');
    if (!file) throw httpErr('视频封装完成但无法保存：未配置上传目录（设置 → 存储路径）', 500);
    const doneStage = remux.by === 'ffmpeg' ? '完成（ffmpeg 转码 Baseline）'
      : remux.by === 'ffmpeg-local' ? '完成（ffmpeg 本地转码 Baseline）'
      : remux.note ? `完成（mux.js 转封装——ffmpeg 两路未成：${remux.note}）`.slice(0, 500)
      : '完成（mux.js 转封装，本机无 ffmpeg）';
    update(tdb, rowId, {
      status: 'succeeded', stage: doneStage, percent: 100,
      file_path: file, file_size: buf.length,
      duration_s: duration || tdb.prepare('SELECT duration_s FROM dh_videos WHERE id=?').get(rowId).duration_s,
    });
  } catch (e) {
    console.error(`[dh-video] 任务 ${rowId} 失败:`, e.message);
    fail(e.message, e.stage);
  }
}

function startGenerate(tdb, { image_id, dialogue, prompt, resolution, voice_mode, voice_id, moss_voice_id }) {
  // persona_id 参数 v1.21.0 起忽略：API 配置由 resolveVivix 内部解析（页面已无角色概念）
  const persona = resolveVivix(tdb);
  const image = getImage(tdb, image_id);
  if (!image) throw httpErr('首帧图不存在', 404);
  const text = String(dialogue || '').trim();
  if (!text) throw httpErr('台词不能为空', 400);
  if (text.length > MAX_DIALOGUE) throw httpErr(`台词最长 ${MAX_DIALOGUE} 字（当前 ${text.length}）`, 400);
  const res = RESOLUTIONS.includes(resolution) ? resolution : '720p';
  const mode = voice_mode === 'moss' ? 'moss' : 'builtin';
  const ratio = image.width && image.height && image.width > image.height ? '16:9' : '9:16';
  if (mode === 'moss') {
    const mv = tts.getVoice(moss_voice_id);
    if (!mv) throw httpErr('MOSS-TTS-Nano 音色不存在（到「语音配音」页查看音色库）', 400);
  }
  if (!storagePaths.getUploadRoot()) {
    throw httpErr('尚未配置上传目录：视频文件需要落盘保存（设置 → 存储路径 → 上传根目录）', 400);
  }
  const r = tdb.prepare(`INSERT INTO dh_videos(persona_id,image_id,dialogue,prompt,resolution,ratio,voice_mode,voice_id,moss_voice_id,status,stage,percent)
    VALUES(?,?,?,?,?,?,?,?,?,'running','排队中',1)`).run(persona.id, image.id, text, String(prompt || '').trim().slice(0, 500),
    res, ratio, mode, String(voice_id || '').slice(0, 60), Number(moss_voice_id) || 0);
  const id = Number(r.lastInsertRowid);
  // 异步跑，不 await：接口立即返回 id，前端轮询进度
  setImmediate(() => { runJob(tdb, id); });
  return { id };
}

// ---------- 该 Key 真实可用的音色（GET /v1/voices；A1 视频生成的 dialogue 路只认这里的音色） ----------
// 工作台 dh.VOICES 的 9 个 long* 内置音色是流式数字人那套（Qwen 库），在 A1 视频生成上会被
// 部分 Key 直接判 invalid request（2026-10-30 实测：克隆音色 voice_* 一次过、long* 秒拒）——
// 所以「内置声音」下拉必须以 /v1/voices 为准。配置走 resolveVivix（同生成主链路）。
async function listVivixVoices(tdb) {
  const persona = resolveVivix(tdb);
  const d = await vivixFetch(persona, 'voices', { timeoutMs: 20000 });
  const list = (d && Array.isArray(d.voices) ? d.voices : []).map((v) => ({
    id: v.voice_id, label: `${v.name || v.voice_id}（${v.language === 'zh' ? '中文' : v.language || '?'}）`, lang: v.language || '',
  }));
  return { voices: list };
}

// ---------- 历史列表（分页）与详情 ----------
// v1.21.0：DTO 不再带 persona_name/persona_id——短视频页面无角色概念（配置载体仅内部关联）
function publicVideo(tdb, v) {
  const img = getImage(tdb, v.image_id);
  return {
    id: v.id,
    image_id: v.image_id, image_url: img ? `/api/dh/video-images/${img.id}/raw` : '',
    dialogue: v.dialogue, prompt: v.prompt, resolution: v.resolution, ratio: v.ratio,
    voice_mode: v.voice_mode, voice_id: v.voice_id, moss_voice_id: v.moss_voice_id,
    status: v.status, stage: v.stage, percent: v.percent, error: v.error,
    duration_s: v.duration_s, file_size: v.file_size,
    has_file: !!(v.file_path && fs.existsSync(v.file_path)),
    created_at: v.created_at, updated_at: v.updated_at,
  };
}
function listVideos(tdb, page, pageSize) {
  reapStale(tdb);
  const total = tdb.prepare('SELECT COUNT(*) AS c FROM dh_videos').get().c;
  const rows = tdb.prepare('SELECT * FROM dh_videos ORDER BY id DESC LIMIT ? OFFSET ?')
    .all(pageSize, (page - 1) * pageSize);
  return { total, page, pageSize, items: rows.map((v) => publicVideo(tdb, v)) };
}
function getVideo(tdb, id) {
  const v = tdb.prepare('SELECT * FROM dh_videos WHERE id=?').get(Number(id) || -1);
  if (!v) throw httpErr('视频不存在', 404);
  return { ...publicVideo(tdb, v), playback_url: v.playback_url };
}
function deleteVideo(tdb, id) {
  const v = tdb.prepare('SELECT * FROM dh_videos WHERE id=?').get(Number(id) || -1);
  if (!v) return;
  if (v.file_path) { try { fs.unlinkSync(v.file_path); } catch { /* 文件不在就算了 */ } }
  tdb.prepare('DELETE FROM dh_videos WHERE id=?').run(v.id);
}

// ---------- AI 随机生成台词（工作台总 AI 模型；v1.21.0 起不带角色人设——页面无角色概念） ----------
const AI_STYLES = ['元气活泼', '温柔软糯', '俏皮机灵', '安静文艺', '飒爽直率', '慵懒随性'];
async function aiScript(tdb) {
  const style = AI_STYLES[Math.floor(Math.random() * AI_STYLES.length)];
  const len = 40 + Math.floor(Math.random() * 5) * 20; // 40~120 字随机档
  const out = await aiService.chatEx([
    { role: 'system', content: '你是短视频口播文案助手。只输出台词本身：不写标题、不写引号、不写镜头提示、不写任何解释。' },
    { role: 'user', content:
      '写一段出镜口播短视频台词（对着镜头向观众做自我介绍，或分享一件日常小事）。'
      + `要求：第一人称口语、风格${style}、约 ${len} 字、带 1~2 个具体小细节（爱好/专业/日常小习惯），结尾自然收在一句话上。` },
  ], { maxTokens: 400, temperature: 0.95, tdb });
  const text = String(out.content || '').replace(/^["'「『]|["'」』]$/g, '').trim().slice(0, MAX_DIALOGUE);
  if (!text) throw httpErr('AI 返回台词为空，请重试', 502);
  return { text, style, model: out.model, usage: out.usage };
}

// ---------- 依赖拉取（v1.21.0 用户要求）：设置页一键把静态 ffmpeg 拉进 <data>/bin/ ----------
// 生产容器（fnOS Docker，Linux x86_64）没 ffmpeg 也没包管理器；mux.js 兜底若在个别环境不可用，
// 标准 MP4 封装这条路就断了。拉的是 ffmpeg-static 的静态单文件（免解压免安装，落在 data 卷上
// 容器重建不丢）。Windows 开发机拒绝拉取——Linux 二进制跑不起来，拉了也是假成功。
const depJob = { fetching: false, progress: 0, log: [], error: '', finishedAt: 0 };
function depsStatus() {
  const ff = findFfmpeg();
  let muxjs = false;
  try { require('../vendor/mux-mp4.min.js'); muxjs = true; } catch { muxjs = false; }
  return {
    platform: process.platform, arch: process.arch,
    ffmpeg: ff ? { available: true, source: ff.path === FFMPEG_CANDIDATES[0] ? 'pulled' : 'path', path: ff.path, version: ff.version }
      : { available: false },
    muxjs,
    fetching: depJob.fetching, progress: depJob.progress, error: depJob.error,
    log: depJob.log.slice(-12),
  };
}
function startFetchFfmpeg() {
  if (process.platform !== 'linux') {
    throw httpErr(`静态包只支持 Linux 容器（本机是 ${process.platform}——Windows 开发机请自行安装 ffmpeg）`, 400);
  }
  if (depJob.fetching) throw httpErr('已有一次拉取在进行中，稍候', 409);
  depJob.fetching = true; depJob.progress = 0; depJob.error = ''; depJob.finishedAt = 0;
  // 异步跑，状态走 GET /dh/video-deps 轮询（前端设置页 2s 一拍）
  runFetchFfmpeg().catch(() => { /* 错误已记 depJob.error */ }).finally(() => { depJob.fetching = false; depJob.finishedAt = Date.now(); });
  return { started: true };
}
async function runFetchFfmpeg() {
  const archName = process.arch === 'arm64' ? 'arm64' : 'x64';
  // 源清单（v1.21.6）：拉 .gz 资产（≈28MB，比裸二进制小 2.6 倍）再 node 原生 gunzip——
  // gzip 自带 CRC32，**解压即完整性校验**：裸 75MB 走 gh-proxy 有静默损坏的前科嫌疑（两个不同
  // 版本的构建都「探测过、真干活 SIGSEGV」，2026-10-31）；gz 解压报错=当场换源，坏字节进不了落位。
  // gh-proxy 优先（国内 NAS 直连 GitHub 慢/断），直连兜底。b4.4.1 打头：4.4 时代构建对老 CPU/老
  // glibc 兼容性最好。tag 与资产名各版不同（b6.x 叫 ffmpeg-linux-x64.gz，b4.x/b5.x 只叫 linux-x64.gz；
  // 2026-10-31 GitHub API 实查四个 tag 全有 gz）。
  const BUILDS = [
    { tag: 'b4.4.1', file: 'linux-x64.gz', why: 'ffmpeg 4.4.1，老 CPU 兼容档' },
    { tag: 'b5.0.1', file: 'linux-x64.gz', why: 'ffmpeg 5.0，中间档' },
    { tag: 'b6.1.1', file: 'ffmpeg-linux-x64.gz', why: 'ffmpeg 7.0.2，最新档' },
    { tag: 'b6.0', file: 'ffmpeg-linux-x64.gz', why: 'ffmpeg 7.0，备选' },
  ];
  const sources = [];
  for (const b of BUILDS) sources.push({ ...b, url: `https://gh-proxy.com/https://github.com/eugeneware/ffmpeg-static/releases/download/${b.tag}/${b.file}` });
  for (const b of BUILDS) sources.push({ ...b, url: `https://github.com/eugeneware/ffmpeg-static/releases/download/${b.tag}/${b.file}` });
  const binDir = path.dirname(FFMPEG_CANDIDATES[0]);   // <data>/bin（持久卷）
  fs.mkdirSync(binDir, { recursive: true });
  const tmpGz = path.join(binDir, '.ffmpeg-download.tmp.gz');
  const tmp = path.join(binDir, '.ffmpeg-download.tmp');
  depJob.log = [`开始拉取 ffmpeg（linux-${archName} 静态单文件 .gz，约 28MB，视网络 0.5~3 分钟；下载完 gunzip 校验 + 过两段式能力探测再落位）`];
  let lastErr = '';
  for (const s of sources) {
    try {
      depJob.log.push(`下载源：${s.tag}（${s.why}）`);
      const res = await fetch(s.url, { redirect: 'follow', signal: AbortSignal.timeout(600000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const total = Number(res.headers.get('content-length')) || 0;
      if (total && total < 5 * 1024 * 1024) throw new Error('Content-Length 只有 ' + (total / 1048576).toFixed(1) + 'MB，不像 ffmpeg.gz');
      const st = fs.createWriteStream(tmpGz);
      let got = 0, nextLog = 10;
      for await (const chunk of res.body) {
        got += chunk.length;
        st.write(chunk);
        if (total) {
          const pct = Math.floor((got / total) * 100);
          depJob.progress = pct;
          if (pct >= nextLog) { depJob.log.push(`已下载 ${(got / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB（${pct}%）`); nextLog = pct + 10; }
        }
      }
      await new Promise((r) => st.end(r));
      if (got < 5 * 1024 * 1024) throw new Error(`只下到 ${(got / 1048576).toFixed(1)}MB，不完整`);
      // gunzip：CRC 不过直接抛错换源；解出的裸二进制再过能力探测，探测不过也不落位
      let raw;
      try { raw = require('node:zlib').gunzipSync(fs.readFileSync(tmpGz)); }
      catch (e) { throw new Error('gunzip 失败（下载损坏，CRC 不过）：' + e.message); }
      if (raw.length < 10 * 1024 * 1024) throw new Error(`解压后只有 ${(raw.length / 1048576).toFixed(1)}MB，不像 ffmpeg`);
      fs.writeFileSync(tmp, raw);
      // 先过能力探测再落位：下载成功≠能用（-version 假绿、一段式假流假绿都吃过了），探测不过直接换下一源，
      // 不让坏二进制顶掉 <data>/bin/ffmpeg 里现有的那份
      fs.chmodSync(tmp, 0o755);
      const ok = probeFfmpeg(tmp);
      if (!ok || ok.fail) throw new Error('下载完成但能力探测未过（' + ((ok && ok.fail) || '-version 没过') + '——这构建与这台容器不合）');
      fs.renameSync(tmp, FFMPEG_CANDIDATES[0]);
      ffmpegCache = undefined;   // 重探，下一单生成认新拉的 ffmpeg
      depJob.progress = 100;
      depJob.log.push(`完成：ffmpeg ${ok.version || ''}（${s.tag}，gunzip 后 ${(raw.length / 1048576).toFixed(1)}MB）已就位（${FFMPEG_CANDIDATES[0]}）`);
      return;
    } catch (e) {
      lastErr = e.message;
      depJob.log.push('该源失败：' + e.message + '，换下一个源');
      for (const f of [tmpGz, tmp]) { try { fs.unlinkSync(f); } catch { /* 临时文件不在就算了 */ } }
    }
  }
  depJob.error = '全部下载源失败：' + lastErr;
  throw httpErr(depJob.error, 502);
}

module.exports = {
  RESOLUTIONS, MAX_DIALOGUE,
  listImages, getImage, imageBuffer, storeImage, deleteImage,
  startGenerate, listVideos, getVideo, deleteVideo, aiScript, listVivixVoices,
  resolveVivix, vivixStatus, depsStatus, startFetchFfmpeg,
  parseM3U8, remuxWithMuxJs, sniffImage, wavToMono16,
};
