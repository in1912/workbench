<template>
  <!-- 短视频（v1.20.0；v1.21.0 改版）：首帧图 + 台词 → Vivix A1 → MP4。
       左 1/3 = 角色图（叠放卡片 + 上传 + 小图列表），右 2/3 = 功能框 / 播放框 / 视频列表三段。
       v1.21.0 按用户 8~13 条改：全宽自适应；卡片外框贴图；页面无角色概念（只复用
       「设置 → API 接入」的 Vivix 配置）；功能框去掉图片下拉；历史改名「视频列表」、
       分页下拉收小贴翻页按钮；所有图标单色（currentColor 描边，不再用彩色 emoji）。 -->
  <div class="sv-layout">
    <!-- ============ 左：图片上传角色卡 ============ -->
    <div class="card sv-left">
      <div class="sv-left-head">
        <h3 class="sv-h3">
          <svg class="sv-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 5.5A1.5 1.5 0 0 1 5 4h14a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 19 20H5a1.5 1.5 0 0 1-1.5-1.5z" /><circle cx="8.7" cy="9.4" r="1.5" /><path d="M21 15.6 16 10.4 7 19.7" /></svg>
          角色图
        </h3>
        <label class="btn sm" :class="{ dis: uploading }">
          <svg class="sv-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V5m0 0 4 4m-4-4-4 4" /><path d="M4.5 19h15" /></svg>
          {{ uploading ? '上传中…' : '上传' }}<input type="file" accept="image/png,image/jpeg,image/webp" hidden :disabled="uploading" @change="uploadImg" />
        </label>
      </div>
      <p class="sv-tip">上传用做视频首帧的角色图（建议胸像~腰像、面朝镜头）。竖版图出 9:16、横版图出 16:9；
        点卡片左右两侧翻看，选中的图在最前面并标「首图」。</p>
      <DhCardDeck :images="deckImages" />

      <div class="sv-left-head" style="margin-top:14px">
        <h3 style="margin:0;font-size:14px">已上传（{{ imgs.length }}）</h3>
        <small class="sv-muted">点小图选为当前首图</small>
      </div>
      <div v-if="imgs.length" class="sv-img-list">
        <div v-for="im in imgs" :key="im.id" class="sv-img-row" :class="{ on: im.id === form.image_id }" @click="form.image_id = im.id">
          <img :src="rawUrl(im.url)" alt="" loading="lazy" />
          <div class="sv-img-meta">
            <b>{{ im.id === form.image_id ? '✓ ' : '' }}{{ im.orig_name }}</b>
            <small>{{ im.width && im.height ? im.width + '×' + im.height + ' · ' : '' }}{{ (im.size / 1024).toFixed(0) }} KB · {{ im.where === 'disk' ? '磁盘' : '存库' }}</small>
            <small v-if="im.storage_path" class="sv-path" :title="im.storage_path">{{ im.storage_path }}</small>
          </div>
          <button class="btn sm danger ghost" title="删除这张首图" @click.stop="removeImg(im)">删</button>
        </div>
      </div>
      <div v-else class="sv-empty-sm">还没有上传首图——上面点「上传」开始</div>
    </div>

    <!-- ============ 右 2/3：功能框 / 播放框 / 视频列表 ============ -->
    <div class="sv-right">
      <!-- ① 功能模块：左当前图片预览，右生成配置 -->
      <div class="card sv-gen">
        <!-- Vivix API 接入状态（v1.21.0：只复用「设置 → API 接入」配置，页面无角色信息） -->
        <div class="sv-api" :class="{ off: !vivixOk }">
          <template v-if="vivixOk">Vivix API：已接入{{ vivixBase ? '（' + vivixBase + '）' : '' }}</template>
          <template v-else>Vivix API：未配置——到「数字人 → 设置 → API 接入」填写并保存</template>
        </div>
        <div class="sv-gen-grid">
          <!-- 左：当前首帧预览（选图走左侧列表/卡叠，不再放下拉） -->
          <div class="sv-gen-imgcol">
            <label class="sv-lbl">当前首帧</label>
            <img v-if="curImg" class="sv-gen-preview" :src="rawUrl(curImg.url)" alt="" />
            <div v-else class="sv-gen-noprev">先在左侧上传并选择首图</div>
            <small v-if="curImg" class="sv-muted">{{ curImg.width > curImg.height ? '横版图 → 16:9' : '竖版图 → 9:16' }} · 分辨率上限 720p</small>
          </div>
          <!-- 右：功能框 -->
          <div class="sv-gen-form">
            <div class="sv-form-row">
              <div class="sv-field" style="flex:1">
                <label>分辨率</label>
                <select v-model="form.resolution">
                  <option v-for="r in resolutions" :key="r" :value="r">{{ r }}{{ r === '720p' ? '（最高）' : '' }}</option>
                </select>
              </div>
            </div>
            <div class="sv-form-row">
              <div class="sv-field" style="flex:1">
                <label>模型声音</label>
                <div class="sv-voice-mode">
                  <label class="sv-radio"><input type="radio" value="builtin" v-model="form.voice_mode" />内置声音</label>
                  <label class="sv-radio"><input type="radio" value="moss" v-model="form.voice_mode" />MOSS-TTS-Nano 合成</label>
                </div>
              </div>
              <div class="sv-field" style="flex:1.6">
                <label>{{ form.voice_mode === 'builtin' ? '音色列表（该 Key 真实可用，Vivix 服务端合成）' : 'MOSS 音色（本地合成后驱动口型）' }}</label>
                <select v-if="form.voice_mode === 'builtin'" v-model="form.voice_id">
                  <option v-if="!builtinVoices.length" :value="''">（该 Key 没有可用音色——改选「MOSS-TTS-Nano 合成」）</option>
                  <option v-for="v in builtinVoices" :key="v.id" :value="v.id">{{ v.label }}</option>
                </select>
                <select v-else v-model="form.moss_voice_id" :disabled="!mossVoices.length">
                  <option v-if="!mossVoices.length" :value="0">（音色库为空：到「语音配音」页安装/添加）</option>
                  <option v-for="mv in mossVoices" :key="mv.id" :value="mv.id">{{ mv.name }}{{ mv.kind === 'builtin' ? '' : ' · 克隆' }}</option>
                </select>
                <small v-if="form.voice_mode === 'builtin' && voiceFallback" class="sv-muted">{{ voiceFallback }}</small>
              </div>
            </div>
            <div class="sv-field">
              <label>对话台词（{{ (form.dialogue || '').length }}/{{ maxDialogue }} 字，约 {{ estSec }}s 成片）</label>
              <div class="sv-dlg-row">
                <textarea v-model="form.dialogue" rows="3" :maxlength="maxDialogue" placeholder="要她说出来的话，如：学长好呀，我叫允初，是美术系的大一新生……"></textarea>
                <button class="btn sm ghost sv-ai-btn" :disabled="aiBusy" title="随机风格写一段口播台词" @click="aiScript">
                  <svg class="sv-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.6 13.7 9l5.4 1.7-5.4 1.7L12 17.8l-1.7-5.4L4.9 10.7 10.3 9z" /><path d="M18.6 15.4l.8 2.3 2.3.8-2.3.8-.8 2.3-.8-2.3-2.3-.8 2.3-.8z" /></svg>
                  {{ aiBusy ? '生成中…' : 'AI 随机生成' }}
                </button>
              </div>
            </div>
            <div class="sv-field">
              <label>表演提示（可选，写神态动作；留空自动用默认舞台指令）</label>
              <input v-model="form.prompt" maxlength="500" placeholder="如：甜甜地微笑，说到求照顾时害羞地低头再抬眼看镜头" />
            </div>
            <div class="sv-gen-actions">
              <button class="btn" :disabled="!canGen" @click="generate">
                <svg class="sv-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M8 4.5v15M16 4.5v15M3.5 9h4.5M3.5 15h4.5M16 9h4.5M16 15h4.5" /></svg>
                {{ job && job.status === 'running' ? '生成中…' : '生成视频' }}
              </button>
              <small class="sv-muted">{{ genHint }}</small>
            </div>
            <!-- 进度条 + 后台在做什么 -->
            <div v-if="job && (job.status === 'running' || job.stage)" class="sv-prog" :class="{ fail: job.status === 'failed', done: job.status === 'succeeded' }">
              <div class="sv-prog-bar"><i :style="{ width: (job.percent || 0) + '%' }"></i></div>
              <div class="sv-prog-text">
                <b>{{ job.status === 'succeeded' ? '✓ 生成完成' : job.status === 'failed' ? '✗ 生成失败' : (job.percent || 0) + '%' }}</b>
                <span>{{ job.status === 'failed' ? job.error : job.stage }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- ② 视频展示与播放 -->
      <div class="card sv-player">
        <div class="sv-player-head">
          <b class="sv-h3">
            <svg class="sv-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 5.6v12.8L19 12z" /></svg>
            视频预览
          </b>
          <template v-if="curVideo">
            <span class="sv-muted sv-player-sub">{{ curVideo.resolution }} · {{ fmtDur(curVideo.duration_s) }} · {{ fmtSize(curVideo.file_size) }}</span>
            <span style="flex:1"></span>
            <button v-if="curVideo.has_file" class="btn sm" @click="download(curVideo)">
              <svg class="sv-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0 4-4m-4 4-4-4" /><path d="M5 19.5h14" /></svg>
              下载 MP4
            </button>
            <button class="btn sm danger ghost" @click="delVideo(curVideo)">删除</button>
          </template>
        </div>
        <video v-if="curVideo && curVideo.has_file" class="sv-video" controls :src="rawUrl('/api/dh/videos/' + curVideo.id + '/file')" @error="playErr = '视频加载失败（文件可能已被移动）'"></video>
        <div v-else-if="curVideo && curVideo.status === 'running'" class="sv-player-empty">这条视频还在生成中…（{{ curVideo.percent || 0 }}% {{ curVideo.stage }}）</div>
        <div v-else-if="curVideo && curVideo.status === 'failed'" class="sv-player-empty sv-err-text">生成失败：{{ curVideo.error }}</div>
        <div v-else class="sv-player-empty">还没有可播放的视频——上面选好首图、写好台词，点「生成视频」；或点下方视频列表查看已生成的视频</div>
        <div v-if="playErr" class="sv-err-text" style="margin-top:6px">{{ playErr }}</div>
      </div>

      <!-- ③ 视频列表（分页） -->
      <div class="card sv-hist">
        <div class="sv-player-head" style="margin-bottom:8px">
          <b class="sv-h3">
            <svg class="sv-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 6h12M8.5 12h12M8.5 18h12" /><circle cx="4.4" cy="6" r="1" /><circle cx="4.4" cy="12" r="1" /><circle cx="4.4" cy="18" r="1" /></svg>
            视频列表
          </b>
          <span class="sv-muted">{{ total }} 条 · 点行播放</span>
        </div>
        <div v-if="!items.length" class="sv-empty-sm">暂无视频</div>
        <div v-else class="sv-hist-list">
          <div v-for="v in items" :key="v.id" class="sv-hist-row" :class="{ on: curVideo && curVideo.id === v.id }" @click="play(v)">
            <img v-if="v.image_url" class="sv-hist-thumb" :src="rawUrl(v.image_url)" alt="" loading="lazy" />
            <span v-else class="sv-hist-thumb sv-hist-none">
              <svg class="sv-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M8 4.5v15M16 4.5v15M3.5 9h4.5M3.5 15h4.5M16 9h4.5M16 15h4.5" /></svg>
            </span>
            <div class="sv-hist-main">
              <b class="sv-hist-dlg" :title="v.dialogue">{{ v.dialogue }}</b>
              <small class="sv-muted">{{ v.voice_mode === 'moss' ? 'MOSS 合成' : '内置音色' }} · {{ v.resolution }} · {{ v.ratio }}<template v-if="v.status === 'succeeded'"> · {{ fmtDur(v.duration_s) }} · {{ fmtSize(v.file_size) }}</template></small>
              <small v-if="v.status === 'running'" class="sv-hist-run">⟳ {{ v.percent || 0 }}% {{ v.stage }}</small>
              <small v-if="v.status === 'failed'" class="sv-err-text">{{ v.error }}</small>
            </div>
            <div class="sv-hist-side">
              <small class="sv-muted">{{ v.created_at }}</small>
              <span class="sv-tag" :class="v.status">{{ v.status === 'succeeded' ? '完成' : v.status === 'running' ? '生成中' : '失败' }}</span>
            </div>
            <div class="sv-hist-ops" @click.stop>
              <button v-if="v.status === 'succeeded' && v.has_file" class="btn sm ghost" title="下载 MP4" @click="download(v)">
                <svg class="sv-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0 4-4m-4 4-4-4" /><path d="M5 19.5h14" /></svg>
              </button>
              <button class="btn sm danger ghost" title="删除" @click="delVideo(v)">删</button>
            </div>
          </div>
        </div>
        <!-- 分页：默认 10 行；每页条数收成一小块贴着翻页按钮 -->
        <div class="sv-pager">
          <button class="btn sm ghost" :disabled="page <= 1" @click="page--; load()">‹ 上一页</button>
          <span class="sv-muted">{{ page }} / {{ Math.max(1, Math.ceil(total / pageSize)) }} 页</span>
          <button class="btn sm ghost" :disabled="page >= Math.ceil(total / pageSize)" @click="page++; load()">下一页 ›</button>
          <select v-model.number="pageSize" class="sv-page-sel" title="每页条数" @change="page = 1; load()">
            <option v-for="n in [5, 10, 15, 30, 100]" :key="n" :value="n">{{ n }}</option>
          </select>
          <span style="flex:1"></span>
          <button class="btn sm ghost" @click="load">
            <svg class="sv-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20 4v4.6h-4.6" /></svg>
            刷新
          </button>
        </div>
      </div>
    </div>

    <!-- 轻提示（上传/删除/生成失败等，6s 自散） -->
    <transition name="sv-fade">
      <div v-if="flashMsg" class="sv-toast">{{ flashMsg }}</div>
    </transition>
  </div>
</template>

<script setup>
// 短视频 tab（v1.20.0；v1.21.0 改版）。数据自理：首帧图库 / MOSS 音色 / 视频列表。
// Vivix API 只复用「数字人 → 设置 → API 接入」的配置（meta.vivix 报接入状态，页面无角色概念）。
// 生成是后台异步任务：POST /dh/videos/generate 立即回 id，前端每 2s 轮询 /dh/videos/:id
// 展示进度条 + 后台阶段文案；完成自动刷新列表并播放。
import { ref, reactive, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { api, rawUrl } from '../api';
import DhCardDeck from './DhCardDeck.vue';

// ---------- 首帧图库 ----------
const imgs = ref([]);
const uploading = ref(false);
const curImg = computed(() => imgs.value.find((im) => im.id === form.image_id) || null);
// 叠放卡片：选中的图排最前（DhCardDeck 正面 = 数组第 0 张，自带「首图」角标）
const deckImages = computed(() => {
  const cur = curImg.value;
  if (!cur) return imgs.value;
  return [cur, ...imgs.value.filter((im) => im.id !== cur.id)];
});
async function loadImgs() {
  try { const r = await api.get('/dh/video-images'); imgs.value = r.items || []; } catch (e) { flash(e.message); }
}
async function uploadImg(e) {
  const f = e.target.files && e.target.files[0];
  if (!f || uploading.value) return;
  uploading.value = true;
  try {
    const r = await api.upload('/dh/video-images', {}, [{ name: 'file', file: f }]);
    await loadImgs();
    form.image_id = r.id;
  } catch (e2) { flash(e2.message); }
  finally { uploading.value = false; e.target.value = ''; }
}
async function removeImg(im) {
  if (!confirm(`删除首图「${im.orig_name}」？`)) return;
  try {
    await api.del('/dh/video-images/' + im.id);
    if (form.image_id === im.id) form.image_id = 0;
    await loadImgs();
  } catch (e) { flash(e.message); }
}

// ---------- 生成表单 ----------
const resolutions = ['480p', '720p'];
const maxDialogue = ref(500);
const mossVoices = ref([]);
const vivixOk = ref(false);
const vivixBase = ref('');
const form = reactive({
  image_id: 0, resolution: '720p',
  voice_mode: 'builtin', voice_id: '', moss_voice_id: 0,
  dialogue: '', prompt: '',
});
const aiBusy = ref(false);
// 内置路音色：按「设置 → API 接入」那份 Key 拉 GET /v1/voices（A1 视频生成只认这个列表；
// dh.VOICES 的 long* 内置音色在部分 Key 上会被判 invalid request——2026-10-30 实测）。
// 拉不到就提示改走 MOSS（不回退内置表：回退了也生成不了）。
const builtinVoices = ref([]);
const voiceFallback = ref('');
async function loadBuiltinVoices() {
  builtinVoices.value = [];
  voiceFallback.value = '';
  if (!vivixOk.value) return;
  try {
    const r = await api.get('/dh/videos/voices');
    const vs = r.voices || [];
    if (vs.length) {
      builtinVoices.value = vs;
      const zh = vs.find((v) => v.lang === 'zh');
      if (!vs.some((v) => v.id === form.voice_id)) form.voice_id = (zh || vs[0]).id;
      return;
    }
    voiceFallback.value = '此 Key 没有克隆音色，内置音色在部分 Key 上不可用于视频生成——建议改选 MOSS 合成';
  } catch (e) {
    voiceFallback.value = '音色列表拉取失败（' + e.message + '）——被拒就改选 MOSS 合成';
  }
}
const estSec = computed(() => Math.max(3, Math.round(((form.dialogue || '').trim().length || 0) / 3.7)));
const canGen = computed(() => !!(form.image_id && vivixOk.value && (form.dialogue || '').trim() && !(job.value && job.value.status === 'running')
  && (form.voice_mode === 'builtin' ? (form.voice_id && builtinVoices.value.length) : mossVoices.value.length)));
const genHint = computed(() => {
  if (!vivixOk.value) return '先到「数字人 → 设置 → API 接入」配置 Vivix API';
  if (!imgs.value.length) return '先在左侧上传首图';
  if (!form.image_id) return '先选择当前首图';
  if (!(form.dialogue || '').trim()) return '写一句台词，或点「AI 随机生成」';
  if (form.voice_mode === 'moss' && !mossVoices.value.length) return 'MOSS 音色库为空：到「语音配音」页添加';
  return '';
});

async function loadMeta() {
  try {
    const r = await api.get('/dh/video-meta');
    maxDialogue.value = r.max_dialogue || 500;
    mossVoices.value = (r.moss && r.moss.voices) || [];
    if (r.moss && r.moss.default_voice_id) form.moss_voice_id = r.moss.default_voice_id;
    vivixOk.value = !!(r.vivix && r.vivix.ok);
    vivixBase.value = (r.vivix && r.vivix.api_base) || '';
  } catch (e) { flash(e.message); }
}
async function aiScript() {
  if (aiBusy.value) return;
  aiBusy.value = true;
  try {
    const r = await api.post('/dh/videos/ai-script', {});
    form.dialogue = r.text;
  } catch (e) { flash(e.message); }
  finally { aiBusy.value = false; }
}

// ---------- 生成任务（轮询出进度条） ----------
const job = ref(null);
let jobTimer = null;
async function generate() {
  if (!canGen.value) return;
  try {
    const r = await api.post('/dh/videos/generate', {
      image_id: form.image_id,
      dialogue: form.dialogue.trim(), prompt: form.prompt.trim(),
      resolution: form.resolution, voice_mode: form.voice_mode,
      voice_id: form.voice_id, moss_voice_id: form.moss_voice_id,
    });
    follow(r.id);
    await load(); // 列表里立刻出现这条「生成中」
  } catch (e) { flash(e.message); }
}
// 跟进一个任务：2s 轮询直到成功/失败；成功后刷新列表并自动播放
function follow(id) {
  clearTimeout(jobTimer);
  job.value = { id, status: 'running', percent: 0, stage: '任务提交中', error: '' };
  const tick = async () => {
    try {
      const v = await api.get('/dh/videos/' + id);
      job.value = { id: v.id, status: v.status, percent: v.percent, stage: v.stage, error: v.error };
      if (v.status === 'running') { jobTimer = setTimeout(tick, 2000); return; }
      await load();
      if (v.status === 'succeeded') playById(v.id);
    } catch (e) {
      job.value = { id, status: 'failed', percent: 0, stage: '', error: e.message };
    }
  };
  jobTimer = setTimeout(tick, 800);
}

// ---------- 视频列表 ----------
const items = ref([]);
const total = ref(0);
const page = ref(1);
const pageSize = ref(10);
const curVideoId = ref(0);
const playErr = ref('');
const curVideo = computed(() => {
  if (curVideoId.value) {
    const inList = items.value.find((v) => v.id === curVideoId.value);
    if (inList) return inList;
  }
  return job.value && job.value.id ? { id: job.value.id, status: job.value.status, percent: job.value.percent, stage: job.value.stage, error: job.value.error, resolution: '', duration_s: 0, file_size: 0, has_file: false } : null;
});
async function load() {
  try {
    const r = await api.get(`/dh/videos?page=${page.value}&pageSize=${pageSize.value}`);
    items.value = r.items || [];
    total.value = r.total || 0;
    // 当前播放的这条可能不在本页（翻走了）：保留最后已知形态，避免预览区闪空
    if (curVideoId.value && !items.value.some((v) => v.id === curVideoId.value)) {
      try { const v = await api.get('/dh/videos/' + curVideoId.value); items.value.unshift(v); } catch { /* 已删除就算了 */ }
    }
  } catch (e) { flash(e.message); }
}
function play(v) {
  playErr.value = '';
  curVideoId.value = v.id;
  if (v.status === 'running') follow(v.id); // 点了生成中的行：接着跟它的进度
}
function playById(id) { curVideoId.value = id; playErr.value = ''; }
async function download(v) {
  try { await api.download(`/dh/videos/${v.id}/file?dl=1`, `短视频-${v.id}.mp4`); }
  catch (e) { flash(e.message); }
}
async function delVideo(v) {
  if (!confirm(`删除这条视频（${(v.dialogue || '').slice(0, 24)}…）？文件一并删除，不可恢复。`)) return;
  try {
    await api.del('/dh/videos/' + v.id);
    if (curVideoId.value === v.id) curVideoId.value = 0;
    await load();
  } catch (e) { flash(e.message); }
}

// ---------- 杂项 ----------
function fmtDur(s) { const n = Math.round(Number(s) || 0); return n ? `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}` : '—'; }
function fmtSize(b) { const n = Number(b) || 0; return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n ? (n / 1024).toFixed(0) + ' KB' : '—'; }
let flashTimer = null;
const flashMsg = ref('');
function flash(m) { flashMsg.value = m; clearTimeout(flashTimer); flashTimer = setTimeout(() => (flashMsg.value = ''), 6000); }

// 初始：meta（含 Vivix 接入状态）→ 内置音色随 Key 的 /v1/voices；切到 builtin 时懒加载
watch(() => form.voice_mode, (m) => { if (m === 'builtin' && !builtinVoices.value.length) loadBuiltinVoices(); });
onMounted(async () => {
  await Promise.all([loadImgs(), loadMeta(), load()]);
  if (!form.image_id && imgs.value.length) form.image_id = imgs.value[0].id;
  if (form.voice_mode === 'builtin') loadBuiltinVoices();
});
onBeforeUnmount(() => clearTimeout(jobTimer));
</script>

<style scoped>
.sv-layout { display: grid; grid-template-columns: minmax(300px, 1fr) 2fr; gap: 12px; align-items: start; }
.sv-left { padding: 14px; }
.sv-right { display: flex; flex-direction: column; gap: 12px; min-width: 0; }

.sv-left-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.sv-h3 { margin: 0; font-size: 15px; display: inline-flex; align-items: center; gap: 6px; }
.sv-tip { color: var(--muted); font-size: 12px; line-height: 1.75; margin: 0 0 10px; }
.sv-muted { color: var(--muted); font-size: 11.5px; }
.sv-empty-sm { color: var(--muted); font-size: 12.5px; text-align: center; padding: 16px; }
/* 单色图标（v1.21.0 用户定调：以后任何图标都单色，一律 currentColor 描边） */
.sv-ic { width: 15px; height: 15px; flex-shrink: 0; vertical-align: -2.5px; }

/* Vivix API 状态条（只报接入状态，不含角色信息） */
.sv-api { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ok, #1e9e68);
  background: rgba(30,158,104,.08); border: 1px solid rgba(30,158,104,.25); border-radius: 9px;
  padding: 6px 11px; margin-bottom: 11px; }
.sv-api.off { color: #d19a26; background: rgba(209,154,38,.09); border-color: rgba(209,154,38,.32); }

/* 左：小图列表（图 + 名称 + 尺寸 + 路径） */
.sv-img-list { display: flex; flex-direction: column; gap: 6px; max-height: 300px; overflow-y: auto; }
.sv-img-row { display: flex; gap: 9px; align-items: center; padding: 6px; border-radius: 10px;
  background: rgba(128,128,128,.07); cursor: pointer; border: 1px solid transparent; }
.sv-img-row:hover { background: rgba(128,128,128,.13); }
.sv-img-row.on { border-color: rgba(236,100,150,.55); background: rgba(236,100,150,.10); }
.sv-img-row img { width: 58px; height: 44px; object-fit: cover; border-radius: 7px; flex-shrink: 0; background: rgba(0,0,0,.2); }
.sv-img-meta { flex: 1; min-width: 0; }
.sv-img-meta b { font-size: 12.5px; display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sv-img-meta small { display: block; font-size: 11px; }
.sv-path { color: var(--muted); opacity: .75; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }

/* ① 功能模块 */
.sv-gen { padding: 14px; }
.sv-gen-grid { display: flex; gap: 16px; }
.sv-gen-imgcol { width: 168px; flex-shrink: 0; display: flex; flex-direction: column; gap: 7px; }
.sv-lbl { font-size: 12px; color: var(--muted); }
.sv-gen-preview { width: 100%; aspect-ratio: 3/4; object-fit: cover; border-radius: 12px;
  border: 1px solid var(--border, rgba(128,128,128,.3)); background: rgba(0,0,0,.2); }
.sv-gen-noprev { width: 100%; aspect-ratio: 3/4; border-radius: 12px; border: 1px dashed var(--border, rgba(128,128,128,.35));
  display: flex; align-items: center; justify-content: center; color: var(--muted); font-size: 12px; padding: 10px; text-align: center; box-sizing: border-box; }
.sv-gen-form { flex: 1; min-width: 0; }
.sv-form-row { display: flex; gap: 10px; }
.sv-field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 9px; min-width: 0; }
.sv-field label { font-size: 12px; color: var(--muted); }
.sv-field input, .sv-field select, .sv-field textarea { padding: 7px 10px; border-radius: 8px; font-size: 13px;
  border: 1px solid var(--border, rgba(128,128,128,.35)); background: transparent; color: var(--text); outline: none;
  font-family: inherit; width: 100%; box-sizing: border-box; }
.sv-field input:focus, .sv-field select:focus, .sv-field textarea:focus { border-color: rgba(236,100,150,.6); }
.sv-field textarea { resize: vertical; }
.sv-voice-mode { display: flex; gap: 14px; padding-top: 3px; }
.sv-radio { display: flex; align-items: center; gap: 5px; font-size: 13px; cursor: pointer; }
.sv-dlg-row { display: flex; gap: 8px; align-items: flex-start; }
.sv-dlg-row textarea { flex: 1; }
.sv-ai-btn { flex-shrink: 0; margin-top: 2px; white-space: nowrap; display: inline-flex; align-items: center; gap: 5px; }
.sv-gen-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.sv-gen-actions .btn { display: inline-flex; align-items: center; gap: 6px; }

/* 进度条 + 阶段说明 */
.sv-prog { margin-top: 10px; padding: 9px 11px; border-radius: 10px; background: rgba(79,124,247,.08); border: 1px solid rgba(79,124,247,.25); }
.sv-prog.fail { background: rgba(224,108,117,.10); border-color: rgba(224,108,117,.4); }
.sv-prog.done { background: rgba(30,158,104,.10); border-color: rgba(30,158,104,.4); }
.sv-prog-bar { height: 8px; border-radius: 5px; background: rgba(128,128,128,.18); overflow: hidden; }
.sv-prog-bar i { display: block; height: 100%; border-radius: 5px; background: linear-gradient(90deg, #4f7cf7, #ec6496);
  transition: width .8s ease; }
.sv-prog.fail .sv-prog-bar i { background: #e06c75; }
.sv-prog.done .sv-prog-bar i { background: var(--ok, #1e9e68); }
.sv-prog-text { display: flex; align-items: baseline; gap: 8px; margin-top: 6px; font-size: 12px; }
.sv-prog-text b { font-size: 12.5px; }
.sv-prog-text span { color: var(--muted); }

/* ② 播放框 */
.sv-player { padding: 14px; }
.sv-player-head { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; }
.sv-player-head .btn { display: inline-flex; align-items: center; gap: 5px; }
.sv-player-sub { font-size: 12px; }
.sv-video { width: 100%; max-height: 62vh; border-radius: 12px; background: #000; }
.sv-player-empty { color: var(--muted); font-size: 13px; text-align: center; padding: 34px 12px;
  border: 1px dashed var(--border, rgba(128,128,128,.3)); border-radius: 12px; line-height: 1.8; }
.sv-err-text { color: #e06c75; font-size: 12px; }

/* ③ 视频列表 */
.sv-hist { padding: 14px; }
.sv-hist-list { display: flex; flex-direction: column; gap: 6px; }
.sv-hist-row { display: flex; gap: 10px; align-items: center; padding: 7px 8px; border-radius: 10px;
  background: rgba(128,128,128,.06); cursor: pointer; border: 1px solid transparent; }
.sv-hist-row:hover { background: rgba(128,128,128,.12); }
.sv-hist-row.on { border-color: rgba(236,100,150,.55); background: rgba(236,100,150,.10); }
.sv-hist-thumb { width: 46px; height: 62px; object-fit: cover; border-radius: 8px; flex-shrink: 0; background: rgba(0,0,0,.25); }
.sv-hist-none { display: flex; align-items: center; justify-content: center; color: var(--muted); }
.sv-hist-main { flex: 1; min-width: 0; }
.sv-hist-dlg { display: block; font-size: 12.5px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sv-hist-run { color: #4f7cf7; font-size: 11px; }
.sv-hist-side { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; flex-shrink: 0; }
.sv-tag { font-size: 10.5px; border-radius: 7px; padding: 2px 8px; font-weight: 600; }
.sv-tag.succeeded { background: rgba(30,158,104,.15); color: var(--ok, #1e9e68); }
.sv-tag.running { background: rgba(79,124,247,.16); color: #4f7cf7; }
.sv-tag.failed { background: rgba(224,108,117,.15); color: #e06c75; }
.sv-hist-ops { display: flex; gap: 5px; flex-shrink: 0; }

/* 分页：每页条数一小块贴着翻页按钮（v1.21.0 #13） */
.sv-pager { display: flex; align-items: center; gap: 8px; margin-top: 10px; font-size: 12.5px; flex-wrap: wrap; }
.sv-pager .btn { display: inline-flex; align-items: center; gap: 5px; }
.sv-page-sel { width: 56px; padding: 3px 4px; border-radius: 7px; border: 1px solid var(--border, rgba(128,128,128,.35));
  background: transparent; color: var(--text); font-size: 12.5px; text-align: center; }

/* 窄屏：左右上下排、功能框里图列并到顶 */
@media (max-width: 960px) {
  .sv-layout { grid-template-columns: 1fr; }
  .sv-gen-grid { flex-direction: column; }
  .sv-gen-imgcol { width: 100%; flex-direction: row; align-items: center; flex-wrap: wrap; }
  .sv-gen-preview, .sv-gen-noprev { width: 120px; aspect-ratio: 3/4; }
  .sv-form-row { flex-direction: column; gap: 0; }
}
.btn.dis { opacity: .55; pointer-events: none; }

/* 轻提示 */
.sv-toast { position: fixed; left: 50%; bottom: 46px; transform: translateX(-50%); z-index: 60;
  background: rgba(40,44,52,.94); color: #fff; font-size: 13px; padding: 9px 16px; border-radius: 10px;
  box-shadow: 0 6px 22px rgba(0,0,0,.28); max-width: min(560px, 86vw); }
.sv-fade-enter-active, .sv-fade-leave-active { transition: opacity .25s ease; }
.sv-fade-enter-from, .sv-fade-leave-to { opacity: 0; }
</style>
