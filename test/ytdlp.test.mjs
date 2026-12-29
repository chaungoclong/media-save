import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_FILENAME_TEMPLATE,
  InspectCache,
  buildCacheKey,
  buildDownloadArgs,
  buildQuickOptions,
  formatFriendlyError,
  getJsRuntimeArg,
  isRetryableRateLimitError,
  isValidHttpUrl,
  isValidProxyUrl,
  isYouTubeUrl,
  json3ToSrt,
  normalizeTimeRange,
  parseProgressLine,
  sanitizeTemplate,
  vttToSrt,
} from '../src/ytdlp.mjs';
import { DownloadQueue } from '../src/queue.mjs';
import { createWorkerApp } from '../worker/index.mjs';

test('sanitizeTemplate strips leading slashes and traversal segments', () => {
  assert.equal(DEFAULT_FILENAME_TEMPLATE, '%(title).120B [%(id)s].%(ext)s');
  assert.equal(sanitizeTemplate(''), DEFAULT_FILENAME_TEMPLATE);
  assert.equal(sanitizeTemplate('   '), DEFAULT_FILENAME_TEMPLATE);
  assert.equal(sanitizeTemplate('/../etc/passwd/%(title)s.%(ext)s'), 'etc/passwd/%(title)s.%(ext)s');
  assert.equal(sanitizeTemplate('C:\\Videos\\..\\my_%(id)s.%(ext)s'), 'Videos/my_%(id)s.%(ext)s');
  assert.equal(sanitizeTemplate('%(uploader)s/%(title)s.%(ext)s'), '%(uploader)s/%(title)s.%(ext)s');
});

test('normalizeTimeRange validates and formats ranges', () => {
  assert.equal(normalizeTimeRange('', ''), null);
  assert.equal(normalizeTimeRange('01:30', ''), '*00:01:30-inf');
  assert.equal(normalizeTimeRange('', '120'), '*00:00:00-00:02:00');
  assert.equal(normalizeTimeRange('00:00:15', '00:01:45'), '*00:00:15-00:01:45');
  assert.throws(() => normalizeTimeRange('02:00', '01:00'));
  assert.throws(() => normalizeTimeRange('bad', '01:00'));
  assert.throws(() => normalizeTimeRange('01:99', '02:00'));
});

test('isValidHttpUrl and isValidProxyUrl validate protocols', () => {
  assert.equal(isValidHttpUrl('https://www.youtube.com/watch?v=abc'), true);
  assert.equal(isValidHttpUrl('http://example.com/video'), true);
  assert.equal(isValidHttpUrl('file:///etc/passwd'), false);
  assert.equal(isValidHttpUrl('not a url'), false);

  assert.equal(isValidProxyUrl(''), true);
  assert.equal(isValidProxyUrl('http://user:pass@127.0.0.1:8080'), true);
  assert.equal(isValidProxyUrl('https://proxy.example.com:8443'), true);
  assert.equal(isValidProxyUrl('socks5://127.0.0.1:1080'), true);
  assert.equal(isValidProxyUrl('socks5h://127.0.0.1:1080'), true);
  assert.equal(isValidProxyUrl('ftp://proxy.example.com'), false);
  assert.equal(isValidProxyUrl('not-a-proxy'), false);
});

test('formatFriendlyError translates technical yt-dlp errors into Vietnamese', () => {
  assert.match(
    formatFriendlyError('ERROR: Private video. Sign in if you have been granted access'),
    /riêng tư/
  );
  assert.match(formatFriendlyError('ERROR: Sign in to confirm you’re not a bot'), /đăng nhập/);
  assert.match(formatFriendlyError('ERROR: Video unavailable'), /không tồn tại|không còn khả dụng/);
  assert.match(formatFriendlyError('ERROR: Unsupported URL: https://foo.bar'), /Chưa hỗ trợ/);
  assert.match(formatFriendlyError('ERROR: HTTP Error 429: Too Many Requests'), /giới hạn truy cập/);
  assert.match(
    formatFriendlyError(
      "ERROR: Unable to download video subtitles for 'vi': HTTP Error 429: Too Many Requests"
    ),
    /tải phụ đề/
  );
  assert.match(formatFriendlyError('Connection timed out'), /Kết nối mạng/);
  assert.match(formatFriendlyError('something random'), /Không thể tải video/);
});

test('InspectCache enforces TTL and max entries', async () => {
  const cache = new InspectCache({ ttlMs: 40, maxEntries: 2 });
  cache.set('a', { v: 1 });
  cache.set('b', { v: 2 });
  assert.deepEqual(cache.get('a'), { v: 1 });
  cache.set('c', { v: 3 });
  assert.equal(cache.get('b'), null);
  assert.deepEqual(cache.get('c'), { v: 3 });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(cache.get('c'), null);
});

test('buildDownloadArgs builds video mode with speed, proxy, cookies, subtitles and clip', () => {
  const args = buildDownloadArgs(
    {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      mode: 'video',
      quality: '1080',
      container: 'mkv',
      outputDir: '/tmp/out',
      filenameTemplate: '../%(title)s.%(ext)s',
      subtitles: { enabled: true, includeAuto: true, embed: true, langs: 'vi, en' },
      clip: { start: '00:10', end: '01:00' },
      playlistMode: 'single',
    },
    {
      ffmpegPath: '/usr/bin/ffmpeg',
      proxyUrl: 'socks5://127.0.0.1:1080',
      cookiesPath: '/app/data/cookies.txt',
      concurrentFragments: 8,
    }
  );

  assert.ok(args.includes('--newline'));
  assert.deepEqual(
    args.slice(args.indexOf('--concurrent-fragments'), args.indexOf('--concurrent-fragments') + 2),
    ['--concurrent-fragments', '8']
  );
  assert.deepEqual(args.slice(args.indexOf('--proxy'), args.indexOf('--proxy') + 2), [
    '--proxy',
    'socks5://127.0.0.1:1080',
  ]);
  assert.deepEqual(args.slice(args.indexOf('--cookies'), args.indexOf('--cookies') + 2), [
    '--cookies',
    '/app/data/cookies.txt',
  ]);
  assert.deepEqual(args.slice(args.indexOf('-f'), args.indexOf('-f') + 2), [
    '-f',
    'bestvideo[height<=1080]+bestaudio/best[height<=1080]/best',
  ]);
  assert.deepEqual(args.slice(args.indexOf('--trim-filenames'), args.indexOf('--trim-filenames') + 2), [
    '--trim-filenames',
    '80',
  ]);
  assert.deepEqual(args.slice(args.indexOf('-o'), args.indexOf('-o') + 2), ['-o', '%(title)s.%(ext)s']);
  assert.ok(args.includes('--embed-subs'));
  assert.deepEqual(args.slice(args.indexOf('--download-sections'), args.indexOf('--download-sections') + 2), [
    '--download-sections',
    '*00:00:10-00:01:00',
  ]);
  assert.ok(args.includes('--no-playlist'));
});

test('buildDownloadArgs enables Node JS runtime, pacing, and 2-stage YouTube fallback clients', () => {
  const normalArgs = buildDownloadArgs({
    url: 'https://www.youtube.com/watch?v=abc123',
    mode: 'video',
    quality: '1080',
  });
  assert.deepEqual(
    normalArgs.slice(normalArgs.indexOf('--js-runtimes'), normalArgs.indexOf('--js-runtimes') + 2),
    ['--js-runtimes', getJsRuntimeArg()]
  );
  assert.deepEqual(
    normalArgs.slice(
      normalArgs.indexOf('--concurrent-fragments'),
      normalArgs.indexOf('--concurrent-fragments') + 2
    ),
    ['--concurrent-fragments', '2']
  );
  assert.deepEqual(normalArgs.slice(normalArgs.indexOf('--retries'), normalArgs.indexOf('--retries') + 2), [
    '--retries',
    '5',
  ]);
  assert.deepEqual(
    normalArgs.slice(normalArgs.indexOf('--fragment-retries'), normalArgs.indexOf('--fragment-retries') + 2),
    ['--fragment-retries', '5']
  );
  assert.deepEqual(
    normalArgs.slice(
      normalArgs.indexOf('--extractor-retries'),
      normalArgs.indexOf('--extractor-retries') + 2
    ),
    ['--extractor-retries', '3']
  );
  assert.deepEqual(
    normalArgs.slice(normalArgs.indexOf('--sleep-requests'), normalArgs.indexOf('--sleep-requests') + 2),
    ['--sleep-requests', '0.5']
  );
  assert.ok(normalArgs.includes('--retry-sleep'));
  assert.ok(!normalArgs.includes('--extractor-args'));
  assert.ok(!normalArgs.includes('--rm-cache-dir'));

  const fb1Args = buildDownloadArgs(
    { url: 'https://youtu.be/abc123', mode: 'video', quality: '1080' },
    { concurrentFragments: 8, fallbackStage: 1 }
  );
  assert.deepEqual(
    fb1Args.slice(fb1Args.indexOf('--concurrent-fragments'), fb1Args.indexOf('--concurrent-fragments') + 2),
    ['--concurrent-fragments', '1']
  );
  assert.deepEqual(
    fb1Args.slice(fb1Args.indexOf('--sleep-requests'), fb1Args.indexOf('--sleep-requests') + 2),
    ['--sleep-requests', '1']
  );
  assert.ok(fb1Args.includes('--force-ipv4'));
  assert.ok(fb1Args.includes('--rm-cache-dir'));
  assert.deepEqual(
    fb1Args.slice(fb1Args.indexOf('--extractor-args'), fb1Args.indexOf('--extractor-args') + 2),
    ['--extractor-args', 'youtube:player_client=web_safari,tv_simply']
  );

  const fb2Args = buildDownloadArgs(
    { url: 'https://youtu.be/abc123', mode: 'audio', audioFormat: 'mp3' },
    { fallbackStage: 2 }
  );
  assert.deepEqual(
    fb2Args.slice(fb2Args.indexOf('--sleep-requests'), fb2Args.indexOf('--sleep-requests') + 2),
    ['--sleep-requests', '1.5']
  );
  assert.ok(fb2Args.includes('--rm-cache-dir'));
  assert.deepEqual(
    fb2Args.slice(fb2Args.indexOf('--extractor-args'), fb2Args.indexOf('--extractor-args') + 2),
    ['--extractor-args', 'youtube:player_client=mweb,web_embedded,ios']
  );

  const subFbArgs = buildDownloadArgs(
    { url: 'https://youtu.be/abc123', mode: 'subtitle', subtitles: { enabled: true, langs: 'vi' } },
    { fallbackYouTubeClient: true, fallbackSubtitle: true }
  );
  assert.ok(!subFbArgs.includes('--extractor-args'));
  assert.deepEqual(
    subFbArgs.slice(subFbArgs.indexOf('--sleep-subtitles'), subFbArgs.indexOf('--sleep-subtitles') + 2),
    ['--sleep-subtitles', '3']
  );
  assert.ok(subFbArgs.includes('--force-ipv4'));
});

test('vttToSrt and json3ToSrt convert captions cleanly into SRT format', () => {
  const vtt = [
    'WEBVTT',
    'Kind: captions',
    '',
    '00:01.250 --> 00:04.500 align:start position:0%',
    '<c>Xin chào</c> &amp; <i>bạn</i>',
    '',
    '01:02:03.000 --> 01:02:05.750',
    'Dòng hai',
  ].join('\n');

  const srtFromVtt = vttToSrt(vtt);
  assert.equal(
    srtFromVtt,
    '1\n00:00:01,250 --> 00:00:04,500\nXin chào & bạn\n\n2\n01:02:03,000 --> 01:02:05,750\nDòng hai\n'
  );

  const srtFromJson3 = json3ToSrt({
    events: [
      { tStartMs: 1500, dDurationMs: 2500, segs: [{ utf8: 'Hello ' }, { utf8: 'world' }] },
      { tStartMs: 5000, segs: [{ utf8: '   ' }] },
    ],
  });
  assert.equal(srtFromJson3, '1\n00:00:01,500 --> 00:00:04,000\nHello world\n');
});

test('isYouTubeUrl and isRetryableRateLimitError detect retryable YouTube 403/429 failures', () => {
  assert.equal(isYouTubeUrl('https://www.youtube.com/watch?v=abc'), true);
  assert.equal(isYouTubeUrl('https://youtu.be/abc'), true);
  assert.equal(isYouTubeUrl('https://music.youtube.com/watch?v=abc'), true);
  assert.equal(isYouTubeUrl('https://www.facebook.com/watch/?v=123'), false);

  assert.equal(
    isRetryableRateLimitError('ERROR: unable to download video data: HTTP Error 403: Forbidden'),
    true
  );
  assert.equal(isRetryableRateLimitError('ERROR: HTTP Error 429: Too Many Requests'), true);
  assert.equal(isRetryableRateLimitError('ERROR: Private video'), false);
});

test('buildDownloadArgs builds audio mode with thumbnail embedding for mp3 but not wav', () => {
  const mp3Args = buildDownloadArgs({
    url: 'https://www.youtube.com/watch?v=abc123',
    mode: 'audio',
    audioFormat: 'mp3',
    audioQuality: '320K',
    subtitles: { enabled: true, embed: true, langs: 'vi' },
  });
  assert.ok(mp3Args.includes('-x'));
  assert.ok(mp3Args.includes('--embed-thumbnail'));
  assert.ok(!mp3Args.includes('--embed-subs'));

  const wavArgs = buildDownloadArgs({
    url: 'https://www.youtube.com/watch?v=abc123',
    mode: 'audio',
    audioFormat: 'wav',
  });
  assert.ok(!wavArgs.includes('--embed-thumbnail'));
});

test('parseProgressLine handles progress, fallback estimate, filepath, and stages', () => {
  const p1 = parseProgressLine('PROGRESS| 42.5%| 3.20MiB/s| 00:12| 50.00MiB| NA');
  assert.deepEqual(p1, {
    type: 'progress',
    percent: 42.5,
    speed: '3.20MiB/s',
    eta: '00:12',
    totalSize: '50.00MiB',
  });

  const p2 = parseProgressLine('PROGRESS| N/A| NA| NA| NA| ~120.5MiB');
  assert.deepEqual(p2, {
    type: 'progress',
    percent: null,
    speed: '',
    eta: '',
    totalSize: '~120.5MiB',
  });

  const fp = parseProgressLine('FILEPATH:/tmp/downloads/video.mp4');
  assert.deepEqual(fp, { type: 'filepath', filepath: '/tmp/downloads/video.mp4' });

  const st = parseProgressLine('[Merger] Merging formats into "video.mp4"');
  assert.equal(st?.type, 'stage');
});

test('DownloadQueue enforces server config, ignores user outputDir override, detects cookies file, and keeps log buffer', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-queue-test-'));
  const serverOut = path.join(tmpDir, 'server-downloads');
  const cookiesPath = path.join(tmpDir, 'cookies.txt');
  fs.writeFileSync(cookiesPath, '# Netscape HTTP Cookie File\n', 'utf8');

  const queue = new DownloadQueue({
    stateFile: path.join(tmpDir, 'state.json'),
    defaultOutputDir: serverOut,
    maxConcurrent: 9,
    concurrentFragments: 32,
    proxyUrl: 'http://127.0.0.1:8080',
    cookiesFile: cookiesPath,
  });

  const serverSettings = queue.getServerSettings();
  assert.equal(serverSettings.maxConcurrent, 5);
  assert.equal(serverSettings.concurrentFragments, 16);
  assert.equal(serverSettings.proxyUrl, 'http://127.0.0.1:8080');
  assert.equal(serverSettings.cookiesEnabled, true);

  // End-user cannot override outputDir or filenameTemplate
  const job = queue.enqueue(
    {
      url: 'https://www.youtube.com/watch?v=test123',
      title: 'Test Video',
      mode: 'video',
      quality: '720',
      outputDir: '/etc/evil',
      filenameTemplate: '../../evil.mp4',
    },
    { autoStart: false }
  );

  const stored = queue.getJob(job.id);
  assert.equal(stored.outputDir, path.resolve(serverOut));
  assert.equal(stored.filenameTemplate, DEFAULT_FILENAME_TEMPLATE);
  assert.equal(job.filepath, undefined); // not exposed to end-user

  for (let i = 1; i <= 100; i += 1) {
    queue.appendLog(stored, `log line ${i}`);
  }
  assert.equal(stored.logs.length, 80);
  assert.equal(stored.logs[0], 'log line 21');
  assert.equal(stored.logs.at(-1), 'log line 100');

  assert.equal(queue.remove(job.id), true);
  assert.equal(queue.getState().jobs.length, 0);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('DownloadQueue cleanup deletes expired TTL files, companion subtitles, and respects post-download window', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-cleanup-ttl-'));
  const outDir = path.join(tmpDir, 'downloads');
  const outsideFile = path.join(tmpDir, 'do-not-delete.mp4');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outsideFile, 'keep-me');

  const queue = new DownloadQueue({
    stateFile: path.join(tmpDir, 'state.json'),
    defaultOutputDir: outDir,
    fileTtlMinutes: 60,
    postDownloadTtlMinutes: 10,
    startCleanupTimer: false,
  });

  const baseNow = Date.now();
  // 1. Expired job (> 60m) with companion subtitle
  const j1 = queue.enqueue({ url: 'https://youtu.be/one', title: 'One' }, { autoStart: false });
  const j1File = path.join(outDir, 'one.mp4');
  const j1Sub = path.join(outDir, 'one.vi.srt');
  fs.writeFileSync(j1File, 'x'.repeat(100));
  fs.writeFileSync(j1Sub, 'subtitle');
  Object.assign(queue.getJob(j1.id), {
    status: 'completed',
    filepath: j1File,
    completedAt: new Date(baseNow - 61 * 60 * 1000).toISOString(),
  });

  // 2. Downloaded job older than postDownloadTtlMinutes (11m > 10m)
  const j2 = queue.enqueue({ url: 'https://youtu.be/two', title: 'Two' }, { autoStart: false });
  const j2File = path.join(outDir, 'two.mp4');
  fs.writeFileSync(j2File, 'y'.repeat(100));
  Object.assign(queue.getJob(j2.id), {
    status: 'completed',
    filepath: j2File,
    completedAt: new Date(baseNow - 15 * 60 * 1000).toISOString(),
  });
  queue.markDownloaded(j2.id);
  queue.getJob(j2.id).downloadedAt = new Date(baseNow - 11 * 60 * 1000).toISOString();

  // 3. Fresh job (should be kept)
  const j3 = queue.enqueue({ url: 'https://youtu.be/three', title: 'Three' }, { autoStart: false });
  const j3File = path.join(outDir, 'three.mp4');
  fs.writeFileSync(j3File, 'z'.repeat(100));
  Object.assign(queue.getJob(j3.id), {
    status: 'completed',
    filepath: j3File,
    completedAt: new Date(baseNow - 5 * 60 * 1000).toISOString(),
  });

  // 4. Job pointing outside outputDir (must never be unlinked)
  const j4 = queue.enqueue({ url: 'https://youtu.be/four', title: 'Four' }, { autoStart: false });
  Object.assign(queue.getJob(j4.id), {
    status: 'completed',
    filepath: outsideFile,
    completedAt: new Date(baseNow - 120 * 60 * 1000).toISOString(),
  });

  const stats = queue.runCleanup({ now: baseNow });
  assert.equal(stats.removedJobs, 3);
  assert.equal(fs.existsSync(j1File), false);
  assert.equal(fs.existsSync(j1Sub), false);
  assert.equal(fs.existsSync(j2File), false);
  assert.equal(fs.existsSync(j3File), true);
  assert.equal(fs.existsSync(outsideFile), true);

  // Removing a job deletes its file immediately
  assert.equal(queue.remove(j3.id), true);
  assert.equal(fs.existsSync(j3File), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('buildCacheKey produces deterministic keys and distinguishes options', () => {
  const k1 = buildCacheKey({ url: 'https://youtu.be/abc', mode: 'video', quality: '1080', container: 'mp4' });
  const k2 = buildCacheKey({
    url: ' https://youtu.be/abc ',
    mode: 'video',
    quality: '1080',
    container: 'MP4',
  });
  const k3 = buildCacheKey({ url: 'https://youtu.be/abc', mode: 'video', quality: '720', container: 'mp4' });
  const k4 = buildCacheKey({
    url: 'https://youtu.be/abc',
    mode: 'audio',
    audioFormat: 'mp3',
    audioQuality: '320K',
  });
  const k5 = buildCacheKey({
    url: 'https://youtu.be/abc',
    mode: 'subtitle',
    subtitles: { langs: 'vi', isAuto: false },
  });
  const k6 = buildCacheKey({
    url: 'https://youtu.be/abc',
    mode: 'subtitle',
    subtitles: { langs: 'vi', isAuto: true },
  });

  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.notEqual(k1, k4);
  assert.notEqual(k5, k6);
});

test('buildDownloadArgs supports subtitle mode and parseProgressLine captures subtitle path', () => {
  const manualArgs = buildDownloadArgs({
    url: 'https://www.youtube.com/watch?v=abc123',
    mode: 'subtitle',
    outputDir: '/tmp/out',
    subtitles: { enabled: true, langs: 'vi', isAuto: false },
  });
  assert.ok(manualArgs.includes('--skip-download'));
  assert.ok(manualArgs.includes('--write-subs'));
  assert.ok(!manualArgs.includes('--write-auto-subs'));
  assert.deepEqual(
    manualArgs.slice(manualArgs.indexOf('--convert-subs'), manualArgs.indexOf('--convert-subs') + 2),
    ['--convert-subs', 'srt']
  );

  const autoArgs = buildDownloadArgs({
    url: 'https://www.youtube.com/watch?v=abc123',
    mode: 'subtitle',
    subtitles: { enabled: true, langs: 'en', isAuto: true },
  });
  assert.ok(autoArgs.includes('--write-auto-subs'));

  const parsed = parseProgressLine('[info] Writing video subtitles to: /tmp/out/video.vi.vtt');
  assert.deepEqual(parsed, { type: 'subtitle_path', filepath: '/tmp/out/video.vi.vtt' });
});

test('buildQuickOptions returns all available video resolutions from 8K down to 144p', () => {
  const formats = [
    { hasVideo: true, hasAudio: false, height: 4320, fps: 60, tbr: 20000, filesize: 500000 },
    { hasVideo: true, hasAudio: false, height: 2160, fps: 60, tbr: 12000, filesize: 300000 },
    { hasVideo: true, hasAudio: false, height: 1080, fps: 60, tbr: 4000, filesize: 100000 },
    { hasVideo: true, hasAudio: true, height: 720, fps: 30, tbr: 1500, filesize: 50000 },
    { hasVideo: true, hasAudio: false, height: 480, fps: 30, tbr: 800, filesize: 20000 },
    { hasVideo: true, hasAudio: false, height: 360, fps: 30, tbr: 500, filesize: 15000 },
    { hasVideo: true, hasAudio: false, height: 240, fps: 30, tbr: 300, filesize: 10000 },
    { hasVideo: true, hasAudio: false, height: 144, fps: 30, tbr: 150, filesize: 5000 },
    { hasVideo: false, hasAudio: true, tbr: 128, filesize: 8000 },
  ];
  const opts = buildQuickOptions(formats, [4320, 2160, 1080, 720, 480, 360, 240, 144]);
  const videoHeights = opts.filter((o) => o.mode === 'video').map((o) => o.quality);
  assert.deepEqual(videoHeights, ['4320', '2160', '1080', '720', '480', '360', '240', '144']);
  assert.equal(opts[0].label, '8K');
  assert.equal(opts[0].fps, 60);
  assert.equal(opts[0].estimatedSize, 508000);
});

test('DownloadQueue isolates sessions and serves cached files instantly with reference-safe delete', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-cache-session-'));
  const outDir = path.join(tmpDir, 'downloads');
  fs.mkdirSync(outDir, { recursive: true });

  const queue = new DownloadQueue({
    stateFile: path.join(tmpDir, 'state.json'),
    defaultOutputDir: outDir,
    startCleanupTimer: false,
  });

  // Session 1 completes a download
  const j1 = queue.enqueue(
    {
      sessionId: 'sess-1',
      url: 'https://youtu.be/cached',
      mode: 'video',
      quality: '1080',
      title: 'Cached Video',
    },
    { autoStart: false }
  );
  const sharedFile = path.join(outDir, 'cached.mp4');
  fs.writeFileSync(sharedFile, 'video-bytes');
  Object.assign(queue.getJob(j1.id), {
    status: 'completed',
    progress: 100,
    filepath: sharedFile,
    totalSize: '1.2 MiB',
    completedAt: new Date().toISOString(),
  });

  // New/reloaded session sees empty list
  assert.deepEqual(queue.getState({ sessionId: '' }).jobs, []);
  assert.deepEqual(queue.getState({ sessionId: 'sess-2' }).jobs, []);
  assert.equal(queue.getState({ sessionId: 'sess-1' }).jobs.length, 1);

  // Session 2 requests the same link + quality -> instant cache hit!
  const j2 = queue.enqueue(
    {
      sessionId: 'sess-2',
      url: 'https://youtu.be/cached',
      mode: 'video',
      quality: '1080',
      title: 'Cached Video',
    },
    { autoStart: true }
  );
  assert.equal(j2.status, 'completed');
  assert.equal(j2.fromCache, undefined);
  assert.equal(j2.progress, 100);
  assert.equal(j2.fileExists, true);

  // Sessions stay isolated
  assert.equal(queue.getState({ sessionId: 'sess-1' }).jobs.length, 1);
  assert.equal(queue.getState({ sessionId: 'sess-2' }).jobs.length, 1);

  // Removing session 1's job must NOT unlink the shared file still referenced by session 2
  assert.equal(queue.remove(j1.id), true);
  assert.equal(fs.existsSync(sharedFile), true);

  // Removing the last reference deletes the file
  assert.equal(queue.remove(j2.id), true);
  assert.equal(fs.existsSync(sharedFile), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('DownloadQueue cleanup enforces LRU disk quota and removes orphan/part files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-cleanup-lru-'));
  const outDir = path.join(tmpDir, 'downloads');
  fs.mkdirSync(outDir, { recursive: true });

  const queue = new DownloadQueue({
    stateFile: path.join(tmpDir, 'state.json'),
    defaultOutputDir: outDir,
    fileTtlMinutes: 60,
    postDownloadTtlMinutes: 10,
    maxStorageMb: 0.002, // ~2097 bytes budget
    startCleanupTimer: false,
  });

  const baseNow = Date.now();

  // Three finished files of 1000 bytes each = 3000 bytes > ~2097 bytes
  const fA = path.join(outDir, 'a.mp4');
  const fB = path.join(outDir, 'b.mp4');
  const fC = path.join(outDir, 'c.mp4');
  fs.writeFileSync(fA, Buffer.alloc(1000));
  fs.writeFileSync(fB, Buffer.alloc(1000));
  fs.writeFileSync(fC, Buffer.alloc(1000));

  const jA = queue.enqueue({ url: 'https://youtu.be/a', title: 'A' }, { autoStart: false });
  const jB = queue.enqueue({ url: 'https://youtu.be/b', title: 'B' }, { autoStart: false });
  const jC = queue.enqueue({ url: 'https://youtu.be/c', title: 'C' }, { autoStart: false });

  Object.assign(queue.getJob(jA.id), {
    status: 'completed',
    filepath: fA,
    completedAt: new Date(baseNow - 2 * 60 * 1000).toISOString(),
    downloadedAt: new Date(baseNow - 1 * 60 * 1000).toISOString(), // already downloaded -> evicted first!
  });
  Object.assign(queue.getJob(jB.id), {
    status: 'completed',
    filepath: fB,
    completedAt: new Date(baseNow - 20 * 60 * 1000).toISOString(),
  });
  Object.assign(queue.getJob(jC.id), {
    status: 'completed',
    filepath: fC,
    completedAt: new Date(baseNow - 5 * 60 * 1000).toISOString(),
  });

  // Stale orphan .part file (40m old > 30m partial window) & fresh orphan file (5m old -> kept)
  const stalePart = path.join(outDir, 'broken.mp4.part');
  const staleOrphan = path.join(outDir, 'old-orphan.mp4');
  const freshOrphan = path.join(outDir, 'fresh-orphan.mp4');
  fs.writeFileSync(stalePart, 'partial');
  fs.writeFileSync(staleOrphan, 'orphan');
  fs.writeFileSync(freshOrphan, 'fresh');

  const oldPartTime = new Date(baseNow - 40 * 60 * 1000);
  const oldOrphanTime = new Date(baseNow - 65 * 60 * 1000);
  const freshTime = new Date(baseNow - 5 * 60 * 1000);
  fs.utimesSync(stalePart, oldPartTime, oldPartTime);
  fs.utimesSync(staleOrphan, oldOrphanTime, oldOrphanTime);
  fs.utimesSync(freshOrphan, freshTime, freshTime);

  const stats = queue.runCleanup({ now: baseNow });
  assert.equal(stats.removedJobs, 1);
  assert.equal(fs.existsSync(fA), false); // downloaded file evicted first
  assert.equal(fs.existsSync(fB), true);
  assert.equal(fs.existsSync(fC), true);
  assert.equal(fs.existsSync(stalePart), false);
  assert.equal(fs.existsSync(staleOrphan), false);
  assert.equal(fs.existsSync(freshOrphan), true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Cloudflare Worker gateway reports info, 503 when unconfigured, KV cache HIT/MISS, and forwards Bearer token', async () => {
  const seenCalls = [];
  const kvStore = new Map();
  const mockKV = {
    get: async (k) => kvStore.get(k) || null,
    put: async (k, v) => {
      kvStore.set(k, v);
    },
  };

  const mockFetch = async (url, init) => {
    seenCalls.push({ url, init });
    return new Response(JSON.stringify({ title: 'Mock Video', url: 'https://youtu.be/abc' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const app = createWorkerApp({ fetcher: mockFetch });

  const infoRes = await app.request('/api/gateway-info', {}, {});
  assert.equal(infoRes.status, 200);
  assert.equal((await infoRes.json()).engineConfigured, false);

  const unconfiguredRes = await app.request('/api/queue', {}, {});
  assert.equal(unconfiguredRes.status, 503);

  const env = {
    MEDIA_ENGINE_URL: 'https://engine.example.com/',
    MEDIA_ENGINE_TOKEN: 'super-secret',
    INSPECT_CACHE: mockKV,
  };

  const res1 = await app.request(
    '/api/inspect',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://youtu.be/abc' }),
    },
    env
  );
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('X-Cache'), 'MISS');
  assert.equal(seenCalls[0].init.headers.get('Authorization'), 'Bearer super-secret');

  const res2 = await app.request(
    '/api/inspect',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://youtu.be/abc' }),
    },
    env
  );
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get('X-Cache'), 'HIT');
  assert.equal(seenCalls.length, 1);

  const qRes = await app.request('/api/queue', {}, env);
  assert.equal(qRes.status, 200);
  assert.equal(seenCalls[1].init.headers.get('Authorization'), 'Bearer super-secret');
});
