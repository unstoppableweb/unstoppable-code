/**
 * Shared release-path containment, Windows name-equivalence, per-output
 * ownership, and pure-JS link/reparse-point refusal helpers for Windows ARM64
 * CLI/daemon/archive builds and the pinned Node runtime cache.
 *
 * Named build-script limit: component-by-component `lstatSync` checks refuse
 * pre-existing symlinks, Windows directory junctions, non-regular entries, and
 * unowned paths before each read, write, rename, or prune, and do not protect
 * against concurrent filesystem changes by an actor who already has write
 * access to the checkout (no privilege is gained because that actor can modify
 * the build script itself). This limit is separate from the existing cached
 * Node check-to-use limit, and neither limit is expanded here.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  DAEMON_BUNDLED_PIPELINES_DIRECTORY,
  STAGED_RUNTIME_MODULES,
} from '../../packages/core-platform/src/execution-host/daemon-payload.ts';
import { sanitizeDiagnosticText } from './diagnostic-text.mjs';

const ROLE_SUBPATHS = Object.freeze({
  'dist-cli': Object.freeze(['dist', 'cli']),
  'staged-cli-arm64': Object.freeze(['.cache', 'cli', 'win32-arm64']),
  'staged-bin-arm64': Object.freeze(['.cache', 'bin', 'win32-arm64']),
  'staged-bin-x64': Object.freeze(['.cache', 'bin', 'win32-x64']),
  'packaged-resources-arm64': Object.freeze([
    'dist',
    'win-arm64-unpacked',
    'resources',
  ]),
  'dist-legal': Object.freeze(['dist', 'legal']),
  'pinned-node-cache': Object.freeze([]),
  'daemon-pipelines-output': Object.freeze([]),
  'stage-dir': Object.freeze([]),
  'archive-release-root': Object.freeze([]),
});

const WINDOWS_RESERVED_DEVICE =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export const STAGED_CLI_RECEIPT_FILE = '.staged-cli-receipt.json';

const OLLAMA_OWNED_NAMES = new Set([
  'ollama',
  'ollama.exe',
  'ollama-bin',
  '.ollama-version',
  '.ollama-files.json',
]);

// `code-graph` ownership covers every staged runtime package, Copilot SDK
// included (CAN-10638).
const CODE_GRAPH_MODULE_KEYS = Object.freeze(
  STAGED_RUNTIME_MODULES.map((name) => `node_modules/${name.toLowerCase()}`),
);
const PIPELINES_SUBTREE_KEY =
  DAEMON_BUNDLED_PIPELINES_DIRECTORY.join('/').toLowerCase();

let publishCounter = 0;

function releasePathError(message, manualClearDir = null) {
  const sanitized = sanitizeDiagnosticText(message);
  if (!manualClearDir) return new Error(sanitized);
  const suffix = `; remove ${sanitizeDiagnosticText(manualClearDir)} manually and retry.`;
  return new Error(
    sanitized.endsWith(suffix) ? sanitized : `${sanitized}${suffix}`,
  );
}

function resolveAnchorSegments(
  anchorRoot,
  anchoredRoot,
  label,
  manualClearDir,
) {
  if (anchorRoot == null) return null;
  if (typeof anchorRoot !== 'string' || anchorRoot.length === 0) {
    throw releasePathError(`Invalid anchor root for ${label}`, manualClearDir);
  }
  const anchor = resolve(anchorRoot);
  const rel = relative(anchor, anchoredRoot);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw releasePathError(
      `Trusted root escapes anchor root in ${label}: ${anchoredRoot}`,
      manualClearDir,
    );
  }
  return {
    anchor,
    segments: rel === '' ? [] : rel.split(sep).filter(Boolean),
  };
}

export function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Canonical Windows name-equivalence key for collision and ownership checks:
 * normalized slash separators, stripped trailing dots/spaces per segment, and
 * ASCII case-folding.
 */
export function windowsNameEquivalenceKey(relativeName) {
  if (typeof relativeName !== 'string') return '';
  return relativeName
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.replace(/[. ]+$/, '').toLowerCase())
    .join('/');
}

/**
 * Validates a caller-supplied relative path beneath a trusted output root.
 * Rejects absolute paths, drive/ADS colons, NUL bytes, traversal segments,
 * trailing dots/spaces, and Windows reserved device names.
 */
export function validateRelativeReleasePath(
  relativeName,
  label = 'release path',
) {
  if (typeof relativeName !== 'string' || relativeName.length === 0) {
    throw releasePathError(`Invalid empty ${label}`);
  }
  if (
    relativeName.includes('\0') ||
    isAbsolute(relativeName) ||
    /^[\\/]|[\\/]$/.test(relativeName) ||
    /^[a-zA-Z]:/.test(relativeName)
  ) {
    throw releasePathError(`Unsafe ${label}: ${relativeName}`);
  }
  const segments = relativeName.split(/[\\/]/);
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      segment.includes(':') ||
      /[. ]$/.test(segment) ||
      WINDOWS_RESERVED_DEVICE.test(segment)
    ) {
      throw releasePathError(`Unsafe segment in ${label}: ${relativeName}`);
    }
  }
  return {
    segments,
    normalized: segments.join('/'),
    equivalenceKey: segments.map((s) => s.toLowerCase()).join('/'),
  };
}

export function isOllamaOwnedRelativePath(relativeName) {
  const { equivalenceKey } = validateRelativeReleasePath(
    relativeName,
    'Ollama manifest entry',
  );
  return (
    OLLAMA_OWNED_NAMES.has(equivalenceKey) ||
    equivalenceKey.startsWith('ollama-bin/')
  );
}

export function reservedDistCliKeys(cliExeName) {
  return new Set(
    [
      cliExeName,
      'canopy-process-identity.exe',
      'core-owned-child.node',
      'index.bundle.js',
      'sea-config.json',
      'sea-prep.blob',
      'resources',
      'node_modules',
    ].map((name) => windowsNameEquivalenceKey(name)),
  );
}

export function isReservedDistCliName(relativeName, cliExeName) {
  const key = windowsNameEquivalenceKey(relativeName);
  const top = key.split('/')[0] ?? '';
  return reservedDistCliKeys(cliExeName).has(top);
}

function isWithinSubtreeKey(key, subtreeKey) {
  return key === subtreeKey || key.startsWith(`${subtreeKey}/`);
}

function isCodeGraphOwnedKey(key, allowNativeTsRemoval = false) {
  if (isWithinSubtreeKey(key, 'resources/code-graph')) return true;
  if (CODE_GRAPH_MODULE_KEYS.some((mod) => isWithinSubtreeKey(key, mod))) {
    return true;
  }
  if (
    allowNativeTsRemoval &&
    isWithinSubtreeKey(key, 'node_modules/@typescript/native')
  ) {
    return true;
  }
  return false;
}

function assertOwnershipPolicy(role, relativeName, options) {
  const { ownership, cliExeName, allowNativeTsRemoval = false } = options;
  if (!ownership || !relativeName) return;
  const { equivalenceKey } = validateRelativeReleasePath(
    relativeName,
    `${role} path`,
  );

  if (ownership === 'ollama-cleanup') {
    if (role !== 'dist-cli' || !isOllamaOwnedRelativePath(relativeName)) {
      throw releasePathError(
        `Refusing unowned Ollama cleanup path outside dist/cli Ollama set: ${relativeName}`,
      );
    }
    return;
  }

  if (ownership === 'code-graph') {
    if (!isCodeGraphOwnedKey(equivalenceKey, allowNativeTsRemoval)) {
      throw releasePathError(
        `Refusing path outside managed code-graph runtime roots: ${relativeName}`,
      );
    }
    return;
  }

  if (ownership === 'daemon-pipelines') {
    if (!isWithinSubtreeKey(equivalenceKey, PIPELINES_SUBTREE_KEY)) {
      throw releasePathError(
        `Refusing path outside daemon bundled pipelines subtree: ${relativeName}`,
      );
    }
    return;
  }

  if (ownership === 'bundled-bin') {
    if (!cliExeName) {
      throw releasePathError(
        'Missing cliExeName for bundled-bin ownership check',
      );
    }
    if (isReservedDistCliName(relativeName, cliExeName)) {
      throw releasePathError(
        `Refusing bundled entry colliding with reserved publisher-owned path: ${relativeName}`,
      );
    }
    return;
  }

  if (ownership === 'staged-cli-arm64') {
    if (!cliExeName) {
      throw releasePathError(
        'Missing cliExeName for staged-cli-arm64 ownership check',
      );
    }
    const allowedFiles = new Set([
      windowsNameEquivalenceKey(cliExeName),
      'canopy-process-identity.exe',
      'core-owned-child.node',
      STAGED_CLI_RECEIPT_FILE,
    ]);
    if (
      !allowedFiles.has(equivalenceKey) &&
      !isCodeGraphOwnedKey(equivalenceKey, allowNativeTsRemoval)
    ) {
      throw releasePathError(
        `Refusing unowned path in .cache/cli/win32-arm64: ${relativeName}`,
      );
    }
    return;
  }

  if (ownership === 'pinned-node-cache') {
    const parts = equivalenceKey.split('/');
    const allowedLeaf = new Set([
      'node.exe',
      'node',
      '.node-distribution.json',
      'license',
    ]);
    const validVersion = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(
      parts[0] ?? '',
    );
    const validTarget =
      parts.length === 1 ||
      /^(darwin|linux|win32)-(x64|arm64)$/.test(parts[1] ?? '');
    const validLeaf =
      parts.length <= 2 ||
      (parts.length === 3 && allowedLeaf.has(parts[2])) ||
      (parts.length >= 3 && parts[2].startsWith('.node-runtime-'));
    if (!validVersion || !validTarget || !validLeaf) {
      throw releasePathError(
        `Refusing unowned pinned Node cache path: ${relativeName}`,
      );
    }
  }
}

function lstatOptional(path, label, manualClearDir = null) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw releasePathError(
      `Failed to inspect ${label} at ${path}: ${error?.message ?? String(error)}`,
      manualClearDir,
    );
  }
}

function assertNotLinkOrNonDir(stat, path, label, manualClearDir = null) {
  if (stat.isSymbolicLink()) {
    throw releasePathError(
      `Refusing symlink or directory junction in ${label}: ${path}`,
      manualClearDir,
    );
  }
  if (!stat.isDirectory()) {
    throw releasePathError(
      `Expected directory in ${label}: ${path}`,
      manualClearDir,
    );
  }
}

/**
 * Resolves `(trustedRoot, role, relativeName)` without accepting pre-joined
 * paths, checking `trustedRoot` and every existing ancestor/leaf with
 * `lstatSync` to refuse symlinks, Windows directory junctions, and unexpected
 * entry types.
 */
export function resolveOwnedReleasePath(
  trustedRoot,
  role,
  relativeName = '',
  options = {},
) {
  const roleSubpaths = ROLE_SUBPATHS[role];
  if (!roleSubpaths) {
    throw releasePathError(`Unknown release path role: ${String(role)}`);
  }
  if (typeof trustedRoot !== 'string' || trustedRoot.length === 0) {
    throw releasePathError(`Invalid trusted root for ${role}`);
  }
  const {
    mustExist = false,
    expectedKind = 'any',
    manualClearDir = null,
    label = role,
    allowMissingRoot = false,
    anchorRoot = null,
  } = options;

  const anchoredRoot = resolve(trustedRoot);
  const anchorInfo = resolveAnchorSegments(
    anchorRoot,
    anchoredRoot,
    label,
    manualClearDir,
  );
  const startRoot = anchorInfo ? anchorInfo.anchor : anchoredRoot;
  const startStat = lstatOptional(
    startRoot,
    `${label} ${anchorInfo ? 'anchor' : 'root'}`,
    manualClearDir,
  );
  if (startStat === null && !allowMissingRoot) {
    throw releasePathError(
      `Missing trusted ${anchorInfo ? 'anchor' : 'root'} directory for ${label}: ${startRoot}`,
      manualClearDir,
    );
  }
  if (startStat !== null) {
    assertNotLinkOrNonDir(startStat, startRoot, label, manualClearDir);
  }
  let current = startRoot;
  let existing = startStat !== null;
  let currentStat = startStat;
  for (const segment of [...(anchorInfo?.segments ?? []), ...roleSubpaths]) {
    current = join(current, segment);
    if (!existing) continue;
    const stat = lstatOptional(current, label, manualClearDir);
    if (stat === null) {
      existing = false;
      currentStat = null;
      continue;
    }
    assertNotLinkOrNonDir(stat, current, label, manualClearDir);
    currentStat = stat;
  }
  if (anchorInfo && !existing && !allowMissingRoot) {
    throw releasePathError(
      `Missing trusted root directory for ${label}: ${anchoredRoot}`,
      manualClearDir,
    );
  }
  const roleRoot = current;

  let segments = [];
  let normalized = '';
  if (relativeName !== '') {
    const parsed = validateRelativeReleasePath(relativeName, label);
    segments = parsed.segments;
    normalized = parsed.normalized;
    assertOwnershipPolicy(role, normalized, options);
  }

  for (let index = 0; index < segments.length; index += 1) {
    const isLeaf = index === segments.length - 1;
    current = join(current, segments[index]);
    if (!existing) continue;
    const stat = lstatOptional(current, label, manualClearDir);
    if (stat === null) {
      existing = false;
      currentStat = null;
      continue;
    }
    if (stat.isSymbolicLink()) {
      throw releasePathError(
        `Refusing symlink or directory junction in ${label}: ${current}`,
        manualClearDir,
      );
    }
    if (!isLeaf) {
      if (!stat.isDirectory()) {
        throw releasePathError(
          `Expected directory ancestor in ${label}: ${current}`,
          manualClearDir,
        );
      }
    } else if (!stat.isFile() && !stat.isDirectory()) {
      throw releasePathError(
        `Refusing non-regular entry in ${label}: ${current}`,
        manualClearDir,
      );
    }
    currentStat = stat;
  }

  const resolvedFull = resolve(current);
  const relFromRole = relative(roleRoot, resolvedFull);
  if (relFromRole.startsWith('..') || isAbsolute(relFromRole)) {
    throw releasePathError(
      `Resolved path escapes ${label} root: ${resolvedFull}`,
      manualClearDir,
    );
  }

  if (mustExist && currentStat === null) {
    throw releasePathError(
      `ENOENT: missing ${label} entry ${normalized || role}: ${resolvedFull}`,
      manualClearDir,
    );
  }
  if (currentStat !== null) {
    if (expectedKind === 'file' && !currentStat.isFile()) {
      throw releasePathError(
        `Expected regular file in ${label}: ${resolvedFull}`,
        manualClearDir,
      );
    }
    if (expectedKind === 'dir' && !currentStat.isDirectory()) {
      throw releasePathError(
        `Expected directory in ${label}: ${resolvedFull}`,
        manualClearDir,
      );
    }
  }

  return {
    root: anchoredRoot,
    roleRoot,
    relativePath: normalized,
    fullPath: resolvedFull,
    stat: currentStat,
  };
}

export function ensureOwnedReleaseDirectory(
  trustedRoot,
  role,
  relativeName = '',
  options = {},
) {
  const {
    manualClearDir = null,
    label = role,
    replaceFileWithDir = false,
  } = options;
  const resolved = resolveOwnedReleasePath(trustedRoot, role, relativeName, {
    ...options,
    mustExist: false,
    expectedKind: replaceFileWithDir ? 'any' : 'dir',
  });
  if (resolved.stat !== null) {
    if (resolved.stat.isDirectory()) return resolved;
    if (!replaceFileWithDir) {
      throw releasePathError(
        `Expected directory in ${label}: ${resolved.fullPath}`,
        manualClearDir,
      );
    }
    rmSync(resolved.fullPath, { force: true });
  }
  const roleSubpaths = ROLE_SUBPATHS[role];
  const anchorInfo = resolveAnchorSegments(
    options.anchorRoot ?? null,
    resolved.root,
    label,
    manualClearDir,
  );
  const startRoot = anchorInfo ? anchorInfo.anchor : resolved.root;
  const segments = [
    ...(anchorInfo ? anchorInfo.segments : []),
    ...roleSubpaths,
    ...(resolved.relativePath ? resolved.relativePath.split('/') : []),
  ];
  if (lstatOptional(startRoot, `${label} root`, manualClearDir) === null) {
    try {
      mkdirSync(startRoot, { recursive: true });
    } catch (error) {
      throw releasePathError(
        `Failed to create root directory in ${label} at ${startRoot}: ${error?.message ?? String(error)}`,
        manualClearDir,
      );
    }
    const createdRoot = lstatOptional(
      startRoot,
      `${label} root`,
      manualClearDir,
    );
    if (createdRoot === null) {
      throw releasePathError(
        `Root directory disappeared during creation in ${label}: ${startRoot}`,
        manualClearDir,
      );
    }
    assertNotLinkOrNonDir(createdRoot, startRoot, label, manualClearDir);
  }
  let current = startRoot;
  for (const segment of segments) {
    current = join(current, segment);
    const stat = lstatOptional(current, label, manualClearDir);
    if (stat === null) {
      try {
        mkdirSync(current);
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          throw releasePathError(
            `Failed to create directory in ${label} at ${current}: ${error?.message ?? String(error)}`,
            manualClearDir,
          );
        }
      }
      const created = lstatOptional(current, label, manualClearDir);
      if (created === null) {
        throw releasePathError(
          `Directory disappeared during creation in ${label}: ${current}`,
          manualClearDir,
        );
      }
      assertNotLinkOrNonDir(created, current, label, manualClearDir);
    } else {
      assertNotLinkOrNonDir(stat, current, label, manualClearDir);
    }
  }
  return resolveOwnedReleasePath(trustedRoot, role, relativeName, {
    ...options,
    mustExist: true,
    expectedKind: 'dir',
  });
}

export function readOwnedReleaseFile(
  trustedRoot,
  role,
  relativeName,
  options = {},
) {
  const resolved = resolveOwnedReleasePath(trustedRoot, role, relativeName, {
    ...options,
    mustExist: true,
    expectedKind: 'file',
  });
  let bytes;
  try {
    bytes = readFileSync(resolved.fullPath);
  } catch (error) {
    throw releasePathError(
      `Failed to read ${options.label ?? role} at ${resolved.fullPath}: ${error?.message ?? String(error)}`,
      options.manualClearDir ?? null,
    );
  }
  return {
    ...resolved,
    bytes,
    sha256: sha256Bytes(bytes),
  };
}

/**
 * Walks an owned subtree, refusing every symlink, Windows directory junction,
 * or non-regular entry, and optionally capturing exact bytes + SHA-256 in a
 * single validated pass.
 */
export function walkOwnedReleaseTree(
  trustedRoot,
  role,
  relativeName = '',
  options = {},
) {
  const { captureBytes = false, manualClearDir = null, label = role } = options;
  const rootEntry = resolveOwnedReleasePath(trustedRoot, role, relativeName, {
    ...options,
    mustExist: true,
    expectedKind: 'dir',
  });
  const directories = [
    {
      relativePath: rootEntry.relativePath,
      fullPath: rootEntry.fullPath,
      mode: rootEntry.stat.mode & 0o777,
    },
  ];
  const files = [];

  const visit = (relDir) => {
    const dirEntry = resolveOwnedReleasePath(trustedRoot, role, relDir, {
      ...options,
      mustExist: true,
      expectedKind: 'dir',
    });
    const names = readdirSync(dirEntry.fullPath).sort();
    for (const name of names) {
      if (name.includes('/') || name.includes('\\')) {
        throw releasePathError(
          `Unsafe path separator in ${options.label ?? role} entry name: ${name}`,
          options.manualClearDir ?? null,
        );
      }
      const childRel = relDir ? `${relDir}/${name}` : name;
      const child = resolveOwnedReleasePath(trustedRoot, role, childRel, {
        ...options,
        mustExist: true,
        expectedKind: 'any',
      });
      if (child.stat.isDirectory()) {
        directories.push({
          relativePath: child.relativePath,
          fullPath: child.fullPath,
          mode: child.stat.mode & 0o777,
        });
        visit(child.relativePath);
      } else if (child.stat.isFile()) {
        if (captureBytes) {
          const bytes = readFileSync(child.fullPath);
          files.push({
            relativePath: child.relativePath,
            fullPath: child.fullPath,
            mode: child.stat.mode & 0o777,
            stat: child.stat,
            bytes,
            sha256: sha256Bytes(bytes),
          });
        } else {
          files.push({
            relativePath: child.relativePath,
            fullPath: child.fullPath,
            mode: child.stat.mode & 0o777,
            stat: child.stat,
          });
        }
      } else {
        throw releasePathError(
          `Refusing unsupported entry in ${label}: ${child.fullPath}`,
          manualClearDir,
        );
      }
    }
  };

  visit(rootEntry.relativePath);
  return { root: rootEntry, directories, files };
}

/**
 * Publishes already-validated bytes to a sibling temporary file inside the
 * verified destination directory, re-checks the temporary file's SHA-256
 * against `expectedSha256`, and atomically renames it into place.
 */
export function publishOwnedBytes(
  trustedRoot,
  role,
  relativeName,
  bytes,
  expectedSha256,
  options = {},
) {
  const {
    mode,
    replaceDirWithFile = false,
    manualClearDir = null,
    label = role,
  } = options;
  if (!Buffer.isBuffer(bytes) || sha256Bytes(bytes) !== expectedSha256) {
    throw releasePathError(
      `Validated byte digest mismatch before publishing ${label}: ${relativeName}`,
      manualClearDir,
    );
  }
  const parsed = validateRelativeReleasePath(relativeName, label);
  // Validate ownership and any existing ancestor/leaf before creating parent directories.
  resolveOwnedReleasePath(trustedRoot, role, parsed.normalized, {
    ...options,
    mustExist: false,
    expectedKind: replaceDirWithFile ? 'any' : 'file',
  });
  const parentRel =
    parsed.segments.length > 1 ? parsed.segments.slice(0, -1).join('/') : '';
  const parentOptions = {
    ...options,
    ownership: undefined,
  };
  const parent = ensureOwnedReleaseDirectory(
    trustedRoot,
    role,
    parentRel,
    parentOptions,
  );
  const dest = resolveOwnedReleasePath(trustedRoot, role, parsed.normalized, {
    ...options,
    mustExist: false,
    expectedKind: replaceDirWithFile ? 'any' : 'file',
  });
  const tmpName = `.canopy-tmp-${process.pid}-${++publishCounter}-${basename(dest.fullPath)}`;
  const tmpPath = join(dirname(dest.fullPath), tmpName);
  let createdTemp = false;
  try {
    const fd = openSync(tmpPath, 'wx', mode);
    createdTemp = true;
    try {
      writeFileSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
    const writtenStat = lstatSync(tmpPath, { bigint: true });
    if (writtenStat.isSymbolicLink() || !writtenStat.isFile()) {
      throw releasePathError(
        `Unexpected temporary file type during publish in ${label}: ${tmpPath}`,
        manualClearDir,
      );
    }
    const writtenSha256 = sha256Bytes(readFileSync(tmpPath));
    if (writtenSha256 !== expectedSha256) {
      throw releasePathError(
        `Temporary sibling digest mismatch before rename in ${label}: ${dest.fullPath}`,
        manualClearDir,
      );
    }
    const rechecked = resolveOwnedReleasePath(
      trustedRoot,
      role,
      parsed.normalized,
      {
        ...options,
        mustExist: false,
        expectedKind: replaceDirWithFile ? 'any' : 'file',
      },
    );
    if (rechecked.stat?.isDirectory()) {
      removeOwnedReleasePath(trustedRoot, role, parsed.normalized, options);
    }
    renameSync(tmpPath, rechecked.fullPath);
    createdTemp = false;
    return {
      fullPath: rechecked.fullPath,
      relativePath: rechecked.relativePath,
      parentPath: parent.fullPath,
      sha256: expectedSha256,
      dev: writtenStat.dev,
      ino: writtenStat.ino,
    };
  } catch (error) {
    if (createdTemp) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Never mask the primary publish failure with temporary cleanup errors.
      }
    }
    throw releasePathError(
      error instanceof Error ? error.message : String(error),
      manualClearDir,
    );
  }
}

/**
 * Removes an owned file or directory subtree after verifying that neither the
 * ancestors, the leaf, nor any descendant inside an owned directory is a
 * symlink or Windows directory junction.
 */
export function removeOwnedReleasePath(
  trustedRoot,
  role,
  relativeName,
  options = {},
) {
  const resolved = resolveOwnedReleasePath(trustedRoot, role, relativeName, {
    ...options,
    mustExist: false,
    expectedKind: 'any',
  });
  if (resolved.stat === null) return false;
  if (resolved.stat.isDirectory()) {
    walkOwnedReleaseTree(trustedRoot, role, resolved.relativePath, {
      ...options,
      captureBytes: false,
    });
    rmSync(resolved.fullPath, { recursive: true, force: true });
  } else {
    rmSync(resolved.fullPath, { force: true });
  }
  return true;
}
