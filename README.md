# Watermark Toolkit

Client-side image metadata editor and visible-watermark toolkit for images and video.

Live: https://watermark-toolkit.pages.dev

## Modes

- **Single** — process one image, compare before/after, download PNG.
- **Bulk** — process multiple images, preview every processed result, and download the results as one ZIP.
- **Video** — select one clip, scrub to a clear view of the visible Gemini/Veo mark, and draw a box or enter pixel coordinates. Process, preview, and download the result.

## Watermark removal

**Remove watermark** is off by default: images are re-encoded as PNG for metadata editing without applying watermark removal. Enable it for images with a Gemini watermark. The same checkbox applies to Single and Bulk. Changing it reprocesses loaded images from the originals and updates previews and downloads.

Video mode fills a fixed rectangle from neighboring pixels on every frame. Include the whole visible mark, but keep the box tight. This is not automatic detection or motion tracking, and the fill may be noticeable against complex backgrounds. It does not detect or remove hidden SynthID.

### Video formats and limits

- **Input:** SDR MP4 (H.264, optional AAC) or silent WebM (VP8/VP9). MP4 edit lists that cannot be preserved safely and WebM with audio are rejected. One video track; at most one audio track. No subtitle export. Some MP4s with subtitle tracks may be rejected.
- **Output:** MP4 (H.264) or WebM (VP8), matching the input container. Video is re-encoded with transparent pixels composited over black; supported audio is kept in its original codec and copied when possible. An export that loses audio is rejected.
- **Limits:** 60 seconds, 100 MiB, up to 1920 × 1080 (1080 × 1920 in portrait), with even dimensions. The box can cover at most half the frame width and half the height. Export runs in memory and may be slow on some devices. Use a current desktop Chrome or Edge over HTTPS or localhost; codec support varies by device and browser.

## Metadata

Image outputs are re-encoded in the browser. `Strip metadata` leaves the output without source EXIF; `Set metadata` adds the selected GPS and device Make/Model fields. The default location is Tel Aviv, Israel. Video does not use these EXIF controls and does not copy descriptive container tags or source track names.

## Development

```bash
npm ci
npm test
npm run dev
```

Run `npm run test:video` with desktop Chrome, FFmpeg (including `drawtext`, libx264, libvpx, libopus and libvorbis), and ffprobe for the local browser export tests. Set `CHROME_PATH` for a nonstandard Chrome installation. Set `KEEP_VIDEO_TEST_FILES=1` to retain the generated clips and actual browser downloads.

## CI/CD

Every push to `main` runs tests, obtains a short-lived GitHub OIDC token, triggers the Cloudflare Pages deployment relay, then verifies that both the immutable deployment URL and production alias serve the exact commit SHA through the Worker runtime.

No long-lived Cloudflare deployment credential is stored in GitHub.

## Privacy

Images and videos are processed in the browser. Files are not uploaded to the Worker or third-party services.

## License

Application code is MIT licensed; see `THIRD_PARTY_NOTICES.md` for the upstream mask assets and video library.
