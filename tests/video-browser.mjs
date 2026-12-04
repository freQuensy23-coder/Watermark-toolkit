import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const tmp = await mkdtemp(join(tmpdir(), 'watermark-video-'));
const files = new Set(['/', '/styles.css', '/app.js', '/video-ui.js', '/video-region.js', '/video-mp4.js', '/video-worker.js',
  '/assets/mediabunny.min.mjs', '/favicon.ico']);
const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript' };
const unexpectedRequests = [];
const server = createServer(async (req, res) => {
  if (!files.has(req.url) || req.method !== 'GET' || req.headers['content-length'] || req.headers['transfer-encoding']) {
    unexpectedRequests.push([req.method, req.url]);
    res.writeHead(400).end();
    return;
  }
  if (req.url === '/favicon.ico') { res.writeHead(204).end(); return; }
  const file = req.url === '/' ? '/index.html' : req.url;
  try {
    const body = await readFile(resolve('public', `.${file}`));
    res.writeHead(200, { 'Content-Type': mime[extname(file)] }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { timeout: 30000, stdio: 'pipe' });
const probe = (file, ...args) => JSON.parse(execFileSync('ffprobe', [
  '-v', 'error', '-of', 'json', ...args, file
], { timeout: 15000, stdio: 'pipe' }));
const markedRegion = { x: 254, y: 138, w: 60, h: 36 };
const trackNames = { video: 'Source video label', audio: 'Source audio label' };

function generate(name, video, audio, { duration = 3, watermark = true, scale = 1 } = {}) {
  const path = join(tmp, name);
  const scene = `color=c=0x304960:s=320x180:r=24:d=${duration}[base];`
    + `testsrc2=s=192x128:r=24:d=${duration}[moving];[base][moving]overlay=0:0`
    + (watermark ? ',drawtext=text=Veo:x=261:y=143:fontsize=22:fontcolor=white' : '')
    + (scale > 1 ? `,scale=iw*${scale}:ih*${scale}` : '');
  const inputs = ['-f', 'lavfi', '-i', scene];
  for (const [i] of audio.entries()) inputs.push('-f', 'lavfi', '-i',
    `aevalsrc=0.16*sin(2*PI*(${330 + i * 110}*t+90*t*t))*gt(mod(t\\,0.7)\\,0.18):s=48000:d=${duration}`);
  const videoOptions = video === 'libx264' ? ['-preset', 'fast', '-crf', '16'] : ['-deadline', 'realtime', '-crf', '10', '-b:v', '900k'];
  const nameTag = extname(name) === '.mp4' ? 'handler_name' : 'title';
  ffmpeg(...inputs, '-map', '0:v', ...audio.flatMap((_, i) => ['-map', `${i + 1}:a`]),
    '-c:v', video, ...videoOptions, ...(audio.length ? ['-c:a', audio[0]] : []), '-pix_fmt', 'yuv420p',
    '-colorspace', 'smpte170m', '-color_primaries', 'smpte170m', '-color_trc', 'smpte170m',
    '-metadata', 'title=Temporary source tag', '-metadata:s:v:0', `${nameTag}=${trackNames.video}`,
    ...(audio.length ? ['-metadata:s:a:0', `${nameTag}=${trackNames.audio}`] : []), path);
  return path;
}

function generateAlpha(codec) {
  const path = join(tmp, `alpha-${codec}.webm`);
  const alpha = 'if(gte(X,W/2),255,if(lt(T,1),255,if(lt(T,2),0,128)))';
  ffmpeg('-f', 'lavfi', '-i', `color=white:s=320x180:r=24:d=3,format=yuva420p,geq=lum=p(X\\,Y):cb=128:cr=128:a='${alpha}'`,
    '-c:v', codec, '-auto-alt-ref', '0', '-b:v', '900k', '-pix_fmt', 'yuva420p', '-colorspace', 'smpte170m',
    '-color_primaries', 'smpte170m', '-color_trc', 'smpte170m', path);
  return path;
}

function verifyAlpha(input, output, codec) {
  const before = ffmpeg('-c:v', codec, '-i', input, '-vf', 'alphaextract,crop=16:16:16:16', '-f', 'rawvideo', '-threads', '1', 'pipe:1');
  const after = decodeCrop(output, '16:16:16:16');
  const opaque = decodeCrop(output, '16:16:192:16');
  const area = 16 * 16;
  assert.equal(before.length, 72 * area);
  assert.equal(after.length, before.length);
  assert.equal(opaque.length, before.length);
  for (let frame = 0; frame < 72; frame += 1) {
    const expected = frame < 24 ? 255 : frame < 48 ? 0 : 128;
    const average = (pixels) => pixels.subarray(frame * area, (frame + 1) * area).reduce((a, b) => a + b, 0) / area;
    assert.ok(Math.abs(average(before) - expected) < 4, `${codec} fixture alpha at frame ${frame}`);
    assert.ok(Math.abs(average(after) - expected) < 8, `${codec} frame ${frame} on black: expected ${expected}, got ${average(after)}`);
    assert.ok(average(opaque) > 247, `${codec} opaque control at frame ${frame}`);
  }
  console.log(`${codec}: all 72 frames composited independently onto black`);
}

function decodeCrop(path, crop, scale = 1) {
  const scaledCrop = crop.split(':').map((part) => Number(part) * scale).join(':');
  return ffmpeg('-i', path, '-map', '0:v:0', '-vf', `crop=${scaledCrop},scale=iw/${scale}:ih/${scale},format=gray`, '-fps_mode', 'passthrough',
    '-f', 'rawvideo', '-threads', '1', 'pipe:1');
}

function mae(a, b) {
  assert.equal(a.length, b.length);
  return a.reduce((total, byte, i) => total + Math.abs(byte - b[i]), 0) / a.length;
}

function audioSimilarity(input, output) {
  const pcm = (path) => ffmpeg('-xerror', '-i', path, '-map', '0:a:0', '-f', 's16le', 'pipe:1');
  const before = pcm(input);
  const after = pcm(output);
  assert.ok(after.length > 280000 && Math.abs(before.length - after.length) < 2400, 'decoded audio duration preserved');
  let best = { correlation: 0, offset: 0 };
  for (let offset = -960; offset <= 960; offset += 2) {
    let dot = 0;
    let inputPower = 0;
    let outputPower = 0;
    for (let i = 1200; i < before.length / 2 - 2400; i += 83) {
      const a = before.readInt16LE(i * 2);
      const b = after.readInt16LE((i + offset) * 2);
      dot += a * b;
      inputPower += a * a;
      outputPower += b * b;
    }
    const correlation = dot / Math.sqrt(inputPower * outputPower);
    if (correlation > best.correlation) best = { correlation, offset };
  }
  assert.ok(best.correlation > .92, `audio signal changed or drifted: ${JSON.stringify(best)}`);
  return best;
}

function verify(input, output, cleanReference, videoCodec, audioCodec, scale) {
  const before = probe(input, '-show_streams', '-show_format');
  const after = probe(output, '-show_streams', '-show_format');
  const video = after.streams.find((s) => s.codec_type === 'video');
  assert.deepEqual(after.streams.map((s) => s.codec_type).sort(), audioCodec ? ['audio', 'video'] : ['video']);
  assert.deepEqual([video.codec_name, video.width, video.height], [videoCodec, 320 * scale, 180 * scale]);
  assert.ok(Math.abs(Number(before.format.duration) - Number(after.format.duration)) < .06, 'duration preserved');
  assert.equal(after.format.tags?.title ?? after.format.tags?.TITLE, undefined, 'source container title not copied');
  const streamName = ({ tags }) => tags?.handler_name ?? tags?.title ?? tags?.TITLE;
  for (const track of before.streams) {
    assert.equal(streamName(track), trackNames[track.codec_type], 'fixture has a source track name');
    const result = after.streams.find((s) => s.codec_type === track.codec_type);
    if (extname(output) === '.webm') assert.equal(streamName(result), undefined, 'WebM track name removed');
    else assert.notEqual(streamName(result), streamName(track), 'MP4 source handler name removed');
  }
  const timestamps = (path) => probe(path, '-select_streams', 'v:0', '-show_frames', '-show_entries',
    'frame=best_effort_timestamp_time').frames.map((frame) => Number(frame.best_effort_timestamp_time));
  const beforePts = timestamps(input);
  const afterPts = timestamps(output);
  assert.equal(beforePts.length, 72);
  assert.equal(afterPts.length, beforePts.length, 'all source frames preserved');
  assert.ok(afterPts.every((pts, i) => Math.abs((pts - afterPts[0]) - (beforePts[i] - beforePts[0])) <= .002), 'frame timing preserved');

  const patchBytes = markedRegion.w * markedRegion.h;
  const crop = `${markedRegion.w}:${markedRegion.h}:${markedRegion.x}:${markedRegion.y}`;
  const original = decodeCrop(input, crop, scale);
  const reference = decodeCrop(cleanReference, crop);
  const edited = decodeCrop(output, crop, scale);
  assert.equal(edited.length, 72 * patchBytes);
  let originalError = 0;
  let editedError = 0;
  for (let offset = 0; offset < edited.length; offset += patchBytes) {
    const end = offset + patchBytes;
    const beforeError = mae(original.subarray(offset, end), reference.subarray(offset, end));
    const afterError = mae(edited.subarray(offset, end), reference.subarray(offset, end));
    assert.ok(beforeError > 12 && afterError < 4, `frame ${offset / patchBytes}: watermark error ${beforeError} → ${afterError}`);
    originalError += beforeError;
    editedError += afterError;
  }
  const outside = decodeCrop(output, '150:80:10:10', scale);
  const outsideError = mae(outside, decodeCrop(input, '150:80:10:10', scale));
  assert.ok(outsideError < 7, `outside image resembles original (luma MAE: ${outsideError})`);
  assert.ok(mae(outside.subarray(0, 12000), outside.subarray(-12000)) > 8, 'output preserves motion');

  if (audioCodec) {
    const stream = after.streams.find((s) => s.codec_type === 'audio');
    assert.deepEqual([stream.codec_name, stream.sample_rate, stream.channels], [audioCodec, '48000', 1]);
    const packets = (path) => probe(path, '-select_streams', 'a:0', '-show_packets', '-show_data_hash', 'sha256',
      '-show_entries', 'packet=pts_time,data_hash').packets;
    const beforeAudio = packets(input);
    const afterAudio = packets(output);
    assert.ok(afterAudio.length > 100 && Math.abs(beforeAudio.length - afterAudio.length) <= 1, 'audio packet count');
    assert.ok(Math.abs((Number(afterAudio[0].pts_time) - afterPts[0]) - (Number(beforeAudio[0].pts_time) - beforePts[0])) < .025,
      'audio/video relative start preserved');
    if (audioCodec === 'aac') assert.deepEqual(afterAudio.map((p) => p.data_hash), beforeAudio.map((p) => p.data_hash));
    const { correlation, offset } = audioSimilarity(input, output);
    console.log(`${audioCodec} waveform correlation ${correlation.toFixed(3)}, offset ${offset} samples at 48 kHz`);
  }
  console.log(`${extname(output)} ${videoCodec}/${audioCodec ?? 'silent'}: ${video.width}×${video.height}, 72 frames; box luma error ${
    (originalError / 72).toFixed(2)} → ${(editedError / 72).toFixed(2)}; ${after.format.duration}s`);
}

async function generateEditTrim(input, trackIndex) {
  const path = join(tmp, `edit-trim-${trackIndex}.mp4`);
  const data = await readFile(input);
  const movie = data.lastIndexOf('moov');
  const header = data.indexOf('mvhd', movie);
  const videoEdit = data.indexOf('elst', header);
  const list = trackIndex === 0 ? videoEdit : data.indexOf('elst', videoEdit + 4);
  assert.ok(movie > 0 && header > movie && list > header);
  assert.equal(data.readUInt32BE(list + 4), 0);
  assert.equal(data.readUInt32BE(list + 8), 1);
  const timescale = data.readUInt32BE(header + 16);
  assert.equal(data.readUInt32BE(list + 12), 3 * timescale);
  data.writeUInt32BE(2 * timescale, list + 12);
  await writeFile(path, data);
  const trackDuration = (...options) => Number(probe(path, ...options, '-select_streams', String(trackIndex),
    '-show_entries', 'stream=duration').streams[0].duration);
  assert.equal(trackDuration(), 2, 'the edit hides a one-second tail');
  assert.ok(trackDuration('-ignore_editlist', '1') >= 3, 'the media still contains the tail');
  assert.equal(Number(probe(path, '-show_format').format.duration), 3, 'the other track keeps the overall duration unchanged');
  return path;
}

let browser;
try {
  const mp4 = generate('veo.mp4', 'libx264', ['aac'], { scale: 4 });
  const trimSource = generate('edit-trim-source.mp4', 'libx264', ['aac']);
  const editTrimClips = await Promise.all([0, 1].map((track) => generateEditTrim(trimSource, track)));
  const opus = generate('opus.webm', 'libvpx-vp9', ['libopus']);
  const silent = generate('silent.webm', 'libvpx', []);
  const vorbis = generate('vorbis.webm', 'libvpx-vp9', ['libvorbis']);
  const reference = generate('reference.mp4', 'libx264', [], { watermark: false });
  const multiAudio = generate('multi.mp4', 'libx264', ['aac', 'aac']);
  const overlong = generate('long.mp4', 'libx264', [], { duration: 61, watermark: false });
  const shortLastFrame = join(tmp, 'short-last-frame.mp4');
  ffmpeg('-f', 'lavfi', '-i', "color=black:s=64x64:r=200:d=1.015,drawbox=c=white:t=fill:enable='eq(n,202)'",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', shortLastFrame);
  const alphaClips = ['libvpx', 'libvpx-vp9'].map((codec) => [generateAlpha(codec), codec]);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    args: ['--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.route('**/*', (route) => {
    if (route.request().url().startsWith(`${origin}/`)) return route.continue();
    unexpectedRequests.push([route.request().method(), route.request().url()]);
    return route.abort();
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.setDefaultTimeout(15000);
  await page.goto(origin);
  await page.locator('#videoMode').click();
  assert.equal(await page.locator('#videoMode').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#imagePanel').isVisible(), false);
  assert.match(await page.locator('#videoPanel').innerText(), /does not detect or remove hidden SynthID/);
  const file = page.locator('#videoFile');
  const editor = page.locator('#videoEditor');
  const download = page.locator('#videoDownload');
  const start = page.locator('#videoExport');
  const waitMessage = (id, pattern) => page.waitForFunction(([selector, source]) =>
    new RegExp(source).test(document.querySelector(selector).textContent), [id, pattern.source]);
  const fillBox = async (region = markedRegion) => {
    for (const [name, value] of Object.entries(region)) await page.locator(`#videoForm [name=${name}]`).fill(String(value));
  };
  const exportClip = async () => {
    await start.click();
    const outcome = await page.waitForFunction(() => document.querySelector('#videoDownload').hasAttribute('href') ? 'ready'
      : document.querySelector('#videoError').textContent || false, null, { timeout: 30000 });
    assert.equal(await outcome.jsonValue(), 'ready');
  };
  const saveDownload = async (name, extension) => {
    const [downloaded] = await Promise.all([page.waitForEvent('download'), download.click()]);
    assert.match(downloaded.suggestedFilename(), new RegExp(`-clean\\.${extension}$`));
    const output = join(tmp, `${name}.${extension}`);
    await downloaded.saveAs(output);
    return output;
  };
  await file.setInputFiles({ name: 'invalid.mov', mimeType: 'video/quicktime', buffer: Buffer.from('not video') });
  await waitMessage('#videoError', /one MP4 or WebM/);
  await file.setInputFiles({ name: 'broken.mp4', mimeType: 'video/mp4', buffer: Buffer.from('not video') });
  await waitMessage('#videoError', /Cannot preview/);
  assert.equal(await download.getAttribute('href'), null);
  await file.setInputFiles(overlong);
  await waitMessage('#videoError', /60 seconds/);
  await file.setInputFiles(multiAudio);
  await editor.waitFor({ state: 'visible' });
  await fillBox();
  await start.click();
  await waitMessage('#videoError', /at most one audio track/);
  assert.equal(await download.getAttribute('href'), null);
  assert.equal(await start.isEnabled(), true);

  for (const clip of editTrimClips) {
    await file.setInputFiles(clip);
    await editor.waitFor({ state: 'visible' });
    await fillBox();
    await start.click();
    const outcome = await page.waitForFunction(() => document.querySelector('#videoDownload').hasAttribute('href') ? 'ready'
      : document.querySelector('#videoError').textContent || false);
    assert.match(await outcome.jsonValue(), /Cannot safely export this MP4 edit list/);
    assert.equal(await download.getAttribute('href'), null);
    assert.equal(await page.locator('#processedVideo').getAttribute('src'), null);
  }

  const opusPackets = probe(opus, '-select_streams', 'a:0', '-show_packets').packets;
  assert.ok(opusPackets.at(-1).side_data_list?.some((data) => data.discard_padding > 0), 'Opus fixture has end padding');
  await file.setInputFiles(opus);
  await editor.waitFor({ state: 'visible' });
  await fillBox();
  await start.click();
  await waitMessage('#videoError', /Cannot safely preserve audio timing in WebM/);
  assert.equal(await download.getAttribute('href'), null);
  assert.equal(await start.isEnabled(), true);

  await file.setInputFiles(vorbis);
  await editor.waitFor({ state: 'visible' });
  await fillBox();
  await start.click();
  await waitMessage('#videoError', /Cannot safely preserve audio timing in WebM/);
  assert.equal(await download.getAttribute('href'), null);

  await file.setInputFiles(shortLastFrame);
  await editor.waitFor({ state: 'visible' });
  await page.locator('#videoScrub').press('End');
  await page.waitForFunction(() => {
    const video = document.querySelector('#originalVideo');
    if (video.seeking || video.readyState < 2) return false;
    const canvas = new OffscreenCanvas(1, 1);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, 1, 1);
    return ctx.getImageData(0, 0, 1, 1).data[0] > 240;
  });

  for (const [index, [input, extension, videoCodec, audioCodec, scale]] of [
    [mp4, 'mp4', 'h264', 'aac', 4],
    [silent, 'webm', 'vp8', null, 1]
  ].entries()) {
    await file.setInputFiles(input);
    await editor.waitFor({ state: 'visible' });
    assert.equal(await download.getAttribute('href'), null);
    assert.equal(await start.isDisabled(), true);
    if (index === 0) {
      await fillBox({ ...markedRegion, w: 641 });
      await waitMessage('#videoError', /half its width/);
      assert.equal(await start.isDisabled(), true);
      const overlay = page.locator('#videoOverlay');
      await overlay.scrollIntoViewIfNeeded();
      const bounds = await overlay.boundingBox();
      const [x, y] = [bounds.x + markedRegion.x * bounds.width / 320, bounds.y + markedRegion.y * bounds.height / 180];
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + markedRegion.w * bounds.width / 320, y + markedRegion.h * bounds.height / 180, { steps: 4 });
      await page.mouse.up();
      for (const [name, value] of Object.entries(markedRegion)) {
        assert.ok(Math.abs(Number(await page.locator(`#videoForm [name=${name}]`).inputValue()) - value * scale) <= 4);
      }
      await fillBox(Object.fromEntries(Object.entries(markedRegion).map(([name, value]) => [name, value * scale])));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.locator('#videoScrub').fill('1.50');
      await page.waitForFunction(() => Math.abs(document.querySelector('#originalVideo').currentTime - 1.5) < .02);
      await page.evaluate(() => {
        document.querySelector('#videoForm').requestSubmit();
        document.querySelector('#videoCancel').click();
      });
      await waitMessage('#videoStatus', /canceled/);
      assert.equal(await download.getAttribute('href'), null);
      assert.equal(await start.isEnabled(), true);
    } else await fillBox();
    await exportClip();
    const preview = page.locator('#processedVideo');
    assert.equal(await preview.evaluate((media) => media.readyState >= 2 && !media.muted), true);
    await preview.evaluate(async (media) => { media.muted = true; await media.play(); });
    await page.waitForFunction(() => document.querySelector('#processedVideo').currentTime >= .2);
    await preview.evaluate((media) => { media.pause(); media.muted = false; });
    const output = await saveDownload(`download-${index}`, extension);
    verify(input, output, reference, videoCodec, audioCodec, scale);
  }
  for (const [input, codec] of alphaClips) {
    await file.setInputFiles(input);
    await editor.waitFor({ state: 'visible' });
    await fillBox();
    await exportClip();
    verifyAlpha(input, await saveDownload(`download-alpha-${codec}`, 'webm'), codec);
  }
  await fillBox({ ...markedRegion, x: 253 });
  assert.equal(await download.getAttribute('href'), null, 'editing clears the previous export');
  await page.locator('#bulkMode').click();
  assert.equal(await page.locator('#videoPanel').isVisible(), false);
  assert.equal(await page.locator('#originalVideo').getAttribute('src'), null);
  assert.equal(await page.locator('#processedVideo').getAttribute('src'), null);
  assert.equal(await page.locator('#fileInput').getAttribute('multiple'), '');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(unexpectedRequests, [], 'video processing must not make non-asset network requests');
  console.log(`Chrome ${browser.version()}: Opus padding rejection, final-frame scrub, file validation, recovery, region UI, cancellation, download cleanup, and local-only requests passed.`);
} finally {
  await browser?.close();
  server.close();
  if (process.env.KEEP_VIDEO_TEST_FILES) console.log(`Video test files: ${tmp}`);
  else await rm(tmp, { recursive: true, force: true });
}
