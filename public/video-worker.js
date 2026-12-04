import {
  BlobSource, BufferTarget, Conversion, EncodedPacketSink, Input, MP4, WEBM, Mp4OutputFormat, Output, WebMOutputFormat,
  QUALITY_HIGH, canEncodeVideo
} from './assets/mediabunny.min.mjs';
import { readMp4Edits } from './video-mp4.js';
import { fillVideoRegion, validRegion, VIDEO_LIMITS, videoSizeError } from './video-region.js';

class VideoError extends Error {}

class BoundedBufferTarget extends BufferTarget {
  _write(data, position) {
    if (position + data.byteLength > VIDEO_LIMITS.bytes * 2) {
      throw new VideoError('The export is too large. Try a shorter or smaller video.');
    }
    return super._write(data, position);
  }
}

class UnnamedTrackOutput extends Output {
  addVideoTrack(source, metadata) {
    return super.addVideoTrack(source, { ...metadata, name: undefined });
  }

  addAudioTrack(source, metadata) {
    return super.addAudioTrack(source, { ...metadata, name: undefined });
  }
}

async function trackTimingMatches(source, encoded, offset) {
  const [start, end, encodedStart, encodedEnd] = await Promise.all([
    source.getFirstTimestampOrNull(), source.computeDurationOrNull(),
    encoded.getFirstTimestampOrNull(), encoded.computeDurationOrNull()
  ]);
  return [start, end, encodedStart, encodedEnd].every(Number.isFinite)
    && Math.abs(start + offset - encodedStart) <= 0.1 && Math.abs(end + offset - encodedEnd) <= 0.1;
}

async function validateMp4Edits(file, video, audio) {
  try {
    const edits = await readMp4Edits(file);
    for (const track of [video, ...audio]) {
      if (!edits.has(track.id)) throw new Error();
      const edit = edits.get(track.id);
      if (!edit) continue;
      if (edit.lead > 0n) throw new Error();
      const resolution = await track.getTimeResolution();
      const scale = BigInt(edit.timescale);
      const lead = Number((2n * edit.lead * BigInt(resolution) + scale) / (2n * scale));
      const end = Number(edit.duration * BigInt(resolution) / scale);
      if (![lead, end].every(Number.isSafeInteger)) throw new Error();
      let last = -Infinity;
      const packets = new EncodedPacketSink(track);
      for await (const packet of packets.packets(undefined, undefined, { metadataOnly: true })) {
        const start = Math.round(packet.timestamp * resolution) - lead;
        const stop = Math.round((packet.timestamp + packet.duration) * resolution) - lead;
        if (![start, stop].every(Number.isSafeInteger) || start >= end || stop > end
          || (start < 0 && (track === video || lead !== 0 || stop > 0))) throw new Error();
        last = Math.max(last, stop);
      }
      if (last <= 0 || end - last >= Math.ceil(resolution / edit.timescale)) throw new Error();
    }
  } catch {
    throw new VideoError('Cannot safely export this MP4 edit list. Re-encode the trimmed clip first.');
  }
}

async function render({ file, region, width, height }) {
  if (!globalThis.VideoDecoder || !globalThis.VideoEncoder || !globalThis.OffscreenCanvas) {
    throw new VideoError('Video encoding is unavailable. Try a current desktop Chrome or Edge over HTTPS.');
  }
  const input = new Input({ source: new BlobSource(file), formats: [MP4, WEBM] });
  try {
    const format = await input.getFormat().catch(() => null);
    if (!format) throw new VideoError('The file is not a readable MP4 or WebM.');
    const isMp4 = format === MP4;
    const videos = await input.getVideoTracks();
    const audio = await input.getAudioTracks();
    if (videos.length !== 1 || audio.length > 1) {
      throw new VideoError('Use a clip with one video track and at most one audio track.');
    }
    const [video] = videos;
    const [displayWidth, displayHeight, duration, codec, color] = await Promise.all([
      video.getDisplayWidth(), video.getDisplayHeight(), input.computeDuration(), video.getCodec(), video.getColorSpace()
    ]);
    const sizeError = videoSizeError(displayWidth, displayHeight, duration);
    if (sizeError) throw new VideoError(sizeError);
    if (width !== displayWidth || height !== displayHeight || !validRegion(region, width, height)) {
      throw new VideoError('The selection does not match the decoded video dimensions.');
    }
    if (['pq', 'hlg'].includes(color.transfer)) throw new VideoError('HDR video is not supported. Use an SDR clip.');
    const videoCodec = isMp4 ? 'avc' : 'vp8';
    const supportedVideo = isMp4 ? ['avc'] : ['vp8', 'vp9'];
    if (!supportedVideo.includes(codec) || !await video.canDecode()) {
      throw new VideoError('This video codec is not supported. Use H.264 MP4 or VP8/VP9 WebM.');
    }
    const audioCodec = audio.length ? await audio[0].getCodec() : null;
    if (!isMp4 && audio.length) {
      throw new VideoError('Cannot safely preserve audio timing in WebM. Use an H.264/AAC MP4 or a silent WebM.');
    }
    if (audio.length && audioCodec !== 'aac') {
      throw new VideoError('Cannot preserve this audio codec. Use AAC in MP4.');
    }
    if (isMp4) await validateMp4Edits(file, video, audio);
    if (!await canEncodeVideo(videoCodec, { width, height, quality: QUALITY_HIGH })) {
      throw new VideoError('This browser cannot encode the required video codec. Try desktop Chrome or Edge.');
    }
    const ctx = new OffscreenCanvas(width, height).getContext('2d', { alpha: false, willReadFrequently: true });
    if (!ctx) throw new VideoError('The browser could not allocate a canvas. Try a smaller video.');
    const output = new UnnamedTrackOutput({
      format: isMp4 ? new Mp4OutputFormat({ fastStart: false }) : new WebMOutputFormat(),
      target: new BoundedBufferTarget()
    });
    const conversion = await Conversion.init({
      input, output, tags: {},
      audio: audio.length ? { codec: audioCodec } : { discard: true },
      video: {
        codec: videoCodec, quality: QUALITY_HIGH, allowTransformationMetadata: false,
        processedWidth: width, processedHeight: height,
        process(sample) {
          if (sample.displayWidth !== width || sample.displayHeight !== height) {
            throw new VideoError('This clip changes frame geometry or uses an unsupported display transform.');
          }
          ctx.clearRect(0, 0, width, height);
          sample.draw(ctx, 0, 0);
          fillVideoRegion(ctx, width, height, region);
          return ctx.canvas;
        }
      }
    });
    if (audio.some((track) => !conversion.utilizedTracks.includes(track))) {
      throw new VideoError('The audio could not be preserved. No silent copy was exported.');
    }
    if (!conversion.isValid || !conversion.utilizedTracks.includes(video)) {
      throw new VideoError('This browser cannot process the video track. Try a different MP4 or WebM.');
    }
    let lastProgress = -1;
    conversion.onProgress = (fraction) => {
      const percent = Math.floor(fraction * 100);
      if (percent > lastProgress) {
        lastProgress = percent;
        postMessage({ progress: Math.min(percent, 99) });
      }
    };
    await conversion.execute();
    const buffer = output.target.buffer;
    if (!buffer?.byteLength) throw new VideoError('The browser produced an empty export.');
    const blob = new Blob([buffer], { type: isMp4 ? 'video/mp4' : 'video/webm' });
    const encoded = new Input({ source: new BlobSource(blob), formats: [format] });
    try {
      const [encodedVideos, encodedAudio] = await Promise.all([
        encoded.getVideoTracks(), encoded.getAudioTracks()
      ]);
      const [encodedVideo] = encodedVideos;
      const offset = encodedVideo ? await encodedVideo.getFirstTimestamp() - await video.getFirstTimestamp() : NaN;
      if (encodedVideos.length !== 1 || !await trackTimingMatches(video, encodedVideo, offset)) {
        throw new VideoError('The video export is incomplete. Try a different clip.');
      }
      if (encodedAudio.length !== audio.length || (audio.length && (
        await encodedAudio[0].getCodec() !== audioCodec
        || await encodedAudio[0].getNumberOfChannels() !== await audio[0].getNumberOfChannels()
        || !await trackTimingMatches(audio[0], encodedAudio[0], offset)
      ))) {
        throw new VideoError('The audio could not be preserved. No incomplete copy was exported.');
      }
    } finally {
      encoded.dispose();
    }
    return { blob, extension: isMp4 ? 'mp4' : 'webm' };
  } finally {
    input.dispose();
  }
}

self.onmessage = async ({ data }) => {
  try {
    postMessage(await render(data));
  } catch (error) {
    postMessage({ error: error instanceof VideoError ? error.message
      : 'Could not process this video. Try a standard H.264/AAC MP4 or silent VP8 WebM.' });
  }
};
