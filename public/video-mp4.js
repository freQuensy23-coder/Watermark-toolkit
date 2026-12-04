function boxAt(data, offset, end) {
  if (end - offset < 8) throw new Error('Invalid MP4 box header');
  let size = data.getUint32(offset);
  const type = String.fromCharCode(...new Uint8Array(data.buffer, data.byteOffset + offset + 4, 4));
  let headerSize = 8;
  if (size === 1) {
    headerSize = 16;
    if (end - offset < headerSize) throw new Error('Invalid extended MP4 box header');
    size = Number(data.getBigUint64(offset + 8));
  } else if (size === 0) {
    size = end - offset;
  }
  if (!Number.isSafeInteger(size) || size < headerSize || size > end - offset) {
    throw new Error('Invalid MP4 box size');
  }
  return { type, start: offset + headerSize, end: offset + size };
}

function* boxes(data, start = 0, end = data.byteLength) {
  for (let offset = start; offset < end;) {
    const box = boxAt(data, offset, end);
    yield box;
    offset = box.end;
  }
}

function oneBox(entries, type) {
  const matches = entries.filter((entry) => entry.type === type);
  if (matches.length > 1) throw new Error(`Duplicate MP4 ${type} box`);
  return matches[0];
}

function headerValue(data, box) {
  if (!box || box.end - box.start < 16) throw new Error('Missing MP4 track or movie header');
  const version = data.getUint8(box.start);
  const offset = box.start + (version === 1 ? 20 : 12);
  if (version > 1 || offset + 4 > box.end) throw new Error('Invalid MP4 track or movie header');
  const value = data.getUint32(offset);
  if (!value) throw new Error('Invalid MP4 track ID or movie timescale');
  return value;
}

function editRange(data, { start, end }, timescale) {
  if (end - start < 8) throw new Error('Invalid MP4 edit list');
  const version = data.getUint8(start);
  const count = data.getUint32(start + 4);
  const entrySize = version === 1 ? 20 : 12;
  if (version > 1 || (data.getUint32(start) & 0xffffff) || count < 1 || count > 2
    || end - start !== 8 + count * entrySize) throw new Error('Unsupported MP4 edit list');

  let lead = 0n;
  let duration;
  for (let i = 0; i < count; i += 1) {
    const offset = start + 8 + i * entrySize;
    const length = version === 1 ? data.getBigUint64(offset) : BigInt(data.getUint32(offset));
    const mediaTime = version === 1 ? data.getBigInt64(offset + 8) : BigInt(data.getInt32(offset + 4));
    if (data.getUint32(offset + entrySize - 4) !== 0x10000 || length === 0n
      || length > BigInt(Number.MAX_SAFE_INTEGER) || mediaTime > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Unsupported MP4 edit list entry');
    }
    if (count === 2 && i === 0 && mediaTime === -1n) lead = length;
    else if (i === count - 1 && mediaTime >= 0n) duration = length;
    else throw new Error('Unsupported MP4 edit list sequence');
  }
  return { lead, duration, timescale };
}

export async function readMp4Edits(file) {
  let movie;
  for (let offset = 0; offset < file.size;) {
    const header = new DataView(await file.slice(offset, offset + 16).arrayBuffer());
    const box = boxAt(header, 0, file.size - offset);
    if (box.type === 'moov') {
      if (movie) throw new Error('Duplicate MP4 movie box');
      movie = new DataView(await file.slice(offset + box.start, offset + box.end).arrayBuffer());
    }
    offset += box.end;
  }
  if (!movie) throw new Error('Missing MP4 movie box');
  const children = [...boxes(movie)];
  const timescale = headerValue(movie, oneBox(children, 'mvhd'));
  const edits = new Map();
  for (const track of children.filter(({ type }) => type === 'trak')) {
    const entries = [...boxes(movie, track.start, track.end)];
    const id = headerValue(movie, oneBox(entries, 'tkhd'));
    if (edits.has(id)) throw new Error('Duplicate MP4 track ID');
    const edit = oneBox(entries, 'edts');
    if (oneBox(entries, 'elst')) throw new Error('Misplaced MP4 edit list');
    const list = edit && oneBox([...boxes(movie, edit.start, edit.end)], 'elst');
    if (edit && !list) throw new Error('Missing MP4 edit list');
    edits.set(id, list ? editRange(movie, list, timescale) : null);
  }
  return edits;
}
