// Fresh session ID per page load (never stored in localStorage)
// so reloading never exposes previous users' videos.
const SESSION_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `s-${Date.now()}-${Math.random().toString(36).slice(2)}`;

const state = {
  inspected: null,
  activeTab: 'video', // 'video' | 'audio' | 'subtitle'
  jobs: [],
  activeModalJobId: null,
  autoDownloadIds: new Set(),
};

let inspectController = null;
let autoInspectTimer = null;

// --- DOM refs ---
const themeToggleBtn = document.getElementById('theme-toggle-btn');
const serviceBanner = document.getElementById('service-banner');

const inspectForm = document.getElementById('inspect-form');
const singleUrlInput = document.getElementById('single-url');
const clearUrlBtn = document.getElementById('clear-url-btn');
const pasteUrlBtn = document.getElementById('paste-url-btn');
const inspectBtn = document.getElementById('inspect-btn');
const inspectLoading = document.getElementById('inspect-loading');
const inspectError = document.getElementById('inspect-error');

const resultCard = document.getElementById('result-card');
const singleResult = document.getElementById('single-result');
const previewThumb = document.getElementById('preview-thumb');
const previewDuration = document.getElementById('preview-duration');
const previewPlatform = document.getElementById('preview-platform');
const previewTitle = document.getElementById('preview-title');
const previewUploader = document.getElementById('preview-uploader');

const tabVideo = document.getElementById('tab-video');
const tabAudio = document.getElementById('tab-audio');
const tabSubtitle = document.getElementById('tab-subtitle');
const tableCol1 = document.getElementById('table-col-1');
const tableCol2 = document.getElementById('table-col-2');
const downloadTable = document.getElementById('download-table');
const formatTableBody = document.getElementById('format-table-body');
const subtitleEmpty = document.getElementById('subtitle-empty');

const playlistResult = document.getElementById('playlist-result');
const playlistTitle = document.getElementById('playlist-title');
const playlistCount = document.getElementById('playlist-count');
const playlistPreset = document.getElementById('playlist-preset');
const playlistDownloadBtn = document.getElementById('playlist-download-btn');
const plSelectAll = document.getElementById('pl-select-all');
const plClearAll = document.getElementById('pl-clear-all');
const playlistList = document.getElementById('playlist-list');

// Modal refs
const modal = document.getElementById('download-modal');
const modalTitle = document.getElementById('modal-title');
const modalCloseX = document.getElementById('modal-close-x');
const modalVideoTitle = document.getElementById('modal-video-title');
const modalQualityPill = document.getElementById('modal-quality-pill');
const modalProgressWrap = document.getElementById('modal-progress-wrap');
const modalProgress = document.getElementById('modal-progress');
const modalPct = document.getElementById('modal-pct');
const modalStage = document.getElementById('modal-stage');
const modalSuccessBox = document.getElementById('modal-success-box');
const modalErrorBox = document.getElementById('modal-error-box');
const modalErrorText = document.getElementById('modal-error-text');
const modalSaveBtn = document.getElementById('modal-save-btn');
const modalRetryBtn = document.getElementById('modal-retry-btn');
const modalCancelBtn = document.getElementById('modal-cancel-btn');
const modalDoneBtn = document.getElementById('modal-done-btn');

const toastContainer = document.getElementById('toast-container');

// --- Dark/Light Two-State Toggle (Modern Web Guidance) ---
function setupThemeToggle() {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const getSystem = () => (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const getStored = () => {
    try {
      const val = localStorage.getItem('color-scheme');
      return val === 'light' || val === 'dark' ? val : null;
    } catch {
      return null;
    }
  };
  const apply = (val) => {
    if (meta) meta.content = val || 'light dark';
  };

  themeToggleBtn.addEventListener('click', () => {
    const current = getStored() || getSystem();
    const target = current === 'dark' ? 'light' : 'dark';
    const system = getSystem();
    try {
      if (target === system) {
        localStorage.removeItem('color-scheme');
        apply(null);
      } else {
        localStorage.setItem('color-scheme', target);
        apply(target);
      }
    } catch {
      apply(target);
    }
  });

  window.addEventListener('storage', (e) => {
    if (e.key === 'color-scheme') {
      apply(e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : null);
    }
  });
}

// --- Post-interaction validation ARIA sync ---
function setupValidationAria() {
  const supports = CSS.supports('selector(:user-invalid)');
  const dirty = new WeakMap();

  const sync = (el) => {
    if (!el.matches?.('input, select, textarea')) return;
    const invalid = supports ? el.matches(':user-invalid') : el.classList.contains('user-invalid-fallback');
    el.setAttribute('aria-invalid', invalid ? 'true' : 'false');
    const errId = el.dataset.error;
    if (errId) {
      if (invalid) el.setAttribute('aria-describedby', errId);
      else el.removeAttribute('aria-describedby');
    }
  };

  const updateFallback = (el) => {
    if (supports || !el.checkValidity) return;
    el.classList.toggle('user-invalid-fallback', !el.validity.valid);
  };

  document.addEventListener(
    'blur',
    (e) => {
      const el = e.target;
      if (!supports && el.checkValidity) {
        const s = dirty.get(el) || { interacted: false, blurred: false };
        s.blurred = true;
        dirty.set(el, s);
        if (s.interacted) updateFallback(el);
      }
      sync(el);
    },
    true
  );

  document.addEventListener(
    'input',
    (e) => {
      const el = e.target;
      if (!supports && el.checkValidity) {
        const s = dirty.get(el) || { interacted: false, blurred: false };
        s.interacted = true;
        dirty.set(el, s);
        if (s.blurred) updateFallback(el);
      }
      sync(el);
    },
    true
  );

  document.addEventListener(
    'invalid',
    (e) => {
      const el = e.target;
      if (!supports && el.checkValidity) updateFallback(el);
      sync(el);
    },
    true
  );
}

// --- Helpers ---
function showToast(msg, variant = 'info') {
  const el = document.createElement('div');
  el.className = `toast toast-${variant}`;
  el.textContent = msg;
  toastContainer.append(el);
  setTimeout(() => el.remove(), 3200);
}

function isHttpUrl(str) {
  try {
    const u = new URL(str.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return 'Tự động';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `~${(mb / 1024).toFixed(1)} GB` : `~${mb.toFixed(1)} MB`;
}

function parsePreset(value) {
  const [mode, p1, p2] = String(value).split(':');
  if (mode === 'audio') {
    return { mode: 'audio', quality: 'best', audioFormat: p1 || 'mp3', audioQuality: p2 || '320K' };
  }
  return { mode: 'video', quality: p1 || '1080', audioFormat: 'mp3', audioQuality: '0' };
}

function getJobPill(job) {
  if (job.mode === 'subtitle') {
    const lang = (job.subtitles?.langs || 'SRT').split(',')[0].toUpperCase();
    return `Phụ đề ${lang} (SRT)`;
  }
  if (job.mode === 'audio') {
    const fmt = (job.audioFormat || job.container || 'mp3').toUpperCase();
    return job.audioQuality && job.audioQuality !== '0' ? `${fmt} ${job.audioQuality}` : fmt;
  }
  return job.quality === 'best' ? 'MP4 Cao nhất' : `MP4 ${job.quality}p`;
}

function getFriendlyStatus(job) {
  switch (job.status) {
    case 'queued':
      return 'Đang chờ xử lý...';
    case 'downloading':
      return job.mode === 'subtitle'
        ? 'Đang tải phụ đề...'
        : job.eta
          ? `Đang tải từ máy chủ • còn ${job.eta}`
          : 'Đang tải từ máy chủ...';
    case 'processing':
      return 'Đang ghép video & âm thanh...';
    case 'completed':
      return 'Hoàn thành';
    case 'error':
      return 'Không tải được';
    case 'cancelled':
      return 'Đã hủy';
    default:
      return '';
  }
}

function triggerBrowserDownload(jobId) {
  const a = document.createElement('a');
  a.href = `/api/downloads/${jobId}/file`;
  a.download = '';
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
}

// --- Format Download Table ---
function getTableRows(mode) {
  const info = state.inspected;

  if (mode === 'subtitle') {
    const subs = info?.subtitleOptions || [];
    return subs.map((s) => ({
      label: s.name || s.lang.toUpperCase(),
      badge: s.isAuto ? 'Tự động' : 'Chính thức',
      hd: !s.isAuto,
      fpsBadge: '',
      sizeText: 'SRT',
      payload: {
        mode: 'subtitle',
        subtitles: { enabled: true, langs: s.lang, isAuto: Boolean(s.isAuto) },
      },
    }));
  }

  if (mode === 'audio') {
    const est = info?.quickOptions?.find((o) => o.mode === 'audio')?.estimatedSize || null;
    return [
      {
        label: 'MP3 - 320kbps',
        badge: 'Cao nhất',
        hd: true,
        fpsBadge: '',
        sizeText: formatBytes(est),
        payload: { mode: 'audio', quality: 'best', audioFormat: 'mp3', audioQuality: '320K' },
      },
      {
        label: 'MP3 - 192kbps',
        badge: 'Tiêu chuẩn',
        hd: false,
        fpsBadge: '',
        sizeText: formatBytes(est ? Math.round(est * 0.65) : null),
        payload: { mode: 'audio', quality: 'best', audioFormat: 'mp3', audioQuality: '192K' },
      },
      {
        label: 'MP3 - 128kbps',
        badge: 'Nhẹ',
        hd: false,
        fpsBadge: '',
        sizeText: formatBytes(est ? Math.round(est * 0.45) : null),
        payload: { mode: 'audio', quality: 'best', audioFormat: 'mp3', audioQuality: '128K' },
      },
      {
        label: 'M4A - Chuẩn gốc',
        badge: 'AAC',
        hd: false,
        fpsBadge: '',
        sizeText: formatBytes(est),
        payload: { mode: 'audio', quality: 'best', audioFormat: 'm4a', audioQuality: '0' },
      },
    ];
  }

  const videoOpts =
    info && !info.isPlaylist && Array.isArray(info.quickOptions)
      ? info.quickOptions.filter((o) => o.mode === 'video')
      : [];

  if (videoOpts.length > 0) {
    return videoOpts.map((o) => {
      const h = Number(o.quality);
      const badge =
        o.label ||
        (h >= 4320
          ? '8K'
          : h >= 2160
            ? '4K'
            : h >= 1440
              ? '2K'
              : h >= 1080
                ? 'Full HD'
                : h >= 720
                  ? 'HD'
                  : '');
      return {
        label: `${o.quality}p (.mp4)`,
        badge,
        hd: h >= 720,
        fpsBadge: o.fps && o.fps >= 48 ? `${o.fps}fps` : '',
        sizeText: formatBytes(o.estimatedSize),
        payload: { mode: 'video', quality: o.quality, audioFormat: 'mp3', audioQuality: '0' },
      };
    });
  }

  return [
    {
      label: '2160p (.mp4)',
      badge: '4K',
      hd: true,
      fpsBadge: '',
      sizeText: 'Tự động',
      payload: { mode: 'video', quality: '2160' },
    },
    {
      label: '1440p (.mp4)',
      badge: '2K',
      hd: true,
      fpsBadge: '',
      sizeText: 'Tự động',
      payload: { mode: 'video', quality: '1440' },
    },
    {
      label: '1080p (.mp4)',
      badge: 'Full HD',
      hd: true,
      fpsBadge: '',
      sizeText: 'Tự động',
      payload: { mode: 'video', quality: '1080' },
    },
    {
      label: '720p (.mp4)',
      badge: 'HD',
      hd: true,
      fpsBadge: '',
      sizeText: 'Tự động',
      payload: { mode: 'video', quality: '720' },
    },
    {
      label: '480p (.mp4)',
      badge: 'SD',
      hd: false,
      fpsBadge: '',
      sizeText: 'Tự động',
      payload: { mode: 'video', quality: '480' },
    },
    {
      label: '360p (.mp4)',
      badge: '',
      hd: false,
      fpsBadge: '',
      sizeText: 'Tự động',
      payload: { mode: 'video', quality: '360' },
    },
    {
      label: '240p (.mp4)',
      badge: '',
      hd: false,
      fpsBadge: '',
      sizeText: 'Tự động',
      payload: { mode: 'video', quality: '240' },
    },
  ];
}

function renderFormatTable() {
  const isSubTab = state.activeTab === 'subtitle';
  tableCol1.textContent = isSubTab ? 'Ngôn ngữ' : 'Định dạng';
  tableCol2.textContent = isSubTab ? 'Loại file' : 'Dung lượng';

  const rows = getTableRows(state.activeTab);
  formatTableBody.innerHTML = '';

  const showEmptySub = isSubTab && rows.length === 0;
  downloadTable.hidden = showEmptySub;
  subtitleEmpty.hidden = !showEmptySub;

  for (const row of rows) {
    const tr = document.createElement('tr');

    const tdFmt = document.createElement('td');
    const wrap = document.createElement('div');
    wrap.className = 'fmt-cell';
    const labelSpan = document.createElement('span');
    labelSpan.className = 'fmt-label';
    labelSpan.textContent = row.label;
    wrap.append(labelSpan);
    if (row.badge) {
      const badge = document.createElement('span');
      badge.className = `fmt-badge${row.hd ? ' fmt-badge-hd' : ''}`;
      badge.textContent = row.badge;
      wrap.append(badge);
    }
    if (row.fpsBadge) {
      const fps = document.createElement('span');
      fps.className = 'fmt-badge fmt-badge-fps';
      fps.textContent = row.fpsBadge;
      wrap.append(fps);
    }
    tdFmt.append(wrap);

    const tdSize = document.createElement('td');
    tdSize.className = 'size-cell';
    tdSize.textContent = row.sizeText;

    const tdAct = document.createElement('td');
    tdAct.className = 'col-action';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-download btn-sm';
    btn.textContent = '⬇ Tải về';
    btn.addEventListener('click', () => startSingleDownload(row.payload));
    tdAct.append(btn);

    tr.append(tdFmt, tdSize, tdAct);
    formatTableBody.append(tr);
  }
}

function setFormatTab(tab) {
  state.activeTab = tab;
  tabVideo.classList.toggle('active', tab === 'video');
  tabVideo.setAttribute('aria-selected', String(tab === 'video'));
  tabAudio.classList.toggle('active', tab === 'audio');
  tabAudio.setAttribute('aria-selected', String(tab === 'audio'));
  tabSubtitle.classList.toggle('active', tab === 'subtitle');
  tabSubtitle.setAttribute('aria-selected', String(tab === 'subtitle'));
  renderFormatTable();
}

// --- Result rendering ---
function updatePlaylistButton() {
  const count = playlistList.querySelectorAll('input[type="checkbox"]:checked').length;
  playlistDownloadBtn.textContent = count > 0 ? `⬇ Tải ${count} video đã chọn` : 'Chọn video để tải';
  playlistDownloadBtn.disabled = count === 0;
}

function renderResult(info) {
  state.inspected = info;
  resultCard.hidden = false;

  if (info.isPlaylist) {
    singleResult.hidden = true;
    playlistResult.hidden = false;
    playlistTitle.textContent = info.title || 'Danh sách phát';
    playlistCount.textContent = `${info.count} video${info.uploader ? ` • ${info.uploader}` : ''}`;
    playlistList.innerHTML = '';

    for (const entry of info.entries) {
      const li = document.createElement('li');
      li.className = 'playlist-item';

      const label = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.dataset.url = entry.url;
      cb.dataset.title = entry.title;
      cb.dataset.thumbnail = entry.thumbnail || '';
      cb.addEventListener('change', updatePlaylistButton);

      const titleSpan = document.createElement('span');
      titleSpan.className = 'playlist-item-title';
      titleSpan.textContent = `${entry.index}. ${entry.title}`;
      label.append(cb, titleSpan);

      const right = document.createElement('div');
      right.className = 'playlist-item-right';
      const dur = formatDuration(entry.duration);
      if (dur) {
        const d = document.createElement('span');
        d.className = 'playlist-dur';
        d.textContent = dur;
        right.append(d);
      }
      const quickBtn = document.createElement('button');
      quickBtn.type = 'button';
      quickBtn.className = 'btn btn-download btn-sm';
      quickBtn.textContent = '⬇ Tải';
      quickBtn.addEventListener('click', () => {
        const preset = parsePreset(playlistPreset.value);
        startSingleDownload(preset, {
          url: entry.url,
          title: entry.title,
          thumbnail: entry.thumbnail || '',
          uploader: info.uploader || '',
        });
      });
      right.append(quickBtn);

      li.append(label, right);
      playlistList.append(li);
    }

    updatePlaylistButton();
    return;
  }

  playlistResult.hidden = true;
  singleResult.hidden = false;
  previewThumb.src = info.thumbnail || '';
  previewThumb.hidden = !info.thumbnail;
  const dur = formatDuration(info.duration);
  previewDuration.textContent = dur;
  previewDuration.hidden = !dur;
  previewPlatform.textContent = info.extractor || 'Video';
  previewTitle.textContent = info.title || 'Video';
  previewUploader.textContent = info.uploader || '';
  renderFormatTable();
}

async function inspectLink(url) {
  if (!isHttpUrl(url)) return;
  if (inspectController) inspectController.abort();
  inspectController = new AbortController();

  inspectError.hidden = true;
  resultCard.hidden = true;
  inspectLoading.hidden = false;
  inspectBtn.disabled = true;

  try {
    const res = await fetch('/api/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url.trim() }),
      signal: inspectController.signal,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Không thể lấy thông tin từ link này.');
    renderResult(data);
    resultCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    if (err.name === 'AbortError') return;
    inspectError.textContent = err.message;
    inspectError.hidden = false;
    state.inspected = null;
  } finally {
    inspectLoading.hidden = true;
    inspectBtn.disabled = false;
  }
}

// --- Modal helpers ---
function renderModal(job) {
  if (!job) return;
  modalVideoTitle.textContent = job.title || job.url;
  modalQualityPill.textContent = getJobPill(job);

  const isActive = job.status === 'queued' || job.status === 'downloading' || job.status === 'processing';
  const isDone = job.status === 'completed';
  const isError = job.status === 'error' || job.status === 'cancelled';

  modalProgressWrap.hidden = !isActive;
  modalSuccessBox.hidden = !isDone;
  modalErrorBox.hidden = !isError;

  modalSaveBtn.hidden = !(isDone && job.fileExists);
  modalRetryBtn.hidden = !isError;
  modalCancelBtn.hidden = !isActive;
  modalDoneBtn.hidden = isActive;

  if (isActive) {
    modalTitle.textContent = job.status === 'processing' ? 'Đang hoàn tất tệp...' : 'Đang chuẩn bị tải...';
    const pct = Number.isFinite(job.progress) ? Math.round(job.progress) : 0;
    modalProgress.value = pct;
    modalPct.textContent = `${pct}%`;
    modalStage.textContent = getFriendlyStatus(job);
  } else if (isDone) {
    modalTitle.textContent = '✓ Tải thành công!';
    modalSaveBtn.href = `/api/downloads/${job.id}/file`;
  } else {
    modalTitle.textContent = job.status === 'cancelled' ? 'Đã hủy tải' : 'Không tải được';
    modalErrorText.textContent = job.error || 'Tác vụ đã bị dừng.';
  }
}

function openDownloadModal(job) {
  state.activeModalJobId = job.id;
  renderModal(job);
  if (typeof modal.showModal === 'function') {
    if (!modal.open) modal.showModal();
  } else {
    modal.setAttribute('open', '');
  }
}

function closeDownloadModal() {
  state.activeModalJobId = null;
  if (typeof modal.close === 'function' && modal.open) {
    modal.close();
  } else {
    modal.removeAttribute('open');
  }
}

// --- Start downloads ---
async function startSingleDownload(optionPayload, metaOverride = null) {
  const targetUrl = metaOverride?.url || singleUrlInput.value.trim();
  const payload = {
    sessionId: SESSION_ID,
    ...optionPayload,
    url: targetUrl,
    title: metaOverride?.title || state.inspected?.title || targetUrl,
    thumbnail: metaOverride?.thumbnail || state.inspected?.thumbnail || '',
    uploader: metaOverride?.uploader || state.inspected?.uploader || '',
    ...(optionPayload.mode === 'subtitle' ? { subtitles: optionPayload.subtitles } : {}),
  };

  try {
    const res = await fetch('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Không thể bắt đầu tải.');

    if (data.job) {
      state.jobs = [data.job, ...state.jobs.filter((j) => j.id !== data.job.id)];
      openDownloadModal(data.job);

      if (data.job.status === 'completed' && data.job.fileExists) {
        triggerBrowserDownload(data.job.id);
      } else {
        state.autoDownloadIds.add(data.job.id);
      }
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function checkHealth() {
  try {
    const res = await fetch('/api/health');
    if (!res.ok) throw new Error('bad status');
    const data = await res.json();
    serviceBanner.hidden = Boolean(data.ok);
  } catch {
    serviceBanner.hidden = false;
  }
}

function connectSSE() {
  const es = new EventSource(`/api/events?sessionId=${encodeURIComponent(SESSION_ID)}`);

  es.addEventListener('init', (event) => {
    const data = JSON.parse(event.data);
    if (Array.isArray(data.jobs)) {
      state.jobs = data.jobs;
    }
  });

  es.addEventListener('job:added', (event) => {
    const job = JSON.parse(event.data);
    state.jobs = [job, ...state.jobs.filter((j) => j.id !== job.id)];
    if (state.activeModalJobId === job.id) renderModal(job);
  });

  es.addEventListener('job:updated', (event) => {
    const job = JSON.parse(event.data);
    const prev = state.jobs.find((j) => j.id === job.id);
    const idx = state.jobs.findIndex((j) => j.id === job.id);
    if (idx >= 0) state.jobs[idx] = job;
    else state.jobs.unshift(job);

    if (state.activeModalJobId === job.id) renderModal(job);

    if (prev && prev.status !== 'completed' && job.status === 'completed') {
      if (job.fileExists && state.autoDownloadIds.has(job.id)) {
        state.autoDownloadIds.delete(job.id);
        triggerBrowserDownload(job.id);
      }
      if (state.activeModalJobId !== job.id) {
        showToast(`Đã xong: ${job.title}`, 'success');
      }
    } else if (prev && prev.status !== 'error' && job.status === 'error') {
      state.autoDownloadIds.delete(job.id);
      if (state.activeModalJobId !== job.id) {
        showToast(job.error || 'Tải video thất bại', 'error');
      }
    }
  });

  es.addEventListener('job:removed', (event) => {
    const { id } = JSON.parse(event.data);
    state.autoDownloadIds.delete(id);
    state.jobs = state.jobs.filter((j) => j.id !== id);
    if (state.activeModalJobId === id) closeDownloadModal();
  });
}

// --- Event Listeners ---
singleUrlInput.addEventListener('input', () => {
  clearUrlBtn.hidden = !singleUrlInput.value;
});

clearUrlBtn.addEventListener('click', () => {
  singleUrlInput.value = '';
  clearUrlBtn.hidden = true;
  resultCard.hidden = true;
  inspectError.hidden = true;
  state.inspected = null;
  singleUrlInput.focus();
});

pasteUrlBtn.addEventListener('click', async () => {
  try {
    const text = (await navigator.clipboard.readText()).trim();
    if (!text) return;
    singleUrlInput.value = text;
    clearUrlBtn.hidden = false;
    if (isHttpUrl(text)) {
      inspectLink(text);
    } else {
      showToast('Nội dung đã dán không phải đường dẫn hợp lệ', 'error');
    }
  } catch {
    singleUrlInput.focus();
    showToast('Hãy nhấn Ctrl+V để dán liên kết', 'info');
  }
});

singleUrlInput.addEventListener('paste', () => {
  clearTimeout(autoInspectTimer);
  autoInspectTimer = setTimeout(() => {
    const val = singleUrlInput.value.trim();
    clearUrlBtn.hidden = !val;
    if (isHttpUrl(val)) inspectLink(val);
  }, 250);
});

inspectForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!inspectForm.checkValidity()) {
    inspectForm.reportValidity();
    return;
  }
  inspectLink(singleUrlInput.value.trim());
});

tabVideo.addEventListener('click', () => setFormatTab('video'));
tabAudio.addEventListener('click', () => setFormatTab('audio'));
tabSubtitle.addEventListener('click', () => setFormatTab('subtitle'));

plSelectAll.addEventListener('click', () => {
  playlistList.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    cb.checked = true;
  });
  updatePlaylistButton();
});

plClearAll.addEventListener('click', () => {
  playlistList.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    cb.checked = false;
  });
  updatePlaylistButton();
});

playlistDownloadBtn.addEventListener('click', async () => {
  const checked = [...playlistList.querySelectorAll('input[type="checkbox"]:checked')];
  if (checked.length === 0) return;
  const preset = parsePreset(playlistPreset.value);

  playlistDownloadBtn.disabled = true;
  try {
    const res = await fetch('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: SESSION_ID,
        items: checked.map((cb) => ({
          ...preset,
          url: cb.dataset.url,
          title: cb.dataset.title || cb.dataset.url,
          thumbnail: cb.dataset.thumbnail || '',
          uploader: state.inspected?.uploader || '',
        })),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Không thể tải playlist.');

    const added = data.jobs || [];
    for (const j of added) {
      if (j.status === 'completed' && j.fileExists) {
        triggerBrowserDownload(j.id);
      } else {
        state.autoDownloadIds.add(j.id);
      }
    }
    showToast(`Đang tải ${added.length} video — tệp sẽ tự lưu khi xong`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    updatePlaylistButton();
  }
});

// Modal events
modalCloseX.addEventListener('click', closeDownloadModal);
modalDoneBtn.addEventListener('click', closeDownloadModal);
modalCancelBtn.addEventListener('click', () => {
  if (state.activeModalJobId) {
    fetch(`/api/downloads/${state.activeModalJobId}/cancel`, { method: 'POST' });
  }
});
modalRetryBtn.addEventListener('click', () => {
  if (state.activeModalJobId) {
    state.autoDownloadIds.add(state.activeModalJobId);
    fetch(`/api/downloads/${state.activeModalJobId}/retry`, { method: 'POST' });
  }
});
modal.addEventListener('click', (e) => {
  if (e.target === modal) closeDownloadModal();
});
modal.addEventListener('close', () => {
  state.activeModalJobId = null;
});

// --- Init ---
setupThemeToggle();
setupValidationAria();
checkHealth();
connectSSE();
