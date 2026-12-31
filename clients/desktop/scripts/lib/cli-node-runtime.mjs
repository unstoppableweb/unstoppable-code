import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  downloadToFile,
  extractTarGz,
  extractZip,
  sha256File,
} from './binary-staging-utils.mjs';
import { assertCliExecutable } from './cli-executable.mjs';
import {
  ensureOwnedReleaseDirectory,
  publishOwnedBytes,
  readOwnedReleaseFile,
  resolveOwnedReleasePath,
  sha256Bytes,
} from './cli-release-paths.mjs';
import {
  formatPinnedDiagnostic,
  sanitizeDiagnosticText,
} from './diagnostic-text.mjs';
import { isPeImageForArch } from './pe-signature.mjs';

const LINUX_TARGETS = new Set(['linux-x64', 'linux-arm64']);
const DEFAULT_CHECKOUT_ROOT = resolve(
  fileURLToPath(new URL('../..', import.meta.url)),
);
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function resolvePinnedAnchorRoot(nodeCacheRoot, checkoutRoot = null) {
  if (checkoutRoot != null) return resolve(checkoutRoot);
  const rel = relative(DEFAULT_CHECKOUT_ROOT, resolve(nodeCacheRoot));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
    ? DEFAULT_CHECKOUT_ROOT
    : null;
}

async function lockPinnedPublish(root, rel, dir, opts) {
  const o = { ...opts, mustExist: true, expectedKind: 'dir' };
  const lock = join(
    resolveOwnedReleasePath(root, 'pinned-node-cache', rel, o).fullPath,
    '.canopy-publish.lock',
  );
  for (let i = 0; i < 200; i += 1) {
    try {
      closeSync(openSync(lock, 'wx'));
      return lock;
    } catch (e) {
      if (e?.code === 'EEXIST' && i < 199) {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      const m = sanitizeDiagnosticText(e instanceof Error ? e.message : `${e}`);
      throw new Error(
        `Failed to lock pinned Node cache publication at ${sanitizeDiagnosticText(lock)}: ${m}; remove ${sanitizeDiagnosticText(dir)} manually and retry.`,
      );
    }
  }
}

function rollbackPublishedPinnedEntries(
  nodeCacheRoot,
  targetDir,
  pinnedCacheOptions,
  published,
) {
  const clearHint = `remove ${sanitizeDiagnosticText(targetDir)} manually and retry.`;
  for (const entry of published.reverse()) {
    try {
      const verified = resolveOwnedReleasePath(
        nodeCacheRoot,
        'pinned-node-cache',
        entry.relativePath,
        { ...pinnedCacheOptions, mustExist: false, expectedKind: 'file' },
      );
      const cur = lstatSync(verified.fullPath, { bigint: true });
      const sameOwned =
        !cur.isSymbolicLink() &&
        cur.isFile() &&
        cur.dev === entry.dev &&
        cur.ino === entry.ino &&
        cur.nlink === 1n;
      if (sameOwned) rmSync(verified.fullPath, { force: true });
      else
        console.warn(
          `Skipped rollback of modified pinned Node cache entry at ${sanitizeDiagnosticText(verified.fullPath)}; ${clearHint}`,
        );
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      const msg = sanitizeDiagnosticText(
        err instanceof Error ? err.message : String(err),
      );
      console.warn(
        `Failed to roll back pinned Node cache entry at ${sanitizeDiagnosticText(entry.fullPath)}: ${msg}; ${clearHint}`,
      );
    }
  }
}
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const NODE_DISTRIBUTIONS = Object.freeze({
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'win32-x64': 'win-x64',
  'win32-arm64': 'win-arm64',
  'linux-x64': 'linux-x64',
  'linux-arm64': 'linux-arm64',
});

function lstatPinnedOptional(path, label, manualClearDir = null) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    const suffix = manualClearDir
      ? `; remove ${sanitizeDiagnosticText(manualClearDir)} manually and retry.`
      : '';
    throw new Error(
      `Failed to inspect ${label} at ${sanitizeDiagnosticText(path)}: ${sanitizeDiagnosticText(error?.message ?? String(error))}${suffix}`,
    );
  }
}

export function getLinuxNodeDistribution(packageJson, target) {
  if (!LINUX_TARGETS.has(target)) {
    throw new Error(`Unsupported CLI Node distribution target: ${target}`);
  }
  return getPinnedNodeDistribution(packageJson, target);
}

export function getPinnedNodeDistribution(packageJson, target) {
  const nodeDist = NODE_DISTRIBUTIONS[target];
  if (!nodeDist)
    throw new Error(`Unsupported Node distribution target: ${target}`);
  const pin = packageJson?.['cli-node'];
  if (typeof pin?.version !== 'string' || !VERSION_PATTERN.test(pin.version)) {
    throw new Error(
      'package.json cli-node.version must be a numeric Node version',
    );
  }
  const archiveSha256 = pin.artifacts?.[target]?.sha256;
  if (
    typeof archiveSha256 !== 'string' ||
    !SHA256_PATTERN.test(archiveSha256)
  ) {
    throw new Error(
      `package.json cli-node.artifacts.${target}.sha256 must be 64 lowercase hexadecimal characters`,
    );
  }

  const version = `v${pin.version}`;
  const archiveName = `node-${version}-${nodeDist}.${target.startsWith('win32-') ? 'zip' : 'tar.gz'}`;
  return {
    version,
    nodeDist: target,
    archiveName,
    archiveUrl: `https://nodejs.org/dist/${version}/${archiveName}`,
    archiveSha256,
  };
}

function validateDistribution(distribution) {
  const target = distribution?.nodeDist;
  const expected = getPinnedNodeDistribution(
    {
      'cli-node': {
        version:
          typeof distribution?.version === 'string' &&
          distribution.version.startsWith('v')
            ? distribution.version.slice(1)
            : null,
        artifacts: { [target]: { sha256: distribution?.archiveSha256 } },
      },
    },
    target,
  );
  if (distribution.archiveName !== expected.archiveName) {
    throw new Error('Invalid Node distribution target or archive name');
  }
  const url = new URL(distribution.archiveUrl);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Linux Node distribution requires an HTTP(S) archive URL');
  }
  if (
    distribution.executableSha256 !== undefined &&
    (typeof distribution.executableSha256 !== 'string' ||
      !SHA256_PATTERN.test(distribution.executableSha256))
  ) {
    throw new Error(
      `Invalid Node distribution executableSha256 for ${target}: must be 64 lowercase hexadecimal characters`,
    );
  }
}

async function isValidCache(
  nodeCacheRoot,
  nodePath,
  receiptPath,
  distribution,
  requireLicense = false,
  anchorRoot = null,
) {
  try {
    const pinned = Boolean(distribution.executableSha256);
    const target = distribution.nodeDist;
    const targetRel = `${distribution.version}/${target}`;
    const nodeFileName = target.startsWith('win32-') ? 'node.exe' : 'node';
    const receiptText = pinned
      ? readOwnedReleaseFile(
          nodeCacheRoot,
          'pinned-node-cache',
          `${targetRel}/.node-distribution.json`,
          {
            ownership: 'pinned-node-cache',
            anchorRoot,
            label: 'pinned Node cache receipt',
          },
        ).bytes.toString('utf8')
      : readFileSync(receiptPath, 'utf8');
    const receipt = JSON.parse(receiptText);
    if (
      receipt?.schemaVersion !== 1 ||
      receipt.target !== distribution.nodeDist ||
      receipt.version !== distribution.version ||
      receipt.archiveName !== distribution.archiveName ||
      receipt.archiveSha256 !== distribution.archiveSha256 ||
      typeof receipt.nodeSha256 !== 'string' ||
      !SHA256_PATTERN.test(receipt.nodeSha256) ||
      (!pinned && !lstatSync(nodePath).isFile())
    ) {
      return false;
    }
    const pinnedNode = pinned
      ? readOwnedReleaseFile(
          nodeCacheRoot,
          'pinned-node-cache',
          `${targetRel}/${nodeFileName}`,
          {
            ownership: 'pinned-node-cache',
            anchorRoot,
            label: 'pinned Node cache entry',
          },
        )
      : null;
    const nodeBytes = pinned ? pinnedNode.bytes : readFileSync(nodePath);
    assertPinnedNodeExecutable(
      distribution.nodeDist,
      nodeBytes,
      formatPinnedDiagnostic(nodePath, pinned),
    );
    if (requireLicense) {
      if (pinned) {
        const licenseEntry = readOwnedReleaseFile(
          nodeCacheRoot,
          'pinned-node-cache',
          `${targetRel}/LICENSE`,
          {
            ownership: 'pinned-node-cache',
            anchorRoot,
            label: 'pinned Node cache LICENSE',
          },
        );
        if (
          typeof receipt.licenseSha256 !== 'string' ||
          licenseEntry.sha256 !== receipt.licenseSha256
        ) {
          return false;
        }
      } else {
        const license = join(dirname(nodePath), 'LICENSE');
        if (
          !lstatSync(license).isFile() ||
          typeof receipt.licenseSha256 !== 'string' ||
          (await sha256File(license)) !== receipt.licenseSha256
        )
          return false;
      }
    }
    const actualNodeSha256 = pinned
      ? pinnedNode.sha256
      : await sha256File(nodePath);
    if (actualNodeSha256 !== receipt.nodeSha256) return false;
    if (
      distribution.executableSha256 &&
      actualNodeSha256 !== distribution.executableSha256
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function removePublication(nodePath, receiptPath) {
  rmSync(nodePath, { recursive: true, force: true });
  rmSync(receiptPath, { recursive: true, force: true });
}

export async function ensureLinuxNodeBinary({ nodeCacheRoot, distribution }) {
  if (!LINUX_TARGETS.has(distribution?.nodeDist))
    throw new Error('Expected a Linux Node distribution');
  return ensurePinnedNodeBinary({ nodeCacheRoot, distribution });
}

/** Verified upstream bytes; receipts are invalidated before a failed publication. */
export async function ensurePinnedNodeBinary({
  nodeCacheRoot,
  distribution,
  requireLicense = false,
  checkoutRoot = null,
}) {
  validateDistribution(distribution);
  const target = distribution.nodeDist;
  const windows = target.startsWith('win32-');
  const nodeFileName = windows ? 'node.exe' : 'node';
  const targetRel = `${distribution.version}/${target}`;
  const nodeRel = `${targetRel}/${nodeFileName}`;
  const receiptRel = `${targetRel}/.node-distribution.json`;
  const licenseRel = `${targetRel}/LICENSE`;
  const targetDir = join(nodeCacheRoot, distribution.version, target);
  const nodePath = join(targetDir, nodeFileName);
  const receiptPath = join(targetDir, '.node-distribution.json');
  const pinned = Boolean(distribution.executableSha256);
  const anchorRoot = pinned
    ? resolvePinnedAnchorRoot(nodeCacheRoot, checkoutRoot)
    : null;
  const pinnedCacheOptions = {
    ownership: 'pinned-node-cache',
    allowMissingRoot: true,
    anchorRoot,
    manualClearDir: targetDir,
    label: 'pinned Node cache',
  };
  if (pinned) {
    resolveOwnedReleasePath(nodeCacheRoot, 'pinned-node-cache', targetRel, {
      ...pinnedCacheOptions,
      expectedKind: 'dir',
    });
  }
  if (
    await isValidCache(
      nodeCacheRoot,
      nodePath,
      receiptPath,
      distribution,
      requireLicense,
      anchorRoot,
    )
  ) {
    if (!pinned || !windows) {
      try {
        if (pinned) {
          const hitStat = lstatPinnedOptional(
            nodePath,
            'pinned Node cache entry',
            targetDir,
          );
          if (hitStat && hitStat.nlink === 1) chmodSync(nodePath, 0o755);
        } else {
          chmodSync(nodePath, 0o755);
        }
      } catch (error) {
        if (!pinned) throw error;
        throw new Error(
          `Failed to update pinned Node cache permissions at ${sanitizeDiagnosticText(nodePath)}: ${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))}; remove ${sanitizeDiagnosticText(targetDir)} manually and retry.`,
        );
      }
    }
    console.log(
      `Reusing verified Node.js ${distribution.version} ${target} at ${formatPinnedDiagnostic(nodePath, pinned)}`,
    );
    return nodePath;
  }

  // When an explicit executableSha256 pin is provided, refuse existing
  // mismatched, non-regular, or incomplete cache entries without removing
  // anything so the caller clears the cache manually.
  if (distribution.executableSha256) {
    const existingNodeStat = lstatPinnedOptional(
      nodePath,
      'pinned Node cache entry',
      targetDir,
    );
    if (existingNodeStat !== null) {
      if (!existingNodeStat.isFile()) {
        throw new Error(
          `Pinned Node cache entry for ${target} is not a regular file at ${sanitizeDiagnosticText(nodePath)}; remove ${sanitizeDiagnosticText(targetDir)} manually and retry.`,
        );
      }
      let existingBytes;
      try {
        existingBytes = readFileSync(nodePath);
      } catch (error) {
        throw new Error(
          `Failed to read pinned Node cache entry at ${sanitizeDiagnosticText(nodePath)}: ${sanitizeDiagnosticText(error?.message ?? String(error))}; remove ${sanitizeDiagnosticText(targetDir)} manually and retry.`,
        );
      }
      const existingSha256 = createHash('sha256')
        .update(existingBytes)
        .digest('hex');
      if (existingSha256 !== distribution.executableSha256) {
        throw new Error(
          `Pinned Node executable digest mismatch for ${target} at ${sanitizeDiagnosticText(nodePath)}: expected ${distribution.executableSha256}, got ${existingSha256}; remove ${sanitizeDiagnosticText(targetDir)} manually and retry.`,
        );
      }
      try {
        assertPinnedNodeExecutable(
          target,
          existingBytes,
          formatPinnedDiagnostic(nodePath, true),
        );
      } catch (error) {
        throw new Error(
          `${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))}; remove ${sanitizeDiagnosticText(targetDir)} manually and retry.`,
        );
      }
      throw new Error(
        `Pinned Node cache at ${sanitizeDiagnosticText(targetDir)} has an invalid or missing receipt; remove ${sanitizeDiagnosticText(targetDir)} manually and retry.`,
      );
    }
    const existingReceiptStat = lstatPinnedOptional(
      receiptPath,
      'pinned Node cache receipt',
      targetDir,
    );
    if (existingReceiptStat !== null) {
      throw new Error(
        `Pinned Node cache receipt exists without a valid binary at ${sanitizeDiagnosticText(receiptPath)}; remove ${sanitizeDiagnosticText(targetDir)} manually and retry.`,
      );
    }
  } else {
    removePublication(nodePath, receiptPath);
  }
  if (pinned) {
    try {
      ensureOwnedReleaseDirectory(
        nodeCacheRoot,
        'pinned-node-cache',
        targetRel,
        pinnedCacheOptions,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (detail.includes('Refusing symlink or directory junction')) {
        throw error;
      }
      throw new Error(
        `Failed to prepare pinned Node cache directory ${sanitizeDiagnosticText(targetDir)}: ${sanitizeDiagnosticText(detail)}`,
      );
    }
  } else {
    mkdirSync(targetDir, { recursive: true });
  }
  let tempDir;
  try {
    tempDir = mkdtempSync(join(targetDir, '.node-runtime-'));
  } catch (error) {
    if (!pinned) throw error;
    throw new Error(
      `Failed to create temporary pinned Node staging directory in ${sanitizeDiagnosticText(targetDir)}: ${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))}`,
    );
  }
  const archivePath = join(tempDir, distribution.archiveName);
  const extractDir = join(tempDir, 'extract');
  const extractedRelSegments = [
    'extract',
    `node-${distribution.version}-${NODE_DISTRIBUTIONS[target]}`,
    ...(windows ? ['node.exe'] : ['bin', 'node']),
  ];
  const extractedRel = extractedRelSegments.join('/');
  const extractedNodePath = join(tempDir, ...extractedRelSegments);

  let primaryError = null;
  let releasePublishLock = null;
  try {
    console.log(
      `Downloading pinned Node.js ${distribution.version} ${target}…`,
    );
    try {
      await downloadToFile(
        distribution.archiveUrl,
        archivePath,
        {},
        pinned
          ? {
              logWarning: (message) =>
                console.warn(sanitizeDiagnosticText(message)),
            }
          : {},
      );
    } catch (error) {
      if (!pinned) throw error;
      throw new Error(
        `Failed to download pinned Node archive ${sanitizeDiagnosticText(distribution.archiveName)}: ${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))}`,
      );
    }
    let actualSha256;
    try {
      actualSha256 = await sha256File(archivePath);
    } catch (error) {
      if (!pinned) throw error;
      throw new Error(
        `Failed to hash pinned Node archive ${sanitizeDiagnosticText(distribution.archiveName)}: ${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))}`,
      );
    }
    if (actualSha256 !== distribution.archiveSha256) {
      throw new Error(
        `SHA256 mismatch for ${distribution.archiveName}: expected ${distribution.archiveSha256}, got ${actualSha256}`,
      );
    }
    console.log(`SHA256 verified for ${distribution.archiveName}`);

    try {
      mkdirSync(extractDir);
    } catch (error) {
      if (!pinned) throw error;
      throw new Error(
        `Failed to prepare pinned Node extraction directory ${sanitizeDiagnosticText(extractDir)}: ${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))}`,
      );
    }
    try {
      if (windows) await extractZip(archivePath, extractDir);
      else extractTarGz(archivePath, extractDir);
    } catch (error) {
      if (!distribution.executableSha256) throw error;
      throw new Error(
        `Failed to extract pinned Node archive ${sanitizeDiagnosticText(distribution.archiveName)}: ${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))}`,
      );
    }
    let extractedBytes;
    let nodeSha256;
    if (pinned) {
      const existingExtracted = resolveOwnedReleasePath(
        tempDir,
        'stage-dir',
        extractedRel,
        {
          mustExist: false,
          expectedKind: 'any',
          label: 'extracted Node binary',
        },
      );
      if (existingExtracted.stat === null) {
        throw new Error(
          `Expected extracted Node binary not found at ${sanitizeDiagnosticText(extractedNodePath)}`,
        );
      }
      if (!existingExtracted.stat.isFile()) {
        throw new Error(
          `Expected extracted Node binary to be a regular file at ${formatPinnedDiagnostic(extractedNodePath, true)}`,
        );
      }
      const extractedEntry = readOwnedReleaseFile(
        tempDir,
        'stage-dir',
        extractedRel,
        { label: 'extracted Node binary' },
      );
      extractedBytes = extractedEntry.bytes;
      nodeSha256 = extractedEntry.sha256;
    } else {
      let extractedStat;
      try {
        extractedStat = lstatSync(extractedNodePath);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        throw new Error(
          `Expected extracted Node binary not found at ${extractedNodePath}`,
        );
      }
      if (!extractedStat.isFile()) {
        throw new Error(
          `Expected extracted Node binary to be a regular file at ${formatPinnedDiagnostic(extractedNodePath, false)}`,
        );
      }
      extractedBytes = readFileSync(extractedNodePath);
      nodeSha256 = await sha256File(extractedNodePath);
    }
    assertPinnedNodeExecutable(
      target,
      extractedBytes,
      formatPinnedDiagnostic(extractedNodePath, pinned),
    );
    if (
      distribution.executableSha256 &&
      nodeSha256 !== distribution.executableSha256
    ) {
      throw new Error(
        `Pinned Node executable digest mismatch for ${target}: expected ${distribution.executableSha256}, got ${nodeSha256}`,
      );
    }
    let licenseSha256;
    let licenseBytes = null;
    if (requireLicense) {
      const licenseSubRel = [
        'extract',
        `node-${distribution.version}-${NODE_DISTRIBUTIONS[target]}`,
        'LICENSE',
      ].join('/');
      if (pinned) {
        const licenseEntry = readOwnedReleaseFile(
          tempDir,
          'stage-dir',
          licenseSubRel,
          { label: 'upstream Node LICENSE' },
        );
        licenseBytes = licenseEntry.bytes;
        licenseSha256 = licenseEntry.sha256;
      } else {
        const source = join(
          extractDir,
          `node-${distribution.version}-${NODE_DISTRIBUTIONS[target]}`,
          'LICENSE',
        );
        if (!lstatSync(source).isFile())
          throw new Error('Missing upstream Node LICENSE');
        licenseSha256 = await sha256File(source);
        cpSync(source, join(tempDir, 'LICENSE'));
      }
    }
    const receiptText = `${JSON.stringify(
      {
        schemaVersion: 1,
        target,
        version: distribution.version,
        archiveName: distribution.archiveName,
        archiveSha256: distribution.archiveSha256,
        nodeSha256,
        ...(requireLicense ? { licenseSha256 } : {}),
      },
      null,
      2,
    )}\n`;
    if (pinned) {
      const o = pinnedCacheOptions;
      releasePublishLock = await lockPinnedPublish(
        nodeCacheRoot,
        targetRel,
        targetDir,
        o,
      );
      const ok = await isValidCache(
        nodeCacheRoot,
        nodePath,
        receiptPath,
        distribution,
        requireLicense,
        anchorRoot,
      );
      if (ok) return nodePath;
      const has = (p, l) => lstatPinnedOptional(p, l, targetDir) !== null;
      if (
        has(nodePath, 'pinned Node cache entry') ||
        has(receiptPath, 'pinned Node cache receipt')
      ) {
        throw new Error(
          `Pinned Node cache at ${sanitizeDiagnosticText(targetDir)} changed before publication; remove ${sanitizeDiagnosticText(targetDir)} manually and retry.`,
        );
      }
      const coldOpts = { ...pinnedCacheOptions, manualClearDir: null };
      const pub = (rel, bytes, sha, extra = {}) =>
        publishOwnedBytes(nodeCacheRoot, 'pinned-node-cache', rel, bytes, sha, {
          ...coldOpts,
          ...extra,
        });
      const published = [];
      try {
        published.push(
          pub(nodeRel, extractedBytes, nodeSha256, { mode: 0o755 }),
        );
        if (requireLicense && licenseBytes) {
          published.push(pub(licenseRel, licenseBytes, licenseSha256));
        }
        const receiptBytes = Buffer.from(receiptText, 'utf8');
        // Receipt commits the publication; rollback undoes earlier files from
        // this attempt if receipt publication fails.
        pub(receiptRel, receiptBytes, sha256Bytes(receiptBytes));
      } catch (publishError) {
        rollbackPublishedPinnedEntries(
          nodeCacheRoot,
          targetDir,
          pinnedCacheOptions,
          published,
        );
        throw publishError;
      }
    } else {
      chmodSync(extractedNodePath, 0o755);
      const tempReceiptPath = join(tempDir, '.node-distribution.json');
      writeFileSync(tempReceiptPath, receiptText);
      renameSync(extractedNodePath, nodePath);
      if (requireLicense)
        renameSync(join(tempDir, 'LICENSE'), join(targetDir, 'LICENSE'));
      // The receipt is the publication marker; an interrupted Node rename alone
      // must never make an unverified runtime reusable.
      renameSync(tempReceiptPath, receiptPath);
    }
    console.log(
      `Staged verified Node.js ${target} at ${formatPinnedDiagnostic(nodePath, pinned)}`,
    );
    return nodePath;
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    if (releasePublishLock) {
      try {
        rmSync(releasePublishLock, { force: true });
      } catch {
        // Ignore lock cleanup errors after publish or reuse completes.
      }
    }
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch (cleanupError) {
      if (!pinned) {
        if (!primaryError) throw cleanupError;
      } else {
        const detail = sanitizeDiagnosticText(
          cleanupError instanceof Error
            ? cleanupError.message
            : String(cleanupError),
        );
        const message = `Failed to clean up temporary pinned Node staging directory ${sanitizeDiagnosticText(tempDir)}: ${detail}`;
        if (!primaryError) {
          throw new Error(message);
        }
        console.warn(message);
      }
    }
  }
}

/** Plain upstream Node is thin Mach-O or PE32+ (x64/ARM64), never a universal SEA. */
export function assertPinnedNodeExecutable(target, bytes, label) {
  assertCliExecutable(target, bytes, label);
  if (target.startsWith('darwin-')) {
    const cpu = target === 'darwin-arm64' ? 0x0100000c : 0x01000007;
    if (
      bytes.length < 32 ||
      bytes.readUInt32LE(0) !== 0xfeedfacf ||
      bytes.readUInt32LE(4) !== cpu
    )
      throw new Error(`Wrong Node Mach-O architecture at ${label} (${target})`);
  } else if (target === 'win32-x64') {
    const offset = bytes.length >= 64 ? bytes.readUInt32LE(0x3c) : bytes.length;
    if (
      offset > bytes.length - 26 ||
      bytes.toString('hex', offset, offset + 4) !== '50450000' ||
      bytes.readUInt16LE(offset + 4) !== 0x8664 ||
      bytes.readUInt16LE(offset + 24) !== 0x20b
    )
      throw new Error(`Wrong Node PE architecture at ${label} (${target})`);
  } else if (target === 'win32-arm64') {
    if (!isPeImageForArch(bytes, 'arm64'))
      throw new Error(`Wrong Node PE architecture at ${label} (${target})`);
  }
}

const OFFICIAL_NODE_DISTRIBUTIONS = {
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'win32-x64': 'win-x64',
  'win32-arm64': 'win-arm64',
};

/**
 * This Node's version from nodejs.org for a macOS or Windows target, checked
 * against the release's SHASUMS256.txt and cached under
 * `<nodeCacheRoot>/<version>/<dist>/`. The CLI and core daemon cross-builds
 * share the cache.
 */
export async function ensureOfficialNodeBinary({
  nodeCacheRoot,
  target,
  label,
  packageJson,
  checkoutRoot = null,
}) {
  const nodeDist = OFFICIAL_NODE_DISTRIBUTIONS[target];
  if (!nodeDist) {
    throw new Error(`Unsupported ${label} staging target: ${target}`);
  }
  if (target === 'win32-arm64') {
    const pkg =
      packageJson ??
      JSON.parse(
        readFileSync(
          fileURLToPath(new URL('../../package.json', import.meta.url)),
          'utf8',
        ),
      );
    const distribution = getPinnedNodeDistribution(pkg, target);
    const expectedExecutableSha256 =
      pkg?.['cli-node']?.artifacts?.['win32-arm64']?.executableSha256;
    if (
      typeof expectedExecutableSha256 !== 'string' ||
      !SHA256_PATTERN.test(expectedExecutableSha256)
    ) {
      throw new Error(
        'package.json cli-node.artifacts.win32-arm64.executableSha256 must be 64 lowercase hexadecimal characters',
      );
    }
    const anchorRoot = resolvePinnedAnchorRoot(nodeCacheRoot, checkoutRoot);
    const nodePath = await ensurePinnedNodeBinary({
      nodeCacheRoot,
      checkoutRoot,
      distribution: {
        ...distribution,
        executableSha256: expectedExecutableSha256,
      },
    });
    const targetDir = dirname(nodePath);
    const cachedNodeEntry = readOwnedReleaseFile(
      nodeCacheRoot,
      'pinned-node-cache',
      `${distribution.version}/${target}/node.exe`,
      {
        ownership: 'pinned-node-cache',
        anchorRoot,
        manualClearDir: targetDir,
        label: 'pinned Node cache entry',
      },
    );
    const nodeBytes = cachedNodeEntry.bytes;
    const actualExecutableSha256 = cachedNodeEntry.sha256;
    if (actualExecutableSha256 !== expectedExecutableSha256) {
      throw new Error(
        `Pinned Node executable digest mismatch for ${target} at ${sanitizeDiagnosticText(nodePath)}: expected ${expectedExecutableSha256}, got ${actualExecutableSha256}; remove ${sanitizeDiagnosticText(targetDir)} manually and retry.`,
      );
    }
    try {
      assertPinnedNodeExecutable(
        target,
        nodeBytes,
        formatPinnedDiagnostic(nodePath, true),
      );
    } catch (error) {
      throw new Error(
        `${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))}; remove ${sanitizeDiagnosticText(targetDir)} manually and retry.`,
      );
    }
    return cachedNodeEntry.fullPath;
  }
  const windows = target.startsWith('win32-');
  const version = process.version;
  const cachedNodePath = join(
    nodeCacheRoot,
    version,
    nodeDist,
    windows ? 'node.exe' : 'node',
  );
  if (existsSync(cachedNodePath)) {
    return cachedNodePath;
  }

  const extension = windows ? 'zip' : 'tar.gz';
  const unique = `${process.pid}-${Date.now()}`;
  const tempExtractDir = join(nodeCacheRoot, `extract-${nodeDist}-${unique}`);
  const tempArchivePath = join(
    nodeCacheRoot,
    `node-${nodeDist}-${unique}.${extension}`,
  );
  const archiveName = `node-${version}-${nodeDist}.${extension}`;
  const archiveUrl = `https://nodejs.org/dist/${version}/${archiveName}`;
  const extractedNodePath = windows
    ? join(tempExtractDir, `node-${version}-${nodeDist}`, 'node.exe')
    : join(tempExtractDir, `node-${version}-${nodeDist}`, 'bin', 'node');
  const temporaryNodePath = `${cachedNodePath}.tmp-${unique}`;

  mkdirSync(join(nodeCacheRoot, version), { recursive: true });

  try {
    console.log(`Downloading Node.js ${nodeDist} for ${label} staging…`);
    await downloadToFile(archiveUrl, tempArchivePath);

    const sumsUrl = `https://nodejs.org/dist/${version}/SHASUMS256.txt`;
    const sumsResponse = await fetch(sumsUrl, { redirect: 'follow' });
    if (!sumsResponse.ok) {
      throw new Error(
        `Failed to fetch SHASUMS256.txt (${sumsResponse.status})`,
      );
    }
    const sumsText = await sumsResponse.text();
    const entry = sumsText
      .split('\n')
      .find((l) => l.trim().endsWith(archiveName));
    if (!entry) {
      throw new Error(`No checksum entry for ${archiveName} in SHASUMS256.txt`);
    }
    const expectedSha = entry.trim().split(/\s+/)[0];
    const actualSha = await sha256File(tempArchivePath);
    if (actualSha !== expectedSha) {
      throw new Error(
        `SHA256 mismatch for ${archiveName}: expected ${expectedSha}, got ${actualSha}`,
      );
    }
    console.log(`SHA256 verified for ${archiveName}`);

    mkdirSync(tempExtractDir, { recursive: true });
    if (windows) {
      await extractZip(tempArchivePath, tempExtractDir);
    } else {
      extractTarGz(tempArchivePath, tempExtractDir);
    }

    if (!existsSync(extractedNodePath)) {
      throw new Error(
        `Expected extracted Node binary not found at ${extractedNodePath}`,
      );
    }

    mkdirSync(dirname(cachedNodePath), { recursive: true });
    // Publish by rename: an interrupted copy must never become the cache.
    cpSync(extractedNodePath, temporaryNodePath);
    renameSync(temporaryNodePath, cachedNodePath);
    return cachedNodePath;
  } finally {
    rmSync(temporaryNodePath, { force: true });
    rmSync(tempArchivePath, { force: true });
    rmSync(tempExtractDir, { recursive: true, force: true });
  }
}

// Preserve the x64-only acceptance harness API while sharing pin/cache handling.
export function getLinuxX64NodeDistribution(packageJson) {
  return getLinuxNodeDistribution(packageJson, 'linux-x64');
}

export async function ensureLinuxX64NodeBinary(options) {
  if (options.distribution?.nodeDist !== 'linux-x64') {
    throw new Error('Expected Linux x64 Node distribution');
  }
  return ensureLinuxNodeBinary(options);
}
