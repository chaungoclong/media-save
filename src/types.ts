export type DownloadMode = 'video' | 'audio' | 'video_only' | 'subtitle';

export type JobStatus = 'queued' | 'downloading' | 'processing' | 'completed' | 'error' | 'cancelled';

export interface SubtitleSpec {
  enabled: boolean;
  includeAuto?: boolean;
  embed?: boolean;
  isAuto?: boolean;
  langs: string;
}

export interface ClipSpec {
  start: string;
  end: string;
}

export interface DownloadJobInput {
  sessionId?: string;
  url: string;
  title?: string;
  thumbnail?: string;
  uploader?: string;
  mode?: DownloadMode | string;
  quality?: string | number;
  formatId?: string;
  container?: string;
  audioFormat?: string;
  audioQuality?: string;
  subtitles?: Partial<SubtitleSpec>;
  clip?: Partial<ClipSpec>;
  playlistMode?: 'single' | 'playlist';
  playlistItems?: string;
  outputDir?: string;
  filenameTemplate?: string;
}

export interface DownloadJob {
  id: string;
  sessionId: string;
  cacheKey: string;
  url: string;
  title: string;
  thumbnail: string;
  uploader: string;
  mode: 'video' | 'audio' | 'subtitle';
  quality: string;
  formatId: string;
  container: string;
  audioFormat: string;
  audioQuality: string;
  subtitles: SubtitleSpec;
  clip: ClipSpec;
  playlistMode: 'single' | 'playlist';
  playlistItems: string;
  outputDir: string;
  filenameTemplate: string;
  status: JobStatus;
  progress: number;
  speed: string;
  eta: string;
  totalSize: string;
  stage: string;
  filepath: string | null;
  error: string | null;
  fromCache: boolean;
  logs: string[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  downloadedAt: string | null;
}

export interface PublicJob {
  id: string;
  sessionId: string;
  url: string;
  title: string;
  thumbnail: string;
  uploader: string;
  mode: 'video' | 'audio' | 'subtitle';
  quality: string;
  container: string;
  audioFormat: string;
  audioQuality: string;
  subtitles: SubtitleSpec;
  clip: ClipSpec;
  status: JobStatus;
  progress: number;
  speed: string;
  eta: string;
  totalSize: string;
  stage: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  downloadedAt: string | null;
  fileExists: boolean;
}

export interface MediaFormat {
  formatId: string;
  ext: string;
  resolution: string;
  height: number | null;
  fps: number | null;
  vcodec: string;
  acodec: string;
  hasVideo: boolean;
  hasAudio: boolean;
  filesize: number | null;
  tbr: number | null;
  note: string;
}

export interface QuickOption {
  id: string;
  mode: 'video' | 'audio';
  quality: string;
  container?: string;
  audioFormat?: string;
  audioQuality?: string;
  title: string;
  subtitle: string;
  label: string;
  estimatedSize: number | null;
  fps: number | null;
}

export interface SubtitleOption {
  lang: string;
  name: string;
  isAuto: boolean;
  format: string;
}

export interface InspectSingleResult {
  isPlaylist: false;
  id: string;
  title: string;
  uploader: string;
  duration: number | null;
  thumbnail: string;
  extractor: string;
  webpageUrl: string;
  resolutions: number[];
  formats: MediaFormat[];
  quickOptions: QuickOption[];
  subtitles: string[];
  autoSubtitles: string[];
  subtitleOptions: SubtitleOption[];
  cached?: boolean;
}

export interface PlaylistEntry {
  index: number;
  id: string;
  title: string;
  url: string;
  duration: number | null;
  thumbnail: string;
}

export interface InspectPlaylistResult {
  isPlaylist: true;
  id: string;
  title: string;
  uploader: string;
  extractor: string;
  webpageUrl: string;
  count: number;
  entries: PlaylistEntry[];
  cached?: boolean;
}

export type InspectResult = InspectSingleResult | InspectPlaylistResult;

export interface BinaryInfo {
  available: boolean;
  path: string | null;
  version: string | null;
}

export interface BinaryStatus {
  ytDlp: BinaryInfo;
  ffmpeg: BinaryInfo;
}

export interface CleanupStats {
  removedJobs: number;
  deletedFiles: number;
  freedBytes: number;
}

export interface CachedSubtitleEntry {
  vttUrl: string | null;
  json3Url: string | null;
  title: string;
  id: string;
}

export interface QueueSettings {
  outputDir: string;
  filenameTemplate: string;
  maxConcurrent: number;
  concurrentFragments: number;
  proxyUrl: string;
  fileTtlMinutes: number;
  postDownloadTtlMinutes: number;
  maxStorageMb: number;
  cleanupIntervalSeconds: number;
  maxHistoryJobs: number;
}

export interface BuildDownloadArgsOptions {
  ffmpegPath?: string | null;
  cookiesPath?: string | null;
  proxyUrl?: string;
  concurrentFragments?: number;
  jsRuntime?: string;
  fallbackYouTubeClient?: boolean;
  fallbackStage?: number;
  fallbackSubtitle?: boolean;
}
