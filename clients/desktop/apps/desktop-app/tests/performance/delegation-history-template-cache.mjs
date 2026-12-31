import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';

const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function ownedEntry(
  target,
  info = lstatSync(target, { throwIfNoEntry: false }),
) {
  return info?.isDirectory() &&
    (!process.getuid || info.uid === process.getuid()) &&
    (process.platform === 'win32' || (info.mode & 0o777) === 0o700) &&
    realpathSync(target) === target
    ? info
    : undefined;
}

export function validateDelegationHistoryTemplateCache(directory) {
  if (!ownedEntry(directory))
    throw new Error(
      `Delegation history cache ${directory} must be a private canonical directory owned by this user`,
    );
  assertTrustedDirectoryAncestry(path.dirname(directory));
}

function matchesIdentity({ directory, dev, ino }) {
  const info = ownedEntry(directory);
  return Boolean(info) && info.dev === dev && info.ino === ino;
}

function privateDirectoryCheck(directory) {
  const identity = ownedEntry(directory);
  if (!identity)
    throw new Error(`Cannot own delegation history path: ${directory}`);
  const entry = { directory, dev: identity.dev, ino: identity.ino };
  const verify = () => {
    if (!lstatSync(directory, { throwIfNoEntry: false })) return false;
    if (!matchesIdentity(entry))
      throw new Error(`Delegation history path was replaced: ${directory}`);
    return true;
  };
  return { entry, verify };
}

function removePrivateDirectory(directory) {
  rmSync(directory, { recursive: true, force: true });
}

function assertTrustedDirectoryAncestry(root) {
  const canonicalRoot = realpathSync(root);
  for (let ancestor = canonicalRoot; ; ancestor = path.dirname(ancestor)) {
    const { uid, mode } = lstatSync(ancestor);
    if (
      (process.getuid && uid !== 0 && uid !== process.getuid()) ||
      ((mode & 0o022) !== 0 && (mode & 0o1000) === 0)
    )
      throw new Error(`Delegation history parent can be replaced: ${ancestor}`);
    if (path.dirname(ancestor) === ancestor) return canonicalRoot;
  }
}

function makePrivateDirectory(root, prefix) {
  const directory = mkdtempSync(
    path.join(assertTrustedDirectoryAncestry(root), prefix),
  );
  const { entry, verify } = privateDirectoryCheck(directory);
  return {
    directory,
    entry,
    verify,
    dispose: () => {
      if (verify()) removePrivateDirectory(directory);
    },
  };
}

export function createDelegationHistoryTemplateCache(cacheRoot) {
  return makePrivateDirectory(cacheRoot, 'canopy-perf-delegation-history-');
}

export function createDelegationHistorySampleDirectories(dataRoot) {
  const parent = makePrivateDirectory(
    dataRoot,
    'canopy-perf-delegation-heavy-history-',
  );
  const data = path.join(parent.directory, 'data');
  const secure = `${data}-secure`;
  let sample;
  try {
    mkdirSync(data, { mode: 0o700 });
    sample = privateDirectoryCheck(data);
    mkdirSync(secure, { mode: 0o700 });
  } catch (error) {
    if (parent.verify() && sample?.verify()) removePrivateDirectory(data);
    if (parent.verify() && readdirSync(parent.directory).length === 0)
      rmdirSync(parent.directory);
    throw error;
  }
  const secureSample = privateDirectoryCheck(secure);
  return {
    paths: [data, secure],
    identities: [sample.entry, secureSample.entry, parent.entry],
    dispose() {
      if (!parent.verify()) return;
      secureSample.verify();
      if (sample.verify()) removePrivateDirectory(data);
      if (parent.verify() && secureSample.verify())
        removePrivateDirectory(secure);
      if (parent.verify()) rmdirSync(parent.directory);
    },
  };
}

export function watchDelegationHistoryExit(entries, onSignal) {
  const report = () => {
    const owned = [];
    const unverified = [];
    for (const entry of entries().filter(Boolean)) {
      try {
        if (!lstatSync(entry.directory, { throwIfNoEntry: false })) continue;
        if (matchesIdentity(entry)) {
          owned.push(entry.directory);
          continue;
        }
      } catch {
        // An unreadable entry is also unverified.
      }
      unverified.push(entry.directory);
    }
    const safe = owned.filter(
      (directory) =>
        !unverified.some(
          (entry) =>
            entry.startsWith(directory + path.sep) ||
            directory.startsWith(entry + path.sep),
        ),
    );
    if (safe.length)
      console.error(
        `[perf] Retained delegation history paths (remove after processes stop): ${safe.join(', ')}`,
      );
    if (unverified.length)
      console.error(
        `[perf] Delegation history path identity unverified (inspect only): ${unverified.join(', ')}`,
      );
  };
  process.once('exit', report);
  for (const signal of signals) process.on(signal, onSignal);
  return (retain = false) => {
    for (const signal of signals) process.off(signal, onSignal);
    process.off('exit', report);
    if (retain) report();
  };
}
