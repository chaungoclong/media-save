import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getBinaryPaths } from '../scripts/ensure-binaries.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_FILENAME_TEMPLATE = '%(title).120B [%(id)s].%(ext)s';

const TIME_PATTERN = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$|^(\d+)$/;
const VALID_VIDEO_CONTAINERS = new Set(['mp4', 'mkv', 'webm']);
const VALID_AUDIO_FORMATS = new Set(['mp3', 'm4a', 'opus', 'flac', 'wav']);
const EMBED_THUMB_AUDIO_FORMATS = new Set(['mp3', 'm4a', 'opus', 'flac']);
const VALID_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

const INSPECT_CACHE_TTL_MS = 10 * 60 * 1000;
const INSPECT_CACHE_MAX = 100;

const LANG_NAME_MAP = {
  vi: 'Tiếng Việt',
  en: 'Tiếng Anh',
  ja: 'Tiếng Nhật',
  ko: 'Tiếng Hàn',
  zh: 'Tiếng Trung',
  'zh-hans': 'Tiếng Trung (Giản thể)',
  'zh-hant': 'Tiếng Trung (Phồn thể)',
  'zh-cn': 'Tiếng Trung (Giản thể)',
  'zh-tw': 'Tiếng Trung (Phồn thể)',
  fr: 'Tiếng Pháp',
  de: 'Tiếng Đức',
  es: 'Tiếng Tây Ban Nha',
  pt: 'Tiếng Bồ Đào Nha',
  ru: 'Tiếng Nga',
  th: 'Tiếng Thái',
  id: 'Tiếng Indonesia',
  ms: 'Tiếng Malaysia',
  hi: 'Tiếng Hindi',
  ar: 'Tiếng Ả Rập',
  it: 'Tiếng Ý',
};

const PREFERRED_LANG_ORDER = [
  'vi',
  'en',
  'ja',
  'ko',
  'zh',
  'zh-hans',
  'zh-hant',
  'fr',
  'de',
  'es',
  'th',
  'id',
];

export class InspectCache {
  constructor({ ttlMs = INSPECT_CACHE_TTL_MS, maxEntries = INSPECT_CACHE_MAX } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.store = new Map();
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) this.store.delete(oldestKey);
    }
    this.store.set(key, { value, expiresAt: Date.now() + this.ttlMs });
  }

  clear() {
    this.store.clear();
  }
}

const inspectCache = new InspectCache();
const subtitleUrlCache = new InspectCache();

export function clearInspectCache() {
  inspectCache.clear();
  subtitleUrlCache.clear();
}

function makeSubtitleCacheKey(url, lang, isAuto) {
  return `${String(url || '').trim()}|${String(lang || '')
    .trim()
    .toLowerCase()}|${Boolean(isAuto)}`;
}

export function getCachedSubtitleUrls(url, lang, isAuto = false) {
  return subtitleUrlCache.get(makeSubtitleCacheKey(url, lang, isAuto));
}

function formatSrtTimestamp(ms) {
  const safe = Math.max(0, Math.floor(ms));
  const h = Math.floor(safe / 3600000);
  const m = Math.floor((safe % 3600000) / 60000);
  const s = Math.floor((safe % 60000) / 1000);
  const milli = safe % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(milli).padStart(3, '0')}`;
}

function normalizeVttTime(ts) {
  const trimmed = ts.trim().split(/\s+/)[0];
  const parts = trimmed.split(':');
  if (parts.length === 2) {
    return `00:${parts[0].padStart(2, '0')}:${parts[1].replace('.', ',')}`;
  }
  if (parts.length === 3) {
    return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}:${parts[2].replace('.', ',')}`;
  }
  return trimmed.replace('.', ',');
}

export function vttToSrt(vttText) {
  if (typeof vttText !== 'string' || !vttText.trim()) return '';
  const cleaned = vttText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = cleaned.split(/\n{2,}/);
  const cues = [];
  let index = 1;

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd());
    const first = (lines[0] || '').trim();
    if (
      !first ||
      first.startsWith('WEBVTT') ||
      first.startsWith('NOTE') ||
      first.startsWith('STYLE') ||
      first.startsWith('REGION')
    ) {
      continue;
    }

    const timingIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingIdx === -1) continue;

    const timingLine = lines[timingIdx];
    const [rawStart, rawEndRest] = timingLine.split('-->');
    if (!rawStart || !rawEndRest) continue;

    const startTs = normalizeVttTime(rawStart);
    const endTs = normalizeVttTime(rawEndRest);
    const text = lines
      .slice(timingIdx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&nbsp;/g, ' ')
      .trim();

    if (!text) continue;
    cues.push(`${index}\n${startTs} --> ${endTs}\n${text}`);
    index += 1;
  }

  return cues.join('\n\n') + (cues.length ? '\n' : '');
}

export function json3ToSrt(jsonObj) {
  const events = Array.isArray(jsonObj?.events) ? jsonObj.events : [];
  const cues = [];
  let index = 1;

  for (const ev of events) {
    if (!ev || !Array.isArray(ev.segs)) continue;
    const text = ev.segs
      .map((s) => (typeof s?.utf8 === 'string' ? s.utf8 : ''))
      .join('')
      .replace(/\r\n?/g, '\n')
      .trim();
    if (!text) continue;

    const startMs = Number.isFinite(ev.tStartMs) ? ev.tStartMs : 0;
    const durationMs = Number.isFinite(ev.dDurationMs) && ev.dDurationMs > 0 ? ev.dDurationMs : 2000;
    cues.push(
      `${index}\n${formatSrtTimestamp(startMs)} --> ${formatSrtTimestamp(startMs + durationMs)}\n${text}`
    );
    index += 1;
  }

  return cues.join('\n\n') + (cues.length ? '\n' : '');
}

export function getJsRuntimeArg() {
  return `node:${process.execPath}`;
}

export function isYouTubeUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const host = new URL(url.trim()).hostname.toLowerCase();
    return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com');
  } catch {
    return false;
  }
}

export const YOUTUBE_FALLBACK_CLIENTS = ['web_safari,tv_simply', 'mweb,web_embedded,ios'];

export function isRetryableRateLimitError(rawError) {
  if (typeof rawError !== 'string') return false;
  const lower = rawError.toLowerCase();
  return (
    lower.includes('http error 403') ||
    lower.includes('http error 429') ||
    lower.includes('too many requests') ||
    lower.includes('unable to download video data') ||
    lower.includes('giving up after')
  );
}

export function clampConcurrentFragments(value) {
  const num = Number.parseInt(value, 10);
  if (!Number.isFinite(num)) return 2;
  return Math.min(16, Math.max(1, num));
}

export function sanitizeTemplate(template) {
  const raw = typeof template === 'string' ? template.trim() : '';
  if (!raw) return DEFAULT_FILENAME_TEMPLATE;

  let cleaned = raw
    .replace(/\\/g, '/')
    .replace(/^[a-zA-Z]:/, '')
    .replace(/^\/+/, '');
  const parts = cleaned
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..');

  cleaned = parts.join('/');
  return cleaned || DEFAULT_FILENAME_TEMPLATE;
}

export function isValidTimeValue(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  const match = trimmed.match(TIME_PATTERN);
  if (!match) return false;
  if (match[4] !== undefined) return Number(match[4]) >= 0;
  const hasHours = match[1] !== undefined;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (seconds > 59) return false;
  if (hasHours && minutes > 59) return false;
  return true;
}

function toSeconds(value) {
  const trimmed = value.trim();
  const match = trimmed.match(TIME_PATTERN);
  if (!match) return null;
  if (match[4] !== undefined) return Number(match[4]);
  const hours = match[1] !== undefined ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  return hours * 3600 + minutes * 60 + seconds;
}

function formatSecondsAsTimestamp(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h, m, sec].map((n) => String(n).padStart(2, '0')).join(':');
}

export function normalizeTimeRange(start, end) {
  const s = typeof start === 'string' ? start.trim() : '';
  const e = typeof end === 'string' ? end.trim() : '';
  if (!s && !e) return null;

  if (!isValidTimeValue(s) || !isValidTimeValue(e)) {
    throw new Error('Định dạng thời gian không hợp lệ. Dùng HH:MM:SS, MM:SS hoặc số giây.');
  }

  const startSec = s ? toSeconds(s) : 0;
  const endSec = e ? toSeconds(e) : null;

  if (endSec !== null && endSec <= startSec) {
    throw new Error('Thời gian kết thúc phải lớn hơn thời gian bắt đầu.');
  }

  const startStr = s ? formatSecondsAsTimestamp(startSec) : '00:00:00';
  const endStr = endSec !== null ? formatSecondsAsTimestamp(endSec) : 'inf';
  return `*${startStr}-${endStr}`;
}

export function isValidHttpUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isValidProxyUrl(value) {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return VALID_PROXY_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

export function buildCacheKey(spec = {}) {
  const url = typeof spec.url === 'string' ? spec.url.trim() : '';
  const mode = ['video', 'audio', 'subtitle'].includes(spec.mode) ? spec.mode : 'video';

  let clipPart = '';
  try {
    clipPart = normalizeTimeRange(spec.clip?.start || '', spec.clip?.end || '') || '';
  } catch {
    clipPart = `${(spec.clip?.start || '').trim()}-${(spec.clip?.end || '').trim()}`;
  }

  if (mode === 'audio') {
    const audioFormat = String(spec.audioFormat || spec.container || 'mp3')
      .trim()
      .toLowerCase();
    const audioQuality = String(spec.audioQuality || '0')
      .trim()
      .toLowerCase();
    return JSON.stringify(['audio', url, audioFormat, audioQuality, clipPart]);
  }

  if (mode === 'subtitle') {
    const langs = String(spec.subtitles?.langs || 'vi')
      .split(',')
      .map((l) => l.trim().toLowerCase())
      .filter(Boolean)
      .sort()
      .join(',');
    const isAuto = Boolean(spec.subtitles?.isAuto);
    return JSON.stringify(['subtitle', url, langs, isAuto]);
  }

  const quality = String(spec.quality || '1080')
    .trim()
    .toLowerCase();
  const container = String(spec.container || 'mp4')
    .trim()
    .toLowerCase();
  const subEnabled = Boolean(spec.subtitles?.enabled);
  const subLangs = subEnabled
    ? String(spec.subtitles?.langs || 'vi,en')
        .split(',')
        .map((l) => l.trim().toLowerCase())
        .filter(Boolean)
        .sort()
        .join(',')
    : '';
  const subAuto = subEnabled ? Boolean(spec.subtitles?.includeAuto) : false;
  const subEmbed = subEnabled ? Boolean(spec.subtitles?.embed) : false;

  return JSON.stringify([
    'video',
    url,
    quality,
    container,
    clipPart,
    subEnabled,
    subLangs,
    subAuto,
    subEmbed,
  ]);
}

export function formatFriendlyError(rawMessage) {
  const text = typeof rawMessage === 'string' ? rawMessage.trim() : '';
  if (!text) return 'Không thể xử lý link này. Vui lòng thử lại sau.';

  const lower = text.toLowerCase();

  if (lower.includes('private video') || lower.includes('this video is private')) {
    return 'Video này đang ở chế độ riêng tư nên không thể tải.';
  }
  if (
    lower.includes('confirm you’re not a bot') ||
    lower.includes("confirm you're not a bot") ||
    lower.includes('sign in to confirm') ||
    lower.includes('login required') ||
    lower.includes('cookies')
  ) {
    return 'Nền tảng yêu cầu xác minh đăng nhập để tải video này.';
  }
  if (
    lower.includes('video unavailable') ||
    lower.includes('has been removed') ||
    lower.includes('not available') ||
    lower.includes('deleted')
  ) {
    return 'Video không tồn tại, đã bị xóa hoặc không còn khả dụng.';
  }
  if (lower.includes('copyright') || lower.includes('blocked')) {
    return 'Video bị chặn bản quyền hoặc giới hạn truy cập.';
  }
  if (
    lower.includes('geo') ||
    lower.includes('not made this video available in your country') ||
    lower.includes('country')
  ) {
    return 'Video bị giới hạn quốc gia nên chưa thể tải.';
  }
  if (lower.includes('unsupported url') || lower.includes('no suitable extractor')) {
    return 'Chưa hỗ trợ tải từ đường dẫn này. Hãy thử link YouTube, Facebook, TikTok...';
  }
  if (
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('network') ||
    lower.includes('unable to download webpage') ||
    lower.includes('connection')
  ) {
    return 'Kết nối mạng bị gián đoạn hoặc quá thời gian chờ. Vui lòng thử lại.';
  }
  if (lower.includes('requested format is not available')) {
    return 'Chất lượng bạn chọn không khả dụng cho video này. Hãy chọn chất lượng khác.';
  }
  if (lower.includes('subtitle') && lower.includes('429')) {
    return 'YouTube đang tạm giới hạn tải phụ đề cho video này. Vui lòng thử lại sau ít phút.';
  }
  if (lower.includes('http error 403') || lower.includes('http error 429')) {
    return 'Nền tảng đang tạm giới hạn truy cập. Vui lòng thử lại sau ít phút.';
  }
  if (lower.includes('file name too long') || lower.includes('errno 36')) {
    return 'Tên file quá dài để lưu trên máy chủ. Vui lòng thử lại.';
  }
  if (lower.includes('định dạng thời gian') || lower.includes('thời gian kết thúc')) {
    return text;
  }

  return 'Không thể tải video từ link này. Vui lòng kiểm tra lại đường dẫn hoặc thử lại.';
}

export function buildDownloadArgs(
  job,
  {
    ffmpegPath,
    cookiesPath,
    proxyUrl,
    concurrentFragments,
    jsRuntime,
    fallbackYouTubeClient = false,
    fallbackStage = 0,
    fallbackSubtitle = false,
  } = {}
) {
  const mode = job.mode || 'video';
  const effectiveStage =
    Number.isFinite(fallbackStage) && fallbackStage > 0
      ? Math.min(YOUTUBE_FALLBACK_CLIENTS.length, Math.floor(fallbackStage))
      : fallbackYouTubeClient
        ? 1
        : 0;

  const fragments =
    effectiveStage >= 1
      ? 1
      : clampConcurrentFragments(
          concurrentFragments !== undefined ? concurrentFragments : job.concurrentFragments
        );
  const sleepRequests = effectiveStage >= 2 ? '1.5' : effectiveStage === 1 ? '1' : '0.5';

  const args = [
    '--newline',
    '--no-color',
    '--js-runtimes',
    jsRuntime || getJsRuntimeArg(),
    '--concurrent-fragments',
    String(fragments),
    '--retries',
    '5',
    '--fragment-retries',
    '5',
    '--extractor-retries',
    '3',
    '--sleep-requests',
    sleepRequests,
    '--retry-sleep',
    'http:exp=1:10',
    '--retry-sleep',
    'fragment:exp=1:10',
    '--socket-timeout',
    '20',
  ];

  if (effectiveStage >= 1 && mode !== 'subtitle') {
    const client = YOUTUBE_FALLBACK_CLIENTS[effectiveStage - 1];
    args.push('--force-ipv4', '--rm-cache-dir', '--extractor-args', `youtube:player_client=${client}`);
  }

  if (ffmpegPath) {
    args.push('--ffmpeg-location', ffmpegPath);
  }

  const effectiveProxy =
    typeof proxyUrl === 'string' && proxyUrl.trim()
      ? proxyUrl.trim()
      : typeof job.proxyUrl === 'string' && job.proxyUrl.trim()
        ? job.proxyUrl.trim()
        : '';
  if (effectiveProxy && isValidProxyUrl(effectiveProxy)) {
    args.push('--proxy', effectiveProxy);
  }

  if (cookiesPath && typeof cookiesPath === 'string' && cookiesPath.trim()) {
    args.push('--cookies', cookiesPath.trim());
  }

  if (job.outputDir) {
    args.push('-P', job.outputDir);
  }
  args.push('--trim-filenames', '80', '-o', sanitizeTemplate(job.filenameTemplate));

  if (mode === 'subtitle') {
    const lang =
      String(job.subtitles?.langs || 'vi')
        .split(',')
        .map((l) => l.trim())
        .filter(Boolean)[0] || 'vi';

    args.push('--skip-download', '--sleep-subtitles', fallbackSubtitle ? '3' : '2');
    if (fallbackSubtitle) {
      args.push('--force-ipv4');
    }
    if (job.subtitles?.isAuto) {
      args.push('--write-auto-subs');
    } else {
      args.push('--write-subs');
    }
    args.push(
      '--sub-langs',
      lang,
      '--sub-format',
      'srt/vtt/best',
      '--convert-subs',
      'srt',
      '--no-playlist',
      job.url
    );
    return args;
  }

  args.push(
    '--progress-template',
    'download:PROGRESS|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress._total_bytes_str)s|%(progress._total_bytes_estimate_str)s',
    '--print',
    'after_move:FILEPATH:%(filepath)s'
  );

  const quality = job.quality ? String(job.quality).trim() : 'best';
  const formatId = job.formatId ? String(job.formatId).trim() : '';

  if (mode === 'audio') {
    const rawFmt = String(job.audioFormat || job.container || 'mp3').toLowerCase();
    const audioFormat = VALID_AUDIO_FORMATS.has(rawFmt) ? rawFmt : 'mp3';
    const rawQuality = String(job.audioQuality || '0').trim();
    const audioQuality = rawQuality === 'best' ? '0' : rawQuality;

    args.push('-x', '--audio-format', audioFormat, '--audio-quality', audioQuality, '--add-metadata');
    if (EMBED_THUMB_AUDIO_FORMATS.has(audioFormat)) {
      args.push('--embed-thumbnail');
    }
  } else if (mode === 'video_only') {
    const numericHeight = /^\d+$/.test(quality) ? quality : '';
    const formatSelector = formatId
      ? formatId
      : numericHeight
        ? `bestvideo[height<=${numericHeight}]/bestvideo`
        : 'bestvideo';
    args.push('-f', formatSelector);

    const rawContainer = String(job.container || '').toLowerCase();
    if (rawContainer && VALID_VIDEO_CONTAINERS.has(rawContainer)) {
      args.push('--remux-video', rawContainer);
    }
  } else {
    const numericHeight = /^\d+$/.test(quality) ? quality : '';
    const formatSelector = formatId
      ? `${formatId}+bestaudio/best`
      : numericHeight
        ? `bestvideo[height<=${numericHeight}]+bestaudio/best[height<=${numericHeight}]/best`
        : 'bestvideo+bestaudio/best';
    const rawContainer = String(job.container || 'mp4').toLowerCase();
    const container = VALID_VIDEO_CONTAINERS.has(rawContainer) ? rawContainer : 'mp4';

    args.push('-f', formatSelector, '--merge-output-format', container);
  }

  if (job.subtitles?.enabled) {
    args.push('--write-subs');
    if (job.subtitles.includeAuto) {
      args.push('--write-auto-subs');
    }
    const langs = String(job.subtitles.langs || 'vi,en')
      .split(',')
      .map((l) => l.trim())
      .filter(Boolean)
      .join(',');
    args.push('--sub-langs', langs || 'vi,en', '--sub-format', 'srt/best');
    if (job.subtitles.embed && mode === 'video') {
      args.push('--embed-subs');
    }
  }

  if (job.clip && (job.clip.start || job.clip.end)) {
    const section = normalizeTimeRange(job.clip.start, job.clip.end);
    if (section) {
      args.push('--download-sections', section, '--force-keyframes-at-cuts');
    }
  }

  if (job.playlistMode === 'playlist') {
    args.push('--yes-playlist');
    const items = typeof job.playlistItems === 'string' ? job.playlistItems.trim() : '';
    if (items) {
      args.push('--playlist-items', items);
    }
  } else {
    args.push('--no-playlist');
  }

  args.push(job.url);
  return args;
}

function cleanField(val) {
  if (!val) return '';
  const trimmed = val.trim();
  if (!trimmed || trimmed === 'NA' || trimmed === 'N/A' || trimmed === 'Unknown') return '';
  return trimmed;
}

export function parseProgressLine(line) {
  if (typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('PROGRESS|')) {
    const [, percentRaw = '', speedRaw = '', etaRaw = '', totalRaw = '', estimateRaw = ''] =
      trimmed.split('|');
    const percentClean = cleanField(percentRaw).replace('%', '').trim();
    const parsedPct = percentClean ? Number.parseFloat(percentClean) : Number.NaN;
    const percent = Number.isFinite(parsedPct) ? Math.min(100, Math.max(0, parsedPct)) : null;

    return {
      type: 'progress',
      percent,
      speed: cleanField(speedRaw),
      eta: cleanField(etaRaw),
      totalSize: cleanField(totalRaw) || cleanField(estimateRaw),
    };
  }

  if (trimmed.startsWith('FILEPATH:')) {
    const filepath = trimmed.slice('FILEPATH:'.length).trim();
    if (filepath) {
      return { type: 'filepath', filepath };
    }
  }

  if (trimmed.startsWith('[info] Writing video subtitles to:')) {
    const filepath = trimmed.slice('[info] Writing video subtitles to:'.length).trim();
    if (filepath) {
      return { type: 'subtitle_path', filepath };
    }
  }

  if (trimmed.startsWith('[Merger]')) {
    return { type: 'stage', stage: 'Đang ghép video & audio...' };
  }
  if (trimmed.startsWith('[ExtractAudio]')) {
    return { type: 'stage', stage: 'Đang tách & chuyển đổi âm thanh...' };
  }
  if (trimmed.startsWith('[EmbedSubtitle]')) {
    return { type: 'stage', stage: 'Đang nhúng phụ đề...' };
  }
  if (trimmed.startsWith('[EmbedThumbnail]')) {
    return { type: 'stage', stage: 'Đang nhúng ảnh bìa...' };
  }
  if (trimmed.startsWith('[VideoRemuxer]') || trimmed.startsWith('[VideoConvertor]')) {
    return { type: 'stage', stage: 'Đang chuyển đổi định dạng...' };
  }
  if (trimmed.startsWith('[Metadata]')) {
    return { type: 'stage', stage: 'Đang ghi metadata...' };
  }

  return null;
}

function getResolutionBadge(height) {
  if (height >= 4320) return '8K';
  if (height >= 2160) return '4K';
  if (height >= 1440) return '2K';
  if (height >= 1080) return 'Full HD';
  if (height >= 720) return 'HD';
  if (height >= 480) return 'SD';
  return '';
}

export function buildQuickOptions(formats, resolutions) {
  const bestAudio = formats
    .filter((f) => f.hasAudio && !f.hasVideo)
    .sort((a, b) => (b.tbr || 0) - (a.tbr || 0))[0];
  const bestAudioBytes = bestAudio?.filesize || 0;

  const uniqueHeights = [...new Set(resolutions.filter((h) => Number.isFinite(h) && h > 0))].sort(
    (a, b) => b - a
  );
  const heightsToUse = uniqueHeights.length > 0 ? uniqueHeights : [1080, 720, 480, 360, 240];
  const options = [];

  for (const h of heightsToUse) {
    const videoMatch = formats
      .filter((f) => f.hasVideo && f.height === h)
      .sort((a, b) => (b.hasAudio ? 1 : 0) - (a.hasAudio ? 1 : 0) || (b.tbr || 0) - (a.tbr || 0))[0];

    let estimatedSize = null;
    if (videoMatch?.filesize) {
      estimatedSize = videoMatch.hasAudio ? videoMatch.filesize : videoMatch.filesize + bestAudioBytes;
    }

    const label = getResolutionBadge(h);

    options.push({
      id: `video-${h}`,
      mode: 'video',
      quality: String(h),
      container: 'mp4',
      title: `${h}p`,
      subtitle: label || `${h}p`,
      label,
      estimatedSize,
      fps: videoMatch?.fps ? Math.round(videoMatch.fps) : null,
    });
  }

  options.push({
    id: 'audio-mp3',
    mode: 'audio',
    quality: 'best',
    audioFormat: 'mp3',
    audioQuality: '0',
    title: 'MP3 Audio',
    subtitle: 'Chỉ âm thanh',
    label: 'MP3',
    estimatedSize: bestAudioBytes || null,
    fps: null,
  });

  return options;
}

function getLanguageDisplayName(lang) {
  const lower = String(lang).toLowerCase();
  if (LANG_NAME_MAP[lower]) return `${LANG_NAME_MAP[lower]} (${lang})`;
  const base = lower.split('-')[0];
  if (LANG_NAME_MAP[base]) return `${LANG_NAME_MAP[base]} (${lang})`;
  return lang.toUpperCase();
}

function buildSubtitleOptions(manualSubs = [], autoSubs = []) {
  const byLang = new Map();

  for (const lang of manualSubs) {
    if (!lang || lang === 'live_chat') continue;
    byLang.set(lang, {
      lang,
      name: getLanguageDisplayName(lang),
      isAuto: false,
      format: 'srt',
    });
  }

  for (const lang of autoSubs) {
    if (!lang || lang === 'live_chat' || byLang.has(lang)) continue;
    byLang.set(lang, {
      lang,
      name: getLanguageDisplayName(lang),
      isAuto: true,
      format: 'srt',
    });
  }

  const list = [...byLang.values()];
  list.sort((a, b) => {
    const ai = PREFERRED_LANG_ORDER.findIndex(
      (p) => a.lang.toLowerCase() === p || a.lang.toLowerCase().startsWith(`${p}-`)
    );
    const bi = PREFERRED_LANG_ORDER.findIndex(
      (p) => b.lang.toLowerCase() === p || b.lang.toLowerCase().startsWith(`${p}-`)
    );
    if (ai !== -1 && bi !== -1) {
      if (ai !== bi) return ai - bi;
      return (a.isAuto ? 1 : 0) - (b.isAuto ? 1 : 0);
    }
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    if (a.isAuto !== b.isAuto) return a.isAuto ? 1 : -1;
    return a.lang.localeCompare(b.lang);
  });

  return list.slice(0, 40);
}

function cacheSubtitleMap(info, sourceUrl, mapObj, isAuto) {
  if (!mapObj || typeof mapObj !== 'object') return;
  const urls = new Set();
  if (sourceUrl) urls.add(sourceUrl);
  if (info.webpage_url) urls.add(info.webpage_url);
  if (info.original_url) urls.add(info.original_url);

  for (const [lang, entries] of Object.entries(mapObj)) {
    if (!Array.isArray(entries) || lang === 'live_chat') continue;
    const vttEntry = entries.find((e) => e?.ext === 'vtt' && e?.url);
    const json3Entry = entries.find((e) => e?.ext === 'json3' && e?.url);
    if (!vttEntry && !json3Entry) continue;
    const value = {
      vttUrl: vttEntry?.url || null,
      json3Url: json3Entry?.url || null,
      title: info.title || 'subtitle',
      id: info.id || '',
    };
    for (const u of urls) {
      subtitleUrlCache.set(makeSubtitleCacheKey(u, lang, isAuto), value);
    }
  }
}

function formatSingleMetadata(info, sourceUrl = '') {
  const rawFormats = Array.isArray(info.formats) ? info.formats : [];
  const heightSet = new Set();
  const formats = [];

  for (const f of rawFormats) {
    if (!f || !f.format_id) continue;
    const hasVideo = f.vcodec && f.vcodec !== 'none';
    const hasAudio = f.acodec && f.acodec !== 'none';
    if (!hasVideo && !hasAudio) continue;

    if (hasVideo && Number.isFinite(f.height) && f.height > 0) {
      heightSet.add(f.height);
    }

    formats.push({
      formatId: f.format_id,
      ext: f.ext || '',
      resolution: f.resolution || (f.height ? `${f.width || '?'}x${f.height}` : hasAudio ? 'audio only' : ''),
      height: Number.isFinite(f.height) ? f.height : null,
      fps: Number.isFinite(f.fps) ? f.fps : null,
      vcodec: f.vcodec || 'none',
      acodec: f.acodec || 'none',
      hasVideo: Boolean(hasVideo),
      hasAudio: Boolean(hasAudio),
      filesize: f.filesize || f.filesize_approx || null,
      tbr: Number.isFinite(f.tbr) ? Math.round(f.tbr) : null,
      note: f.format_note || '',
    });
  }

  formats.sort((a, b) => {
    const hDiff = (b.height || 0) - (a.height || 0);
    if (hDiff !== 0) return hDiff;
    return (b.tbr || 0) - (a.tbr || 0);
  });

  const resolutions = [...heightSet].sort((a, b) => b - a);
  const subtitles = info.subtitles ? Object.keys(info.subtitles).sort() : [];
  const autoSubtitles = info.automatic_captions ? Object.keys(info.automatic_captions).sort() : [];

  cacheSubtitleMap(info, sourceUrl, info.subtitles, false);
  cacheSubtitleMap(info, sourceUrl, info.automatic_captions, true);

  return {
    isPlaylist: false,
    id: info.id || '',
    title: info.title || 'Không rõ tiêu đề',
    uploader: info.uploader || info.channel || info.creator || '',
    duration: Number.isFinite(info.duration) ? info.duration : null,
    thumbnail: info.thumbnail || (Array.isArray(info.thumbnails) && info.thumbnails.at(-1)?.url) || '',
    extractor: info.extractor_key || info.extractor || '',
    webpageUrl: info.webpage_url || info.original_url || '',
    resolutions,
    formats,
    quickOptions: buildQuickOptions(formats, resolutions),
    subtitles,
    autoSubtitles,
    subtitleOptions: buildSubtitleOptions(subtitles, autoSubtitles),
  };
}

function formatPlaylistEntry(entry, index) {
  let entryUrl = entry.webpage_url || entry.url || '';
  if (entryUrl && !entryUrl.startsWith('http')) {
    if (entry.ie_key === 'Youtube' || (entry.id && /^[a-zA-Z0-9_-]{11}$/.test(entry.id))) {
      entryUrl = `https://www.youtube.com/watch?v=${entry.id}`;
    }
  }
  const thumbnail =
    entry.thumbnail || (Array.isArray(entry.thumbnails) && entry.thumbnails.at(-1)?.url) || '';

  return {
    index: index + 1,
    id: entry.id || String(index + 1),
    title: entry.title || `Video ${index + 1}`,
    url: entryUrl,
    duration: Number.isFinite(entry.duration) ? entry.duration : null,
    thumbnail,
  };
}

export async function inspectUrl(url, { bypassCache = false, proxyUrl = '', cookiesPath = '' } = {}) {
  if (!isValidHttpUrl(url)) {
    throw new Error('URL không hợp lệ. Vui lòng nhập đường dẫn bắt đầu bằng http:// hoặc https://');
  }

  const trimmedUrl = url.trim();
  const safeProxy = proxyUrl && isValidProxyUrl(proxyUrl) ? proxyUrl.trim() : '';
  const hasCookies = Boolean(cookiesPath);
  const cacheKey = `${trimmedUrl}|${safeProxy}|${hasCookies}`;

  if (!bypassCache) {
    const hit = inspectCache.get(cacheKey);
    if (hit) {
      return { ...hit, cached: true };
    }
  }

  const { ytDlpPath } = getBinaryPaths();
  if (!ytDlpPath) {
    throw new Error('Chưa tìm thấy yt-dlp. Hãy chạy `npm run setup` trước.');
  }

  const extraArgs = [
    '--js-runtimes',
    getJsRuntimeArg(),
    '--extractor-retries',
    '2',
    '--sleep-requests',
    '0.5',
    '--socket-timeout',
    '20',
    '--retries',
    '2',
  ];
  if (safeProxy) extraArgs.push('--proxy', safeProxy);
  if (hasCookies) extraArgs.push('--cookies', cookiesPath);

  const flatResult = await execFileAsync(
    ytDlpPath,
    ['--dump-single-json', '--no-warnings', '--flat-playlist', ...extraArgs, trimmedUrl],
    { maxBuffer: 25 * 1024 * 1024, timeout: 60000 }
  );

  const parsed = JSON.parse(flatResult.stdout);
  let result;

  if (parsed._type === 'playlist' && Array.isArray(parsed.entries) && parsed.entries.length > 0) {
    const entries = parsed.entries.filter(Boolean).map(formatPlaylistEntry);
    result = {
      isPlaylist: true,
      id: parsed.id || '',
      title: parsed.title || 'Playlist',
      uploader: parsed.uploader || parsed.channel || '',
      extractor: parsed.extractor_key || parsed.extractor || '',
      webpageUrl: parsed.webpage_url || trimmedUrl,
      count: entries.length,
      entries,
    };
  } else if (Array.isArray(parsed.formats) && parsed.formats.length > 0) {
    result = formatSingleMetadata(parsed, trimmedUrl);
  } else {
    const fullResult = await execFileAsync(
      ytDlpPath,
      ['--dump-single-json', '--no-warnings', '--no-playlist', ...extraArgs, trimmedUrl],
      { maxBuffer: 25 * 1024 * 1024, timeout: 60000 }
    );
    result = formatSingleMetadata(JSON.parse(fullResult.stdout), trimmedUrl);
  }

  inspectCache.set(cacheKey, result);
  return { ...result, cached: false };
}

async function readVersion(binPath, flag) {
  if (!binPath) return null;
  try {
    const { stdout } = await execFileAsync(binPath, [flag], { timeout: 8000 });
    return (
      stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean) || null
    );
  } catch {
    return null;
  }
}

export async function getBinaryStatus() {
  const paths = getBinaryPaths();
  const [ytDlpVersion, ffmpegVersion] = await Promise.all([
    readVersion(paths.ytDlpPath, '--version'),
    readVersion(paths.ffmpegPath, '-version'),
  ]);

  return {
    ytDlp: {
      available: paths.hasYtDlp,
      path: paths.ytDlpPath,
      version: ytDlpVersion,
    },
    ffmpeg: {
      available: paths.hasFfmpeg,
      path: paths.ffmpegPath,
      version: ffmpegVersion,
    },
  };
}
