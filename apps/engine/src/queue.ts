import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { getBinaryPaths } from '../scripts/ensure-binaries.js';
import { logger as rootLogger, sanitizeArgs, sanitizeUrl, serializeError, type Logger } from './logger.js';
import type {
  CleanupStats,
  DownloadJob,
  DownloadJobInput,
  JobStatus,
  PublicJob,
  QueueSettings,
} from './types.js';
import {
  DEFAULT_FILENAME_TEMPLATE,
  YOUTUBE_FALLBACK_CLIENTS,
  buildCacheKey,
  buildDownloadArgs,
  clampConcurrentFragments,
  formatFriendlyError,
  getCachedSubtitleUrls,
  isRetryableRateLimitError,
  isValidHttpUrl,
  isValidProxyUrl,
  isYouTubeUrl,
  json3ToSrt,
  normalizeTimeRange,
  parseProgressLine,
  sanitizeTemplate,
  vttToSrt,
  type Json3Subtitle,
} from './ytdlp.js';

const FINISHED_STATUSES = new Set<JobStatus>(['completed', 'error', 'cancelled']);
const PROGRESS_THROTTLE_MS = 250;
const MAX_JOB_LOGS = 80;
const COMPANION_SUB_EXTS = new Set(['.srt', '.vtt', '.ass']);
const PARTIAL_FILE_EXTS = new Set(['.part', '.ytdl', '.temp']);

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const RATE_LIMIT_429_DELAY_MS = 4000;
const RATE_LIMIT_403_DELAY_MS = 1500;

function readYouTubeCookieHeader(cookiesPath: string | null): string {
  if (!cookiesPath) return '';
  try {
    if (!fs.existsSync(cookiesPath)) return '';
    const raw = fs.readFileSync(cookiesPath, 'utf8');
    const nowSec = Math.floor(Date.now() / 1000);
    const pairs: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || (trimmed.startsWith('#') && !trimmed.startsWith('#HttpOnly_'))) continue;
      const normalized = trimmed.startsWith('#HttpOnly_') ? trimmed.slice('#HttpOnly_'.length) : trimmed;
      const parts = normalized.split('\t');
      if (parts.length < 7) continue;
      const domain = parts[0].toLowerCase();
      if (!domain.includes('youtube.com') && !domain.includes('google.com')) continue;
      const expires = Number.parseInt(parts[4], 10);
      if (Number.isFinite(expires) && expires > 0 && expires <= nowSec) continue;
      const name = parts[5].trim();
      const value = parts[6].trim();
      if (name && value) pairs.push(`${name}=${value}`);
    }
    return pairs.join('; ');
  } catch {
    return '';
  }
}

function sanitizeFilenameBase(name: unknown): string {
  const cleaned =
    String(name || 'subtitle')
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
      .replace(/\s+/g, ' ')
      .trim() || 'subtitle';
  let out = '';
  let bytes = 0;
  for (const ch of cleaned) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > 120) break;
    out += ch;
    bytes += chBytes;
  }
  return out.trim() || 'subtitle';
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number.parseInt(String(value), 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function clampFloat(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number.parseFloat(String(value));
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

export function isPathInsideDir(
  filePath: string | null | undefined,
  dirPath: string | null | undefined
): boolean {
  if (!filePath || !dirPath) return false;
  const resolvedFile = path.resolve(filePath);
  const resolvedDir = path.resolve(dirPath);
  const rel = path.relative(resolvedDir, resolvedFile);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export interface DownloadQueueOptions {
  stateFile?: string;
  defaultOutputDir?: string;
  maxConcurrent?: number | string;
  concurrentFragments?: number | string;
  proxyUrl?: string;
  cookiesFile?: string;
  filenameTemplate?: string;
  fileTtlMinutes?: number | string;
  postDownloadTtlMinutes?: number | string;
  maxStorageMb?: number | string;
  cleanupIntervalSeconds?: number | string;
  maxHistoryJobs?: number | string;
  startCleanupTimer?: boolean;
  logger?: Logger;
}

export interface CachedFileHit {
  filepath: string;
  totalSize: string;
  title: string;
  thumbnail: string;
}

export class DownloadQueue extends EventEmitter {
  private readonly stateFile: string;
  private readonly cookiesFile: string;
  private readonly settings: QueueSettings;
  private readonly log: Logger;
  private jobs: DownloadJob[] = [];
  private readonly processes = new Map<string, ChildProcess>();
  private readonly pendingRetryTimers = new Map<string, NodeJS.Timeout>();
  private readonly lastEmitAt = new Map<string, number>();
  private saveTimer: NodeJS.Timeout | null = null;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor({
    stateFile = path.resolve('data/state.json'),
    defaultOutputDir = process.env.DEFAULT_OUTPUT_DIR
      ? path.resolve(process.env.DEFAULT_OUTPUT_DIR)
      : path.resolve('downloads'),
    maxConcurrent = process.env.MAX_CONCURRENT,
    concurrentFragments = process.env.CONCURRENT_FRAGMENTS,
    proxyUrl = process.env.PROXY_URL || '',
    cookiesFile = process.env.COOKIES_FILE || path.join(path.dirname(stateFile), 'cookies.txt'),
    filenameTemplate = process.env.FILENAME_TEMPLATE || DEFAULT_FILENAME_TEMPLATE,
    fileTtlMinutes = process.env.FILE_TTL_MINUTES,
    postDownloadTtlMinutes = process.env.POST_DOWNLOAD_TTL_MINUTES,
    maxStorageMb = process.env.MAX_STORAGE_MB,
    cleanupIntervalSeconds = process.env.CLEANUP_INTERVAL_SECONDS,
    maxHistoryJobs = process.env.MAX_HISTORY_JOBS,
    startCleanupTimer = true,
    logger = rootLogger,
  }: DownloadQueueOptions = {}) {
    super();
    this.log = logger.child({ module: 'queue' });
    this.stateFile = stateFile;
    this.cookiesFile = cookiesFile ? path.resolve(cookiesFile) : '';

    const safeProxy = typeof proxyUrl === 'string' && isValidProxyUrl(proxyUrl) ? proxyUrl.trim() : '';
    this.settings = {
      outputDir: path.resolve(defaultOutputDir),
      filenameTemplate: sanitizeTemplate(filenameTemplate),
      maxConcurrent: clampInt(maxConcurrent, 2, 1, 5),
      concurrentFragments: clampConcurrentFragments(concurrentFragments),
      proxyUrl: safeProxy,
      fileTtlMinutes: clampInt(fileTtlMinutes, 60, 1, 24 * 60 * 7),
      postDownloadTtlMinutes: clampInt(postDownloadTtlMinutes, 10, 1, 24 * 60),
      maxStorageMb: clampFloat(maxStorageMb, 2048, 0.001, 1024 * 1024),
      cleanupIntervalSeconds: clampInt(cleanupIntervalSeconds, 300, 10, 86400),
      maxHistoryJobs: clampInt(maxHistoryJobs, 30, 1, 500),
    };

    if (maxStorageMb === undefined || process.env.MAX_STORAGE_MB === String(maxStorageMb)) {
      this.settings.maxStorageMb = Math.max(50, this.settings.maxStorageMb);
    }

    this._loadState();

    if (startCleanupTimer) {
      this.runCleanup();
      this.cleanupTimer = setInterval(() => {
        this.runCleanup();
      }, this.settings.cleanupIntervalSeconds * 1000);
      if (typeof this.cleanupTimer.unref === 'function') {
        this.cleanupTimer.unref();
      }
    }
  }

  stopCleanupTimer(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  private _loadState(): void {
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      const data = JSON.parse(raw) as { jobs?: DownloadJob[] };

      if (Array.isArray(data?.jobs)) {
        const nowIso = new Date().toISOString();
        let cancelledInterrupted = 0;
        this.jobs = data.jobs.map((job) => {
          const logs = Array.isArray(job.logs) ? job.logs.slice(-MAX_JOB_LOGS) : [];
          if (job.status === 'downloading' || job.status === 'processing' || job.status === 'queued') {
            cancelledInterrupted += 1;
            return {
              ...job,
              logs,
              status: 'cancelled' as const,
              stage: 'Đã hủy khi khởi động lại',
              completedAt: job.completedAt || nowIso,
              updatedAt: nowIso,
            };
          }
          return { ...job, logs };
        });
        this.log.info('Loaded persisted queue state', {
          totalJobs: this.jobs.length,
          cancelledInterrupted,
        });
      }
    } catch (err) {
      this.log.warn('Failed to load persisted state', {
        stateFile: this.stateFile,
        err: serializeError(err),
      });
    }
  }

  private _scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this._saveNow();
    }, 150);
    if (typeof this.saveTimer.unref === 'function') {
      this.saveTimer.unref();
    }
  }

  private _saveNow(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      const dir = path.dirname(this.stateFile);
      fs.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify({ jobs: this.jobs }, null, 2);
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.stateFile);
      this.log.debug('Saved queue state', { jobCount: this.jobs.length });
    } catch (err) {
      this.log.error('Failed to save queue state', {
        stateFile: this.stateFile,
        err: serializeError(err),
      });
    }
  }

  getState({ sessionId }: { sessionId?: string } = {}): { jobs: PublicJob[] } {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    const visibleJobs = sid
      ? this.jobs.filter((j) => j.sessionId === sid).map((j) => this._serializeJob(j))
      : [];
    return {
      jobs: visibleJobs,
    };
  }

  getServerSettings(): QueueSettings & { cookiesEnabled: boolean } {
    return {
      ...this.settings,
      cookiesEnabled: Boolean(this.getActiveCookiesPath()),
    };
  }

  getJob(id: string): DownloadJob | null {
    return this.jobs.find((j) => j.id === id) || null;
  }

  findCachedFile(cacheKey: string): CachedFileHit | null {
    if (!cacheKey) return null;
    const hit = this.jobs.find(
      (j) =>
        j.cacheKey === cacheKey &&
        j.status === 'completed' &&
        j.filepath &&
        isPathInsideDir(j.filepath, this.settings.outputDir) &&
        fs.existsSync(j.filepath)
    );
    if (!hit || !hit.filepath) return null;
    return {
      filepath: hit.filepath,
      totalSize: hit.totalSize || '',
      title: hit.title,
      thumbnail: hit.thumbnail || '',
    };
  }

  private _serializeJob(job: DownloadJob): PublicJob {
    return {
      id: job.id,
      sessionId: job.sessionId || '',
      url: job.url,
      title: job.title,
      thumbnail: job.thumbnail || '',
      uploader: job.uploader || '',
      mode: job.mode,
      quality: job.quality,
      container: job.container,
      audioFormat: job.audioFormat,
      audioQuality: job.audioQuality,
      subtitles: job.subtitles,
      clip: job.clip,
      status: job.status,
      progress: job.progress,
      speed: job.speed,
      eta: job.eta,
      totalSize: job.totalSize,
      stage: job.stage,
      error: job.error,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      completedAt: job.completedAt || null,
      downloadedAt: job.downloadedAt || null,
      fileExists: Boolean(
        job.filepath && isPathInsideDir(job.filepath, this.settings.outputDir) && fs.existsSync(job.filepath)
      ),
    };
  }

  getActiveCookiesPath(): string | null {
    if (this.cookiesFile && fs.existsSync(this.cookiesFile)) {
      return this.cookiesFile;
    }
    return null;
  }

  private _safeUnlink(filePath: string): { deleted: boolean; bytes: number } {
    if (!isPathInsideDir(filePath, this.settings.outputDir)) {
      return { deleted: false, bytes: 0 };
    }
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return { deleted: false, bytes: 0 };
      fs.unlinkSync(filePath);
      return { deleted: true, bytes: stat.size };
    } catch {
      return { deleted: false, bytes: 0 };
    }
  }

  deleteJobFiles(
    job: DownloadJob | null | undefined,
    { remainingJobs }: { remainingJobs?: DownloadJob[] } = {}
  ): { deletedFiles: number; freedBytes: number } {
    let deletedFiles = 0;
    let freedBytes = 0;
    if (!job?.filepath || !isPathInsideDir(job.filepath, this.settings.outputDir)) {
      return { deletedFiles, freedBytes };
    }

    const resolvedTarget = path.resolve(job.filepath);
    const pool = Array.isArray(remainingJobs) ? remainingJobs : this.jobs;
    const stillReferenced = pool.some(
      (other) => other.id !== job.id && other.filepath && path.resolve(other.filepath) === resolvedTarget
    );
    if (stillReferenced) {
      return { deletedFiles, freedBytes };
    }

    const mainRes = this._safeUnlink(job.filepath);
    if (mainRes.deleted) {
      deletedFiles += 1;
      freedBytes += mainRes.bytes;
    }

    if (job.mode === 'video') {
      const dir = path.dirname(job.filepath);
      const baseName = path.basename(job.filepath, path.extname(job.filepath));
      if (baseName && fs.existsSync(dir)) {
        try {
          for (const entry of fs.readdirSync(dir)) {
            const ext = path.extname(entry).toLowerCase();
            if (!COMPANION_SUB_EXTS.has(ext)) continue;
            if (entry === `${baseName}${ext}` || entry.startsWith(`${baseName}.`)) {
              const subPath = path.resolve(dir, entry);
              const subReferenced = pool.some(
                (other) => other.id !== job.id && other.filepath && path.resolve(other.filepath) === subPath
              );
              if (subReferenced) continue;
              const subRes = this._safeUnlink(subPath);
              if (subRes.deleted) {
                deletedFiles += 1;
                freedBytes += subRes.bytes;
              }
            }
          }
        } catch {
          // Ignore directory scan errors
        }
      }
    }

    return { deletedFiles, freedBytes };
  }

  markDownloaded(id: string): PublicJob | null {
    const job = this.getJob(id);
    if (!job) return null;
    if (!job.downloadedAt) {
      this._updateJob(job, { downloadedAt: new Date().toISOString() });
      this.log.info('Job file marked downloaded', { jobId: job.id, filepath: job.filepath });
    }
    return this._serializeJob(job);
  }

  runCleanup({ now = Date.now() }: { now?: number } = {}): CleanupStats {
    const startedAt = Date.now();
    const fileTtlMs = this.settings.fileTtlMinutes * 60 * 1000;
    const postDownloadTtlMs = this.settings.postDownloadTtlMinutes * 60 * 1000;
    const maxStorageBytes = this.settings.maxStorageMb * 1024 * 1024;
    const partialMaxAgeMs = Math.min(fileTtlMs, 30 * 60 * 1000);

    let removedJobs = 0;
    let deletedFiles = 0;
    let freedBytes = 0;
    const removedMeta: Array<{ id: string; sessionId: string }> = [];

    const evictJob = (job: DownloadJob, poolAfterRemoval: DownloadJob[]): void => {
      const res = this.deleteJobFiles(job, { remainingJobs: poolAfterRemoval });
      deletedFiles += res.deletedFiles;
      freedBytes += res.freedBytes;
      this.lastEmitAt.delete(job.id);
      removedMeta.push({ id: job.id, sessionId: job.sessionId || '' });
      removedJobs += 1;
    };

    const getTimestamp = (job: DownloadJob): number => {
      const parsed = Date.parse(job.completedAt || job.updatedAt || job.createdAt || '');
      return Number.isFinite(parsed) ? parsed : 0;
    };

    // Step 1: TTL expiry
    const toExpire: DownloadJob[] = [];
    const keptAfterTtl: DownloadJob[] = [];
    for (const job of this.jobs) {
      if (!FINISHED_STATUSES.has(job.status)) {
        keptAfterTtl.push(job);
        continue;
      }

      const downloadedMs = job.downloadedAt ? Date.parse(job.downloadedAt) : Number.NaN;
      const isExpired = Number.isFinite(downloadedMs)
        ? now - downloadedMs >= postDownloadTtlMs
        : now - getTimestamp(job) >= fileTtlMs;

      if (isExpired) toExpire.push(job);
      else keptAfterTtl.push(job);
    }
    this.jobs = keptAfterTtl;
    for (const job of toExpire) {
      evictJob(job, this.jobs);
    }

    // Step 2: Max finished history count
    const finishedJobs = this.jobs.filter((j) => FINISHED_STATUSES.has(j.status));
    if (finishedJobs.length > this.settings.maxHistoryJobs) {
      const sortedOldest = [...finishedJobs].sort((a, b) => getTimestamp(a) - getTimestamp(b));
      const excessCount = finishedJobs.length - this.settings.maxHistoryJobs;
      const excessIds = new Set(sortedOldest.slice(0, excessCount).map((j) => j.id));
      const evicted = this.jobs.filter((j) => excessIds.has(j.id));
      this.jobs = this.jobs.filter((j) => !excessIds.has(j.id));
      for (const job of evicted) {
        evictJob(job, this.jobs);
      }
    }

    // Step 3: Disk quota LRU (deduplicated by filepath)
    const fileSizeByPath = new Map<string, number>();
    const quotaCandidates: Array<{
      job: DownloadJob;
      resolved: string;
      size: number;
      priority: number;
      ts: number;
    }> = [];

    for (const job of this.jobs) {
      if (!FINISHED_STATUSES.has(job.status) || !job.filepath) continue;
      if (!isPathInsideDir(job.filepath, this.settings.outputDir)) continue;
      const resolved = path.resolve(job.filepath);
      let size = fileSizeByPath.get(resolved);
      if (size === undefined) {
        try {
          const stat = fs.statSync(resolved);
          if (!stat.isFile()) continue;
          size = stat.size;
          fileSizeByPath.set(resolved, size);
        } catch {
          continue;
        }
      }
      quotaCandidates.push({
        job,
        resolved,
        size,
        priority: job.downloadedAt ? 0 : 1,
        ts: job.downloadedAt ? Date.parse(job.downloadedAt) || getTimestamp(job) : getTimestamp(job),
      });
    }

    let totalBytes = 0;
    for (const sz of fileSizeByPath.values()) totalBytes += sz;

    if (totalBytes > maxStorageBytes) {
      quotaCandidates.sort((a, b) => a.priority - b.priority || a.ts - b.ts);
      for (const candidate of quotaCandidates) {
        if (totalBytes <= maxStorageBytes) break;
        const stillExists = this.jobs.some((j) => j.id === candidate.job.id);
        if (!stillExists) continue;
        this.jobs = this.jobs.filter((j) => j.id !== candidate.job.id);
        const before = fileSizeByPath.has(candidate.resolved);
        evictJob(candidate.job, this.jobs);
        if (before && !fs.existsSync(candidate.resolved)) {
          totalBytes -= candidate.size;
          fileSizeByPath.delete(candidate.resolved);
        }
      }
    }

    // Step 4: Sweep orphan files and stale .part / .ytdl / .temp files
    const referencedFiles = new Set<string>();
    const activeHasJobs = this.jobs.some((j) => !FINISHED_STATUSES.has(j.status));
    for (const job of this.jobs) {
      if (job.filepath && isPathInsideDir(job.filepath, this.settings.outputDir)) {
        referencedFiles.add(path.resolve(job.filepath));
      }
    }

    if (fs.existsSync(this.settings.outputDir)) {
      try {
        for (const entry of fs.readdirSync(this.settings.outputDir)) {
          const fullPath = path.resolve(this.settings.outputDir, entry);
          if (referencedFiles.has(fullPath)) continue;

          let stat: fs.Stats;
          try {
            stat = fs.statSync(fullPath);
          } catch {
            continue;
          }
          if (!stat.isFile()) continue;

          const ext = path.extname(entry).toLowerCase();
          const ageMs = now - stat.mtimeMs;
          const isPartial = PARTIAL_FILE_EXTS.has(ext) || entry.endsWith('.part-Frag');

          if (isPartial && !activeHasJobs && ageMs >= partialMaxAgeMs) {
            const res = this._safeUnlink(fullPath);
            if (res.deleted) {
              deletedFiles += 1;
              freedBytes += res.bytes;
            }
          } else if (ageMs >= fileTtlMs) {
            const res = this._safeUnlink(fullPath);
            if (res.deleted) {
              deletedFiles += 1;
              freedBytes += res.bytes;
            }
          }
        }
      } catch {
        // Ignore directory scan errors
      }
    }

    if (removedMeta.length > 0) {
      this._scheduleSave();
      for (const info of removedMeta) {
        this.emit('job:removed', info);
      }
    }

    if (removedJobs > 0 || deletedFiles > 0) {
      this.log.info('Storage cleanup completed', {
        removedJobs,
        deletedFiles,
        freedMb: Number((freedBytes / (1024 * 1024)).toFixed(2)),
        durationMs: Date.now() - startedAt,
      });
    } else {
      this.log.debug('Storage cleanup: nothing to remove', { durationMs: Date.now() - startedAt });
    }

    return { removedJobs, deletedFiles, freedBytes };
  }

  appendLog(job: DownloadJob, line: string): void {
    if (typeof line !== 'string') return;
    const trimmed = line.trim();
    if (!trimmed) return;
    if (!Array.isArray(job.logs)) job.logs = [];
    job.logs.push(trimmed);
    if (job.logs.length > MAX_JOB_LOGS) {
      job.logs.splice(0, job.logs.length - MAX_JOB_LOGS);
    }
  }

  enqueue(input: DownloadJobInput, { autoStart = true }: { autoStart?: boolean } = {}): PublicJob {
    if (!input || !isValidHttpUrl(input.url)) {
      throw new Error('Đường dẫn không hợp lệ. Vui lòng dán link bắt đầu bằng http:// hoặc https://');
    }

    const clipStart = typeof input.clip?.start === 'string' ? input.clip.start.trim() : '';
    const clipEnd = typeof input.clip?.end === 'string' ? input.clip.end.trim() : '';
    if (clipStart || clipEnd) {
      normalizeTimeRange(clipStart, clipEnd);
    }

    const mode: 'video' | 'audio' | 'subtitle' =
      input.mode === 'audio' || input.mode === 'subtitle' ? input.mode : 'video';
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    const now = new Date().toISOString();

    const normalizedAudioFmt = ['mp3', 'm4a'].includes(
      String(input.audioFormat || input.container || '').toLowerCase()
    )
      ? String(input.audioFormat || input.container).toLowerCase()
      : 'mp3';

    const jobSpec = {
      url: input.url.trim(),
      mode,
      quality: mode === 'video' ? (input.quality ? String(input.quality).trim() : '1080') : 'best',
      container: mode === 'audio' ? normalizedAudioFmt : mode === 'subtitle' ? 'srt' : 'mp4',
      audioFormat: normalizedAudioFmt,
      audioQuality:
        typeof input.audioQuality === 'string' && input.audioQuality.trim() ? input.audioQuality.trim() : '0',
      subtitles: {
        enabled: mode === 'subtitle' || (Boolean(input.subtitles?.enabled) && mode === 'video'),
        includeAuto: mode === 'video' ? Boolean(input.subtitles?.includeAuto) : false,
        embed: mode === 'video' ? Boolean(input.subtitles?.enabled) : false,
        isAuto: mode === 'subtitle' ? Boolean(input.subtitles?.isAuto) : false,
        langs:
          typeof input.subtitles?.langs === 'string' && input.subtitles.langs.trim()
            ? input.subtitles.langs.trim()
            : 'vi,en',
      },
      clip: {
        start: mode === 'subtitle' ? '' : clipStart,
        end: mode === 'subtitle' ? '' : clipEnd,
      },
    };

    const cacheKey = buildCacheKey(jobSpec);
    const cached = this.findCachedFile(cacheKey);

    const job: DownloadJob = {
      id: crypto.randomUUID(),
      sessionId,
      cacheKey,
      ...jobSpec,
      title:
        typeof input.title === 'string' && input.title.trim()
          ? input.title.trim()
          : cached?.title || input.url.trim(),
      thumbnail:
        typeof input.thumbnail === 'string' && input.thumbnail ? input.thumbnail : cached?.thumbnail || '',
      uploader: typeof input.uploader === 'string' ? input.uploader : '',
      formatId: '',
      playlistMode: 'single',
      playlistItems: '',
      outputDir: this.settings.outputDir,
      filenameTemplate: this.settings.filenameTemplate,
      status: cached ? 'completed' : 'queued',
      progress: cached ? 100 : 0,
      speed: '',
      eta: '',
      totalSize: cached?.totalSize || '',
      stage: cached ? 'Hoàn thành' : 'Đang chuẩn bị...',
      filepath: cached?.filepath || null,
      error: null,
      fromCache: Boolean(cached),
      logs: [],
      createdAt: now,
      updatedAt: now,
      completedAt: cached ? now : null,
      downloadedAt: null,
    };

    this.jobs.unshift(job);
    this._scheduleSave();
    const serialized = this._serializeJob(job);
    this.emit('job:added', serialized);

    this.log.info('Job enqueued', {
      jobId: job.id,
      sessionId: job.sessionId || undefined,
      mode: job.mode,
      quality: job.quality,
      container: job.container,
      url: sanitizeUrl(job.url),
      fromCache: job.fromCache,
      activeCount: this.processes.size,
      totalJobs: this.jobs.length,
    });

    if (!cached && autoStart) {
      this._processNext();
    }
    return serialized;
  }

  enqueueBatch(items: DownloadJobInput[], { autoStart = true }: { autoStart?: boolean } = {}): PublicJob[] {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('Vui lòng nhập ít nhất 1 đường dẫn.');
    }
    const added: PublicJob[] = [];
    for (const item of items) {
      added.push(this.enqueue(item, { autoStart: false }));
    }
    this.log.info('Batch enqueued', { count: added.length });
    if (autoStart) {
      this._processNext();
    }
    return added;
  }

  private _updateJob(job: DownloadJob, patch: Partial<DownloadJob>, { throttle = false } = {}): void {
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    this._scheduleSave();

    const now = Date.now();
    if (throttle) {
      const last = this.lastEmitAt.get(job.id) || 0;
      if (now - last < PROGRESS_THROTTLE_MS) {
        return;
      }
    }
    this.lastEmitAt.set(job.id, now);
    this.emit('job:updated', this._serializeJob(job));
  }

  private _processNext(): void {
    while (this.processes.size < this.settings.maxConcurrent) {
      const next = [...this.jobs].reverse().find((j) => j.status === 'queued');
      if (!next) break;
      this._startJob(next);
    }
  }

  private _clearRetryTimer(id: string): void {
    const timer = this.pendingRetryTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.pendingRetryTimers.delete(id);
    }
  }

  private async _tryDirectSubtitleDownload(
    job: DownloadJob
  ): Promise<{ ok: true; filepath: string; bytes: number } | { ok: false; status: number }> {
    const jlog = this.log.child({ jobId: job.id });
    if (this.settings.proxyUrl) {
      this.appendLog(job, '[direct-sub] Proxy is configured, delegating subtitle download to yt-dlp');
      jlog.debug('Skipping direct subtitle download because proxy is configured');
      return { ok: false, status: 0 };
    }

    const lang =
      String(job.subtitles?.langs || 'vi')
        .split(',')
        .map((l) => l.trim())
        .filter(Boolean)[0] || 'vi';
    const isAuto = Boolean(job.subtitles?.isAuto);
    const cached = getCachedSubtitleUrls(job.url, lang, isAuto);
    if (!cached || (!cached.vttUrl && !cached.json3Url)) {
      jlog.debug('No cached subtitle URLs for direct download', { lang, isAuto });
      return { ok: false, status: 0 };
    }

    const candidates: Array<{ type: 'vtt' | 'json3'; url: string }> = [];
    if (cached.vttUrl) candidates.push({ type: 'vtt', url: cached.vttUrl });
    if (cached.json3Url) candidates.push({ type: 'json3', url: cached.json3Url });

    jlog.debug('Attempting direct subtitle download', { lang, isAuto, candidates: candidates.length });

    const headers: Record<string, string> = {
      'User-Agent': BROWSER_USER_AGENT,
      Referer: 'https://www.youtube.com/',
      Origin: 'https://www.youtube.com',
      'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
    };
    const cookieHeader = readYouTubeCookieHeader(this.getActiveCookiesPath());
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }

    let lastStatus = 0;
    for (const candidate of candidates) {
      try {
        const res = await fetch(candidate.url, {
          headers,
          signal: AbortSignal.timeout(15000),
        });
        lastStatus = res.status;
        if (res.status === 429) {
          this.appendLog(job, `[direct-sub] ${candidate.type} returned 429, stopping direct retries`);
          jlog.warn('Direct subtitle fetch rate-limited (429)', { type: candidate.type, status: res.status });
          return { ok: false, status: 429 };
        }
        if (!res.ok) {
          jlog.warn('Direct subtitle fetch returned non-OK status', {
            type: candidate.type,
            status: res.status,
          });
          continue;
        }

        let srt = '';
        if (candidate.type === 'vtt') {
          srt = vttToSrt(await res.text());
        } else {
          srt = json3ToSrt((await res.json()) as Json3Subtitle);
        }
        if (!srt.trim()) continue;

        fs.mkdirSync(this.settings.outputDir, { recursive: true });
        const safeBase = sanitizeFilenameBase(cached.title || job.title);
        const suffix = cached.id ? ` [${cached.id}]` : '';
        const safeLang = lang.replace(/[^a-zA-Z0-9_-]/g, '');
        const filepath = path.join(this.settings.outputDir, `${safeBase}${suffix}.${safeLang}.srt`);
        fs.writeFileSync(filepath, srt, 'utf8');
        const bytes = Buffer.byteLength(srt, 'utf8');
        this.appendLog(job, `[direct-sub] Downloaded ${candidate.type} subtitle directly -> ${filepath}`);
        jlog.info('Direct subtitle download succeeded', { type: candidate.type, bytes, filepath });
        return { ok: true, filepath, bytes };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendLog(job, `[direct-sub] ${candidate.type} fetch failed: ${msg}`);
        jlog.warn('Direct subtitle fetch error', { type: candidate.type, err: serializeError(err) });
      }
    }

    return { ok: false, status: lastStatus };
  }

  private _startJob(job: DownloadJob, { fallbackStage = 0, skipDirectSubtitle = false } = {}): void {
    const jlog = this.log.child({ jobId: job.id });
    const startedAt = Date.now();

    if (job.mode === 'subtitle' && fallbackStage === 0 && !skipDirectSubtitle) {
      this._updateJob(job, {
        status: 'downloading',
        progress: 20,
        speed: '',
        eta: '',
        stage: 'Đang tải phụ đề...',
        error: null,
        completedAt: null,
        downloadedAt: null,
        fromCache: false,
      });

      void this._tryDirectSubtitleDownload(job).then((res) => {
        if (job.status === 'cancelled') return;
        if (res.ok) {
          job.filepath = res.filepath;
          job.totalSize = `${(res.bytes / 1024).toFixed(1)} KiB`;
          this._updateJob(job, {
            status: 'completed',
            progress: 100,
            speed: '',
            eta: '',
            stage: 'Hoàn thành',
            error: null,
            completedAt: new Date().toISOString(),
          });
          setImmediate(() => this.runCleanup());
          this._processNext();
          return;
        }

        if (res.status === 429) {
          this.appendLog(
            job,
            `[retry] Direct subtitle returned 429, waiting ${RATE_LIMIT_429_DELAY_MS}ms before yt-dlp fallback`
          );
          jlog.warn('Direct subtitle returned 429, scheduling yt-dlp fallback', {
            delayMs: RATE_LIMIT_429_DELAY_MS,
          });
          this._updateJob(job, { stage: 'Đang thử lại...' });
          const timer = setTimeout(() => {
            this.pendingRetryTimers.delete(job.id);
            if (job.status === 'cancelled') return;
            this._startJob(job, { fallbackStage: 0, skipDirectSubtitle: true });
          }, RATE_LIMIT_429_DELAY_MS);
          if (typeof timer.unref === 'function') timer.unref();
          this.pendingRetryTimers.set(job.id, timer);
          return;
        }

        this._startJob(job, { fallbackStage: 0, skipDirectSubtitle: true });
      });
      return;
    }

    const { ytDlpPath, ffmpegPath } = getBinaryPaths();
    if (!ytDlpPath) {
      jlog.error('Cannot start job: yt-dlp binary not found');
      this._updateJob(job, {
        status: 'error',
        error: 'Hệ thống đang thiếu công cụ xử lý video. Vui lòng thử lại sau.',
        stage: 'Tạm gián đoạn',
        completedAt: new Date().toISOString(),
      });
      return;
    }

    try {
      fs.mkdirSync(this.settings.outputDir, { recursive: true });
    } catch (err) {
      jlog.error('Cannot create output directory for job', {
        outputDir: this.settings.outputDir,
        err: serializeError(err),
      });
      this._updateJob(job, {
        status: 'error',
        error: 'Không thể lưu file trên máy chủ lúc này. Vui lòng thử lại sau.',
        stage: 'Tải thất bại',
        completedAt: new Date().toISOString(),
      });
      return;
    }

    let args: string[];
    try {
      args = buildDownloadArgs(
        {
          ...job,
          outputDir: this.settings.outputDir,
          filenameTemplate: this.settings.filenameTemplate,
        },
        {
          ffmpegPath,
          cookiesPath: this.getActiveCookiesPath(),
          proxyUrl: this.settings.proxyUrl,
          concurrentFragments: this.settings.concurrentFragments,
          fallbackStage: job.mode === 'subtitle' ? 0 : fallbackStage,
          fallbackSubtitle: fallbackStage >= 1 && job.mode === 'subtitle',
        }
      );
    } catch (err) {
      jlog.error('Failed to build yt-dlp arguments', { err: serializeError(err) });
      this._updateJob(job, {
        status: 'error',
        error: formatFriendlyError(err instanceof Error ? err.message : String(err)),
        stage: 'Tải thất bại',
        completedAt: new Date().toISOString(),
      });
      return;
    }

    if (fallbackStage === 0 && !skipDirectSubtitle) {
      job.logs = [];
    } else if (fallbackStage >= 1) {
      const clientLabel = YOUTUBE_FALLBACK_CLIENTS[fallbackStage - 1] || YOUTUBE_FALLBACK_CLIENTS[0];
      this.appendLog(
        job,
        job.mode === 'subtitle'
          ? '[retry] Retrying subtitle with --sleep-subtitles 4 + --rm-cache-dir + IPv4 + fallback client'
          : `[retry] Stage ${fallbackStage}: retrying with client (${clientLabel}) + --rm-cache-dir + IPv4`
      );
    }
    this.lastEmitAt.delete(job.id);
    this._updateJob(job, {
      status: 'downloading',
      progress: fallbackStage >= 1 ? job.progress : 0,
      speed: '',
      eta: '',
      stage:
        fallbackStage >= 1
          ? 'Đang thử nguồn dự phòng...'
          : job.mode === 'subtitle'
            ? 'Đang tải phụ đề...'
            : 'Đang kết nối...',
      error: null,
      completedAt: null,
      downloadedAt: null,
      fromCache: false,
    });

    jlog.info('Starting download job', {
      mode: job.mode,
      quality: job.quality,
      fallbackStage,
      skipDirectSubtitle,
      url: sanitizeUrl(job.url),
    });
    jlog.debug('Spawning yt-dlp process', { bin: ytDlpPath, args: sanitizeArgs(args) });

    const isUnix = process.platform !== 'win32';
    const child = spawn(ytDlpPath, args, {
      detached: isUnix,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    jlog.debug('yt-dlp process spawned', { pid: child.pid });

    this.processes.set(job.id, child);
    const stderrLines: string[] = [];

    const handleLine = (line: string, isStderr = false): void => {
      const trimmed = line.trim();
      if (!trimmed) return;

      if (!trimmed.startsWith('PROGRESS|')) {
        this.appendLog(job, isStderr ? `[stderr] ${trimmed}` : trimmed);
      }

      if (isStderr) {
        if (trimmed.includes('ERROR:') || trimmed.includes('WARNING:')) {
          jlog.warn('yt-dlp stderr', { line: trimmed });
        } else {
          jlog.debug('yt-dlp stderr', { line: trimmed });
        }
      }

      const parsed = parseProgressLine(trimmed);
      if (!parsed) return;

      if (parsed.type === 'progress') {
        const patch: Partial<DownloadJob> = {
          status: 'downloading',
          stage: 'Đang tải...',
        };
        if (parsed.percent !== null) patch.progress = parsed.percent;
        if (parsed.speed) patch.speed = parsed.speed;
        if (parsed.eta) patch.eta = parsed.eta;
        if (parsed.totalSize) patch.totalSize = parsed.totalSize;
        this._updateJob(job, patch, { throttle: true });
      } else if (parsed.type === 'filepath') {
        job.filepath = parsed.filepath;
        jlog.debug('Resolved output path', { type: parsed.type, filepath: parsed.filepath });
        this._scheduleSave();
      } else if (parsed.type === 'subtitle_path') {
        job.filepath = path.resolve(this.settings.outputDir, path.basename(parsed.filepath));
        if (fs.existsSync(parsed.filepath)) {
          job.filepath = path.resolve(parsed.filepath);
        }
        jlog.debug('Resolved output path', { type: parsed.type, filepath: job.filepath });
        this._scheduleSave();
      } else if (parsed.type === 'stage') {
        jlog.info('Job stage changed', { stage: parsed.stage });
        this._updateJob(job, { status: 'processing', stage: 'Đang hoàn tất file...' });
      }
    };

    const rlOut = readline.createInterface({ input: child.stdout });
    rlOut.on('line', (line) => handleLine(line, false));

    const rlErr = readline.createInterface({ input: child.stderr });
    rlErr.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      stderrLines.push(trimmed);
      if (stderrLines.length > 30) stderrLines.shift();
      handleLine(trimmed, true);
    });

    child.on('error', (err) => {
      this.processes.delete(job.id);
      this.lastEmitAt.delete(job.id);
      jlog.error('yt-dlp process spawn error', {
        err: serializeError(err),
        durationMs: Date.now() - startedAt,
      });
      if (job.status !== 'cancelled') {
        this.appendLog(job, `[error] ${err.message}`);
        this._updateJob(job, {
          status: 'error',
          error: formatFriendlyError(err.message),
          stage: 'Tải thất bại',
          completedAt: new Date().toISOString(),
        });
      }
      this._processNext();
    });

    child.on('close', (code, signal) => {
      this.processes.delete(job.id);
      this.lastEmitAt.delete(job.id);
      const durationMs = Date.now() - startedAt;
      if (job.status === 'cancelled') {
        jlog.info('Job exited after cancellation', { code, signal, durationMs });
        this._processNext();
        return;
      }

      if (code === 0) {
        if (job.mode === 'subtitle' && job.filepath) {
          const ext = path.extname(job.filepath).toLowerCase();
          if (ext !== '.srt') {
            const srtPath = job.filepath.slice(0, -ext.length) + '.srt';
            if (fs.existsSync(srtPath)) {
              job.filepath = srtPath;
            }
          }
        }
        jlog.info('Job completed', {
          durationMs,
          filepath: job.filepath,
          totalSize: job.totalSize,
          fallbackStage,
        });
        this._updateJob(job, {
          status: 'completed',
          progress: 100,
          speed: '',
          eta: '',
          stage: 'Sẵn sàng lưu về máy',
          error: null,
          completedAt: new Date().toISOString(),
        });
      } else {
        const rawError =
          stderrLines.filter((l) => l.includes('ERROR:')).pop() ||
          stderrLines.at(-1) ||
          `Process exited with ${code ?? signal}`;

        const maxStage = job.mode === 'subtitle' ? 1 : YOUTUBE_FALLBACK_CLIENTS.length;
        if (fallbackStage < maxStage && isYouTubeUrl(job.url) && isRetryableRateLimitError(rawError)) {
          const is429 =
            rawError.toLowerCase().includes('429') || rawError.toLowerCase().includes('too many requests');
          const delayMs = is429 ? RATE_LIMIT_429_DELAY_MS : RATE_LIMIT_403_DELAY_MS;
          const nextStage = fallbackStage + 1;

          jlog.warn('Retryable rate-limit error, scheduling fallback', {
            fallbackStage,
            nextStage,
            delayMs,
            rawError,
            durationMs,
          });
          this._updateJob(job, { stage: 'Đang thử nguồn dự phòng...' });
          const timer = setTimeout(() => {
            this.pendingRetryTimers.delete(job.id);
            if (job.status === 'cancelled') return;
            this._startJob(job, { fallbackStage: nextStage, skipDirectSubtitle: true });
          }, delayMs);
          if (typeof timer.unref === 'function') timer.unref();
          this.pendingRetryTimers.set(job.id, timer);
          return;
        }

        const friendlyError = formatFriendlyError(rawError);
        jlog.error('Job failed', {
          code,
          signal,
          fallbackStage,
          durationMs,
          rawError,
          friendlyError,
          stderrTail: stderrLines.slice(-10),
        });
        this._updateJob(job, {
          status: 'error',
          speed: '',
          eta: '',
          stage: 'Tải thất bại',
          error: friendlyError,
          completedAt: new Date().toISOString(),
        });
      }

      setImmediate(() => this.runCleanup());
      this._processNext();
    });
  }

  private _killProcess(child: ChildProcess): void {
    if (!child || child.killed) return;
    const isUnix = process.platform !== 'win32';
    try {
      if (isUnix && child.pid) {
        process.kill(-child.pid, 'SIGTERM');
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      // Ignore if process already exited
    }

    const timer = setTimeout(() => {
      try {
        if (isUnix && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // Already exited
      }
    }, 2500);
    if (typeof timer.unref === 'function') timer.unref();
  }

  cancel(id: string): PublicJob | null {
    const job = this.getJob(id);
    if (!job) return null;

    if (FINISHED_STATUSES.has(job.status)) {
      return this._serializeJob(job);
    }

    this._clearRetryTimer(id);
    const previousStatus = job.status;
    const child = this.processes.get(id);
    this._updateJob(job, {
      status: 'cancelled',
      speed: '',
      eta: '',
      stage: 'Đã hủy',
      completedAt: new Date().toISOString(),
    });

    if (child) {
      this._killProcess(child);
    }
    this.log.info('Job cancelled', {
      jobId: id,
      previousStatus,
      killedProcess: Boolean(child),
    });
    this._processNext();
    return this._serializeJob(job);
  }

  retry(id: string): PublicJob | null {
    const job = this.getJob(id);
    if (!job) return null;
    if (job.status === 'downloading' || job.status === 'processing' || job.status === 'queued') {
      return this._serializeJob(job);
    }

    const previousStatus = job.status;
    job.logs = [];
    this._updateJob(job, {
      status: 'queued',
      progress: 0,
      speed: '',
      eta: '',
      error: null,
      stage: 'Đang chuẩn bị tải lại...',
      completedAt: null,
      downloadedAt: null,
      fromCache: false,
    });
    this.log.info('Job retried', { jobId: id, previousStatus, killedProcess: false });
    this._processNext();
    return this._serializeJob(job);
  }

  remove(id: string): boolean {
    const index = this.jobs.findIndex((j) => j.id === id);
    if (index === -1) return false;

    const job = this.jobs[index];
    const previousStatus = job.status;
    this._clearRetryTimer(id);
    const child = this.processes.get(id);
    if (child) {
      this._killProcess(child);
      this.processes.delete(id);
    }

    this.jobs.splice(index, 1);
    this.deleteJobFiles(job, { remainingJobs: this.jobs });
    this.lastEmitAt.delete(id);
    this._scheduleSave();
    this.log.info('Job removed', {
      jobId: id,
      previousStatus,
      killedProcess: Boolean(child),
    });
    this.emit('job:removed', { id, sessionId: job.sessionId || '' });
    this._processNext();
    return true;
  }
}
