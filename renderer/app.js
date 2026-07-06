const API_BASE = 'http://127.0.0.1:8765';

const state = {
  videos: [],
  selectedId: null,
  processingQueueIds: [],
  isProcessingQueue: false,
  activeRange: null,
  overlapConflictId: null,
  pollTimer: null
};

const elements = {
  addFilesBtn: document.getElementById('addFilesBtn'),
  addFolderBtn: document.getElementById('addFolderBtn'),
  addPathBtn: document.getElementById('addPathBtn'),
  manualPath: document.getElementById('manualPath'),
  refreshBtn: document.getElementById('refreshBtn'),
  clearDataBtn: document.getElementById('clearDataBtn'),
  videoList: document.getElementById('videoList'),
  queueStartTime: document.getElementById('queueStartTime'),
  queueEndTime: document.getElementById('queueEndTime'),
  processQueueBtn: document.getElementById('processQueueBtn'),
  queueDurationHint: document.getElementById('queueDurationHint'),
  clearConflictBtn: document.getElementById('clearConflictBtn'),
  clearQueueBtn: document.getElementById('clearQueueBtn'),
  queueList: document.getElementById('queueList'),
  selectedTitle: document.getElementById('selectedTitle'),
  selectedPath: document.getElementById('selectedPath'),
  selectedProgress: document.getElementById('selectedProgress'),
  selectedProgressLabel: document.getElementById('selectedProgressLabel'),
  selectedProgressPercent: document.getElementById('selectedProgressPercent'),
  selectedProgressBar: document.getElementById('selectedProgressBar'),
  sensitivitySelect: document.getElementById('sensitivitySelect'),
  sampleIntervalSelect: document.getElementById('sampleIntervalSelect'),
  analyzeBtn: document.getElementById('analyzeBtn'),
  deleteBtn: document.getElementById('deleteBtn'),
  rangeStartTime: document.getElementById('rangeStartTime'),
  rangeEndTime: document.getElementById('rangeEndTime'),
  exploreRangeBtn: document.getElementById('exploreRangeBtn'),
  clearRangeBtn: document.getElementById('clearRangeBtn'),
  metricStatus: document.getElementById('metricStatus'),
  metricEvents: document.getElementById('metricEvents'),
  metricSeconds: document.getElementById('metricSeconds'),
  statusPill: document.getElementById('statusPill'),
  chartInfo: document.getElementById('chartInfo'),
  frequencyChart: document.getElementById('frequencyChart'),
  heatmapInfo: document.getElementById('heatmapInfo'),
  heatmapImage: document.getElementById('heatmapImage'),
  heatmapEmpty: document.getElementById('heatmapEmpty'),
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

function formatSeconds(value) {
  const seconds = Number(value || 0);
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${(seconds % 60).toFixed(0)}s`;
}

function formatDateTime(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit'
  });
}

function toQueryDateTime(value) {
  return value ? value : null;
}

function secondsBetween(start, end) {
  const startDate = new Date(start);
  const endDate = new Date(end);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) return 0;
  return Math.max(0, (endDate.getTime() - startDate.getTime()) / 1000);
}

function rangesOverlap(startA, endA, startB, endB) {
  const aStart = new Date(startA).getTime();
  const aEnd = new Date(endA).getTime();
  const bStart = new Date(startB).getTime();
  const bEnd = new Date(endB).getTime();

  if ([aStart, aEnd, bStart, bEnd].some(Number.isNaN)) return false;
  return aStart < bEnd && aEnd > bStart;
}

function totalVideoDuration(videos) {
  return videos.reduce((total, video) => total + Math.max(0, Number(video.duration_seconds || 0)), 0);
}

function unknownDurationVideos(videos) {
  return videos.filter((video) => Number(video.duration_seconds || 0) <= 0);
}

function processedOverlap(start, end) {
  const queuedIds = new Set(state.processingQueueIds);
  return state.videos.find((video) => (
    !queuedIds.has(video.id) &&
    ['complete', 'analyzing'].includes(video.status) &&
    video.start_time &&
    video.end_time &&
    rangesOverlap(start, end, video.start_time, video.end_time)
  ));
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

function selectedVideo() {
  return state.videos.find((video) => video.id === state.selectedId) || null;
}

function queuedVideos() {
  const byId = new Map(state.videos.map((video) => [video.id, video]));
  return state.processingQueueIds
    .map((id) => byId.get(id))
    .filter(Boolean);
}

function selectedProcessedVideos() {
  return queuedVideos().filter((video) => video.status === 'complete');
}

function queueDurationCheck() {
  const videos = queuedVideos();
  const videoSeconds = totalVideoDuration(videos);
  const unknownVideos = unknownDurationVideos(videos);

  if (!videos.length) {
    return { ok: false, message: '', tone: 'neutral' };
  }

  if (!elements.queueStartTime.value || !elements.queueEndTime.value) {
    return {
      ok: false,
      tone: 'neutral',
      message: `${videos.length} queued video(s), ${formatSeconds(videoSeconds)} total. Add queue start and end times.`
    };
  }

  const rangeSeconds = secondsBetween(elements.queueStartTime.value, elements.queueEndTime.value);
  if (rangeSeconds <= 0) {
    return {
      ok: false,
      tone: 'error',
      message: 'Queue end time must be after the queue start time.'
    };
  }

  if (unknownVideos.length) {
    return {
      ok: true,
      tone: 'neutral',
      message: `${unknownVideos.length} queued video length(s) need to be verified. The app will check them before processing.`
    };
  }

  const conflict = processedOverlap(elements.queueStartTime.value, elements.queueEndTime.value);
  if (conflict) {
    return {
      ok: false,
      tone: 'error',
      conflictId: conflict.id,
      conflictName: conflict.name,
      message: `The selected time range overlaps already processed data from ${conflict.name}.`
    };
  }

  const roundedVideoSeconds = Math.round(videoSeconds);
  const roundedRangeSeconds = Math.round(rangeSeconds);
  const difference = Math.abs(roundedVideoSeconds - roundedRangeSeconds);
  if (difference !== 0) {
    return {
      ok: false,
      tone: 'error',
      message: `The length of the selected videos does not match the timestamps provided by a difference of ${formatSeconds(difference)}.`
    };
  }

  return {
    ok: true,
    tone: 'ok',
    message: `${videos.length} queued video(s), ${formatSeconds(roundedVideoSeconds)} total. Timestamps match.`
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
  state.processingQueueIds = state.processingQueueIds.filter((id) => availableIds.has(id));
}

function renderQueueControls() {
  const hasQueue = state.processingQueueIds.length > 0;
  const hasTimes = Boolean(elements.queueStartTime.value && elements.queueEndTime.value);
  const hasAnalyzing = queuedVideos().some((video) => video.status === 'analyzing');
  const durationCheck = queueDurationCheck();
  elements.processQueueBtn.disabled = !hasQueue || !hasTimes || hasAnalyzing || !durationCheck.ok;
  elements.clearQueueBtn.disabled = !hasQueue || hasAnalyzing;
  elements.clearDataBtn.disabled = selectedProcessedVideos().length === 0 || hasAnalyzing;
  state.overlapConflictId = hasAnalyzing ? null : durationCheck.conflictId || null;
  elements.clearConflictBtn.hidden = !state.overlapConflictId;
  elements.clearConflictBtn.disabled = !state.overlapConflictId || hasAnalyzing;
  elements.clearConflictBtn.textContent = durationCheck.conflictName
    ? `Clear ${durationCheck.conflictName} Data`
    : 'Clear Conflicting Data';
  elements.queueDurationHint.textContent = hasAnalyzing
    ? 'Analyzing selected queue videos.'
    : durationCheck.message;
  elements.queueDurationHint.className = `queue-duration-hint ${hasAnalyzing ? 'neutral' : durationCheck.tone}`;
}

function renderVideos() {
  if (state.videos.length === 0) {
    elements.videoList.innerHTML = '<div class="empty-state">Add video files or a folder to begin.</div>';
    renderQueue();
    return;
  }

  elements.videoList.innerHTML = '';
  for (const video of state.videos) {
    const item = document.createElement('div');
    item.className = `video-item${video.id === state.selectedId ? ' active' : ''}`;
    const checked = state.processingQueueIds.includes(video.id) ? 'checked' : '';
    const disabled = video.status === 'analyzing' ? 'disabled' : '';
    item.innerHTML = `
      <label class="video-check" title="Select for batch analysis">
        <input type="checkbox" data-video-check="${video.id}" ${checked} ${disabled} />
      </label>
      <button class="video-details" data-video-open="${video.id}" title="${escapeHtml(video.path)}">
        <strong>${escapeHtml(video.name)}</strong>
        <span>${escapeHtml(video.status)} - ${formatSeconds(video.duration_seconds)}</span>
        ${renderVideoProgress(video)}
      </button>
      <div class="processed-camera${video.status === 'complete' ? ' complete' : ''}" title="${video.status === 'complete' ? 'Processed' : 'Not processed'}"></div>
    `;
    elements.videoList.appendChild(item);
  }
  renderQueue();
}

function renderQueue() {
  const videos = queuedVideos();
  if (!videos.length) {
    elements.queueList.innerHTML = '<div class="empty-state">Select videos from the library.</div>';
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
      <button class="queue-details" data-video-open="${video.id}" title="${escapeHtml(video.path)}">
        <strong>${index + 1}. ${escapeHtml(video.name)}</strong>
        <span>${escapeHtml(video.status)} - ${formatSeconds(video.duration_seconds)}</span>
      </button>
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
  elements.clearRangeBtn.disabled = true;
  elements.selectedTitle.textContent = 'No video selected';
  elements.selectedPath.textContent = '';
  elements.analyzeBtn.disabled = true;
  elements.deleteBtn.disabled = true;
  elements.metricStatus.textContent = '-';
  elements.metricEvents.textContent = '-';
  elements.metricSeconds.textContent = '-';
  elements.statusPill.textContent = 'Idle';
  elements.selectedProgress.hidden = true;
  elements.selectedProgressBar.style.width = '0%';
  elements.selectedProgressPercent.textContent = '0%';
  elements.chartInfo.textContent = 'Bars show detected motion events by time bucket.';
  renderHeatmap(null, null);
  elements.sampleSummary.textContent = 'Only timestamps where motion was detected are listed.';
  elements.samplesTable.innerHTML = '';
  drawChart([]);
}

async function renderSelection() {
  if (state.activeRange) {
    renderRangeSelection(state.activeRange);
    return;
  }

  const video = selectedVideo();
  if (!video) {
    renderEmptySelection();
    return;
  }

  elements.selectedTitle.textContent = video.name;
  elements.selectedPath.textContent = video.path;
  elements.analyzeBtn.disabled = video.status === 'analyzing';
  elements.deleteBtn.disabled = false;
  elements.metricStatus.textContent = video.status;
  elements.metricEvents.textContent = Number(video.motion_events || 0).toLocaleString();
  elements.metricSeconds.textContent = formatSeconds(video.motion_seconds);
  elements.statusPill.textContent = video.error ? video.error : statusLabel(video.status);
  renderSelectedProgress(video);

  try {
    const result = await request(`/videos/${video.id}/results`);
    drawChart(result.samples || [], result.video);
    renderHeatmap(result.artifact, result.video);
    renderSamples(result.samples || [], result.video);
  } catch (error) {
    drawChart([]);
    renderHeatmap(null, video);
    renderSamples([]);
  }
}

function renderRangeSelection(rangeResult) {
  const range = rangeResult.range;
  elements.selectedTitle.textContent = 'Date Range';
  elements.selectedPath.textContent = `${formatDateTime(range.start_time)} to ${formatDateTime(range.end_time)} - ${range.video_count} video(s)`;
  elements.analyzeBtn.disabled = true;
  elements.deleteBtn.disabled = true;
  elements.metricStatus.textContent = 'range';
  elements.metricEvents.textContent = Number(range.motion_events || 0).toLocaleString();
  elements.metricSeconds.textContent = formatSeconds(range.motion_seconds);
  elements.statusPill.textContent = 'Range loaded';
  elements.selectedProgress.hidden = true;
  drawChart(rangeResult.samples || [], range);
  renderHeatmap(rangeResult.artifact, range);
  renderSamples(rangeResult.samples || [], range);
}

function renderSelectedProgress(video) {
  const percent = progressPercent(video);
  const shouldShow = video.status === 'analyzing';
  elements.selectedProgress.hidden = !shouldShow;
  elements.selectedProgressLabel.textContent = progressText(video);
  elements.selectedProgressPercent.textContent = `${percent.toFixed(0)}%`;
  elements.selectedProgressBar.style.width = `${percent}%`;
}

function renderSamples(samples, video = null) {
  if (!samples.length) {
    elements.sampleSummary.textContent = 'No sampled rows yet. Run analysis to populate this table.';
    elements.samplesTable.innerHTML = '<tr><td colspan="4">No analysis data yet.</td></tr>';
    return;
  }

  const motionSamples = samples.filter((sample) => sample.has_motion);
  if (!motionSamples.length) {
    elements.sampleSummary.textContent = `${samples.length.toLocaleString()} samples checked - no motion events detected.`;
    elements.samplesTable.innerHTML = '<tr><td colspan="4">No motion events detected.</td></tr>';
    return;
  }

  elements.sampleSummary.textContent = [
    `${motionSamples.length.toLocaleString()} motion events`,
    `${samples.length.toLocaleString()} samples checked`,
    video ? `duration ${formatSeconds(video.duration_seconds)}` : null
  ].filter(Boolean).join(' - ');

  elements.samplesTable.innerHTML = motionSamples
    .slice(0, 500)
    .map((sample, index) => `
      <tr>
        <td>${index + 1}</td>
        <td>${sample.absolute_time ? formatDateTime(sample.absolute_time) : formatSeconds(sample.timestamp_sec)}</td>
        <td>${Number(sample.motion_area).toFixed(0)}</td>
      </tr>
    `)
    .join('');
}

function renderHeatmap(artifact, video = null) {
  const image = artifact?.heatmap_image;
  if (!image) {
    elements.heatmapImage.hidden = true;
    elements.heatmapImage.removeAttribute('src');
    elements.heatmapEmpty.hidden = false;
    elements.heatmapInfo.textContent = video?.status === 'complete'
      ? 'Re-run analysis to generate a heat map for this video.'
      : 'Run analysis to generate a heat map for this video.';
    return;
  }

  elements.heatmapImage.src = image;
  elements.heatmapImage.hidden = false;
  elements.heatmapEmpty.hidden = true;
  const dimensions = artifact.width && artifact.height ? `${artifact.width} x ${artifact.height}` : '480 x 270';
  const prefix = video?.start_time && video?.end_time ? 'Selected range' : 'Motion intensity';
  elements.heatmapInfo.textContent = `${prefix} overlaid on a still frame (${dimensions}). Warmer areas moved more often.`;
}

function chooseBucketSize(durationSeconds) {
  if (durationSeconds <= 120) return 5;
  if (durationSeconds <= 600) return 15;
  if (durationSeconds <= 1800) return 30;
  return 60;
}

function sampleOffsetSeconds(sample, contextStartTime = null) {
  if (contextStartTime && sample.absolute_time) {
    return secondsBetween(contextStartTime, sample.absolute_time);
  }
  return Number(sample.timestamp_sec || 0);
}

function buildTimelineBuckets(samples, durationSeconds, contextStartTime = null) {
  const bucketSize = chooseBucketSize(durationSeconds);
  const bucketCount = Math.max(1, Math.ceil(Math.max(durationSeconds, 1) / bucketSize));
  const buckets = Array.from({ length: bucketCount }, (_, index) => ({
    start: index * bucketSize,
    events: 0,
    samples: 0
  }));

  for (const sample of samples) {
    const timestamp = sampleOffsetSeconds(sample, contextStartTime);
    const index = Math.min(bucketCount - 1, Math.floor(timestamp / bucketSize));
    const bucket = buckets[index];
    bucket.samples += 1;
    bucket.events += sample.has_motion ? 1 : 0;
  }

  return { bucketSize, buckets };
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
    elements.chartInfo.textContent = 'Bars show detected motion events by time bucket.';
    ctx.fillStyle = '#6f6d65';
    ctx.font = '14px Segoe UI, Arial';
    ctx.fillText('No chart data yet. Run analysis to populate the timeline.', padding.left + 12, padding.top + 34);
    return;
  }

  const contextStartTime = context?.start_time || null;
  const durationSeconds = Number(
    context?.duration_seconds ||
    (context?.start_time && context?.end_time ? secondsBetween(context.start_time, context.end_time) : 0) ||
    samples[samples.length - 1]?.timestamp_sec ||
    1
  );
  const { bucketSize, buckets } = buildTimelineBuckets(samples, durationSeconds, contextStartTime);
  const maxEvents = Math.max(1, ...buckets.map((bucket) => bucket.events));
  const barGap = buckets.length > 40 ? 2 : 6;
  const barWidth = Math.max(3, (plotWidth - barGap * (buckets.length - 1)) / buckets.length);

  elements.chartInfo.textContent = `Showing ${buckets.length} buckets at ${formatSeconds(bucketSize)} each. Bars are detected motion events.`;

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
  const labelStep = Math.max(1, Math.ceil(buckets.length / 10));
  buckets.forEach((bucket, index) => {
    const x = padding.left + index * (barWidth + barGap);
    if (index % labelStep === 0) {
      ctx.fillText(contextStartTime ? formatDateTime(new Date(new Date(contextStartTime).getTime() + bucket.start * 1000).toISOString()) : formatSeconds(bucket.start), x, height - 16);
    }
  });

  ctx.fillText(String(maxEvents), padding.left - 28, padding.top + 4);

  ctx.save();
  ctx.translate(16, height / 2 + 34);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText('Events', 0, 0);
  ctx.restore();

}

function statusLabel(status) {
  if (status === 'analyzing') return 'Analyzing video';
  if (status === 'complete') return 'Analysis complete';
  if (status === 'error') return 'Analysis failed';
  return 'Ready';
}

function escapeHtml(value) {
  return String(value || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

async function loadVideos() {
  const payload = await request('/videos');
  state.videos = payload.videos || [];
  syncQueueSelection();
  if (state.selectedId && !state.videos.some((video) => video.id === state.selectedId)) {
    state.selectedId = null;
  }
  if (!state.selectedId && state.videos.length) {
    state.selectedId = state.videos[0].id;
  }
  renderVideos();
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
  await loadVideos();
  if (result.skipped?.length) {
    elements.statusPill.textContent = `${result.skipped.length} video(s) skipped. Make sure they are readable video files.`;
  }
  return result;
}

async function selectVideo(id) {
  state.activeRange = null;
  elements.clearRangeBtn.disabled = true;
  state.selectedId = id;
  renderVideos();
  await renderSelection();
}

async function analyzeSelected() {
  const video = selectedVideo();
  if (!video) return;
  await request(`/videos/${video.id}/analyze`, {
    method: 'POST',
    body: JSON.stringify(currentAnalysisSettings())
  });
  await loadVideos();
  beginPolling();
}

async function processQueue() {
  const videos = queuedVideos().filter((video) => video.status !== 'analyzing');
  if (!videos.length) return;
  if (!elements.queueStartTime.value || !elements.queueEndTime.value) {
    throw new Error('Queue start and end date/time are required.');
  }
  const durationCheck = queueDurationCheck();
  if (!durationCheck.ok) {
    elements.queueDurationHint.textContent = durationCheck.message;
    elements.queueDurationHint.className = `queue-duration-hint ${durationCheck.tone}`;
    throw new Error(durationCheck.message || 'Fix the queue times before processing.');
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
        start_time: toQueryDateTime(elements.queueStartTime.value),
        end_time: toQueryDateTime(elements.queueEndTime.value)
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
  const start = elements.rangeStartTime.value;
  const end = elements.rangeEndTime.value;
  if (!start || !end) {
    throw new Error('Start and end date/time are required.');
  }

  elements.statusPill.textContent = 'Loading range';
  const result = await request(`/range-results?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`);
  state.activeRange = result;
  elements.clearRangeBtn.disabled = false;
  renderRangeSelection(result);
}

async function clearRange() {
  state.activeRange = null;
  elements.clearRangeBtn.disabled = true;
  await renderSelection();
}

async function clearDataByIds(videoIds) {
  const result = await request('/videos/clear-data', {
    method: 'POST',
    body: JSON.stringify({
      video_ids: videoIds
    })
  });

  state.processingQueueIds = state.processingQueueIds.filter((id) => !result.cleared.includes(id));
  state.activeRange = null;
  elements.clearRangeBtn.disabled = true;
  elements.statusPill.textContent = `Cleared data from ${result.cleared.length} video(s).`;
  await loadVideos();
}

async function clearSelectedData() {
  const videos = selectedProcessedVideos();
  if (!videos.length) {
    throw new Error('Select one or more processed videos first.');
  }

  await clearDataByIds(videos.map((video) => video.id));
}

async function clearConflictData() {
  if (!state.overlapConflictId) {
    throw new Error('No conflicting processed video data to clear.');
  }

  await clearDataByIds([state.overlapConflictId]);
}

async function deleteSelected() {
  const video = selectedVideo();
  if (!video) return;
  await request(`/videos/${video.id}`, { method: 'DELETE' });
  state.selectedId = null;
  await loadVideos();
}

function setQueued(videoId, shouldQueue) {
  if (shouldQueue) {
    if (!state.processingQueueIds.includes(videoId)) {
      state.processingQueueIds.push(videoId);
    }
  } else {
    state.processingQueueIds = state.processingQueueIds.filter((id) => id !== videoId);
  }
  renderVideos();
}

function clearQueue() {
  state.processingQueueIds = [];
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

elements.refreshBtn.addEventListener('click', () => runAction(loadVideos));
elements.clearDataBtn.addEventListener('click', () => runAction(clearSelectedData));
elements.clearConflictBtn.addEventListener('click', () => runAction(clearConflictData));
elements.analyzeBtn.addEventListener('click', () => runAction(analyzeSelected));
elements.processQueueBtn.addEventListener('click', () => runAction(processQueue));
elements.exploreRangeBtn.addEventListener('click', () => runAction(exploreRange));
elements.clearRangeBtn.addEventListener('click', () => runAction(clearRange));
elements.clearQueueBtn.addEventListener('click', clearQueue);
elements.queueStartTime.addEventListener('change', renderQueueControls);
elements.queueEndTime.addEventListener('change', renderQueueControls);
elements.queueStartTime.addEventListener('input', renderQueueControls);
elements.queueEndTime.addEventListener('input', renderQueueControls);
elements.deleteBtn.addEventListener('click', () => runAction(deleteSelected));
elements.videoList.addEventListener('change', (event) => {
  const checkbox = event.target.closest('[data-video-check]');
  if (!checkbox) return;

  const videoId = Number(checkbox.dataset.videoCheck);
  setQueued(videoId, checkbox.checked);
});
elements.videoList.addEventListener('click', (event) => {
  const openButton = event.target.closest('[data-video-open]');
  if (!openButton) return;
  runAction(() => selectVideo(Number(openButton.dataset.videoOpen)));
});
elements.queueList.addEventListener('click', (event) => {
  const removeButton = event.target.closest('[data-queue-remove]');
  if (removeButton) {
    setQueued(Number(removeButton.dataset.queueRemove), false);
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
  elements.statusPill.textContent = 'Starting backend';
  await waitForBackend();
  await loadVideos();
  if (state.videos.some((video) => video.status === 'analyzing')) {
    beginPolling();
  }
}

bootstrap().catch((error) => {
  elements.statusPill.textContent = error.message;
  renderEmptySelection();
});
