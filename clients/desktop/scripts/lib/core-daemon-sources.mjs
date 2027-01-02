import { secretProtectionUnavailableReason } from './secret-protection-toolchain.mjs';
import { createHash } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const SOURCES_SCHEMA = 2;
const BUFFER_BYTES = 4 * 1024 * 1024;

export function sourcesRecordPath(artifactPath) {
  return `${artifactPath}.sources.json`;
}

export function hashFile(path) {
  const fd = openSync(path, 'r');
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(BUFFER_BYTES);
    let length;
    while ((length = readSync(fd, buffer, 0, buffer.length, null)) > 0)
      hash.update(buffer.subarray(0, length));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function inputKey(root, path) {
  const relativePath = relative(root, path);
  if (relativePath.startsWith('..') || isAbsolute(relativePath)) return path;
  return relativePath.split(sep).join('/');
}

function inputPath(root, key) {
  return isAbsolute(key) ? key : resolve(root, key);
}

export function filesUnder(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'build') files.push(...filesUnder(path));
    } else if (entry.isFile() && entry.name !== '.DS_Store') files.push(path);
  }
  return files;
}

export function metafileInputs(metafile, workingDirectory) {
  return Object.keys(metafile?.inputs ?? {})
    .filter((key) => !/^[^/\\]{2,}:/.test(key))
    .map((key) => resolve(workingDirectory, key));
}

export async function scriptInputs(root, entry) {
  const { build } = await import('esbuild');
  const result = await build({
    entryPoints: [entry],
    absWorkingDir: root,
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    logLevel: 'silent',
  });
  return metafileInputs(result.metafile, root);
}

export function writeSourcesRecord({
  root,
  artifactPath,
  facts,
  inputs,
  startedAtMs,
  companions = [],
  inputDirectories = [],
  secretProtectionUnavailable = null,
}) {
  const recordPath = sourcesRecordPath(artifactPath);
  const hashes = {};
  for (const path of [...new Set(inputs)].sort()) {
    if (statSync(path).mtimeMs >= startedAtMs) {
      rmSync(recordPath, { force: true });
      return { written: false, changed: inputKey(root, path) };
    }
    hashes[inputKey(root, path)] = hashFile(path);
  }
  const directoryInputs = {};
  for (const directory of inputDirectories) {
    const files = filesUnder(directory)
      .map((path) => inputKey(root, path))
      .sort();
    const unrecorded = files.find((key) => !Object.hasOwn(hashes, key));
    if (unrecorded) {
      rmSync(recordPath, { force: true });
      return { written: false, changed: unrecorded };
    }
    directoryInputs[inputKey(root, directory)] = files;
  }
  const record = {
    schema: SOURCES_SCHEMA,
    secretProtectionUnavailable,
    artifactSha256: hashFile(artifactPath),
    facts,
    inputDirectories: directoryInputs,
    companions: Object.fromEntries(
      companions.map((path) => {
        const key = relative(dirname(artifactPath), path).split(sep).join('/');
        if (!companionKey(key) || !lstatSync(path).isFile())
          throw new Error(`Invalid companion output: ${path}`);
        return [key, hashFile(path)];
      }),
    ),
    inputs: Object.fromEntries(
      Object.entries(hashes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  };
  const temporary = `${recordPath}.${process.pid}.${Date.now()}.tmp`;
  let createdTemp = false;
  try {
    const fd = openSync(temporary, 'wx');
    createdTemp = true;
    try {
      writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, recordPath);
    createdTemp = false;
  } catch (error) {
    if (createdTemp) {
      try {
        rmSync(temporary, { force: true });
      } catch {}
    }
    throw error;
  }
  return { written: true, inputs: Object.keys(hashes).length };
}

function isPlainObject(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function companionKey(key) {
  return (
    key.length > 0 &&
    !isAbsolute(key) &&
    !key.includes('\\') &&
    key.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

function readRecord(recordPath) {
  let text;
  try {
    text = readFileSync(recordPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const record = JSON.parse(text);
    if (
      isPlainObject(record) &&
      record.schema === SOURCES_SCHEMA &&
      (record.secretProtectionUnavailable == null ||
        (typeof record.secretProtectionUnavailable === 'string' &&
          record.secretProtectionUnavailable.length > 0)) &&
      /^[a-f0-9]{64}$/.test(record.artifactSha256 ?? '') &&
      isPlainObject(record.facts) &&
      isPlainObject(record.inputDirectories) &&
      Object.values(record.inputDirectories).every(
        (files) =>
          Array.isArray(files) && files.every((key) => typeof key === 'string'),
      ) &&
      isPlainObject(record.companions) &&
      Object.entries(record.companions).every(
        ([key, hash]) =>
          companionKey(key) &&
          typeof hash === 'string' &&
          /^[a-f0-9]{64}$/.test(hash),
      ) &&
      isPlainObject(record.inputs) &&
      Object.keys(record.inputs).length > 0 &&
      Object.values(record.inputs).every(
        (hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash),
      )
    )
      return record;
  } catch {}
  return null;
}

export function recordedInputs({ root, artifactPath }) {
  const record = readRecord(sourcesRecordPath(artifactPath));
  return record
    ? [
        ...Object.keys(record.inputs).map((key) => inputPath(root, key)),
        ...Object.keys(record.companions).map((key) =>
          join(dirname(artifactPath), key),
        ),
      ]
    : [];
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isPlainObject(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}

export function checkSourcesRecord({ root, artifactPath, facts }) {
  try {
    if (!lstatSync(artifactPath).isFile())
      return { state: 'stale', reason: 'is not a regular file' };
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing' };
    throw error;
  }
  const record = readRecord(sourcesRecordPath(artifactPath));
  if (!record)
    return {
      state: 'stale',
      reason: 'has no source record, so its sources are unknown',
    };
  if (
    record.secretProtectionUnavailable &&
    record.secretProtectionUnavailable !== secretProtectionUnavailableReason()
  )
    return {
      state: 'stale',
      reason: 'native vault build prerequisites changed',
    };
  for (const key of new Set([
    ...Object.keys(facts),
    ...Object.keys(record.facts),
  ])) {
    if (canonical(record.facts[key]) !== canonical(facts[key]))
      return {
        state: 'stale',
        reason: `was built for ${key} ${canonical(record.facts[key])}, not ${canonical(facts[key])}`,
      };
  }
  for (const [key, files] of Object.entries(record.inputDirectories)) {
    let current;
    try {
      current = filesUnder(inputPath(root, key))
        .map((path) => inputKey(root, path))
        .sort();
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')
        return { state: 'stale', reason: `input directory ${key} is missing` };
      throw error;
    }
    if (canonical(current) !== canonical(files))
      return {
        state: 'stale',
        reason: `input directory ${key} changed membership`,
      };
  }
  for (const [key, hash] of Object.entries(record.inputs)) {
    let current;
    try {
      current = hashFile(inputPath(root, key));
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')
        return {
          state: 'stale',
          reason: `was built from ${key}, which no longer exists`,
        };
      throw error;
    }
    if (current !== hash)
      return { state: 'stale', reason: `is older than its source ${key}` };
  }
  for (const [key, hash] of Object.entries(record.companions)) {
    const path = join(dirname(artifactPath), key);
    try {
      if (!lstatSync(path).isFile() || hashFile(path) !== hash)
        return {
          state: 'stale',
          reason: `companion ${key} is not the recorded build`,
        };
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')
        return { state: 'stale', reason: `companion ${key} is missing` };
      throw error;
    }
  }
  if (hashFile(artifactPath) !== record.artifactSha256)
    return {
      state: 'stale',
      reason: 'is not the build its source record describes',
    };
  return { state: 'fresh', inputs: Object.keys(record.inputs).length };
}
