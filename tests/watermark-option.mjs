import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const elements = new Map();
function element() {
  const classes = new Set();
  return { checked: false, value: '', disabled: false, style: {}, children: [],
    classList: {
      add: (value) => classes.add(value),
      remove: (value) => classes.delete(value),
      toggle: (value, force) => force ? classes.add(value) : classes.delete(value),
      contains: (value) => classes.has(value)
    },
    addEventListener(type, handler) { this[type] = handler; },
    replaceChildren() { this.children = []; },
    removeAttribute(name) { delete this[name]; },
    load() {},
    getContext() { return { putImageData() {} }; }
  };
}
const requests = [];
const revoked = [];
const imageOutput = new Blob(['image output'], { type: 'image/png' });
const videoOutput = new Blob(['video output'], { type: 'video/webm' });
let responseForRequest = () => Response.json({ error: 'Unexpected request' }, { status: 500 });
const context = vm.createContext({
  document: { getElementById(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  } },
  window: { location: { origin: 'https://test.invalid' } },
  setTimeout(callback) { callback(); },
  fetch(url, options) {
    requests.push({ url, options });
    return responseForRequest(url, options);
  },
  URL: class extends URL {
    static createObjectURL() { return 'blob:processed-video'; }
    static revokeObjectURL(url) { revoked.push(url); }
  },
  TextEncoder, Blob, FormData, AbortSignal, Uint8ClampedArray,
  processedImageData: { data: new Uint8ClampedArray([80, 90, 100, 255]), width: 1, height: 1 },
  ImageData: class { constructor(data, width, height) { Object.assign(this, { data, width, height }); } },
  console: { error() {} }
});
const source = fs.readFileSync('public/app.js', 'utf8');
vm.runInContext(source.replace(/\}\)\(\);\s*$/, `
  let maskLoads = 0;
  let failMasks = false;
  ensureMasks = async () => { maskLoads++; if (failMasks) throw new Error('Masks unavailable'); };
  state.masks.set(36, { size: 36, alpha: new Uint8Array(36 * 36).fill(32) });
  detectProfile = () => ({ size: 36, x: 0, y: 0 });
  fileToImageData = async (file) => ({
    imageData: file.imageData || processedImageData,
    canvas: { width: 1, height: 1 },
    ctx: { putImageData(output) { this.output = output; } }
  });
  canvasToPng = async () => new Blob(['png'], { type: 'image/png' });
  setSinglePreview = (original, output) => { globalThis.preview = output; };
  appendBulkPreview = (output) => { globalThis.outputs.push(output); };
  selectBulkPreview = async () => {};
  downloadBlob = (blob, name) => { globalThis.download = { blob, name }; };
  globalThis.api = { state, processFile, handleFiles, setMode,
    get maskLoads() { return maskLoads; },
    set failMasks(value) { failMasks = value; } };
})();`), context);
const { api } = context;
const checkbox = elements.get('removeWatermark');
const synthId = elements.get('removeSynthId');
const fileInput = elements.get('fileInput');
const remove = elements.get('removeButton');
const download = elements.get('downloadButton');
const workspace = elements.get('workspace');
const metadataMode = elements.get('metadataMode');
const device = elements.get('devicePreset');
const status = elements.get('processingStatus');
const file = new File(['image input'], 'original.png', { type: 'image/png' });
file.imageData = { data: new Uint8ClampedArray([120, 130, 140, 255]), width: 1, height: 1 };
const secondFile = new File([file], 'second.png', { type: file.type });
secondFile.imageData = file.imageData;
metadataMode.value = 'set';
device.value = 'custom';
device.input();
assert.equal(elements.get('customMake').classList.contains('hidden'), false);
for (const [id, value] of Object.entries({ customMake: 'Camera Co', customModel: 'Model X',
  locationName: 'Test location', latitude: '-12.5', longitude: '48.25' })) {
  elements.get(id).value = value;
}
const customMetadata = { mode: 'set', make: 'Camera Co', model: 'Model X', location: 'Test location',
  latitude: -12.5, longitude: 48.25 };

async function checkPost(request, input, mode, watermark, synthid, metadata) {
  assert.equal(request.url, '/api/process');
  assert.equal(request.options.method, 'POST');
  const body = request.options.body;
  assert.deepEqual([...body.keys()].sort(), ['file', 'metadata', 'mode', 'synthid', 'watermark']);
  assert.equal(body.get('file').name, input.name);
  assert.equal(body.get('file').type, input.type);
  assert.equal(await body.get('file').text(), await input.text());
  assert.equal(body.get('mode'), mode);
  assert.equal(body.get('watermark'), String(watermark));
  assert.equal(body.get('synthid'), String(synthid));
  assert.deepEqual(JSON.parse(body.get('metadata')), metadata);
}

const original = [...file.imageData.data];
for (const mode of ['single', 'bulk']) {
  api.setMode(mode);
  assert.equal(fileInput.multiple, mode === 'bulk');
  assert.equal(remove.classList.contains('hidden'), true);
  assert.equal(metadataMode.disabled, false);
  checkbox.checked = false;
  synthId.checked = false;
  context.outputs = [];
  const files = mode === 'single' ? [file] : [file, secondFile];
  requests.length = 0;
  await api.handleFiles(files);
  const previews = () => mode === 'single' ? [context.preview] : context.outputs.slice(-2);
  for (const output of previews()) assert.deepEqual([...output.data], original);
  const loads = api.maskLoads;
  checkbox.checked = true;
  await checkbox.change();
  assert.equal(api.maskLoads, loads + 1);
  for (const output of previews()) assert.notDeepEqual([...output.data], original);
  checkbox.checked = false;
  await checkbox.change();
  assert.equal(api.maskLoads, loads + 1, 'metadata-only processing must not load masks');
  for (const output of previews()) assert.deepEqual([...output.data], original, 'toggle off restores original pixels');
  assert.deepEqual([...file.imageData.data], original, 'original must remain unchanged');
  assert.equal(requests.length, 0, 'local photo operations must not upload');
  responseForRequest = () => new Response(imageOutput);
  synthId.checked = true;
  await synthId.change();
  checkbox.checked = true;
  await checkbox.change();
  assert.equal(api.maskLoads, loads + 1, 'server processes visible removal when SynthID is enabled');
  assert.equal(requests.length, files.length * 2);
  for (const [index, input] of files.entries()) {
    await checkPost(requests[index], input, 'image', false, true, customMetadata);
    await checkPost(requests[index + files.length], input, 'image', true, true, customMetadata);
  }
  for (const output of previews()) assert.deepEqual([...output.data], [...context.processedImageData.data]);
  assert.equal(api.state.processing, false);
  assert.equal(checkbox.disabled, false);
}
synthId.checked = false;
api.failMasks = true;
checkbox.checked = true;
await checkbox.change();
assert.match(elements.get('processingStatus').textContent, /Could not process/);
assert.equal(api.state.bulk.length, 0, 'failed processing cannot leave stale downloads');
checkbox.checked = false;
await checkbox.change();
assert.equal(api.state.bulk.length, 2, 'metadata-only processing works even if masks fail');
assert.equal(status.textContent, '');

elements.get('videoMode').click();
assert.equal(remove.classList.contains('hidden'), false);
assert.equal(remove.disabled, true);
assert.equal(metadataMode.disabled, false);
assert.equal(fileInput.multiple, false);
assert.equal(fileInput.accept, 'video/mp4,video/webm');
const clip = new File(['video input'], 'clip.mp4', { type: 'video/mp4' });
requests.length = 0;
fileInput.files = [file];
await fileInput.change();
assert.match(status.textContent, /Choose an MP4 or WebM/);
assert.equal(remove.disabled, true);
fileInput.files = [clip];
await fileInput.change();
assert.equal(remove.disabled, false);
assert.equal(requests.length, 0, 'selecting a video must not start processing');
assert.equal(workspace.classList.contains('hidden'), true);

for (const [watermark, synthid] of [[false, false], [true, false], [false, true], [true, true]]) {
  checkbox.checked = watermark;
  synthId.checked = synthid;
  checkbox.change();
  synthId.change();
  const count = requests.length;
  responseForRequest = () => new Response(videoOutput);
  const processing = remove.click();
  assert.equal(remove.disabled, true);
  assert.equal(metadataMode.disabled, true);
  await remove.click();
  await processing;
  assert.equal(requests.length, count + 1);
  await checkPost(requests[count], clip, 'video', watermark, synthid, customMetadata);
  assert.equal(workspace.classList.contains('hidden'), false);
  await download.click();
  assert.equal(context.download.name, 'clip-clean.webm');
  assert.equal(await context.download.blob.text(), await videoOutput.text());
}

metadataMode.value = 'strip';
metadataMode.input();
assert.equal(device.disabled, true);
assert.equal(workspace.classList.contains('hidden'), true);
assert.equal(revoked.at(-1), 'blob:processed-video');
requests.length = 0;
const jobPath = `/api/process/${'a'.repeat(32)}`;
responseForRequest = (url) => url === '/api/process'
  ? new Response(null, { status: 202, headers: { Location: jobPath } })
  : requests.length === 2 ? new Response(null, { status: 202, headers: { Location: jobPath } }) : new Response(videoOutput);
await remove.click();
await checkPost(requests[0], clip, 'video', true, true, { mode: 'strip' });
assert.deepEqual(requests.slice(1).map(({ url }) => url), [jobPath, jobPath]);
assert.equal(workspace.classList.contains('hidden'), false);

for (const [response, message] of [
  [new Response(null, { status: 202, headers: { Location: 'https://other.invalid/api/job' } }), 'Invalid processing job.'],
  [new Response('not video'), 'Invalid processing result.'],
  [Response.json({ error: 'Unsupported operation' }, { status: 422 }), 'Unsupported operation']
]) {
  requests.length = 0;
  responseForRequest = () => response;
  await remove.click();
  assert.equal(requests.length, 1);
  assert.equal(workspace.classList.contains('hidden'), true);
  assert.equal(status.textContent, message);
  context.download = null;
  await download.click();
  assert.equal(context.download, null, 'failed video processing must not offer a stale download');
}
elements.get('singleMode').click();
assert.equal(workspace.classList.contains('hidden'), true);
assert.equal(remove.classList.contains('hidden'), true);
assert.equal(fileInput.accept, 'image/png,image/jpeg,image/webp');
assert.equal(metadataMode.value, 'strip');
console.log('Photo and video processing controls and API contract passed.');
