export const VIDEO_LIMITS = { bytes: 100 * 1024 ** 2, seconds: 60, longSide: 1920, shortSide: 1080 };

export function videoSizeError(width, height, duration) {
  if (!Number.isFinite(duration) || duration <= 0) return 'This file has no playable video duration.';
  if (duration > VIDEO_LIMITS.seconds) return 'Choose a video no longer than 60 seconds.';
  if (Math.max(width, height) > VIDEO_LIMITS.longSide || Math.min(width, height) > VIDEO_LIMITS.shortSide) {
    return 'Choose a video up to 1920 × 1080 (1080 × 1920 in portrait).';
  }
  if (![width, height].every((side) => Number.isInteger(side) && side >= 16 && side % 2 === 0)) {
    return 'Video width and height must be even and at least 16 pixels.';
  }
  return '';
}

export function validRegion(region, width, height) {
  const { x, y, w, h } = region;
  return [x, y, w, h].every(Number.isInteger) && x >= 0 && y >= 0 && w >= 2 && h >= 2
    && x + w <= width && y + h <= height && w <= width / 2 && h <= height / 2;
}

export function fillVideoRegion(ctx, width, height, { x, y, w, h }) {
  const left = Number(x > 0);
  const top = Number(y > 0);
  const right = Number(x + w < width);
  const bottom = Number(y + h < height);
  const stride = w + left + right;
  const { data: border } = ctx.getImageData(x - left, y - top, stride, h + top + bottom);
  const patch = ctx.createImageData(w, h);

  for (let row = 0; row < h; row += 1) {
    const leftPixel = (row + top) * stride * 4;
    const rightPixel = leftPixel + (stride - 1) * 4;
    const topWeight = top / (row + 1);
    const bottomWeight = bottom / (h - row);
    for (let col = 0; col < w; col += 1) {
      const topPixel = (col + left) * 4;
      const bottomPixel = topPixel + (h + top + bottom - 1) * stride * 4;
      const leftWeight = left / (col + 1);
      const rightWeight = right / (w - col);
      const sum = leftWeight + rightWeight + topWeight + bottomWeight;
      const dest = (row * w + col) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        patch.data[dest + channel] = (border[leftPixel + channel] * leftWeight
          + border[rightPixel + channel] * rightWeight + border[topPixel + channel] * topWeight
          + border[bottomPixel + channel] * bottomWeight) / sum;
      }
      patch.data[dest + 3] = 255;
    }
  }
  ctx.putImageData(patch, x, y);
}
