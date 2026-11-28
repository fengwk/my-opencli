import { constants } from 'node:fs';
import { access, link, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import { CommandExecutionError } from '@jackwener/opencli/errors';

const MAX_BYTES = 64 * 1024 * 1024;
const EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tiff']);
const PNG_DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const expandHome = path => path === '~' || path.startsWith('~/') ? homedir() + path.slice(1) : path;

function isPng(bytes) {
  let idat = null;
  let idatClosed = false;
  let palette = false;
  let colorType, depth;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const data = offset + 8;
    const end = data + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false;
    switch (bytes.toString('latin1', offset + 4, data)) {
      case 'IHDR': {
        if (offset !== 8 || length !== 13) return false;
        const width = bytes.readUInt32BE(data);
        const height = bytes.readUInt32BE(data + 4);
        depth = bytes[data + 8];
        colorType = bytes[data + 9];
        if (!width || !height || width >= 2 ** 31 || height >= 2 ** 31 || !PNG_DEPTHS[colorType]?.includes(depth) ||
            bytes[data + 10] || bytes[data + 11] || bytes[data + 12] > 1) return false;
        break;
      }
      case 'PLTE':
        if (offset === 8 || palette || idat !== null || colorType === 0 || colorType === 4 ||
            length < 3 || length > 768 || length % 3 || (colorType === 3 && length / 3 > 2 ** depth)) return false;
        palette = true;
        break;
      case 'IDAT':
        if (offset === 8 || idatClosed || (colorType === 3 && !palette)) return false;
        idat = (idat ?? 0) + length;
        break;
      case 'IEND':
        return length === 0 && idat > 0 && end + 4 === bytes.length;
      default:
        if (offset === 8) return false;
        if (idat !== null) idatClosed = true;
    }
    offset = end + 4;
  }
  return false;
}

// Container validation only; never decompress raster pixels.
function imageType(bytes) {
  const size = bytes.length;
  const head = bytes.toString('latin1', 0, 8);
  if (head === '\x89PNG\r\n\x1a\n') return isPng(bytes) ? 'image/png' : null;
  if (size >= 10 && head.startsWith('\xff\xd8\xff') && bytes.readUInt16BE(size - 2) === 0xffd9) return 'image/jpeg';
  if (size >= 14 && /^GIF8[79]a/.test(head) && bytes[size - 1] === 0x3b) return 'image/gif';
  if (size >= 20 && head.startsWith('RIFF') && /^WEBPVP8[ LX]$/.test(bytes.toString('latin1', 8, 16)) &&
      bytes.readUInt32LE(4) + 8 === size) return 'image/webp';
  if (size >= 26 && head.startsWith('BM')) {
    const offset = bytes.readUInt32LE(10);
    if (offset >= 14 && offset < size) return 'image/bmp';
  }
  if (size >= 14 && (head.startsWith('II*\x00') || head.startsWith('MM\x00*'))) {
    const offset = head.startsWith('II') ? bytes.readUInt32LE(4) : bytes.readUInt32BE(4);
    if (offset >= 8 && offset <= size - 6) return 'image/tiff';
  }
  return null;
}

async function validateUploadRaster(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Not a bounded regular file');
    const chunks = [];
    let size = 0;
    for await (const chunk of file.createReadStream({ end: MAX_BYTES, autoClose: false })) {
      chunks.push(chunk);
      size += chunk.length;
    }
    if (size !== stat.size || size > MAX_BYTES) throw new Error('Unexpected image size');
    if (!imageType(Buffer.concat(chunks, size))) throw new Error('Not a supported image');
  } finally {
    await file.close();
  }
}

export async function prepareUploads(paths) {
  const uploads = [];
  const names = new Set();
  for (const [index, input] of paths.entries()) {
    let path, name;
    try {
      path = await realpath(expandHome(input));
      name = basename(path);
      if (!EXTENSIONS.has(extname(name).toLowerCase())) throw new Error('Unsupported image extension');
      await validateUploadRaster(path);
    } catch {
      throw new CommandExecutionError(`Input image ${index + 1} is not a readable, supported raster of at most 64 MiB.`,
        'Choose a PNG, JPEG, GIF, WebP, BMP or TIFF file.');
    }
    if (names.has(name)) throw new CommandExecutionError('Input images must have distinct file names.');
    names.add(name);
    uploads.push({ path, name });
  }
  return uploads;
}

export async function prepareDestination(op) {
  try {
    const path = resolve(expandHome(op ?? '.'));
    await mkdir(path, { recursive: true });
    const directory = await realpath(path);
    await access(directory, constants.W_OK | constants.X_OK);
    return directory;
  } catch {
    throw new CommandExecutionError('Choose a writable output directory with --op.');
  }
}

export async function saveImage({ name, bytes }, directory) {
  const mimetype = Buffer.isBuffer(bytes) && bytes.length <= MAX_BYTES && imageType(bytes);
  if (!mimetype) throw new CommandExecutionError('The downloaded image is not a supported raster Buffer of at most 64 MiB.');

  const filename = typeof name === 'string' ? basename(name.replaceAll('\\', '/')) : '';
  const base = basename(filename, extname(filename)).replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^\.+/, '');
  const stem = [...base].slice(0, 56).join('') || 'image';
  const ext = mimetype.split('/')[1];
  const tmp = join(directory, `.slack-image-${randomUUID()}.tmp`);
  try {
    const file = await open(tmp, 'wx', 0o600);
    try {
      try { await file.writeFile(bytes); } finally { await file.close(); }
      for (let i = 0; ; i++) {
        const path = join(directory, `${stem}${i ? `_${i}` : ''}.${ext}`);
        try {
          await link(tmp, path); // Atomic publication without replacing an existing path.
          return { path, bytes: bytes.length, mimetype };
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
    } finally {
      await unlink(tmp).catch(() => {});
    }
  } catch {
    throw new CommandExecutionError('Could not save the image into --op.');
  }
}
