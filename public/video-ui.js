import { validRegion, VIDEO_LIMITS, videoSizeError } from './video-region.js';

const $ = (id) => document.getElementById(id);
const panel = $('videoPanel');
const fileInput = $('videoFile');
const drop = $('videoDrop');
const fileName = $('videoFileName');
const status = $('videoStatus');
const error = $('videoError');
const editor = $('videoEditor');
const original = $('originalVideo');
const stage = $('videoStage');
const overlay = $('videoOverlay');
const box = $('videoBox');
const scrub = $('videoScrub');
const form = $('videoForm');
const fields = $('videoRegion');
const start = $('videoExport');
const cancel = $('videoCancel');
const progress = $('videoProgress');
const result = $('videoResult');
const processed = $('processedVideo');
const download = $('videoDownload');

let source;
let sourceLoad;
let resultLoad;
let worker;
let timeout;
let anchor;

function clearMedia(media) {
  const url = media.getAttribute('src');
  if (!url) return;
  media.removeAttribute('src');
  media.load();
  URL.revokeObjectURL(url);
}

function loadMedia(media, blob, signal, message) {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const finish = (failure) => {
      clearTimeout(timer);
      listeners.abort();
      signal.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else resolve();
    };
    const abort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new Error(message)), 15000);
    media.addEventListener('loadeddata', () => finish(), { signal: listeners.signal });
    media.addEventListener('error', () => finish(new Error(message)), { signal: listeners.signal });
    signal.addEventListener('abort', abort, { once: true });
    media.src = URL.createObjectURL(blob);
  });
}

function clearResult() {
  resultLoad?.abort();
  resultLoad = null;
  result.hidden = true;
  download.removeAttribute('href');
  clearMedia(processed);
}

function setBusy(busy) {
  if (busy) anchor = null;
  fields.disabled = busy;
  scrub.disabled = busy;
  overlay.classList.toggle('busy', busy);
  cancel.hidden = !busy;
  progress.hidden = !busy;
  updateBox();
}

function stopWorker() {
  clearTimeout(timeout);
  worker?.terminate();
  worker = null;
}

function reset() {
  sourceLoad?.abort();
  sourceLoad = null;
  stopWorker();
  clearResult();
  source = null;
  anchor = null;
  editor.hidden = true;
  clearMedia(original);
  form.reset();
  setBusy(false);
  scrub.value = '0';
  fileName.textContent = 'Choose or drop a video';
  status.textContent = '';
  error.textContent = '';
  fileInput.value = '';
}

async function openFile(files) {
  if (!files.length) return;
  reset();
  const [file] = files;
  if (files.length > 1 || !/\.(mp4|webm)$/i.test(file.name)) {
    error.textContent = 'Choose one MP4 or WebM video.';
    return;
  }
  if (!file.size || file.size > VIDEO_LIMITS.bytes) {
    error.textContent = 'Choose a non-empty video no larger than 100 MiB.';
    return;
  }
  if (!isSecureContext || !globalThis.Worker || !globalThis.VideoEncoder || !globalThis.VideoDecoder || !globalThis.OffscreenCanvas) {
    error.textContent = 'Video processing requires a secure page and WebCodecs. Try current desktop Chrome or Edge.';
    return;
  }
  const controller = new AbortController();
  sourceLoad = controller;
  fileName.textContent = file.name;
  status.textContent = 'Opening video…';
  try {
    await loadMedia(original, file, controller.signal, 'Cannot preview this video. It may be damaged or use an unsupported codec.');
    const { videoWidth: width, videoHeight: height, duration } = original;
    const sizeError = videoSizeError(width, height, duration);
    if (sizeError) throw new Error(sizeError);
    source = { file, width, height };
    stage.style.setProperty('--frame-width', `${width}px`);
    stage.style.setProperty('--frame-aspect', String(width / height));
    scrub.max = String(duration);
    scrub.value = '0';
    editor.hidden = false;
    status.textContent = 'Video ready. Select the watermark.';
    updateBox();
  } catch (failure) {
    if (controller.signal.aborted) return;
    clearMedia(original);
    status.textContent = '';
    error.textContent = failure.message;
  } finally {
    if (sourceLoad === controller) sourceLoad = null;
  }
}

function readRegion() {
  return Object.fromEntries(['x', 'y', 'w', 'h'].map((name) => [name, form.elements[name].valueAsNumber]));
}

function updateBox() {
  const region = readRegion();
  const valid = source && validRegion(region, source.width, source.height);
  start.disabled = !valid || fields.disabled;
  box.hidden = !valid;
  if (!valid) return;
  const { width, height } = source;
  Object.assign(box.style, {
    left: `${100 * region.x / width}%`, top: `${100 * region.y / height}%`,
    width: `${100 * region.w / width}%`, height: `${100 * region.h / height}%`
  });
}

function changeRegion() {
  if (!source || fields.disabled) return;
  clearResult();
  status.textContent = '';
  const region = readRegion();
  error.textContent = Object.values(region).every(Number.isFinite) && !validRegion(region, source.width, source.height)
    ? 'Select at least 2 × 2 pixels inside the frame and no more than half its width or height.' : '';
  updateBox();
}

function framePoint(event) {
  const bounds = overlay.getBoundingClientRect();
  return {
    x: Math.round(Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)) * source.width),
    y: Math.round(Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)) * source.height)
  };
}

function drawBox(event) {
  const point = framePoint(event);
  const region = {
    x: Math.min(anchor.x, point.x), y: Math.min(anchor.y, point.y),
    w: Math.abs(anchor.x - point.x), h: Math.abs(anchor.y - point.y)
  };
  for (const [name, value] of Object.entries(region)) form.elements[name].value = value;
  changeRegion();
}

function failExport(message) {
  stopWorker();
  clearResult();
  setBusy(false);
  status.textContent = '';
  error.textContent = message;
}

async function showResult(blob, extension) {
  const controller = new AbortController();
  resultLoad = controller;
  status.textContent = 'Checking exported video…';
  try {
    await loadMedia(processed, blob, controller.signal, 'The browser could not play the exported video. No download was created.');
    const name = source.file.name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 120) || 'video';
    download.href = processed.src;
    download.download = `${name}-clean.${extension}`;
    download.textContent = `Download ${extension.toUpperCase()}`;
    result.hidden = false;
    status.textContent = 'Video ready to download.';
    setBusy(false);
  } catch (failure) {
    if (!controller.signal.aborted) failExport(failure.message);
  } finally {
    if (resultLoad === controller) resultLoad = null;
  }
}

function exportVideo(event) {
  event.preventDefault();
  const region = readRegion();
  if (!source || fields.disabled || !validRegion(region, source.width, source.height)) return;
  clearResult();
  setBusy(true);
  progress.removeAttribute('value');
  error.textContent = '';
  status.textContent = 'Preparing video…';
  try {
    const job = new Worker(new URL('./video-worker.js', import.meta.url), { type: 'module' });
    worker = job;
    timeout = setTimeout(() => failExport('Video processing timed out. Try a shorter or smaller clip.'), 300000);
    job.onerror = () => { if (worker === job) failExport('Video processing could not start. Reload the page or try Chrome or Edge.'); };
    job.onmessageerror = () => { if (worker === job) failExport('The browser could not read the exported video data.'); };
    job.onmessage = ({ data }) => {
      if (worker !== job) return;
      if (data.error) failExport(data.error);
      else if (data.blob) {
        stopWorker();
        showResult(data.blob, data.extension);
      } else {
        const previous = progress.value;
        progress.value = data.progress;
        if (previous === 0 || Math.floor(data.progress / 10) > Math.floor(previous / 10)) {
          status.textContent = `Processing video: ${data.progress}%`;
        }
      }
    };
    job.postMessage({ ...source, region });
  } catch {
    failExport('Video processing is unavailable. Try current desktop Chrome or Edge.');
  }
}

panel.addEventListener('videoreset', reset);
fileInput.addEventListener('change', () => openFile([...fileInput.files]));
for (const name of ['dragenter', 'dragover', 'dragleave', 'drop']) {
  drop.addEventListener(name, (event) => {
    event.preventDefault();
    drop.classList.toggle('dragging', name === 'dragenter' || name === 'dragover');
    if (name === 'drop') openFile([...event.dataTransfer.files]);
  });
}
scrub.addEventListener('input', () => {
  const lastFrameTime = Math.max(0, original.duration - 0.000001);
  original.currentTime = Math.min(scrub.valueAsNumber, lastFrameTime);
});
fields.addEventListener('input', changeRegion);
form.addEventListener('submit', exportVideo);
cancel.addEventListener('click', () => {
  stopWorker();
  clearResult();
  setBusy(false);
  status.textContent = 'Processing canceled.';
  start.focus();
});
overlay.addEventListener('pointerdown', (event) => {
  if (!source || fields.disabled || !event.isPrimary || event.button !== 0) return;
  anchor = { ...framePoint(event), pointerId: event.pointerId };
  overlay.setPointerCapture(event.pointerId);
});
overlay.addEventListener('pointermove', (event) => { if (anchor?.pointerId === event.pointerId) drawBox(event); });
overlay.addEventListener('pointerup', (event) => {
  if (anchor?.pointerId !== event.pointerId) return;
  drawBox(event);
  anchor = null;
});
overlay.addEventListener('lostpointercapture', (event) => { if (anchor?.pointerId === event.pointerId) anchor = null; });
original.addEventListener('error', () => {
  if (!source) return;
  reset();
  error.textContent = 'The original video could not be decoded. Try a different clip.';
});
processed.addEventListener('error', () => {
  if (!result.hidden) failExport('The browser lost the processed preview. Process the video again.');
});
