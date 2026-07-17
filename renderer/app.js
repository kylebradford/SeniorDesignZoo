const API_BASE = 'http://127.0.0.1:8765';

const state = {
  videos: [],
  selectedIds: [],
  processingQueueIds: [],
  isProcessingQueue: false,
  activeRange: null,
  pollTimer: null,
  overlayTimer: null
};

const elements = {
  addFilesBtn: document.getElementById('addFilesBtn'),
  addFolderBtn: document.getElementById('addFolderBtn'),
  addPathBtn: document.getElementById('addPathBtn'),
  manualPath: document.getElementById('manualPath'),
  videoList: document.getElementById('videoList'),
  queueDate: document.getElementById('queueDate'),
  processQueueBtn: document.getElementById('processQueueBtn'),
  queueDurationHint: document.getElementById('queueDurationHint'),
  clearQueueBtn: document.getElementById('clearQueueBtn'),
  queueList: document.getElementById('queueList'),
  selectedProgress: document.getElementById('selectedProgress'),
  selectedProgressLabel: document.getElementById('selectedProgressLabel'),
  selectedProgressPercent: document.getElementById('selectedProgressPercent'),
  selectedProgressBar: document.getElementById('selectedProgressBar'),
  sensitivitySelect: document.getElementById('sensitivitySelect'),
  sampleIntervalSelect: document.getElementById('sampleIntervalSelect'),
  rangeDate: document.getElementById('rangeDate'),
  exploreRangeBtn: document.getElementById('exploreRangeBtn'),
  statusPill: document.getElementById('statusPill'),
  chartInfo: document.getElementById('chartInfo'),
  frequencyChart: document.getElementById('frequencyChart'),
  heatmapImage: document.getElementById('heatmapImage'),
  heatmapEmpty: document.getElementById('heatmapEmpty'),
  videoPlayerInfo: document.getElementById('videoPlayerInfo'),
  videoPlayerEmpty: document.getElementById('videoPlayerEmpty'),
  motionVideoStage: document.getElementById('motionVideoStage'),
  motionStream: document.getElementById('motionStream'),
  motionOverlay: document.getElementById('motionOverlay'),
  videoControls: document.getElementById('videoControls'),
  videoPlayBtn: document.getElementById('videoPlayBtn'),
  videoStopBtn: document.getElementById('videoStopBtn'),
  videoScrubber: document.getElementById('videoScrubber'),
  videoSeek: document.getElementById('videoSeek'),
  videoTime: document.getElementById('videoTime'),
  sampleSummary: document.getElementById('sampleSummary'),
  samplesTable: document.getElementById('samplesTable')
};

const sensitivitySettings = {
  high: { threshold: 0.003, min_area: 80 },
  balanced: { threshold: 0.008, min_area: 180 },
  low: { threshold: 0.015, min_area: 400 }
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || 'Request failed');
  }
  return payload;
}

async function waitForBackend(maxAttempts = 30) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await request('/health');
      return;
    } catch (error) {
      await sleep(250);
    }
  }
  throw new Error('Backend did not start.');
}

async function runAction(action) {
  try {
    await action();
  } catch (error) {
    elements.statusPill.textContent = error.message;
  }
}

function formatDate(value) {
  if (!value) return 'No date set';
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  });
}

function unknownDurationVideos(videos) {
  return videos.filter((video) => Number(video.duration_seconds || 0) <= 0);
}

function videoMetaLine(video) {
  return `${video.status} - ${formatDate(video.video_date)}`;
}

function progressPercent(video) {
  return Math.max(0, Math.min(100, Number(video?.progress_percent || 0)));
}

function progressText(video) {
  const percent = progressPercent(video);
  if (video?.status === 'complete') return 'Complete';
  if (video?.status === 'error') return video.error || 'Analysis failed';
  if (video?.progress_message) return video.progress_message;
  if (video?.status === 'analyzing') return 'Starting analysis';
  return 'Not analyzed';
}

function selectedVideos() {
  const selected = new Set(state.selectedIds);
  return state.videos.filter((video) => selected.has(video.id));
}

function syncDateExplorerSelection() {
  const selectedDates = [...new Set(
    selectedVideos().map((video) => video.video_date).filter(Boolean)
  )];

  if (selectedDates.length === 1) {
    elements.rangeDate.type = 'date';
    elements.rangeDate.readOnly = false;
    elements.rangeDate.value = selectedDates[0];
    elements.rangeDate.dataset.lastDate = selectedDates[0];
    elements.exploreRangeBtn.disabled = false;
    return;
  }

  if (selectedDates.length > 1) {
    elements.rangeDate.type = 'text';
    elements.rangeDate.readOnly = true;
    elements.rangeDate.value = 'Multiple dates selected in Video Library';
    elements.exploreRangeBtn.disabled = true;
    return;
  }

  elements.rangeDate.type = 'date';
  elements.rangeDate.readOnly = false;
  elements.rangeDate.value = elements.rangeDate.dataset.lastDate || todayValue();
  elements.exploreRangeBtn.disabled = false;
}

function processedVideos() {
  return state.videos.filter((video) => video.status === 'complete');
}

function queuedVideos() {
  const byId = new Map(state.videos.map((video) => [video.id, video]));
  return state.processingQueueIds
    .map((id) => byId.get(id))
    .filter(Boolean);
}

function queueDateCheck() {
  const videos = queuedVideos();
  const unknownVideos = unknownDurationVideos(videos);

  if (!videos.length) {
    return { ok: false, message: '', tone: 'neutral' };
  }

  if (!elements.queueDate.value) {
    return {
      ok: false,
      tone: 'neutral',
      message: `${videos.length} queued video(s). Choose the date these videos belong to.`
    };
  }

  if (unknownVideos.length) {
    return {
      ok: true,
      tone: 'neutral',
      message: `${unknownVideos.length} queued video length(s) need to be verified. The app will check them before processing.`
    };
  }

  return {
    ok: true,
    tone: 'ok',
    message: ''
  };
}

function currentAnalysisSettings() {
  const sensitivity = sensitivitySettings[elements.sensitivitySelect.value] || sensitivitySettings.high;
  return {
    sample_interval: Number(elements.sampleIntervalSelect.value),
    threshold: sensitivity.threshold,
    min_area: sensitivity.min_area
  };
}

function syncQueueSelection() {
  const availableIds = new Set(state.videos.map((video) => video.id));
  state.processingQueueIds = state.processingQueueIds.filter((id) => {
    const video = state.videos.find((candidate) => candidate.id === id);
    return availableIds.has(id) && video?.status !== 'complete';
  });
}

function renderQueueControls() {
  const hasQueue = state.processingQueueIds.length > 0;
  const hasDate = Boolean(elements.queueDate.value);
  const hasAnalyzing = queuedVideos().some((video) => video.status === 'analyzing');
  const dateCheck = queueDateCheck();
  elements.processQueueBtn.disabled = !hasQueue || !hasDate || hasAnalyzing || !dateCheck.ok;
  elements.clearQueueBtn.disabled = !hasQueue || hasAnalyzing;
  elements.queueDurationHint.textContent = hasAnalyzing ? '' : dateCheck.message;
  elements.queueDurationHint.className = `queue-duration-hint ${hasAnalyzing ? 'neutral' : dateCheck.tone}`;
}

function renderVideos() {
  const videos = processedVideos();
  if (videos.length === 0) {
    elements.videoList.innerHTML = '<div class="empty-state">Processed videos will appear here after the queue finishes.</div>';
    renderQueue();
    return;
  }

  elements.videoList.innerHTML = '';
  for (const video of videos) {
    const item = document.createElement('div');
    item.className = `video-item${state.selectedIds.includes(video.id) ? ' active' : ''}`;
    const checked = state.selectedIds.includes(video.id) ? 'checked' : '';
    item.innerHTML = `
      <label class="video-check" title="View processed data">
        <input type="checkbox" data-video-check="${video.id}" ${checked} />
      </label>
      <button class="video-details" data-video-open="${video.id}" title="${escapeHtml(video.path)}">
        <strong>${escapeHtml(video.name)}</strong>
        <span>${escapeHtml(videoMetaLine(video))}</span>
        ${renderVideoProgress(video)}
      </button>
      <button class="queue-remove video-remove" data-video-remove="${video.id}" title="Remove processed video and data">x</button>
    `;
    elements.videoList.appendChild(item);
  }
  renderQueue();
}

function renderQueue() {
  const videos = queuedVideos();
  if (!videos.length) {
    elements.queueList.innerHTML = '<div class="empty-state">Add video files or a folder to fill the queue.</div>';
    renderQueueControls();
    return;
  }

  elements.queueList.innerHTML = '';
  videos.forEach((video, index) => {
    const item = document.createElement('div');
    item.className = 'queue-item';
    item.draggable = video.status !== 'analyzing';
    item.dataset.queueId = video.id;
    item.innerHTML = `
      <div class="drag-handle" title="Drag to reorder">::</div>
      <div class="queue-details" title="${escapeHtml(video.path)}">
        <strong>${index + 1}. ${escapeHtml(video.name)}</strong>
        <span>${escapeHtml(videoMetaLine(video))}</span>
      </div>
      <button class="queue-remove" data-queue-remove="${video.id}" title="Remove from queue">x</button>
    `;
    elements.queueList.appendChild(item);
  });
  renderQueueControls();
}

function renderVideoProgress(video) {
  const percent = progressPercent(video);
  const shouldShow = video.status === 'analyzing';
  if (!shouldShow) return '';

  return `
    <div class="list-progress" aria-label="Analysis progress">
      <div class="list-progress-meta">
        <span>${escapeHtml(progressText(video))}</span>
        <strong>${percent.toFixed(0)}%</strong>
      </div>
      <div class="progress-track compact">
        <div class="progress-fill" style="width: ${percent}%"></div>
      </div>
    </div>
  `;
}

function renderEmptySelection() {
  state.activeRange = null;
  renderProcessingProgress();
  elements.chartInfo.textContent = 'Bars show detected motion events across the selected data.';
  clearVideoPlayer();
  renderHeatmap(null, null);
  elements.sampleSummary.textContent = 'Only rows where motion was detected are listed.';
  elements.samplesTable.innerHTML = '';
  drawChart([]);
}

async function renderSelection() {
  syncDateExplorerSelection();
  if (state.activeRange) {
    renderRangeSelection(state.activeRange);
    return;
  }

  const videos = selectedVideos();
  if (!videos.length) {
    renderEmptySelection();
    return;
  }

  const selectedDates = [...new Set(videos.map((video) => video.video_date).filter(Boolean))];
  renderProcessingProgress();

  try {
    const results = await Promise.all(videos.map((video) => request(`/videos/${video.id}/results`)));
    const samples = results.flatMap((result) => (result.samples || []).map((sample) => ({
      ...sample,
      video_id: result.video.id,
      video_name: result.video.name,
      video_date: result.video.video_date
    })));
    const context = {
      selectedVideos: true,
      singleVideo: videos.length === 1,
      video_count: videos.length,
      video_date: selectedDates.length === 1 ? selectedDates[0] : null,
      duration_seconds: videos.length === 1 ? Number(videos[0].duration_seconds || 0) : 0,
      video_name: videos.length === 1 ? videos[0].name : null
    };
    drawChart(samples, context);
    if (videos.length === 1) {
      renderHeatmap(results[0].artifact, results[0].video);
      renderVideoPlayer(results[0].video);
    } else {
      renderHeatmap(null, context);
      clearVideoPlayer('Select a single video to preview.');
    }
    renderSamples(samples, context);
  } catch (error) {
    drawChart([]);
    renderHeatmap(null, videos.length === 1 ? videos[0] : { selectedVideos: true, video_count: videos.length });
    clearVideoPlayer();
    renderSamples([]);
  }
}

function renderRangeSelection(rangeResult) {
  const range = rangeResult.range;
  renderProcessingProgress();
  drawChart(rangeResult.samples || [], range);
  renderHeatmap(rangeResult.artifact, range);
  clearVideoPlayer();
  renderSamples(rangeResult.samples || [], range);
}

function renderProcessingProgress() {
  const activeVideos = state.videos.filter((video) => video.status === 'analyzing');
  const percent = activeVideos.length
    ? activeVideos.reduce((total, video) => total + progressPercent(video), 0) / activeVideos.length
    : 0;
  elements.selectedProgress.hidden = false;
  elements.selectedProgressLabel.textContent = 'Queue progress';
  elements.selectedProgressPercent.textContent = `${percent.toFixed(0)}%`;
  elements.selectedProgressBar.style.width = `${percent}%`;
}

function renderSamples(samples, video = null) {
  if (!samples.length) {
    elements.sampleSummary.textContent = 'No sampled rows yet. Run analysis to populate this table.';
    elements.samplesTable.innerHTML = '<tr><td colspan="3">No analysis data yet.</td></tr>';
    return;
  }

  const motionSamples = samples.filter((sample) => sample.has_motion);
  if (!motionSamples.length) {
    elements.sampleSummary.textContent = `${samples.length.toLocaleString()} samples checked - no motion events detected.`;
    elements.samplesTable.innerHTML = '<tr><td colspan="3">No motion events detected.</td></tr>';
    return;
  }

  elements.sampleSummary.textContent = [
    `${motionSamples.length.toLocaleString()} motion events`,
    `${samples.length.toLocaleString()} samples checked`,
    video?.video_date ? formatDate(video.video_date) : null
  ].filter(Boolean).join(' - ');

  elements.samplesTable.innerHTML = motionSamples
    .slice(0, 500)
    .map((sample, index) => `
      <tr>
        <td>${index + 1}</td>
        <td>${escapeHtml(sample.video_name || video?.name || formatDate(sample.absolute_time || video?.video_date))}</td>
        <td>${formatTimeLabel(sample.timestamp_sec)}</td>
      </tr>
    `)
    .join('');
}

function renderHeatmap(artifact, video = null) {
  const image = artifact?.heatmap_image;
  if (!image) {
    elements.heatmapImage.hidden = true;
    elements.heatmapImage.removeAttribute('src');
    const message = video?.selectedVideos && Number(video.video_count) > 1
      ? 'Select a single video to view the heat map.'
      : 'Add videos and select one in the Video Library to view data.';
    elements.heatmapEmpty.hidden = !message;
    elements.heatmapEmpty.textContent = message;
    return;
  }

  elements.heatmapImage.src = image;
  elements.heatmapImage.hidden = false;
  elements.heatmapEmpty.hidden = true;
}

function clearVideoPlayer(message = 'Add videos and select one in the Video Library to view data.') {
  if (state.overlayTimer) {
    clearTimeout(state.overlayTimer);
    state.overlayTimer = null;
  }
  elements.motionStream.pause();
  elements.motionStream.hidden = true;
  elements.motionStream.removeAttribute('src');
  elements.motionStream.dataset.src = '';
  elements.motionStream.dataset.videoId = '';
  elements.motionStream.load();
  elements.motionVideoStage.hidden = true;
  elements.motionOverlay.hidden = true;
  elements.motionOverlay.removeAttribute('src');
  elements.motionOverlay.dataset.src = '';
  elements.videoControls.hidden = true;
  elements.videoPlayBtn.textContent = 'Play';
  elements.videoScrubber.hidden = true;
  elements.videoSeek.value = '0';
  elements.videoSeek.max = '0';
  elements.videoTime.textContent = '0:00 / 0:00';
  elements.videoPlayerEmpty.hidden = !message;
  elements.videoPlayerEmpty.textContent = message;
  elements.videoPlayerInfo.textContent = '';
}

function renderVideoPlayer(video) {
  if (!video) return;

  const cacheKey = encodeURIComponent(video.analyzed_at || video.id);
  const src = `${API_BASE}/videos/${video.id}/file?v=${cacheKey}`;
  elements.videoPlayerEmpty.hidden = true;
  elements.motionVideoStage.hidden = false;
  elements.videoControls.hidden = false;
  elements.motionStream.hidden = false;
  if (elements.motionStream.dataset.src !== src) {
    elements.motionStream.dataset.src = src;
    elements.motionStream.dataset.videoId = String(video.id);
    elements.motionStream.src = src;
    elements.motionStream.load();
  }
  scheduleMotionOverlay();
  elements.videoPlayerInfo.textContent = `${video.name} with OpenCV motion boxes.`;
}

function scheduleMotionOverlay() {
  if (state.overlayTimer) clearTimeout(state.overlayTimer);
  state.overlayTimer = setTimeout(() => {
    state.overlayTimer = null;
    const videoId = elements.motionStream.dataset.videoId;
    if (!videoId || elements.motionStream.hidden || elements.motionStream.readyState < 1) return;

    const timestamp = Math.max(0, Number(elements.motionStream.currentTime || 0)).toFixed(3);
    const src = `${API_BASE}/videos/${videoId}/overlay-frame?time=${timestamp}`;
    if (elements.motionOverlay.dataset.src === src) return;
    elements.motionOverlay.dataset.src = src;
    elements.motionOverlay.hidden = false;
    elements.motionOverlay.src = src;
  }, 100);
}

function updateVideoScrubber() {
  const duration = Number(elements.motionStream.duration || 0);
  const currentTime = Math.max(0, Number(elements.motionStream.currentTime || 0));
  if (!Number.isFinite(duration) || duration <= 0) return;

  elements.videoScrubber.hidden = false;
  elements.videoSeek.max = String(duration);
  elements.videoSeek.value = String(Math.min(currentTime, duration));
  elements.videoTime.textContent = `${formatTimeLabel(currentTime)} / ${formatTimeLabel(duration)}`;
}

function updateVideoControls() {
  elements.videoPlayBtn.textContent = elements.motionStream.paused ? 'Play' : 'Pause';
}

function formatTimeLabel(value) {
  const totalSeconds = Math.max(0, Math.round(Number(value || 0)));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function buildChartBuckets(samples, context = null) {
  if (context?.selectedVideos && context?.singleVideo) {
    const bucketCount = 10;
    const durationSeconds = Math.max(
      Number(context.duration_seconds || 0),
      ...samples.map((sample) => Number(sample.timestamp_sec || 0)),
      1
    );
    const sectionSeconds = Math.max(durationSeconds / bucketCount, 0.001);
    const buckets = Array.from({ length: bucketCount }, (_, index) => {
      const start = index * sectionSeconds;
      const end = index === bucketCount - 1 ? durationSeconds : (index + 1) * sectionSeconds;
      return {
        label: `${formatTimeLabel(start)}-${formatTimeLabel(end)}`,
        events: 0,
        samples: 0
      };
    });

    for (const sample of samples) {
      const timestamp = Math.max(0, Number(sample.timestamp_sec || 0));
      const index = Math.min(bucketCount - 1, Math.floor(timestamp / sectionSeconds));
      const bucket = buckets[index];
      bucket.samples += 1;
      bucket.events += sample.has_motion ? 1 : 0;
    }

    return buckets;
  }

  if (context?.date || context?.selectedVideos) {
    const byVideo = new Map();
    for (const sample of samples) {
      const label = sample.video_name || `Video ${sample.video_id}`;
      if (!byVideo.has(label)) {
        byVideo.set(label, { label, events: 0, samples: 0 });
      }
      const bucket = byVideo.get(label);
      bucket.samples += 1;
      bucket.events += sample.has_motion ? 1 : 0;
    }
    return Array.from(byVideo.values());
  }

  const bucketCount = Math.max(1, Math.min(20, Math.ceil(samples.length / 8)));
  const maxTimestamp = Math.max(1, ...samples.map((sample) => Number(sample.timestamp_sec || 0)));
  const buckets = Array.from({ length: bucketCount }, (_, index) => ({
    label: `Segment ${index + 1}`,
    events: 0,
    samples: 0
  }));

  for (const sample of samples) {
    const timestamp = Number(sample.timestamp_sec || 0);
    const index = Math.min(bucketCount - 1, Math.floor((timestamp / maxTimestamp) * bucketCount));
    const bucket = buckets[index];
    bucket.samples += 1;
    bucket.events += sample.has_motion ? 1 : 0;
  }

  return buckets;
}

function drawChart(samples, context = null) {
  const canvas = elements.frequencyChart;
  const parentWidth = canvas.parentElement.clientWidth;
  canvas.width = Math.max(640, parentWidth);
  canvas.height = 320;

  const ctx = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  const padding = { left: 58, right: 58, top: 28, bottom: 48 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#fffefa';
  ctx.fillRect(0, 0, width, height);

  ctx.strokeStyle = '#d9d7cf';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padding.left, padding.top);
  ctx.lineTo(padding.left, height - padding.bottom);
  ctx.lineTo(width - padding.right, height - padding.bottom);
  ctx.lineTo(width - padding.right, padding.top);
  ctx.stroke();

  if (!samples.length) {
    elements.chartInfo.textContent = 'Bars show detected motion events across the selected data.';
    ctx.fillStyle = '#6f6d65';
    ctx.font = '14px Segoe UI, Arial';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('No chart data yet. Run analysis to populate the timeline.', width / 2, height / 2);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    return;
  }

  const buckets = buildChartBuckets(samples, context);
  const maxEvents = Math.max(1, ...buckets.map((bucket) => bucket.events));
  const barGap = buckets.length > 40 ? 2 : 6;
  const barWidth = Math.max(3, (plotWidth - barGap * (buckets.length - 1)) / buckets.length);

  elements.chartInfo.textContent = context?.date
    ? `Showing detected motion events for ${buckets.length} video(s) on ${formatDate(context.date)}.`
    : context?.selectedVideos && context?.singleVideo
    ? `Showing motion events across 10 equal sections of ${context.video_name || 'the selected video'}.`
    : context?.selectedVideos
    ? `Showing combined motion events for ${context.video_count} selected video(s).`
    : `Showing detected motion events across ${buckets.length} video segment(s).`;

  ctx.strokeStyle = '#eceae1';
  ctx.fillStyle = '#6f6d65';
  ctx.font = '12px Segoe UI, Arial';
  for (let i = 0; i <= 4; i += 1) {
    const y = padding.top + (plotHeight / 4) * i;
    ctx.beginPath();
    ctx.moveTo(padding.left, y);
    ctx.lineTo(width - padding.right, y);
    ctx.stroke();
  }

  ctx.fillStyle = '#315f9d';
  buckets.forEach((bucket, index) => {
    const barHeight = (bucket.events / maxEvents) * (plotHeight - 10);
    const x = padding.left + index * (barWidth + barGap);
    const y = height - padding.bottom - barHeight;
    ctx.fillRect(x, y, barWidth, barHeight);
  });

  ctx.fillStyle = '#20201d';
  ctx.font = '12px Segoe UI, Arial';
  buckets.forEach((bucket, index) => {
    const x = padding.left + index * (barWidth + barGap);
    if (bucket.events > 0 && buckets.length <= 30) {
      ctx.fillText(String(bucket.events), x, Math.max(padding.top + 12, height - padding.bottom - (bucket.events / maxEvents) * (plotHeight - 10) - 6));
    }
  });

  ctx.fillStyle = '#6f6d65';
  ctx.font = '12px Segoe UI, Arial';
  if (context?.selectedVideos && context?.singleVideo) {
    const durationSeconds = Math.max(1, Number(context.duration_seconds || 0));
    const tickCount = 4;
    for (let index = 0; index <= tickCount; index += 1) {
      const x = padding.left + (plotWidth * index) / tickCount;
      ctx.textAlign = index === 0 ? 'left' : index === tickCount ? 'right' : 'center';
      ctx.fillText(formatTimeLabel((durationSeconds * index) / tickCount), x, height - 16);
    }
    ctx.textAlign = 'left';
  } else {
    const labelStep = Math.max(1, Math.ceil(buckets.length / 10));
    buckets.forEach((bucket, index) => {
      const x = padding.left + index * (barWidth + barGap);
      if (index % labelStep === 0) {
        ctx.fillText(bucket.label, x, height - 16);
      }
    });
  }

  ctx.fillText(String(maxEvents), padding.left - 28, padding.top + 4);

  ctx.save();
  ctx.translate(16, height / 2 + 34);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText('Events', 0, 0);
  ctx.restore();

}

function escapeHtml(value) {
  return String(value || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function todayValue() {
  const now = new Date();
  const offsetMs = now.getTimezoneOffset() * 60000;
  return new Date(now.getTime() - offsetMs).toISOString().slice(0, 10);
}

async function loadVideos() {
  const payload = await request('/videos');
  state.videos = payload.videos || [];
  syncQueueSelection();
  const processed = processedVideos();
  const processedIds = new Set(processed.map((video) => video.id));
  state.selectedIds = state.selectedIds.filter((id) => processedIds.has(id));
  if (!state.selectedIds.length && processed.length) {
    state.selectedIds = [processed[0].id];
  }
  renderVideos();
  renderProcessingProgress();
  if (!state.activeRange) {
    await renderSelection();
  }
}

async function addLocation(location) {
  if (!location) return;
  elements.statusPill.textContent = 'Adding videos';
  const result = await request('/videos', {
    method: 'POST',
    body: JSON.stringify({
      location,
      recursive: true
    })
  });
  state.activeRange = null;
  const addedIds = (result.added || []).map((video) => video.id);
  const requeuedIds = [];
  const alreadyQueuedIds = [];
  for (const video of result.existing || []) {
    if (!['pending', 'error'].includes(video.status)) continue;
    if (state.processingQueueIds.includes(video.id)) {
      alreadyQueuedIds.push(video.id);
    } else {
      requeuedIds.push(video.id);
    }
  }
  for (const id of [...addedIds, ...requeuedIds]) {
    if (!state.processingQueueIds.includes(id)) {
      state.processingQueueIds.push(id);
    }
  }
  await loadVideos();
  if (requeuedIds.length) {
    elements.statusPill.textContent = requeuedIds.length === 1
      ? 'Video re-added to the queue.'
      : `${requeuedIds.length} videos re-added to the queue.`;
  } else if (alreadyQueuedIds.length) {
    elements.statusPill.textContent = alreadyQueuedIds.length === 1
      ? 'This video is already in the queue.'
      : `${alreadyQueuedIds.length} videos are already in the queue.`;
  } else if (result.existing?.length) {
    elements.statusPill.textContent = result.existing.length === 1
      ? 'This video already has processed data.'
      : `${result.existing.length} videos already have processed data.`;
  } else if (result.skipped?.length) {
    elements.statusPill.textContent = `${result.skipped.length} video(s) skipped. Make sure they are readable video files.`;
  } else if (addedIds.length) {
    elements.statusPill.textContent = `Video(s) added to the queue.`;
  }
  return result;
}

async function selectVideo(id) {
  state.activeRange = null;
  state.selectedIds = [id];
  renderVideos();
  await renderSelection();
}

async function processQueue() {
  const videos = queuedVideos().filter((video) => video.status !== 'analyzing');
  if (!videos.length) return;
  if (!elements.queueDate.value) {
    throw new Error('Choose a date for the queued videos.');
  }
  const dateCheck = queueDateCheck();
  if (!dateCheck.ok) {
    elements.queueDurationHint.textContent = dateCheck.message;
    elements.queueDurationHint.className = `queue-duration-hint ${dateCheck.tone}`;
    throw new Error(dateCheck.message || 'Choose a valid queue date before processing.');
  }

  const settings = currentAnalysisSettings();
  elements.statusPill.textContent = `Starting ${videos.length} queued videos`;
  elements.processQueueBtn.disabled = true;

  let result;
  try {
    result = await request('/process-queue', {
      method: 'POST',
      body: JSON.stringify({
        ...settings,
        video_ids: state.processingQueueIds,
        video_date: elements.queueDate.value
      })
    });
  } catch (error) {
    elements.queueDurationHint.textContent = error.message;
    elements.queueDurationHint.className = 'queue-duration-hint error';
    await loadVideos();
    throw error;
  }

  elements.statusPill.textContent = `Analyzing ${result.started.length} queued videos`;
  state.isProcessingQueue = true;
  await loadVideos();
  beginPolling();
}

async function exploreRange() {
  const date = elements.rangeDate.value;
  if (!date) {
    throw new Error('Choose a date to explore.');
  }

  state.activeRange = null;
  state.selectedIds = processedVideos()
    .filter((video) => video.video_date === date)
    .map((video) => video.id);
  renderVideos();
  await renderSelection();
}

async function deleteLibraryVideo(videoId) {
  await request(`/videos/${videoId}`, { method: 'DELETE' });
  state.selectedIds = state.selectedIds.filter((id) => id !== videoId);
  state.processingQueueIds = state.processingQueueIds.filter((id) => id !== videoId);
  await loadVideos();
}

function selectLibraryVideo(videoId, shouldSelect) {
  state.activeRange = null;
  if (shouldSelect) {
    if (!state.selectedIds.includes(videoId)) {
      state.selectedIds.push(videoId);
    }
  } else {
    state.selectedIds = state.selectedIds.filter((id) => id !== videoId);
  }
  renderVideos();
  runAction(() => renderSelection());
}

function clearQueue() {
  state.processingQueueIds = [];
  renderVideos();
}

function removeFromQueue(videoId) {
  state.processingQueueIds = state.processingQueueIds.filter((id) => id !== videoId);
  renderVideos();
}

function beginPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(async () => {
    await loadVideos();
    const hasActiveVideo = state.videos.some((video) => video.status === 'analyzing');
    if (!hasActiveVideo) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
      if (state.isProcessingQueue) {
        state.processingQueueIds = [];
        state.isProcessingQueue = false;
        elements.statusPill.textContent = 'Queue complete';
        renderVideos();
      }
    }
  }, 600);
}

elements.addFilesBtn.addEventListener('click', () => runAction(async () => {
  const files = await window.motionApp.pickVideoFiles();
  for (const file of files) {
    await addLocation(file);
  }
}));

elements.addFolderBtn.addEventListener('click', () => runAction(async () => {
  const folder = await window.motionApp.pickVideoFolder();
  await addLocation(folder);
}));

elements.addPathBtn.addEventListener('click', () => runAction(async () => {
  await addLocation(elements.manualPath.value.trim());
  elements.manualPath.value = '';
}));

elements.manualPath.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    runAction(async () => {
      await addLocation(elements.manualPath.value.trim());
      elements.manualPath.value = '';
    });
  }
});

elements.processQueueBtn.addEventListener('click', () => runAction(processQueue));
elements.exploreRangeBtn.addEventListener('click', () => runAction(exploreRange));
elements.clearQueueBtn.addEventListener('click', clearQueue);
elements.queueDate.addEventListener('change', renderQueueControls);
elements.queueDate.addEventListener('input', renderQueueControls);
elements.rangeDate.addEventListener('change', () => {
  if (elements.rangeDate.type === 'date') {
    elements.rangeDate.dataset.lastDate = elements.rangeDate.value;
  }
});
elements.motionStream.addEventListener('error', () => {
  clearVideoPlayer();
});
['loadedmetadata', 'play', 'seeked', 'timeupdate'].forEach((eventName) => {
  elements.motionStream.addEventListener(eventName, () => {
    scheduleMotionOverlay();
    updateVideoScrubber();
    updateVideoControls();
  });
});
['pause', 'ended'].forEach((eventName) => {
  elements.motionStream.addEventListener(eventName, updateVideoControls);
});
elements.motionOverlay.addEventListener('error', () => {
  elements.motionOverlay.hidden = true;
});
elements.videoPlayBtn.addEventListener('click', async () => {
  if (elements.motionStream.paused) {
    await elements.motionStream.play();
  } else {
    elements.motionStream.pause();
  }
  updateVideoControls();
});
elements.videoStopBtn.addEventListener('click', () => {
  elements.motionStream.pause();
  elements.motionStream.currentTime = 0;
  updateVideoScrubber();
  scheduleMotionOverlay();
  updateVideoControls();
});
elements.videoSeek.addEventListener('input', () => {
  const timestamp = Number(elements.videoSeek.value);
  if (!Number.isFinite(timestamp)) return;
  elements.motionStream.currentTime = timestamp;
  updateVideoScrubber();
  scheduleMotionOverlay();
});
elements.videoList.addEventListener('change', (event) => {
  const selector = event.target.closest('[data-video-check]');
  if (!selector) return;

  selectLibraryVideo(Number(selector.dataset.videoCheck), selector.checked);
});
elements.videoList.addEventListener('click', (event) => {
  const removeButton = event.target.closest('[data-video-remove]');
  if (removeButton) {
    runAction(() => deleteLibraryVideo(Number(removeButton.dataset.videoRemove)));
    return;
  }

  const openButton = event.target.closest('[data-video-open]');
  if (!openButton) return;
  runAction(() => selectVideo(Number(openButton.dataset.videoOpen)));
});
elements.queueList.addEventListener('click', (event) => {
  const removeButton = event.target.closest('[data-queue-remove]');
  if (removeButton) {
    removeFromQueue(Number(removeButton.dataset.queueRemove));
    return;
  }

  const openButton = event.target.closest('[data-video-open]');
  if (!openButton) return;
  runAction(() => selectVideo(Number(openButton.dataset.videoOpen)));
});
elements.queueList.addEventListener('dragstart', (event) => {
  const item = event.target.closest('[data-queue-id]');
  if (!item) return;
  event.dataTransfer.setData('text/plain', item.dataset.queueId);
  event.dataTransfer.effectAllowed = 'move';
});
elements.queueList.addEventListener('dragover', (event) => {
  if (event.target.closest('[data-queue-id]')) {
    event.preventDefault();
  }
});
elements.queueList.addEventListener('drop', (event) => {
  const target = event.target.closest('[data-queue-id]');
  const draggedId = Number(event.dataTransfer.getData('text/plain'));
  if (!target || !draggedId) return;
  event.preventDefault();

  const targetId = Number(target.dataset.queueId);
  const withoutDragged = state.processingQueueIds.filter((id) => id !== draggedId);
  const targetIndex = withoutDragged.indexOf(targetId);
  withoutDragged.splice(targetIndex, 0, draggedId);
  state.processingQueueIds = withoutDragged;
  renderVideos();
});
window.addEventListener('resize', () => renderSelection());

async function bootstrap() {
  const today = todayValue();
  elements.queueDate.value = today;
  elements.rangeDate.value = today;
  elements.statusPill.textContent = 'Starting backend';
  await waitForBackend();
  await loadVideos();
  if (state.videos.some((video) => video.status === 'analyzing')) {
    elements.statusPill.textContent = 'Analyzing queued videos';
    beginPolling();
  } else {
    elements.statusPill.textContent = 'Idle';
  }
}

bootstrap().catch((error) => {
  elements.statusPill.textContent = error.message;
  renderEmptySelection();
});
