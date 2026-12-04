import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fillVideoRegion, validRegion, videoSizeError } from '../public/video-region.js';

test('video length and dimension limits', () => {
  assert.equal(videoSizeError(1920, 1080, 60), '');
  assert.equal(videoSizeError(1080, 1920, 1), '');
  assert.equal(videoSizeError(1080, 1080, 1), '');
  assert.match(videoSizeError(1920, 1080, 60.01), /60 seconds/);
  for (const [width, height] of [[1440, 1440], [1200, 1100], [1100, 1200], [1922, 1080], [1080, 1922]]) {
    assert.match(videoSizeError(width, height, 1), /1920 × 1080/, `${width} × ${height}`);
  }
  assert.match(videoSizeError(95, 96, 1), /even/);
  assert.match(videoSizeError(96, 96, Infinity), /duration/);
});

test('fixed box bounds, sizes and integer coordinates', () => {
  const corner = { x: 8, y: 8, w: 8, h: 8 };
  assert.equal(validRegion(corner, 16, 16), true);
  for (const change of [{ x: 9 }, { y: -1 }, { x: 0, w: 9 }, { h: 0 }, { h: 2.5 }, { w: NaN }]) {
    assert.equal(validRegion({ ...corner, ...change }, 16, 16), false);
  }
});

test('fill replaces selected pixels only and handles four image edges', () => {
  const width = 16;
  const height = 16;
  const background = [22, 88, 133, 255];
  const marked = [255, 255, 255, 255];
  for (const [x, y] of [[0, 0], [12, 0], [0, 12], [12, 12], [6, 6]]) {
    const w = 4;
    const h = 4;
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i += 1) pixels.set(background, i * 4);
    for (let row = y; row < y + h; row += 1) {
      for (let col = x; col < x + w; col += 1) pixels.set(marked, (row * width + col) * 4);
    }
    const ctx = {
      createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      getImageData(rx, ry, rw, rh) {
        assert.ok(rx >= 0 && ry >= 0 && rx + rw <= width && ry + rh <= height);
        const image = this.createImageData(rw, rh);
        for (let row = 0; row < rh; row += 1) {
          const offset = ((ry + row) * width + rx) * 4;
          image.data.set(pixels.subarray(offset, offset + rw * 4), row * rw * 4);
        }
        return image;
      },
      putImageData({ data, width: rw, height: rh }, rx, ry) {
        assert.deepEqual([rx, ry, rw, rh], [x, y, w, h]);
        for (let row = 0; row < rh; row += 1) {
          const offset = ((ry + row) * width + rx) * 4;
          pixels.set(data.subarray(row * rw * 4, (row + 1) * rw * 4), offset);
        }
      }
    };
    fillVideoRegion(ctx, width, height, { x, y, w, h });
    for (let i = 0; i < pixels.length; i += 4) assert.deepEqual([...pixels.subarray(i, i + 4)], background);
  }
});
