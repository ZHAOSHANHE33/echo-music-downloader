/**
 * EchoMusic 插件：音乐下载器（echo-music-downloader）
 *
 * 功能：
 *  - 下载当前播放 / 右键选中的歌曲（曲库歌走酷狗 /song/url，云盘歌走云盘地址）
 *  - 按账号权限选择音质：128K MP3 / 320K MP3 / 无损 FLAC，无权限自动逐级降级
 *  - 同目录附带同名 .lrc 歌词与封面图片
 *  - 宿主下载引擎提供进度、暂停、继续、取消、重试、断点续传
 *  - 插件页面：当前曲目卡片 + 任务列表 + 下载记录
 *  - 播放栏按钮 + 歌曲右键菜单快捷入口
 *
 * 依赖宿主能力：downloads / localFiles / kugouApi
 * 入口为自包含单文件 ESM，不依赖任何外部模块。
 */

const SETTINGS_KEY = "settings";
const HISTORY_KEY = "history";

const QUALITIES = [
  { value: "128", label: "标准 128K（MP3）", short: "标准 128K", ext: "mp3" },
  { value: "320", label: "高品质 320K（MP3）", short: "高品质 320K", ext: "mp3" },
  { value: "flac", label: "无损 FLAC（需要账号无损权限）", short: "无损 FLAC", ext: "flac" },
];
const QUALITY_MAP = new Map(QUALITIES.map((item) => [item.value, item]));

// 音质降级链：高音质拿不到地址时逐级向下尝试
const DOWNGRADE_CHAIN = {
  "128": ["128"],
  "320": ["320", "128"],
  "flac": ["flac", "320", "128"],
};

const DEFAULT_SETTINGS = {
  quality: "320",
  writeLyrics: true,
  writeCover: true,
  autoDowngrade: true,
  dir: null,
};

const HOST_STATE_LABEL = {
  queued: "排队中",
  connecting: "连接中",
  downloading: "下载中",
  verifying: "校验中",
  committing: "保存中",
  completed: "已完成",
  paused: "已暂停",
  interrupted: "已中断",
  failed: "下载失败",
  canceled: "已取消",
};

/* ============================================================
 * 纯函数（不依赖 ctx）
 * ============================================================ */

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function sanitizeFilePart(value) {
  let text = String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[ .]+|[ .]+$/g, "")
    .trim();
  if (!text) text = "未命名";
  if (WINDOWS_RESERVED.test(text)) text = `_${text}`;
  return text.slice(0, 80);
}

function trackTitle(track) {
  const title = String((track && (track.title || track.name)) || "").trim();
  return title || "未知歌曲";
}

function trackArtist(track) {
  if (!track) return "未知歌手";
  if (track.artist) {
    const value = String(track.artist).trim();
    if (value) return value;
  }
  const list = Array.isArray(track.artists)
    ? track.artists
    : Array.isArray(track.singers)
      ? track.singers
      : [];
  const joined = list
    .map((item) => (item && item.name ? String(item.name).trim() : ""))
    .filter(Boolean)
    .join("、");
  return joined || "未知歌手";
}

function trackAlbum(track) {
  return String((track && (track.albumName || track.album)) || "").trim();
}

function buildFileBaseName(track) {
  const artist = sanitizeFilePart(trackArtist(track));
  const title = sanitizeFilePart(trackTitle(track));
  return `${artist} - ${title}`;
}

function trackKey(track) {
  if (!track) return "";
  const id = track.id || track.hash || "";
  if (id) return String(id);
  return `${trackTitle(track)}|${trackArtist(track)}`;
}

function isLocalTrack(track) {
  if (!track) return false;
  return Boolean(track.localPath || track.local_path || track.source === "local");
}

function isCloudTrack(track) {
  if (!track) return false;
  return Boolean(track.source === "cloud" || track.cloudAudioSource || track.cloudFileId);
}

function fmtBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function fmtRemaining(value) {
  const s = Math.max(0, Math.round(Number(value) || 0));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return r ? `${m} 分 ${r} 秒` : `${m} 分`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

function formatDateTime(ts) {
  const d = new Date(Number(ts) || Date.now());
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function formatLrcTime(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  const centis = Math.floor((total % 1000) / 10);
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(centis).padStart(2, "0")}`;
}

/**
 * 把酷狗 KRC 解码文本整理成通用 LRC 文本。
 * KRC 行形如：[12345,2000]<0,300,0>词<300,200,0>汇
 * 标准 LRC 的行形如：[00:12.34]词汇
 */
function normalizeLyricText(raw) {
  if (typeof raw !== "string") return "";
  const source = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = [];
  for (const original of source.split("\n")) {
    const line = original.trim();
    if (!line) continue;
    const krc = line.match(/^\[(\d+),(\d+)\](.*)$/);
    if (krc) {
      const time = formatLrcTime(Number(krc[1]));
      const text = krc[3].replace(/<\d+,\d+,\d+>/g, "").trim();
      lines.push(`[${time}]${text}`);
      continue;
    }
    lines.push(original.replace(/\s+$/, ""));
  }
  return lines.join("\n").trim();
}

const AUDIO_URL_KEYS = ["url", "play_url", "playUrl", "backup_url", "backupUrl", "backupUrls", "urls"];

/**
 * 从 /song/url、云盘地址等响应里尽量干净地收集 http(s) 播放地址。
 * 支持 {url}、{play_url}、{data:[...]}、{data:{url}} 等形态。
 */
function collectAudioUrls(payload) {
  const out = [];
  const visit = (node, depth) => {
    if (node == null || depth > 6) return;
    if (typeof node === "string") {
      const value = node.trim();
      if (/^https?:\/\//i.test(value) && !out.includes(value)) out.push(value);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node !== "object") return;
    for (const key of AUDIO_URL_KEYS) {
      if (key in node) visit(node[key], depth + 1);
    }
    if ("data" in node) visit(node.data, depth + 1);
    if ("info" in node) visit(node.info, depth + 1);
  };
  visit(payload, 0);
  return out;
}

function guessExtFromUrl(url) {
  const m = String(url || "").split(/[?#]/)[0].match(/\.([a-z0-9]{2,5})$/i);
  const ext = m ? m[1].toLowerCase() : "";
  if (["mp3", "flac", "m4a", "ogg", "wav", "ape"].includes(ext)) return ext;
  return "mp3";
}

function stateLabel(state) {
  if (state === "resolving") return "解析播放地址…";
  if (state === "finalizing") return "写入歌词/封面…";
  if (state === "done") return "已完成";
  return HOST_STATE_LABEL[state] || state || "准备中";
}

function stateBadgeClass(state) {
  if (state === "done") return "emd-badge ok";
  if (state === "failed" || state === "interrupted") return "emd-badge err";
  if (state === "paused" || state === "canceled") return "emd-badge warn";
  return "emd-badge";
}

function isFinished(task) {
  if (!task) return true;
  return task.state === "done" || task.state === "failed" || task.state === "canceled";
}

function friendlyError(error) {
  const raw = String((error && error.message) || error || "").trim();
  if (!raw) return "未知错误";
  if (/abort|cancel/i.test(raw)) return "已取消";
  if (/ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|network|fetch failed|socket|连接/i.test(raw)) {
    return "网络连接失败，请检查网络后重试";
  }
  if (/403/.test(raw)) return "下载被拒绝（403），链接可能已过期，请重试";
  if (/404/.test(raw)) return "下载地址已失效（404），请重试";
  if (/timeout|超时/i.test(raw)) return "下载超时，请重试";
  return raw;
}

function genId() {
  return `emd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/* ============================================================
 * 样式
 * ============================================================ */

const STYLE_CSS = `
.emd-page { padding: 22px 26px 36px; display: flex; flex-direction: column; gap: 20px; max-width: 1020px; color: inherit; box-sizing: border-box; }
.emd-sec { display: flex; flex-direction: column; gap: 12px; }
.emd-sec-title { font-size: 16px; font-weight: 600; margin: 0; }
.emd-card { border: 1px solid rgba(128,128,128,.24); border-radius: 14px; padding: 16px 18px; background: rgba(128,128,128,.06); display: flex; flex-direction: column; gap: 12px; }
.emd-current { display: flex; gap: 16px; align-items: center; flex-wrap: wrap; }
.emd-cover { width: 72px; height: 72px; border-radius: 12px; object-fit: cover; flex: 0 0 auto; background: rgba(128,128,128,.18); }
.emd-cover-empty { display: flex; align-items: center; justify-content: center; font-size: 26px; opacity: .5; }
.emd-info { flex: 1 1 200px; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.emd-title { font-size: 17px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.emd-sub { font-size: 13px; opacity: .7; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.emd-actions { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.emd-seg { display: inline-flex; border: 1px solid rgba(128,128,128,.3); border-radius: 10px; overflow: hidden; }
.emd-seg-btn { appearance: none; border: 0; background: transparent; color: inherit; padding: 7px 11px; font-size: 12.5px; cursor: pointer; }
.emd-seg-btn + .emd-seg-btn { border-left: 1px solid rgba(128,128,128,.25); }
.emd-seg-btn.is-active { background: #4f8cff; color: #fff; }
.emd-btn { appearance: none; border: 1px solid rgba(128,128,128,.3); background: transparent; color: inherit; padding: 7px 14px; font-size: 13px; border-radius: 10px; cursor: pointer; }
.emd-btn:disabled { opacity: .45; cursor: not-allowed; }
.emd-btn-primary { background: #4f8cff; border-color: #4f8cff; color: #fff; font-weight: 600; }
.emd-btn-ghost { padding: 5px 10px; font-size: 12.5px; }
.emd-dir-line { display: flex; gap: 10px; align-items: center; font-size: 12.5px; opacity: .85; flex-wrap: wrap; }
.emd-dir-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
.emd-empty { border: 1px dashed rgba(128,128,128,.35); border-radius: 12px; padding: 18px; font-size: 13px; opacity: .7; text-align: center; }
.emd-tip { font-size: 12px; opacity: .62; line-height: 1.6; }
.emd-task { border: 1px solid rgba(128,128,128,.22); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; }
.emd-task-top { display: flex; justify-content: space-between; gap: 10px; align-items: center; }
.emd-task-name { font-size: 14px; font-weight: 600; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.emd-task-artist { font-weight: 400; opacity: .65; }
.emd-task-badges { display: flex; gap: 6px; flex: none; }
.emd-badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid rgba(128,128,128,.35); white-space: nowrap; }
.emd-badge.ok { border-color: rgba(52,199,89,.6); color: #2fbf55; }
.emd-badge.err { border-color: rgba(255,69,58,.6); color: #ff453a; }
.emd-badge.warn { border-color: rgba(255,159,10,.65); color: #e08600; }
.emd-bar { position: relative; height: 6px; border-radius: 999px; background: rgba(128,128,128,.22); overflow: hidden; }
.emd-bar-fill { height: 100%; border-radius: 999px; background: #4f8cff; transition: width .25s ease; }
.emd-bar.is-indeterminate .emd-bar-fill { width: 40% !important; animation: emd-slide 1.2s ease-in-out infinite; }
@keyframes emd-slide { 0% { margin-left: -40%; } 100% { margin-left: 100%; } }
.emd-task-meta { font-size: 12px; opacity: .72; }
.emd-task-error { font-size: 12px; color: #ff453a; }
.emd-task-ops { display: flex; gap: 8px; flex-wrap: wrap; }
.emd-hist-row { display: flex; gap: 10px; align-items: center; font-size: 13px; padding: 7px 2px; border-bottom: 1px solid rgba(128,128,128,.14); }
.emd-hist-main { flex: 1 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.emd-hist-artist { opacity: .65; }
.emd-hist-meta { opacity: .65; font-size: 12px; flex: none; }
.emd-settings { display: flex; flex-direction: column; gap: 14px; }
.emd-row { display: flex; justify-content: space-between; align-items: center; gap: 14px; }
.emd-row-label { font-size: 13.5px; }
.emd-row-hint { font-size: 12px; opacity: .65; margin-top: 2px; }
.emd-settings-dir { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
`;

/* ============================================================
 * 插件入口
 * ============================================================ */

export function activate(ctx) {
  const { defineComponent, defineAsyncComponent, h, reactive, ref, computed, watch } = ctx.vue;

  /* ---------------- 状态 ---------------- */

  const settings = reactive({ ...DEFAULT_SETTINGS });
  const tasks = reactive([]);
  const history = reactive([]);

  function snapshotSettings() {
    return {
      quality: settings.quality,
      writeLyrics: Boolean(settings.writeLyrics),
      writeCover: Boolean(settings.writeCover),
      autoDowngrade: Boolean(settings.autoDowngrade),
      dir: settings.dir && settings.dir.id
        ? { id: String(settings.dir.id), name: String(settings.dir.name || ""), displayPath: String(settings.dir.displayPath || "") }
        : null,
    };
  }

  async function saveSettings() {
    try {
      await ctx.storage.set(SETTINGS_KEY, snapshotSettings());
    } catch (error) {
      console.warn("[音乐下载器] 保存设置失败", error);
    }
  }

  function saveHistory() {
    try {
      const plain = JSON.parse(JSON.stringify(history));
      Promise.resolve(ctx.storage.set(HISTORY_KEY, plain)).catch(() => {});
    } catch {}
  }

  // 恢复已保存的设置与历史
  Promise.resolve(ctx.storage.get(SETTINGS_KEY))
    .then((saved) => {
      if (!saved || typeof saved !== "object") return;
      if (QUALITY_MAP.has(saved.quality)) settings.quality = saved.quality;
      if (typeof saved.writeLyrics === "boolean") settings.writeLyrics = saved.writeLyrics;
      if (typeof saved.writeCover === "boolean") settings.writeCover = saved.writeCover;
      if (typeof saved.autoDowngrade === "boolean") settings.autoDowngrade = saved.autoDowngrade;
      if (saved.dir && typeof saved.dir === "object" && saved.dir.id) {
        settings.dir = {
          id: String(saved.dir.id),
          name: String(saved.dir.name || ""),
          displayPath: String(saved.dir.displayPath || saved.dir.name || ""),
        };
      }
    })
    .catch(() => {});

  Promise.resolve(ctx.storage.get(HISTORY_KEY))
    .then((saved) => {
      if (Array.isArray(saved)) {
        history.splice(0, history.length, ...saved.slice(0, 50));
      }
    })
    .catch(() => {});

  /* ---------------- 当前曲目 ---------------- */

  function readCurrentTrack() {
    try {
      const current = ctx.player ? ctx.player.currentTrack : null;
      if (current && typeof current === "object" && "value" in current) return current.value || null;
      return current || null;
    } catch {
      return null;
    }
  }

  /* ---------------- 下载目录 ---------------- */

  async function pickDirectory() {
    if (!ctx.fs || typeof ctx.fs.requestDirectory !== "function") {
      throw new Error("当前 EchoMusic 版本不支持目录授权，请升级主程序");
    }
    const selection = await ctx.fs.requestDirectory({
      access: "read-write",
      purpose: "保存插件下载的音乐文件（含歌词与封面）",
      persist: true,
    });
    if (!selection || selection.ok === false) {
      const message = (selection && selection.error && selection.error.message) || "选择目录失败";
      throw new Error(message);
    }
    if (selection.canceled || !selection.directory) return null;
    const d = selection.directory;
    settings.dir = { id: String(d.id), name: String(d.name || ""), displayPath: String(d.displayPath || d.name || "") };
    await saveSettings();
    return { id: settings.dir.id, name: settings.dir.name, displayPath: settings.dir.displayPath };
  }

  async function listDirectoryGrants() {
    try {
      const result = await ctx.fs.listDirectoryGrants();
      if (Array.isArray(result)) return result;
      if (result && Array.isArray(result.directories)) return result.directories;
      if (result && Array.isArray(result.grants)) return result.grants;
      if (result && Array.isArray(result.data)) return result.data;
    } catch {}
    return [];
  }

  async function ensureDirectory(interactive) {
    if (settings.dir && settings.dir.id) {
      const grants = await listDirectoryGrants();
      const hit = grants.find((g) => g && String(g.id) === String(settings.dir.id));
      if (hit && hit.available !== false) {
        return {
          id: String(hit.id),
          name: String(hit.name || settings.dir.name || ""),
          displayPath: String(hit.displayPath || settings.dir.displayPath || hit.name || ""),
        };
      }
      if (hit || grants.length > 0) {
        ctx.toast.warning("之前选择的下载目录授权已失效，请重新选择");
      }
      settings.dir = null;
      await saveSettings();
    }
    if (!interactive) return null;
    return pickDirectory();
  }

  /* ---------------- 音源地址解析 ---------------- */

  async function resolveDownloadUrls(track, quality) {
    const hash = String(track.hash || track.originalHash || "").trim();
    const music = ctx.kugou && ctx.kugou.music;
    const albumId = track.albumId || undefined;
    const albumAudioId = track.albumAudioId || track.originalAlbumAudioId || undefined;

    // 云盘歌曲：优先走云盘地址
    if (isCloudTrack(track) && hash && music && typeof music.getCloudSongUrl === "function") {
      try {
        const cloudRes = await music.getCloudSongUrl(hash, {
          cloudFileId: track.cloudFileId,
          albumAudioId,
          audioId: track.songId,
          name: trackTitle(track),
        });
        const cloudUrls = collectAudioUrls(cloudRes);
        if (cloudUrls.length) return cloudUrls;
      } catch (error) {
        console.warn("[音乐下载器] 获取云盘地址失败，尝试曲库地址", error);
      }
    }

    // 曲库歌曲：/song/url，128 / 320 为 MP3，flac 为 FLAC
    if (hash && music && typeof music.getSongMp3Url === "function") {
      const res = await music.getSongMp3Url(hash, quality, { albumId, albumAudioId });
      const urls = collectAudioUrls(res);
      if (urls.length) return urls;
    }

    // 没有 hash 的自定义歌曲：只能尝试 track.audioUrl 直链
    if (!hash) {
      const direct = typeof track.audioUrl === "string" ? track.audioUrl.trim() : "";
      if (/^https?:\/\//i.test(direct)) return [direct];
    }
    return [];
  }

  /* ---------------- 歌词与封面 ---------------- */

  async function fetchLyricText(track) {
    try {
      const hash = String((track && track.hash) || "").trim();
      const music = ctx.kugou && ctx.kugou.music;
      if (!hash || !music || typeof music.searchLyric !== "function" || typeof music.getLyric !== "function") return "";
      const durationMs = Math.max(0, Math.round(Number(track.duration || 0) * 1000));
      const result = await music.searchLyric({
        hash,
        duration: durationMs || undefined,
        albumAudioId: track.albumAudioId || undefined,
        man: "no",
      });
      const candidates = (result && result.candidates) || (result && result.data && result.data.candidates) || [];
      const first = Array.isArray(candidates) ? candidates[0] : null;
      if (!first || !first.id || !first.accesskey) return "";
      const detail = await music.getLyric(String(first.id), String(first.accesskey));
      const rawCandidates = [
        detail && detail.decodeContent,
        detail && detail.content,
        detail && detail.data && detail.data.content,
        detail && detail.data && detail.data.decodeContent,
      ];
      let raw = "";
      for (const item of rawCandidates) {
        if (typeof item === "string" && item.trim()) {
          raw = item;
          break;
        }
      }
      return normalizeLyricText(raw);
    } catch (error) {
      console.warn("[音乐下载器] 获取歌词失败", error);
      return "";
    }
  }

  async function writeTextFile(directoryId, relativePath, content) {
    const result = await ctx.fs.writeFile(
      { kind: "directory-file", directoryId, relativePath },
      content,
      { overwrite: true },
    );
    if (result && result.ok === false) {
      throw new Error((result.error && result.error.message) || "写入文件失败");
    }
    return result;
  }

  async function saveCover(track, directoryId, baseNoExt) {
    const url = String((track && track.coverUrl) || "").trim();
    if (!url || !/^https?:\/\//i.test(url)) return "";
    try {
      if (!ctx.net || typeof ctx.net.fetch !== "function") return "";
      const response = await ctx.net.fetch(url);
      if (!response || !response.ok) return "";
      const buffer = new Uint8Array(await response.arrayBuffer());
      if (!buffer.byteLength || buffer.byteLength > 7 * 1024 * 1024) return "";
      const type = String((response.headers && response.headers.get && response.headers.get("content-type")) || "").toLowerCase();
      const ext = type.includes("png") ? "png" : "jpg";
      const relativePath = `${baseNoExt}.${ext}`;
      const result = await ctx.fs.writeFile(
        { kind: "directory-file", directoryId, relativePath },
        buffer,
        { overwrite: true },
      );
      if (result && result.ok === false) return "";
      return relativePath;
    } catch (error) {
      console.warn("[音乐下载器] 保存封面失败", error);
      return "";
    }
  }

  /* ---------------- 任务状态机 ---------------- */

  function applySnapshot(task, snapshot) {
    if (!task || !snapshot || typeof snapshot !== "object") return;
    if (task.state === "finalizing" || task.state === "done") return;
    const state = String(snapshot.state || "");
    if (state) task.state = state;
    task.receivedBytes = Number(snapshot.receivedBytes) || 0;
    task.totalBytes = Number(snapshot.totalBytes) || 0;
    task.bytesPerSecond = Number(snapshot.bytesPerSecond) || 0;
    task.remainingSeconds = snapshot.remainingSeconds == null ? null : Number(snapshot.remainingSeconds);
    task.percent = task.totalBytes > 0
      ? Math.min(100, Math.round((task.receivedBytes / task.totalBytes) * 100))
      : null;
  }

  function attachWait(task) {
    const handle = task._handle;
    if (!handle) return;
    let promise;
    try {
      promise = handle.wait();
    } catch (error) {
      onDownloadFailed(task, error);
      return;
    }
    Promise.resolve(promise).then(
      (result) => onDownloadFinished(task, result),
      (error) => onDownloadFailed(task, error),
    );
  }

  async function onDownloadFinished(task, result) {
    if (task._unsub) {
      try { task._unsub(); } catch {}
      task._unsub = null;
    }
    const file = (result && result.file) || {};
    const finalRel = String(file.relativePath || "");
    task.savedPath = finalRel;
    task.fileName = finalRel.split(/[\\/]/).pop() || finalRel;
    task.directoryId = file.directoryId || task.directoryId;
    task.bytes = Number(result && result.bytes) || task.receivedBytes || 0;
    task.receivedBytes = task.bytes;
    task.totalBytes = Math.max(task.totalBytes || 0, task.bytes);
    task.percent = 100;
    task.state = "finalizing";

    const extras = [];
    try {
      const baseNoExt = finalRel.replace(/\.[^./\\]+$/, "");
      if (baseNoExt) {
        if (settings.writeLyrics) {
          try {
            const lyricText = await fetchLyricText(task._track);
            if (lyricText) {
              await writeTextFile(task.directoryId, `${baseNoExt}.lrc`, lyricText);
              task.hasLyric = true;
              extras.push("歌词");
            } else {
              task.lyricMissing = true;
            }
          } catch (error) {
            console.warn("[音乐下载器] 写入歌词失败", error);
            task.lyricMissing = true;
          }
        }
        if (settings.writeCover) {
          const coverRel = await saveCover(task._track, task.directoryId, baseNoExt);
          if (coverRel) {
            task.hasCover = true;
            extras.push("封面");
          }
        }
      }
    } finally {
      task.state = "done";
      task.finishedAt = Date.now();
    }

    history.unshift({
      id: task.id,
      title: task.title,
      artist: task.artist,
      quality: task.quality,
      fileName: task.fileName,
      dirName: task.dirName,
      bytes: task.bytes,
      finishedAt: task.finishedAt,
      hasLyric: Boolean(task.hasLyric),
      hasCover: Boolean(task.hasCover),
    });
    while (history.length > 50) history.pop();
    saveHistory();

    const suffix = extras.length ? `，已附带${extras.join("、")}` : "";
    ctx.toast.success(`「${task.title}」下载完成（${fmtBytes(task.bytes)}${suffix}）`);
  }

  function onDownloadFailed(task, error) {
    if (task._unsub) {
      try { task._unsub(); } catch {}
      task._unsub = null;
    }
    const raw = String((error && error.message) || error || "");
    if (task._canceled || /cancel/i.test(raw)) {
      task.state = "canceled";
      return;
    }
    if (task.state === "interrupted" || /interrupt/i.test(raw)) {
      task.state = "interrupted";
      task.error = friendlyError(error);
      return;
    }
    task.state = "failed";
    task.error = friendlyError(error);
    ctx.toast.danger(`「${task.title}」下载失败：${task.error}`);
  }

  /* ---------------- 对外动作 ---------------- */

  async function startDownload(track, quality) {
    try {
      if (!track || typeof track !== "object") {
        ctx.toast.warning("当前没有正在播放或选中的歌曲");
        return null;
      }
      if (isLocalTrack(track)) {
        ctx.toast.info("这首歌是本地文件，无需下载");
        return null;
      }
      if (!ctx.net || typeof ctx.net.download !== "function") {
        ctx.toast.danger("当前 EchoMusic 版本不支持下载 API，请升级主程序");
        return null;
      }
      const requested = QUALITY_MAP.has(quality) ? quality : settings.quality;
      const key = trackKey(track);
      const duplicate = tasks.find((item) => item.trackKey === key && !isFinished(item));
      if (duplicate) {
        ctx.toast.info("这首歌已经在下载列表中啦");
        return duplicate;
      }

      const dir = await ensureDirectory(true);
      if (!dir) return null; // 用户取消选择目录

      const task = reactive({
        id: genId(),
        trackKey: key,
        title: trackTitle(track),
        artist: trackArtist(track),
        album: trackAlbum(track),
        coverUrl: String(track.coverUrl || ""),
        requestedQuality: requested,
        quality: "",
        downgraded: false,
        state: "resolving",
        receivedBytes: 0,
        totalBytes: 0,
        bytesPerSecond: 0,
        remainingSeconds: null,
        percent: null,
        fileName: "",
        savedPath: "",
        dirName: dir.displayPath || dir.name || "",
        directoryId: dir.id,
        bytes: 0,
        error: "",
        hasLyric: false,
        hasCover: false,
        lyricMissing: false,
        createdAt: Date.now(),
        finishedAt: 0,
        _handle: null,
        _unsub: null,
        _canceled: false,
        _track: track,
      });
      tasks.unshift(task);

      // 依次尝试音质（可按设置自动降级）
      const chain = settings.autoDowngrade ? (DOWNGRADE_CHAIN[requested] || [requested]) : [requested];
      let urls = [];
      let finalQuality = "";
      let lastError = null;
      for (const candidate of chain) {
        if (task._canceled) break;
        try {
          const got = await resolveDownloadUrls(track, candidate);
          if (got.length) {
            urls = got;
            finalQuality = candidate;
            break;
          }
        } catch (error) {
          lastError = error;
        }
      }
      if (task._canceled) {
        task.state = "canceled";
        return task;
      }
      if (!urls.length) {
        task.state = "failed";
        task.error = lastError
          ? friendlyError(lastError)
          : "没有获取到可下载的播放地址（可能是未登录、登录过期或账号无此音质权限）";
        ctx.toast.danger(`无法下载「${task.title}」：${task.error}`);
        return task;
      }

      task.quality = finalQuality;
      if (finalQuality !== requested) {
        task.downgraded = true;
        const from = (QUALITY_MAP.get(requested) && QUALITY_MAP.get(requested).short) || requested;
        const to = (QUALITY_MAP.get(finalQuality) && QUALITY_MAP.get(finalQuality).short) || finalQuality;
        ctx.toast.warning(`当前账号无法获取 ${from} 音质，已自动降级为 ${to}`);
      }

      const ext = (QUALITY_MAP.get(finalQuality) && QUALITY_MAP.get(finalQuality).ext) || guessExtFromUrl(urls[0]);
      const relativePath = `${buildFileBaseName(track)}.${ext}`;

      let handle = null;
      let startError = null;
      for (const url of urls.slice(0, 3)) {
        try {
          handle = await ctx.net.download({
            url,
            target: { directoryId: dir.id, relativePath },
            name: `${task.artist} - ${task.title}`,
            conflict: "rename",
            sourceKey: `${key}:${finalQuality}`,
          });
          break;
        } catch (error) {
          startError = error;
        }
      }
      if (!handle) {
        task.state = "failed";
        task.error = friendlyError(startError);
        ctx.toast.danger(`「${task.title}」下载启动失败：${task.error}`);
        return task;
      }

      task._handle = handle;
      try {
        task._unsub = handle.subscribe((snapshot) => applySnapshot(task, snapshot));
      } catch {}
      if (task.state === "resolving") task.state = "queued";
      attachWait(task);
      return task;
    } catch (error) {
      ctx.toast.danger(`下载出错：${friendlyError(error)}`);
      return null;
    }
  }

  async function pauseTask(task) {
    if (!task || !task._handle) return;
    try {
      await task._handle.pause();
      task.state = "paused";
    } catch (error) {
      ctx.toast.warning(friendlyError(error));
    }
  }

  async function resumeTask(task) {
    if (!task || !task._handle) return;
    try {
      await task._handle.resume();
      task.state = "downloading";
    } catch (error) {
      ctx.toast.warning(friendlyError(error));
    }
  }

  async function cancelTask(task) {
    if (!task) return;
    task._canceled = true;
    if (!task._handle) {
      task.state = "canceled";
      return;
    }
    try {
      await task._handle.cancel();
    } catch {}
    task.state = "canceled";
  }

  function removeTask(task) {
    if (!task) return;
    if (!isFinished(task)) cancelTask(task).catch(() => {});
    const index = tasks.findIndex((item) => item.id === task.id);
    if (index >= 0) tasks.splice(index, 1);
  }

  async function retryTask(task) {
    if (!task || !task._handle) return;
    try {
      task.error = "";
      task._canceled = false;
      task.state = "queued";
      await task._handle.retry();
      if (!task._unsub) {
        try {
          task._unsub = task._handle.subscribe((snapshot) => applySnapshot(task, snapshot));
        } catch {}
      }
      attachWait(task);
    } catch (error) {
      task.state = "failed";
      task.error = friendlyError(error);
      ctx.toast.danger(`重试失败：${task.error}`);
    }
  }

  /* ---------------- 页面 ---------------- */

  function renderTask(task) {
    const state = task.state || "";
    const indeterminate = state === "downloading" && task.percent == null;
    const width = task.percent != null ? `${task.percent}%` : (indeterminate ? "40%" : "0%");

    let meta = "";
    if (state === "done") {
      const extra = [];
      if (task.hasLyric) extra.push("含歌词 .lrc");
      if (task.hasCover) extra.push("含封面");
      if (task.lyricMissing) extra.push("未找到歌词");
      meta = `${fmtBytes(task.bytes)}${extra.length ? " · " + extra.join(" · ") : ""}${task.fileName ? " · " + task.fileName : ""}`;
    } else if (state === "failed" || state === "canceled") {
      meta = task.savedPath || "";
    } else if (state === "resolving") {
      meta = "正在向 Host 请求播放地址…";
    } else if (state === "finalizing") {
      meta = `已下载 ${fmtBytes(task.bytes)}，正在写入歌词与封面…`;
    } else {
      const parts = [];
      parts.push(`${fmtBytes(task.receivedBytes)} / ${task.totalBytes > 0 ? fmtBytes(task.totalBytes) : "大小未知"}`);
      if (task.bytesPerSecond > 0) parts.push(`${fmtBytes(task.bytesPerSecond)}/s`);
      if (task.remainingSeconds != null) parts.push(`剩余约 ${fmtRemaining(task.remainingSeconds)}`);
      if (task.percent != null) parts.push(`${task.percent}%`);
      meta = parts.join(" · ");
    }

    const ops = [];
    const addOp = (label, handler) => {
      ops.push(h("button", {
        key: label,
        class: "emd-btn emd-btn-ghost",
        type: "button",
        onClick: handler,
      }, label));
    };
    if (state === "queued" || state === "connecting" || state === "downloading") {
      addOp("暂停", () => pauseTask(task));
      addOp("取消", () => cancelTask(task));
    } else if (state === "paused") {
      addOp("继续", () => resumeTask(task));
      addOp("取消", () => cancelTask(task));
    } else if (state === "interrupted") {
      addOp("继续", () => resumeTask(task));
      addOp("取消", () => cancelTask(task));
    } else if (state === "failed") {
      addOp("重试", () => retryTask(task));
      addOp("移除", () => removeTask(task));
    } else if (state === "resolving") {
      addOp("取消", () => { task._canceled = true; task.state = "canceled"; });
    } else if (state === "done" || state === "canceled" || state === "completed") {
      addOp("移除", () => removeTask(task));
    }

    return h("div", { class: "emd-task", key: task.id }, [
      h("div", { class: "emd-task-top" }, [
        h("div", { class: "emd-task-name", title: `${task.title} - ${task.artist}` }, [
          task.title,
          h("span", { class: "emd-task-artist" }, ` - ${task.artist}`),
        ]),
        h("div", { class: "emd-task-badges" }, [
          task.quality
            ? h("span", { class: "emd-badge" }, (QUALITY_MAP.get(task.quality) && QUALITY_MAP.get(task.quality).short) || task.quality)
            : null,
          task.downgraded ? h("span", { class: "emd-badge warn" }, "已降级") : null,
          h("span", { class: stateBadgeClass(state) }, stateLabel(state)),
        ]),
      ]),
      h("div", { class: "emd-bar" + (indeterminate ? " is-indeterminate" : "") }, [
        h("div", { class: "emd-bar-fill", style: { width } }),
      ]),
      meta ? h("div", { class: "emd-task-meta" }, meta) : null,
      task.error ? h("div", { class: "emd-task-error" }, task.error) : null,
      ops.length ? h("div", { class: "emd-task-ops" }, ops) : null,
    ]);
  }

  const DownloadPage = defineComponent({
    name: "EmdDownloadPage",
    setup() {
      const pickedQuality = ref(QUALITY_MAP.has(settings.quality) ? settings.quality : "320");
      const currentTrack = computed(() => readCurrentTrack());

      try {
        watch(() => settings.quality, (value) => {
          if (QUALITY_MAP.has(value)) pickedQuality.value = value;
        });
      } catch {}

      const changeDir = async () => {
        try {
          const picked = await pickDirectory();
          if (picked) ctx.toast.success("下载目录已更新");
        } catch (error) {
          ctx.toast.warning(friendlyError(error));
        }
      };

      const clearDir = async () => {
        settings.dir = null;
        await saveSettings();
        ctx.toast.info("已清除保存目录，下次下载会重新让你选择");
      };

      const onDownload = async () => {
        const track = currentTrack.value;
        if (!track) {
          ctx.toast.warning("当前没有正在播放的歌曲");
          return;
        }
        await startDownload(track, pickedQuality.value);
      };

      return () => {
        const track = currentTrack.value;

        // --- 当前播放卡片 ---
        let currentCard;
        if (!track) {
          currentCard = h("div", { class: "emd-empty" }, "当前没有正在播放的歌曲，先在 EchoMusic 里播放一首歌吧。");
        } else {
          const local = isLocalTrack(track);
          const subParts = [trackArtist(track)];
          const album = trackAlbum(track);
          if (album) subParts.push(album);
          if (track.duration) subParts.push(`${Math.floor(track.duration / 60)}:${String(Math.floor(track.duration % 60)).padStart(2, "0")}`);
          currentCard = h("div", { class: "emd-current" }, [
            track.coverUrl
              ? h("img", { class: "emd-cover", src: track.coverUrl, alt: "" })
              : h("div", { class: "emd-cover emd-cover-empty" }, "♪"),
            h("div", { class: "emd-info" }, [
              h("div", { class: "emd-title", title: trackTitle(track) }, trackTitle(track)),
              h("div", { class: "emd-sub" }, subParts.join(" · ")),
              local ? h("div", { class: "emd-tip" }, "这是本地文件，无需下载") : null,
            ]),
            h("div", { class: "emd-actions" }, [
              h("div", { class: "emd-seg", role: "group", "aria-label": "选择音质" }, QUALITIES.map((item) =>
                h("button", {
                  key: item.value,
                  type: "button",
                  title: item.label,
                  class: "emd-seg-btn" + (pickedQuality.value === item.value ? " is-active" : ""),
                  onClick: () => { pickedQuality.value = item.value; },
                }, item.short)
              )),
              h("button", {
                class: "emd-btn emd-btn-primary",
                type: "button",
                disabled: local,
                onClick: onDownload,
              }, "下载这首歌"),
            ]),
          ]);
        }

        // --- 保存目录行 ---
        const dirLine = h("div", { class: "emd-dir-line" }, [
          h("span", { class: "emd-dir-text" },
            settings.dir ? `保存到：${settings.dir.displayPath || settings.dir.name || settings.dir.id}` : "尚未选择保存目录，首次下载时会弹出目录选择"),
          h("button", { class: "emd-btn emd-btn-ghost", type: "button", onClick: changeDir }, settings.dir ? "更改目录" : "选择目录"),
          settings.dir ? h("button", { class: "emd-btn emd-btn-ghost", type: "button", onClick: clearDir }, "清除") : null,
        ]);

        // --- 任务列表 ---
        const taskNodes = tasks.length
          ? tasks.map((item) => renderTask(item))
          : [h("div", { class: "emd-empty" }, "还没有下载任务。选好音质点「下载这首歌」，或用播放栏按钮 / 歌曲右键菜单也能直接开始。")];

        // --- 历史记录 ---
        const historyNodes = history.length
          ? history.map((item) => h("div", { class: "emd-hist-row", key: item.id }, [
            h("div", { class: "emd-hist-main", title: `${item.title} - ${item.artist}` }, [
              h("span", {}, item.title || ""),
              h("span", { class: "emd-hist-artist" }, ` - ${item.artist || ""}`),
            ]),
            h("span", { class: "emd-badge" }, (QUALITY_MAP.get(item.quality) && QUALITY_MAP.get(item.quality).short) || item.quality || ""),
            h("span", { class: "emd-hist-meta" }, `${fmtBytes(item.bytes)} · ${formatDateTime(item.finishedAt)}`),
          ]))
          : [h("div", { class: "emd-empty" }, "还没有下载记录")];

        return h("div", { class: "emd-page" }, [
          h("h2", { class: "emd-sec-title" }, "音乐下载器"),
          h("div", { class: "emd-sec" }, [
            h("div", { class: "emd-card" }, [currentCard, dirLine]),
            h("div", { class: "emd-tip" },
              "音质以当前酷狗账号权限为准：128K / 320K 下载为 MP3，无损为 FLAC；没有对应权限时自动逐级降级。下载完成会在音频旁边写入同名 .lrc 歌词与封面图片。"),
          ]),
          h("div", { class: "emd-sec" }, [
            h("div", { class: "emd-sec-title" }, `下载任务${tasks.length ? `（${tasks.length}）` : ""}`),
            ...taskNodes,
          ]),
          h("div", { class: "emd-sec" }, [
            h("div", { class: "emd-sec-title" }, "下载记录"),
            ...historyNodes,
          ]),
        ]);
      };
    },
  });

  ctx.ui.addPage({
    id: "home",
    title: "音乐下载器",
    icon: "tabler:download",
    component: DownloadPage,
    sidebar: { section: "plugins", sectionTitle: "插件", order: 30 },
  });

  /* ---------------- 设置面板 ---------------- */

  const SettingsPanel = defineComponent({
    name: "EmdSettingsPanel",
    setup() {
      const Button = defineAsyncComponent(ctx.ui.components.Button);
      const Switch = defineAsyncComponent(ctx.ui.components.Switch);
      const Select = defineAsyncComponent(ctx.ui.components.Select);

      const draft = reactive({
        quality: settings.quality,
        writeLyrics: settings.writeLyrics,
        writeCover: settings.writeCover,
        autoDowngrade: settings.autoDowngrade,
      });

      Promise.resolve(ctx.storage.get(SETTINGS_KEY)).then((saved) => {
        if (!saved || typeof saved !== "object") return;
        if (QUALITY_MAP.has(saved.quality)) draft.quality = saved.quality;
        if (typeof saved.writeLyrics === "boolean") draft.writeLyrics = saved.writeLyrics;
        if (typeof saved.writeCover === "boolean") draft.writeCover = saved.writeCover;
        if (typeof saved.autoDowngrade === "boolean") draft.autoDowngrade = saved.autoDowngrade;
      }).catch(() => {});

      const saveDraft = async () => {
        settings.quality = QUALITY_MAP.has(draft.quality) ? draft.quality : "320";
        settings.writeLyrics = Boolean(draft.writeLyrics);
        settings.writeCover = Boolean(draft.writeCover);
        settings.autoDowngrade = Boolean(draft.autoDowngrade);
        await saveSettings();
        ctx.toast.success("设置已保存");
      };

      const changeDir = async () => {
        try {
          const picked = await pickDirectory();
          if (picked) ctx.toast.success("下载目录已更新");
        } catch (error) {
          ctx.toast.warning(friendlyError(error));
        }
      };

      const clearDir = async () => {
        settings.dir = null;
        await saveSettings();
        ctx.toast.info("已清除保存目录");
      };

      return () => h("div", { class: "emd-settings" }, [
        h("div", { class: "emd-row" }, [
          h("div", {}, [
            h("div", { class: "emd-row-label" }, "默认下载音质"),
            h("div", { class: "emd-row-hint" }, "可用音质由当前酷狗账号权限决定"),
          ]),
          h(Select, {
            modelValue: draft.quality,
            options: QUALITIES.map((item) => ({ label: item.label, value: item.value })),
            "onUpdate:modelValue": (value) => { draft.quality = String(value || "320"); },
          }),
        ]),
        h("div", { class: "emd-row" }, [
          h("div", {}, [
            h("div", { class: "emd-row-label" }, "同时写入 .lrc 歌词"),
            h("div", { class: "emd-row-hint" }, "与音频同名的同名歌词文件，播放器可自动匹配"),
          ]),
          h(Switch, {
            modelValue: draft.writeLyrics,
            "onUpdate:modelValue": (value) => { draft.writeLyrics = Boolean(value); },
          }),
        ]),
        h("div", { class: "emd-row" }, [
          h("div", {}, [
            h("div", { class: "emd-row-label" }, "同时保存封面图片"),
            h("div", { class: "emd-row-hint" }, "与音频同名的 .jpg / .png 封面"),
          ]),
          h(Switch, {
            modelValue: draft.writeCover,
            "onUpdate:modelValue": (value) => { draft.writeCover = Boolean(value); },
          }),
        ]),
        h("div", { class: "emd-row" }, [
          h("div", {}, [
            h("div", { class: "emd-row-label" }, "无该音质权限时自动降级"),
            h("div", { class: "emd-row-hint" }, "例如无损权限不足时自动降为 320K / 128K"),
          ]),
          h(Switch, {
            modelValue: draft.autoDowngrade,
            "onUpdate:modelValue": (value) => { draft.autoDowngrade = Boolean(value); },
          }),
        ]),
        h("div", { class: "emd-row" }, [
          h("div", {}, [
            h("div", { class: "emd-row-label" }, "保存目录"),
            h("div", { class: "emd-row-hint" }, settings.dir ? (settings.dir.displayPath || settings.dir.name || settings.dir.id) : "尚未选择"),
          ]),
          h("div", { class: "emd-settings-dir" }, [
            h(Button, { size: "xs", variant: "outline", onClick: changeDir }, { default: () => (settings.dir ? "更改" : "选择") }),
            settings.dir ? h(Button, { size: "xs", variant: "outline", onClick: clearDir }, { default: () => "清除" }) : null,
          ]),
        ]),
        h("div", { class: "emd-row" }, [
          h("span", { class: "emd-row-hint" }, "保存后立即生效，无需重启 EchoMusic"),
          h(Button, { size: "xs", onClick: saveDraft }, { default: () => "保存设置" }),
        ]),
      ]);
    },
  });

  ctx.ui.settings.define({
    title: "音乐下载器设置",
    component: SettingsPanel,
  });

  /* ---------------- 播放栏按钮与歌曲右键菜单 ---------------- */

  try {
    ctx.ui.playerbar.register({
      id: "download-current",
      title: "下载当前歌曲",
      icon: "tabler:download",
      tooltip: "下载当前歌曲（默认音质）",
      defaultPlacement: "more",
      order: 30,
      badge: () => {
        const active = tasks.filter((item) => !isFinished(item)).length;
        return active > 0 ? String(active) : null;
      },
      badgeTitle: "进行中的下载",
      onClick: async () => {
        await startDownload(readCurrentTrack(), settings.quality);
      },
    });
  } catch (error) {
    console.warn("[音乐下载器] 注册播放栏操作失败", error);
  }

  try {
    ctx.ui.addSongContextMenuItem({
      id: "download-song",
      label: "下载这首歌",
      async onSelect(song) {
        await startDownload(song, settings.quality);
      },
    });
  } catch (error) {
    console.warn("[音乐下载器] 注册歌曲右键菜单失败", error);
  }

  /* ---------------- 样式 ---------------- */

  try {
    if (ctx.css && typeof ctx.css.inject === "function") ctx.css.inject(STYLE_CSS);
  } catch (error) {
    console.warn("[音乐下载器] 注入样式失败", error);
  }

  return {
    deactivate() {
      for (const task of tasks) {
        if (task && task._unsub) {
          try { task._unsub(); } catch {}
          task._unsub = null;
        }
      }
    },
  };
}

export default { activate };

/* 供本地单元测试使用的内部纯函数（宿主不会调用） */
export const __internals = {
  QUALITIES,
  QUALITY_MAP,
  DEFAULT_SETTINGS,
  sanitizeFilePart,
  trackTitle,
  trackArtist,
  trackAlbum,
  buildFileBaseName,
  trackKey,
  isLocalTrack,
  isCloudTrack,
  fmtBytes,
  fmtRemaining,
  formatLrcTime,
  normalizeLyricText,
  collectAudioUrls,
  guessExtFromUrl,
  stateLabel,
  stateBadgeClass,
  isFinished,
  friendlyError,
};
