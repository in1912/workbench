// 一次性批量：按 meet 剧本《三场相遇》批量生成短视频（走工作台「数字人 → 短视频」全链）。
// 规则（用户 2026-10-31 口径，从「仅视频轮」扩到「每一轮」）：
//   - 每个角色每一轮（1~30 全轮），取「旁白后角色说的第一句话」当台词（不含选项分支里的话）；
//     原图 = 该角色该轮的图片；配音 = MOSS-TTS-Nano【中文女声 · Xiaoyu（明星）】。
//   - 产物落 D:\CC\meet\img\<角色名>-NN.mp4（NN=轮号 01~30），H.264 Baseline（服务端 v1.21.3 转码）。
//   - 图片还没补齐的轮直接跳过（meet 口径：素材按约定名放进来即生效）。
// 用法：node scripts/batch-meet-videos.mjs [角色名 [轮号]]   # 带参数只跑那一格，不带跑全部
// 凭证：环境变量 WB_TOKEN（管理端 session），或默认读 Logs/.batch-token。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const BASE = process.env.WB_BASE || 'http://localhost:3000';
const MEET_IMG = 'D:/CC/meet/img';
const SCRIPT = 'D:/CC/meet/talk/三场相遇.txt';
const VOICE_NAME = /Xiaoyu/i;          // MOSS-TTS-Nano【中文女声 · Xiaoyu（明星）】
const TOKEN = process.env.WB_TOKEN || fs.readFileSync(path.resolve('Logs/.batch-token'), 'utf8').trim();
const H = { Authorization: 'Bearer ' + TOKEN };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 1. 解析剧本：角色 × 视频轮 → 台词（旁白后第一条非缩进的角色台词） ----------
function parseScript(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const jobs = [];
  let char = '';
  for (let i = 0; i < lines.length; i++) {
    const sec = /^【(.+?)】/.exec(lines[i]);
    if (sec && lines[i].indexOf('===') < 0) { char = sec[1].trim(); continue; }
    // 全轮口径（2026-10-31）：「第 X 轮」都算（视频轮带【视频出场】后缀，普通轮没有）
    const m = /^第\s*(\d+)\s*轮/.exec(lines[i]);
    if (!m || !char) continue;
    if (/\【视频出场】/.test(lines[i]) === false && /【/.test(lines[i])) continue; // 轮头带其它【标记】的不算（防误匹配）
    const round = Number(m[1]);
    // 往下找：先过旁白行，再取第一条顶格「<角色>：…」（缩进的 ↳ 回复/剧情、选项行都不算）
    let dialogue = '';
    for (let k = i + 1; k < Math.min(i + 6, lines.length); k++) {
      const l = lines[k];
      if (/^第\s*\d+\s*轮/.test(l)) break;
      if (/^旁白：/.test(l)) continue;
      const isTop = l.length > 0 && !/\s/.test(l[0]);            // 顶格行（缩进行的 ↳ 回复不算）
      const cm = isTop ? new RegExp('^' + char + '：(.+?)\\s*$').exec(l) : null;
      if (cm) { dialogue = cm[1].trim(); break; }
      if (/^\s*选项/.test(l)) break;
    }
    if (dialogue) jobs.push({ char, round, dialogue });
    else console.warn(`  ⚠ 第 ${round} 轮（${char}）没解析到台词，跳过`);
  }
  return jobs;
}

// ---------- 2. 只保留图片已就位的轮 ----------
function withImages(jobs) {
  return jobs.map((j) => {
    const nn = String(j.round).padStart(2, '0');
    for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
      const p = path.join(MEET_IMG, `${j.char}_第${nn}轮.${ext}`);
      if (fs.existsSync(p)) return { ...j, nn, image: p, out: path.join(MEET_IMG, `${j.char}-${nn}.mp4`) };
    }
    return { ...j, nn, image: null, out: path.join(MEET_IMG, `${j.char}-${nn}.mp4`) };
  });
}

// ---------- 3. 工作台 API ----------
async function api(p, opt = {}) {
  const r = await fetch(BASE + p, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${p} HTTP ${r.status}: ${j.error || ''}`);
  return j;
}
async function uploadImage(file) {
  const buf = fs.readFileSync(file);
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'image/png' }), path.basename(file));
  return api('/api/dh/video-images', { method: 'POST', body: fd });
}
function ffprobeProfile(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,profile,width,height,pix_fmt', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  return (r.stdout || '').trim();
}

// ---------- 4. 单条全链：传图 → 生成（MOSS 配音）→ 轮询 → 下载 → Baseline 校验 ----------
async function runJob(voiceId, j) {
  const t0 = Date.now();
  console.log(`\n▶ ${j.char} 第 ${j.round} 轮：「${j.dialogue}」`);
  const up = await uploadImage(j.image);
  const g = await api('/api/dh/videos/generate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image_id: up.id, dialogue: j.dialogue, voice_mode: 'moss', moss_voice_id: voiceId, resolution: '720p' }),
  });
  const id = g.id;
  let v = null;
  for (;;) {
    await sleep(5000);
    v = await api(`/api/dh/videos/${id}`);
    if (v.status === 'succeeded') break;
    if (v.status === 'failed') throw new Error(`生成失败：${v.error}`);
    process.stdout.write(`    ${v.stage} ${v.percent}%   \r`);
  }
  const file = await fetch(BASE + `/api/dh/videos/${id}/file`, { headers: H });
  if (!file.ok) throw new Error('下载成片 HTTP ' + file.status);
  fs.writeFileSync(j.out, Buffer.from(await file.arrayBuffer()));
  const prof = ffprobeProfile(j.out);
  const ok = /baseline/i.test(prof);
  console.log(`    ✓ ${j.out.replace(/.*[\\/]/, '')}（${(fs.statSync(j.out).size / 1048576).toFixed(2)}MB，${((Date.now() - t0) / 1000 / 60).toFixed(1)} 分钟）`);
  console.log(`    流参数：${prof} ${ok ? '✓ Baseline' : '✗ 不是 Baseline！'}`);
  if (!ok) throw new Error('成片不是 H.264 Baseline：' + prof);
}

// ---------- main ----------
const [argChar, argRound] = process.argv.slice(2);
const all = withImages(parseScript(SCRIPT));
const todo = all.filter((j) => j.image && (!argChar || j.char === argChar) && (!argRound || String(j.round) === argRound));
const skipped = all.filter((j) => !j.image && (!argChar || j.char === argChar) && (!argRound || String(j.round) === argRound));
for (const s of skipped) console.log(`· 跳过 ${s.char} 第 ${s.round} 轮（图片未就位）`);
console.log(`共 ${todo.length} 条要生成（${skipped.length} 条缺图跳过）`);
if (process.env.DRY) { for (const j of all) console.log(`  ${j.char} ${String(j.round).padStart(2, '0')} 图:${j.image ? '✓' : '✗'} 「${j.dialogue}」`); process.exit(0); }

// 幂等：不带参数的全量跑，已存在且实测 Baseline 的成片跳过（指定「角色 轮号」时强制重做该条）
const explicit = !!argChar || !!argRound;
const pending = [];
for (const j of todo) {
  if (explicit || !fs.existsSync(j.out)) { pending.push(j); continue; }
  const prof = ffprobeProfile(j.out);
  if (/baseline/i.test(prof)) console.log(`· 已是 Baseline，跳过：${j.char}-${j.nn}`);
  else { console.log(`· ${j.char}-${j.nn} 存在但非 Baseline（${prof}），重做`); pending.push(j); }
}

const meta = await api('/api/dh/video-meta');
if (!meta.vivix || !meta.vivix.ok) throw new Error('Vivix API 未配置：先在「数字人 → 设置 → API 接入」保存 Key');
const voice = (meta.moss.voices || []).find((v) => VOICE_NAME.test(v.name));
if (!voice) throw new Error('MOSS 音色库里没有 Xiaoyu');
console.log(`配音音色：${voice.name}（id=${voice.id}）· Vivix：${meta.vivix.api_base}`);

const done = [], failed = [];
for (const j of pending) {
  try { await runJob(voice.id, j); done.push(`${j.char}-${j.nn}`); }
  catch (e) { console.error(`    ✗ ${e.message}`); failed.push(`${j.char}-${j.nn}：${e.message}`); }
}
console.log(`\n==== 完成 ${done.length} / 失败 ${failed.length}（另有 ${todo.length - pending.length} 条已存在跳过）====`);
for (const f of failed) console.log('  ✗ ' + f);
process.exit(failed.length ? 1 : 0);
