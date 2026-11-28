import { mkdtemp, mkdir, readFile, readdir, readlink, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepareDestination, prepareUploads, saveImage } from '../src/files.js';

function chunk(tag, payload = Buffer.alloc(0)) {
  const bytes = Buffer.alloc(12 + payload.length);
  bytes.writeUInt32BE(payload.length);
  bytes.write(tag, 4);
  payload.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

function png(data = deflateSync(Buffer.from([0, 0]))) {
  const ihdr = Buffer.from('00000001000000010800000000', 'hex');
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', data), chunk('IEND')]);
}

let dir;
beforeEach(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), 'slack-image-test-'))); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('prepareUploads', () => {
  it('returns resolved reference paths and refuses ambiguous basenames', async () => {
    const original = join(dir, 'valid.PNG');
    const alias = join(dir, 'alias.png');
    await writeFile(original, png());
    await symlink(original, alias);
    expect(await prepareUploads([alias])).toEqual([{ path: original, name: 'valid.PNG' }]);
    await mkdir(join(dir, 'other'));
    const duplicate = join(dir, 'other', 'valid.PNG');
    await writeFile(duplicate, png());
    await expect(prepareUploads([alias, duplicate])).rejects.toThrow('distinct file names');
  });

  // A supported extension does not exempt an upload from container and size checks.
  it('rejects corrupt, empty-IDAT, non-raster and oversized input', async () => {
    const input = join(dir, 'input.png');
    const corrupt = png();
    corrupt[corrupt.length - 1] ^= 1;
    for (const data of [corrupt, png(Buffer.alloc(0)), Buffer.from('<svg/>')]) {
      await writeFile(input, data);
      await expect(prepareUploads([input])).rejects.toThrow(/supported raster/);
    }
    await truncate(input, 64 * 1024 * 1024 + 1);
    await expect(prepareUploads([input])).rejects.toThrow('64 MiB');
  });
});

describe('saveImage', () => {
  // Existing files and dangling symlinks must survive even when two saves compete for the next name.
  it('publishes same-named images without replacing existing entries', async () => {
    const out = await prepareDestination(join(dir, 'out'));
    const original = join(out, '图.png');
    const alias = join(out, '图_1.png');
    const missing = join(dir, 'missing');
    await writeFile(original, 'keep');
    await symlink(missing, alias);
    const images = [png(), png(deflateSync(Buffer.from([0, 1])))];
    const results = await Promise.all(images.map(bytes => saveImage({ name: '图.png', bytes }, out)));
    expect(results.map(({ path }) => path).sort()).toEqual([join(out, '图_2.png'), join(out, '图_3.png')]);
    for (const [index, { path, bytes, mimetype }] of results.entries()) {
      expect({ bytes, mimetype }).toEqual({ bytes: images[index].length, mimetype: 'image/png' });
      expect(await readFile(path)).toEqual(images[index]);
    }
    expect(await readFile(original, 'utf8')).toBe('keep');
    expect(await readlink(alias)).toBe(missing);
    expect((await readdir(out)).sort()).toEqual(['图.png', '图_1.png', '图_2.png', '图_3.png']);
  });

  // Neither directory segments nor the claimed file extension control the published path.
  it('confines sanitized names to --op and uses the detected extension', async () => {
    const out = await prepareDestination(join(dir, 'out'));
    const bytes = png();
    const result = await saveImage({ name: '../..\\.a b\x00.jpg', bytes }, out);
    expect(result).toEqual({ path: join(out, 'a_b_.png'), bytes: bytes.length, mimetype: 'image/png' });
    expect(await readdir(dir)).toEqual(['out']);
    expect(await readdir(out)).toEqual(['a_b_.png']);
  });

  // A valid JPEG signature and trailer isolate the size limit from the format check.
  it('rejects invalid or oversized buffers without leaving output', async () => {
    const corrupt = png();
    corrupt[corrupt.length - 1] ^= 1;
    const oversized = Buffer.alloc(64 * 1024 * 1024 + 1);
    oversized.set([0xff, 0xd8, 0xff]);
    oversized.set([0xff, 0xd9], oversized.length - 2);
    for (const bytes of [corrupt, Buffer.from('<html>not an image</html>'), new Uint8Array(png()), oversized]) {
      await expect(saveImage({ name: 'download.png', bytes }, dir)).rejects.toThrow(/supported raster.*64 MiB/);
    }
    expect(await readdir(dir)).toEqual([]);
  });
});
