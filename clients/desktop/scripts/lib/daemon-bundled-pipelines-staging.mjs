/**
 * Stages the bundled pipeline definitions beside a standalone daemon
 * (CAN-5092): the brand-rendered `resources/pipelines` tree the desktop ships
 * as an extra resource, copied to `<targetDir>/resources/pipelines`, where
 * the daemon's `daemonBundledPipelinesDir()` resolves it. Refuses a staged
 * tree whose index names a file that is missing.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DAEMON_BUNDLED_PIPELINES_DIRECTORY,
  DAEMON_EXECUTION_HOST_ENTRIES,
  DAEMON_SECRET_PROTECTION_MEMBERS,
  STAGED_RUNTIME_MODULES,
} from '../../packages/core-platform/src/execution-host/daemon-payload.ts';
import { WINDOWS_PIPE_SECURITY_FILE } from '../../packages/core-platform/src/endpoints/windows-pipe.ts';
import {
  DAEMON_W5_CONFINEMENT_ADDON_FILE,
  DAEMON_W5_WORKER_FILE,
} from '../../apps/core-daemon/src/w5-worker-file.ts';
import { parsePipelineText } from '../../packages/pipeline-interop/src/parse-pipeline.ts';
import {
  isSourceMapFile,
  stagedRuntimeFilter,
} from './staged-runtime-subset.mjs';
import {
  DAEMON_NODE_PTY_DIRECTORY,
  DAEMON_NODE_PTY_MANIFEST,
  nativeFilesFor,
} from './daemon-node-pty.mjs';
import { PROCESS_HELPER } from './windows-process-helper.mjs';
import { sanitizeDiagnosticText } from './diagnostic-text.mjs';
import {
  ensureOwnedReleaseDirectory,
  publishOwnedBytes,
  removeOwnedReleasePath,
  resolveOwnedReleasePath,
  validateRelativeReleasePath,
  walkOwnedReleaseTree,
  windowsNameEquivalenceKey,
} from './cli-release-paths.mjs';

const STAGING_REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const normalizeHooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!context.parentURL?.startsWith('file:'))
      return nextResolve(specifier, context);
    if (specifier.startsWith('@canopy/protocol/')) {
      const sub = specifier.slice('@canopy/protocol/'.length);
      for (const p of [
        join(STAGING_REPO_ROOT, 'packages/protocol/src', `${sub}.ts`),
        join(STAGING_REPO_ROOT, 'packages/protocol/src', sub, 'index.ts'),
      ]) {
        if (existsSync(p))
          return { url: pathToFileURL(p).href, shortCircuit: true };
      }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      context.parentURL.endsWith('.ts') &&
      !/\.(?:ts|js|mjs|cjs|json)$/.test(specifier)
    ) {
      const base = dirname(fileURLToPath(context.parentURL));
      for (const p of [
        resolve(base, `${specifier}.ts`),
        resolve(base, specifier, 'index.ts'),
      ]) {
        if (existsSync(p))
          return { url: pathToFileURL(p).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});
let normalizePipeline;
try {
  ({ normalizePipeline } =
    await import('../../packages/pipeline-interop/src/normalize-pipeline.ts'));
} finally {
  normalizeHooks.deregister();
}

const PIPELINES_SUBTREE = DAEMON_BUNDLED_PIPELINES_DIRECTORY.join('/');

/**
 * Declarative checkout-relative path inventory for every directory read,
 * written, pruned, or compiled in during a `win32-arm64` core-daemon build.
 */
export function getWin32Arm64BuildPathInventory({
  staging = false,
  outDirRel = 'dist/core-daemon',
  brandId = 'canopy',
} = {}) {
  const np = 'packages/core-platform/native/';
  const ds = 'packages/desktop-shared/resources/';
  const rows = [
    ['.cache/brand', 'prepareBrand', true],
    ['apps/web/public/brand', 'prepareBrand', true],
    [`${np}windows-pipe`, 'buildWindowsPipeSecurity', true],
    [`${np}owned-child`, 'buildOwnedChild', true],
    [`${np}secret-protection`, 'buildSecretProtection', true],
    [`${np}windows-process`, 'buildWindowsProcessIdentity', true],
    [`${ds}pipelines`, 'renderBrandedPipelines', true],
    ['brand-templates/skills', 'renderBrandedSkills', true],
    [`brands/${brandId}/skills`, 'renderBrandedSkills', true],
    [`${ds}code-graph`, 'stageCodeGraphRuntime', true],
    ['.cache/cli/node', 'ensureOfficialNodeBinary', false],
    ['.cache/native/daemon-node-pty/win32-arm64', 'stageDaemonNodePty', false],
    ['.cache/core-daemon-staging', 'buildCoreDaemon', true],
    ['.cache/bin/win32-arm64', 'buildCoreDaemon', false],
    ...(staging ? [] : [[outDirRel, 'buildCoreDaemon', true]]),
  ];
  return rows.map(([path, owner, sharedWithX64]) => ({
    path,
    owner,
    sharedWithX64,
  }));
}

/**
 * Verifies the subtree root and every nested directory/file path in `snapshot`
 * match their required destination entry kinds before any persistent write.
 */
export function assertOwnedTreeDestinationKinds(
  trustedRoot,
  role,
  subtreeRel,
  snapshot,
  options = {},
) {
  const check = (rel, expectedKind) =>
    resolveOwnedReleasePath(trustedRoot, role, rel, {
      ...options,
      mustExist: false,
      expectedKind,
    });
  const cur = check(subtreeRel, 'dir');
  if (options.anchorRoot != null && cur.stat !== null) {
    const actual = relative(
      realpathSync(options.anchorRoot),
      realpathSync(cur.fullPath),
    );
    const expected = relative(options.anchorRoot, cur.fullPath);
    const same =
      process.platform === 'win32'
        ? actual.toLowerCase() === expected.toLowerCase()
        : actual === expected;
    if (actual.startsWith('..') || isAbsolute(actual) || !same)
      throw new Error(
        `Refusing symlink or directory junction in ${options.label ?? subtreeRel}`,
      );
  }
  for (const d of snapshot.directories) {
    if (d.relativePath) check(`${subtreeRel}/${d.relativePath}`, 'dir');
  }
  for (const f of snapshot.files)
    check(`${subtreeRel}/${f.relativePath}`, 'file');
  return cur;
}

/**
 * Publishes every regular file from `sourceDir` into `subtreeRel` under
 * `(trustedRoot, role)` via per-file write-beside + rename-over, then prunes
 * stale files and empty directories no longer in `sourceDir`.
 */
export function publishOwnedTreePerFile(
  trustedRoot,
  role,
  subtreeRel,
  sourceDir,
  options = {},
) {
  const src =
    options.snapshot ??
    walkOwnedReleaseTree(sourceDir, 'stage-dir', '', {
      captureBytes: true,
      label: options.label ?? subtreeRel,
    });
  // Fail closed on any file<->dir kind mismatch before modifying entries.
  const cur = assertOwnedTreeDestinationKinds(
    trustedRoot,
    role,
    subtreeRel,
    src,
    options,
  );
  const prev = cur.stat?.isDirectory()
    ? walkOwnedReleaseTree(trustedRoot, role, subtreeRel, options)
    : null;
  const dest = ensureOwnedReleaseDirectory(
    trustedRoot,
    role,
    subtreeRel,
    options,
  ).fullPath;
  const nextFiles = new Set();
  const nextDirs = new Set([windowsNameEquivalenceKey(subtreeRel)]);
  for (const d of src.directories) {
    if (!d.relativePath) continue;
    const rel = `${subtreeRel}/${d.relativePath}`;
    nextDirs.add(windowsNameEquivalenceKey(rel));
    ensureOwnedReleaseDirectory(trustedRoot, role, rel, options);
  }
  for (const f of src.files) {
    const rel = `${subtreeRel}/${f.relativePath}`;
    nextFiles.add(windowsNameEquivalenceKey(rel));
    publishOwnedBytes(trustedRoot, role, rel, f.bytes, f.sha256, {
      ...options,
      mode: f.mode,
    });
  }
  if (prev) {
    for (const f of prev.files) {
      if (!nextFiles.has(windowsNameEquivalenceKey(f.relativePath)))
        removeOwnedReleasePath(trustedRoot, role, f.relativePath, options);
    }
    for (const d of prev.directories
      .filter((x) => !nextDirs.has(windowsNameEquivalenceKey(x.relativePath)))
      .sort((a, b) => b.relativePath.length - a.relativePath.length))
      removeOwnedReleasePath(trustedRoot, role, d.relativePath, options);
  }
  return dest;
}

function collectDirectoriesFromFiles(fileRelPaths) {
  const dirs = new Set();
  for (const rel of fileRelPaths) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      dirs.add(parts.slice(0, i).join('/'));
    }
  }
  return [...dirs]
    .sort((a, b) => a.length - b.length || a.localeCompare(b))
    .map((relativePath) => ({ relativePath }));
}

function collectDirectoryPlan(sourceDir, { filter = () => true } = {}) {
  if (!existsSync(sourceDir)) return { directories: [], files: [] };
  const resolvedRoot = realpathSync(sourceDir);
  const directories = [];
  const files = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (!filter(full)) continue;
      const rel = relative(resolvedRoot, full).split(sep).join('/');
      if (entry.isDirectory()) {
        directories.push({ relativePath: rel });
        visit(full);
      } else if (entry.isFile()) {
        files.push({ relativePath: rel });
      }
    }
  };
  visit(resolvedRoot);
  directories.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { directories, files };
}

function planWin32Arm64NodePtyTree(root, target) {
  const pkgDir = dirname(
    createRequire(join(root, 'package.json')).resolve('node-pty/package.json'),
  );
  const libFiles = collectDirectoryPlan(join(pkgDir, 'lib'))
    .files.filter(
      (f) =>
        f.relativePath.endsWith('.js') && !f.relativePath.endsWith('.test.js'),
    )
    .map((f) => `lib/${f.relativePath}`);
  const filePaths = [
    'package.json',
    'LICENSE',
    DAEMON_NODE_PTY_MANIFEST,
    ...libFiles,
    ...nativeFilesFor(target).map((n) => n.path),
  ].sort();
  return {
    directories: collectDirectoriesFromFiles(filePaths),
    files: filePaths.map((relativePath) => ({ relativePath })),
  };
}

/**
 * Builds ONE unified publish plan for `win32-arm64` staging or host builds from
 * the exact same file and subtree lists the publishers write, so preflight checks
 * every destination file, managed directory, and intermediate ancestor before the
 * first write (including `.cache/cli/node`).
 */
export function buildWin32Arm64PublishPlan({
  root,
  target,
  staging,
  outDir,
  daemonFile,
  brandDaemonName,
  daemonNames = [],
  pinnedNodeVersion,
  pipelinesSnapshot,
  skillsSnapshot = { directories: [], files: [] },
}) {
  const anchor = { anchorRoot: root, allowMissingRoot: true };
  const stageOpts = { label: 'win32-arm64 core daemon staging' };
  const hostOpts = { ...anchor, label: 'win32-arm64 core daemon output' };
  const otherBrandFiles = staging
    ? daemonNames
        .filter((name) => name !== brandDaemonName)
        .flatMap((n) => [`${n}.exe`, `${n}.exe.identity.json`])
    : [];
  const stagingFileNames = [
    DAEMON_W5_WORKER_FILE,
    ...DAEMON_SECRET_PROTECTION_MEMBERS,
    WINDOWS_PIPE_SECURITY_FILE,
    DAEMON_W5_CONFINEMENT_ADDON_FILE,
    daemonFile,
    `${daemonFile}.identity.json`,
  ];
  const hostFileNames = [
    DAEMON_W5_WORKER_FILE,
    PROCESS_HELPER,
    WINDOWS_PIPE_SECURITY_FILE,
    DAEMON_W5_CONFINEMENT_ADDON_FILE,
    ...DAEMON_SECRET_PROTECTION_MEMBERS,
    daemonFile,
    `${daemonFile}.identity.json`,
  ];
  const mkFiles = (names) => names.map((relativePath) => ({ relativePath }));
  const mapFiles = (trustedRoot, role, names, options) =>
    names.map((relPath) => ({ trustedRoot, role, relPath, options }));
  const mkTree = (trustedRoot, role, subtreeRel, plan, options) => ({
    trustedRoot,
    role,
    subtreeRel,
    directories: plan.directories,
    files: plan.files,
    options,
  });
  const noMaps = { filter: (full) => !isSourceMapFile(full) };
  const cgSrc = join(root, 'packages/desktop-shared/resources/code-graph');
  const ptyLabel = 'win32-arm64 core daemon node-pty';
  const outRoot = staging ? root : outDir;
  const outRole = staging ? 'staged-bin-arm64' : 'stage-dir';
  const outOpts = staging ? stageOpts : hostOpts;
  const codeGraphOpts = { ...outOpts, ownership: 'code-graph' };
  const trees = [
    mkTree(
      join(root, '.cache', 'cli', 'node'),
      'pinned-node-cache',
      `${pinnedNodeVersion}/${target}`,
      {
        directories: [],
        files: mkFiles(['node.exe', '.node-distribution.json']),
      },
      {
        ...anchor,
        ownership: 'pinned-node-cache',
        label: 'win32-arm64 pinned Node cache',
      },
    ),
    mkTree(
      staging ? join(root, '.cache', 'bin', target) : outDir,
      'daemon-pipelines-output',
      PIPELINES_SUBTREE,
      pipelinesSnapshot,
      {
        ...anchor,
        ownership: 'daemon-pipelines',
        label: 'daemon bundled pipelines output',
      },
    ),
    mkTree(outRoot, outRole, 'resources/skills', skillsSnapshot, outOpts),
    mkTree(
      outRoot,
      outRole,
      DAEMON_NODE_PTY_DIRECTORY,
      planWin32Arm64NodePtyTree(root, target),
      staging ? { label: ptyLabel } : { ...anchor, label: ptyLabel },
    ),
    mkTree(
      outRoot,
      outRole,
      'execution-hosts',
      {
        directories: collectDirectoriesFromFiles(DAEMON_EXECUTION_HOST_ENTRIES),
        files: mkFiles(DAEMON_EXECUTION_HOST_ENTRIES),
      },
      outOpts,
    ),
    mkTree(
      outRoot,
      outRole,
      'resources/code-graph',
      collectDirectoryPlan(cgSrc, noMaps),
      codeGraphOpts,
    ),
    ...STAGED_RUNTIME_MODULES.map((mod) => {
      const source = join(root, 'node_modules', ...mod.split('/'));
      return mkTree(
        outRoot,
        outRole,
        `node_modules/${mod}`,
        collectDirectoryPlan(source, {
          filter: stagedRuntimeFilter(
            mod,
            existsSync(source) ? realpathSync(source) : source,
          ),
        }),
        codeGraphOpts,
      );
    }),
  ];
  const files = staging
    ? mapFiles(
        root,
        'staged-bin-arm64',
        [...stagingFileNames, ...otherBrandFiles],
        stageOpts,
      )
    : [
        ...mapFiles(
          outDir,
          'stage-dir',
          [...hostFileNames, `${daemonFile}.sources.json`],
          hostOpts,
        ),
        ...mapFiles(
          root,
          'staged-bin-arm64',
          [PROCESS_HELPER, `${PROCESS_HELPER}.source.json`],
          stageOpts,
        ),
      ];
  return {
    trees,
    files,
    stagingFileNames,
    hostFileNames,
    otherBrandFiles,
    stageOpts,
    hostOpts,
    codeGraphOpts,
  };
}

/**
 * Verifies every managed tree (root, intermediate ancestors, nested dirs, nested
 * files) and every top-level file in `plan` has the required entry kind before
 * any write occurs.
 */
export function assertWin32Arm64PublishPlanSafe(plan) {
  for (const t of plan.trees)
    assertOwnedTreeDestinationKinds(
      t.trustedRoot,
      t.role,
      t.subtreeRel,
      t,
      t.options,
    );
  for (const f of plan.files)
    resolveOwnedReleasePath(f.trustedRoot, f.role, f.relPath, {
      ...f.options,
      mustExist: false,
      expectedKind: 'file',
    });
}

function formatPipelineParseLocation(error) {
  const mark = error?.mark;
  const pos = error?.linePos?.[0];
  const line = Number.isInteger(mark?.line)
    ? mark.line + 1
    : Number.isInteger(pos?.line)
      ? pos.line
      : null;
  const col = Number.isInteger(mark?.column)
    ? mark.column + 1
    : Number.isInteger(pos?.col)
      ? pos.col
      : null;
  return line !== null
    ? ` at line ${line}${col !== null ? `, column ${col}` : ''}`
    : '';
}

/**
 * Walks and validates a rendered bundled-pipelines directory in memory before
 * any persistent cache or staging write occurs.
 */
export function readValidatedWin32Arm64PipelinesSnapshot(sourceDir) {
  const snapshot = walkOwnedReleaseTree(sourceDir, 'stage-dir', '', {
    captureBytes: true,
    label: 'daemon bundled pipelines source',
  });
  const byRel = new Map(snapshot.files.map((e) => [e.relativePath, e]));
  const idxEntry = byRel.get('index.json');
  if (!idxEntry)
    throw new Error('The staged bundled pipelines are missing index.json.');
  let idx;
  try {
    idx = JSON.parse(idxEntry.bytes.toString('utf8'));
  } catch {
    throw new Error('The staged bundled pipelines index.json is invalid JSON.');
  }
  if (!Array.isArray(idx?.pipelines))
    throw new Error(
      'The staged bundled pipelines index.json must have a pipelines array.',
    );
  const seenIds = new Set();
  for (const entry of idx.pipelines) {
    if (typeof entry?.id !== 'string' || entry.id.trim().length === 0)
      throw new Error(
        'Each staged bundled pipeline index entry must have a non-empty string id.',
      );
    const id = entry.id.trim();
    if (seenIds.has(id))
      throw new Error(
        `The staged bundled pipelines index.json contains duplicate pipeline id "${sanitizeDiagnosticText(id)}".`,
      );
    seenIds.add(id);
    if (typeof entry?.filename !== 'string')
      throw new Error(
        `The staged bundled pipelines are missing ${sanitizeDiagnosticText(String(entry?.filename))}.`,
      );
    const { normalized } = validateRelativeReleasePath(
      entry.filename,
      'daemon bundled pipeline entry',
    );
    const fileEntry = byRel.get(normalized);
    if (!fileEntry)
      throw new Error(
        `The staged bundled pipelines are missing ${sanitizeDiagnosticText(normalized)}.`,
      );
    let pipeline;
    try {
      pipeline = parsePipelineText(fileEntry.bytes.toString('utf8'));
    } catch (error) {
      throw new Error(
        `The staged bundled pipeline ${normalized} is invalid (parse failed${formatPipelineParseLocation(error)}).`,
      );
    }
    try {
      if (Object.keys(pipeline.jobs).length === 0) throw new Error('empty');
      normalizePipeline(pipeline);
    } catch {
      throw new Error(
        `The staged bundled pipeline ${normalized} is invalid (schema validation failed).`,
      );
    }
  }
  return snapshot;
}

function stageWin32Arm64Pipelines({
  sourceDir,
  targetDir,
  anchorRoot = null,
  snapshot = null,
}) {
  const validated =
    snapshot ?? readValidatedWin32Arm64PipelinesSnapshot(sourceDir);
  return publishOwnedTreePerFile(
    targetDir,
    'daemon-pipelines-output',
    PIPELINES_SUBTREE,
    sourceDir,
    {
      ownership: 'daemon-pipelines',
      label: 'daemon bundled pipelines output',
      snapshot: validated,
      ...(anchorRoot !== null ? { anchorRoot, allowMissingRoot: true } : {}),
    },
  );
}

/** Copies `sourceDir` beside the daemon in `targetDir`; returns the copy. */
export function stageDaemonBundledPipelines({
  sourceDir,
  targetDir,
  target = null,
  anchorRoot = null,
  snapshot = null,
}) {
  if (target === 'win32-arm64')
    return stageWin32Arm64Pipelines({
      sourceDir,
      targetDir,
      anchorRoot,
      snapshot,
    });
  const destination = join(targetDir, ...DAEMON_BUNDLED_PIPELINES_DIRECTORY);
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(sourceDir, destination, { recursive: true });
  const indexPath = join(destination, 'index.json');
  if (!existsSync(indexPath))
    throw new Error('The staged bundled pipelines are missing index.json.');
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  const entries = Array.isArray(index?.pipelines) ? index.pipelines : [];
  for (const entry of entries) {
    if (
      typeof entry?.filename !== 'string' ||
      !existsSync(join(destination, entry.filename))
    )
      throw new Error(
        `The staged bundled pipelines are missing ${String(entry?.filename)}.`,
      );
  }
  return destination;
}
