import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const manifestName = 'manifest.json';
const manifestLimit = 256 * 1024;
const dataLimit = 64 * 1024 * 1024;
const hash = /^[a-f0-9]{64}$/;
const dataFile = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.(?:jsonl?|csv|tsv)(?:\.gz)?$/;

function isPublicSource(value) {
  if (typeof value !== 'string' || value.length > 1024) return false;
  const url = URL.parse(value);
  return !!url && url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
}

async function readArtifact(path, maximum) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > maximum) throw new Error('Invalid author artifact file size or type.');
    const bytes = Buffer.allocUnsafe(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error('An author artifact changed during staging.');
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

async function verifiedPack(directory, paperSha256, copy) {
  const bytes = await readArtifact(join(directory, manifestName), manifestLimit);
  const manifest = JSON.parse(bytes);
  if (manifest?.version !== 1 || manifest.paper_sha256 !== paperSha256 || !hash.test(paperSha256) ||
      !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > 512 ||
      Object.keys(manifest).sort().join(',') !== 'files,paper_sha256,version') {
    throw new Error('Invalid author artifact manifest or paper identity.');
  }
  const files = new Set();
  let size = 0;
  for (const entry of manifest.files) {
    if (!entry || Object.keys(entry).sort().join(',') !== 'byte_count,file,revision,sha256,source' ||
        typeof entry.file !== 'string' || !dataFile.test(entry.file) || entry.file === manifestName || files.has(entry.file) ||
        typeof entry.sha256 !== 'string' || !hash.test(entry.sha256) ||
        typeof entry.revision !== 'string' || !/^[\x20-\x7e]{1,120}$/.test(entry.revision) || !entry.revision.trim() ||
        !isPublicSource(entry.source) || !Number.isSafeInteger(entry.byte_count) || entry.byte_count < 1) {
      throw new Error('Invalid author artifact manifest entry.');
    }
    size += entry.byte_count;
    if (size > dataLimit) throw new Error('Author artifact pack exceeds the transfer limit.');
    files.add(entry.file);
  }
  if (!copy) {
    const entries = await readdir(directory);
    if (entries.length !== files.size + 1 || entries.some(name => name !== manifestName && !files.has(name))) {
      throw new Error('The worker received undeclared author artifact files.');
    }
  }
  for (const entry of manifest.files) {
    const data = await readArtifact(join(directory, entry.file), entry.byte_count);
    if (data.length !== entry.byte_count || createHash('sha256').update(data).digest('hex') !== entry.sha256) {
      throw new Error('Author artifact bytes do not match the approved manifest.');
    }
    await copy?.(entry.file, data);
  }
  await copy?.(manifestName, bytes);
}

export async function stageAuthorArtifacts(catalog, paperSha256, destination, signal) {
  if (!catalog) return undefined;
  signal?.throwIfAborted();
  if (typeof paperSha256 !== 'string' || !hash.test(paperSha256)) throw new Error('Invalid assessment PDF hash.');
  const source = join(catalog, paperSha256);
  const info = await lstat(source).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return undefined;
  if (!info.isDirectory()) throw new Error('The approved author artifact pack must be a regular directory.');
  await mkdir(destination, { mode: 0o700 });
  await verifiedPack(source, paperSha256, (file, data) =>
    writeFile(join(destination, file), data, { flag: 'wx', mode: 0o600, signal }));
  return destination;
}

export function verifyAuthorArtifacts(directory, paperSha256) {
  return verifiedPack(directory, paperSha256);
}
