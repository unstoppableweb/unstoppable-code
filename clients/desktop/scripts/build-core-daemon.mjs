#!/usr/bin/env node

/**
 * Builds the core daemon as a standalone executable for the host, in the
 * shape `build:cli` produces: an esbuild CJS bundle, a Node SEA blob, and the
 * blob injected into a copy of this Node binary at dist/core-daemon/<name>.
 * `--targets darwin-arm64,darwin-x64` instead stages it for packaging at
 * .cache/bin/<target>/<name> (CAN-4950), leaving dist/core-daemon untouched. A
 * non-host target gets the matching Node from nodejs.org and a blob without a
 * V8 code cache, which only the host architecture accepts. Signing matches
 * the CLI's local build (ad hoc on macOS). Release signing happens inside the
 * app bundle (CAN-3768 decision 2): scripts/mac-sign.cjs gives the staged
 * daemon entitlements.daemon.mac.plist.
 * Every build stages a Node-ABI node-pty beside the executable as node-pty/
 * (CAN-5068; scripts/lib/daemon-node-pty.mjs), built from source for this
 * Node, and scripts/smoke-daemon-node-pty.mjs probes it. The terminal host
 * entry loads it (CAN-5088).
 * Windows also stages the named-pipe security addon beside the executable as
 * windows-pipe-security.node; the daemon fails closed without it. The packaged
 * Windows smoke (C7b, CAN-3950) exercises that load. `--targets win32-x64` or
 * `win32-arm64` (CAN-4965) stages <name>.exe, the addon and node-pty in
 * .cache/bin/<target>, beside the process helper `build:windows-process-identity`
 * built there; MSVC builds the addon and node-pty, so only a host of that
 * target stages it. Release
 * signing covers them with the existing identity; there is no new signer.
 * `--targets linux-x64` or `linux-arm64` (CAN-4966) stages <name>, its
 * node-pty and the W5 worker in .cache/bin/<target> on a host of that target
 * only, since node-pty builds natively. Like the Linux CLI, its base runtime is
 * package.json's pinned, hash-verified `cli-node` distribution, so the build
 * Node must be that version. The app loads the owned-child addon from its CLI
 * copy (`build:cli`), so this stages none.
 * Every packaging target additionally carries the inert native vault addon
 * and its build receipt; host-only development builds may omit it when its
 * prerequisites are unavailable (CAN-5835). CAN-5853 composes present payloads
 * through the authorized native owner; compiled absence leaves the vault unavailable.
 * The SEA refuses NODE_OPTIONS, `--node-options` and SIGUSR1 inspector
 * activation (CLOSED_SEA_RUNTIME); a release build must keep these options.
 * CANOPY_BUILD_ID and CANOPY_RELEASE_FLAVOR define the daemon's own build and
 * launcher flavor (CAN-4504 C-11; read once VA-6b wires them) and are written
 * to <name>.identity.json for the migration-role package check. Without a
 * build ID the daemon is a development build and never migrates.
 * The host build also stages the code-graph runtime with build:cli's own
 * staging (CAN-5072; scripts/lib/code-graph-runtime-staging.mjs): a real
 * resources/code-graph/ directory and real web-tree-sitter, typescript and
 * @typescript/old packages under node_modules/, which a SEA resolves beside its
 * executable, without source maps and, for Linux targets, without source-map
 * directive comments. The Copilot SDK's CommonJS subset and vscode-jsonrpc
 * stage there too (CAN-10638), unloaded until P9-C2. Beside them, execution-hosts/ holds the bundled host
 * entries the daemon runs in its execution host entry mode (CAN-5085). Every
 * packaging target, Windows included (CAN-8013), stages the same runtime and
 * every host entry beside its daemon, which serves terminals (CAN-5088),
 * workflows (CAN-5086) and the code graph (CAN-5089).
 * Every build, host or staged and of any flavor, carries the W5 commit log
 * host (W5b, CAN-5450; CAN-5529) and stages the w5-commit-log-worker.js bundle
 * beside the executable. The daemon composes it only for the W5 host flag,
 * which no launcher passes. Every build also carries the operation ledger and
 * its core.operation module (CAN-5092 S1a), composed only where the compiled
 * ownership rows name the daemon the ledger's writer, which no build does yet.
 * Every build also carries the core.pipeline.definition module and its host
 * (CAN-5092 S1b) but no definitions store: the daemon composes them only
 * where a trusted composition supplies the store and ownership rows naming
 * the daemon the writer, which no build does.
 * On Windows, host and win32-x64 / win32-arm64 staging builds also
 * stage the owned-child addon beside them as core-owned-child.node, which the
 * worker loads for confined capture reads (CAN-5530).
 * On macOS and Linux every build also stages core-owned-child.node beside the
 * daemon, which reads local socket peer credentials through it for the owner
 * handover (CAN-6986): universal on macOS, the build host's architecture on
 * Linux, and signed with the daemon in the app's signing pass.
 * A successful host build last writes <name>.sources.json
 * (scripts/lib/core-daemon-sources.mjs): the hashes of every bundled input,
 * this script's own modules and the staged runtime packages, which dev runs
 * compare to decide whether the daemon is current (GA5, CAN-5540).
 */

import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import {
  assertProcessHelper,
  PROCESS_HELPER,
  stageProcessHelper,
} from './lib/windows-process-helper.mjs';
import {
  ensureOwnedReleaseDirectory,
  publishOwnedBytes,
  removeOwnedReleasePath,
  resolveOwnedReleasePath,
  sha256Bytes,
  walkOwnedReleaseTree,
} from './lib/cli-release-paths.mjs';
import {
  cpSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import { WINDOWS_PIPE_SECURITY_FILE } from '../packages/core-platform/src/endpoints/windows-pipe.ts';
import {
  buildIdentityDefines,
  daemonName,
} from '../packages/protocol/src/brand.ts';
import {
  CODE_GRAPH_RUNTIME_MODULES,
  DAEMON_BUNDLED_PIPELINES_DIRECTORY,
  DAEMON_EXECUTION_HOST_ENTRIES,
  DAEMON_PIPELINE_HOST_ENTRY,
  DAEMON_SECRET_PROTECTION_FILE,
  DAEMON_SECRET_PROTECTION_MEMBERS,
  STAGED_RUNTIME_ROOTS,
} from '../packages/core-platform/src/execution-host/daemon-payload.ts';
import {
  DAEMON_W5_CONFINEMENT_ADDON_FILE,
  DAEMON_W5_WORKER_FILE,
} from '../apps/core-daemon/src/w5-worker-file.ts';
import { listBrandIds, loadBrand } from './brand/load-brand.mjs';
import {
  renderBrandedPipelines,
  renderBrandedSkills,
} from './brand/render-branded-resources.mjs';
import { prepareBrand } from './brand/prepare-brand.mjs';
import { coreDaemonBrandAlias } from './lib/core-daemon-brand-alias.mjs';
import {
  readCloudBaseUrlForBundle,
  readLocalOnlyBuildEnv,
  readSelfHostBuildEnv,
} from './lib/local-only-build-env.mjs';
import { SecretProtectionToolchainUnavailable } from './lib/secret-protection-toolchain.mjs';
import { buildSecretProtection } from './build-secret-protection.mjs';
import {
  assertSecretProtectionTarget,
  clearSecretProtection,
  stageSecretProtection,
} from './lib/daemon-secret-protection.mjs';
import {
  createNativeVaultCatalog,
  encodeNativeVaultCatalog,
  assertFinalNativeVaultBytes,
} from './lib/native-vault-catalog.mjs';
import { signNativeVaultBeforePin } from './lib/native-vault-signing.mjs';
import { canopyBuildVersion } from './lib/canopy-build-version.mjs';
import { buildOwnedChild } from './build-owned-child.mjs';
import {
  buildPeerIdentity,
  PEER_IDENTITY_FILE,
} from './build-peer-identity.mjs';
import { buildWindowsPipeSecurity } from './build-windows-pipe-security.mjs';
import {
  parseTargetArgs,
  resolveTargets,
} from './lib/binary-staging-utils.mjs';
import {
  daemonBuildIdentity,
  daemonIdentityDefines,
  daemonIdentityPath,
} from './lib/check-migration-role-package.mjs';
import {
  CLOSED_SEA_RUNTIME,
  assertClosedSeaNode,
  buildSeaBinary,
  generateSeaBlob,
} from './lib/sea-executable.mjs';
import {
  ensureLinuxNodeBinary,
  ensureOfficialNodeBinary,
  getLinuxNodeDistribution,
  getPinnedNodeDistribution,
} from './lib/cli-node-runtime.mjs';
import {
  DAEMON_NODE_PTY_DIRECTORY,
  inspectStagedDaemonNodePty,
  stageDaemonNodePty,
} from './lib/daemon-node-pty.mjs';
import { bundleDaemonW5Worker } from './lib/core-daemon-w5-host.mjs';
import { stageCodeGraphRuntime } from './lib/code-graph-runtime-staging.mjs';
import { assertStagedCopilotSdk } from './lib/staged-runtime-subset.mjs';
import {
  assertWin32Arm64PublishPlanSafe,
  buildWin32Arm64PublishPlan,
  getWin32Arm64BuildPathInventory,
  publishOwnedTreePerFile,
  readValidatedWin32Arm64PipelinesSnapshot,
  stageDaemonBundledPipelines,
} from './lib/daemon-bundled-pipelines-staging.mjs';
import { stageDaemonBundledSkills } from './lib/daemon-bundled-skills-staging.mjs';
import {
  coreDaemonFacts,
  daemonSecureDirectoryDefines,
  coreDaemonStaticInputs,
} from './lib/dev-core-daemon.mjs';
import {
  filesUnder,
  metafileInputs,
  scriptInputs,
  sourcesRecordPath,
  writeSourcesRecord,
} from './lib/core-daemon-sources.mjs';

// Inputs changed at or after this instant may be either version in the build.
const startedAtMs = Date.now();

// This Node generates the blob and becomes the daemon's runtime, so its
// version is the artifact's.
assertClosedSeaNode(process.version);

const WINDOWS_STAGING_TARGETS = new Set(['win32-x64', 'win32-arm64']);
const LINUX_STAGING_TARGETS = new Set(['linux-x64', 'linux-arm64']);
const STAGING_TARGETS = new Set([
  'darwin-arm64',
  'darwin-x64',
  ...WINDOWS_STAGING_TARGETS,
  ...LINUX_STAGING_TARGETS,
]);
const targetArgs = parseTargetArgs(process.argv.slice(2));
if (targetArgs.host)
  throw new Error(
    'The host build takes no arguments; --host is not supported.',
  );
const stagingTargets =
  targetArgs.targets === null
    ? null
    : resolveTargets(targetArgs, 'core daemon', {
        supportedTargets: STAGING_TARGETS,
      });
if (stagingTargets?.length === 0)
  throw new Error('--targets needs at least one core daemon target.');
if (stagingTargets && process.env.CANOPY_E2E_BUILD === '1')
  throw new Error('E2E core daemon builds cannot stage packaging targets.');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rootPackage = createRequire(import.meta.url)(join(root, 'package.json'));
const brand = loadBrand(process.env.CANOPY_BRAND ?? 'canopy');
const identity = daemonBuildIdentity({ brand, version: rootPackage.version });
// Never let a test-enabled daemon become the development/production binary.
const outDir = join(
  root,
  ...(stagingTargets
    ? ['.cache', 'core-daemon-staging']
    : process.env.CANOPY_E2E_BUILD === '1'
      ? ['.cache', 'e2e-core-daemon-build']
      : ['dist', 'core-daemon']),
);
const target = `${process.platform}-${process.arch}`;
const windowsStagingTargets = (stagingTargets ?? []).filter((stagingTarget) =>
  WINDOWS_STAGING_TARGETS.has(stagingTarget),
);
for (const windowsTarget of windowsStagingTargets)
  if (windowsTarget !== target)
    throw new Error(
      `The ${windowsTarget} core daemon stages only on a ${windowsTarget} host, which builds its pipe security addon with MSVC; this host is ${target}.`,
    );
const windowsStagingTarget = windowsStagingTargets[0] ?? null;
const stagesWindows = windowsStagingTarget !== null;
const linuxStagingTargets = (stagingTargets ?? []).filter((stagingTarget) =>
  LINUX_STAGING_TARGETS.has(stagingTarget),
);
for (const linuxTarget of linuxStagingTargets)
  if (linuxTarget !== target)
    throw new Error(
      `The ${linuxTarget} core daemon stages only on a ${linuxTarget} host, which builds its node-pty natively; this host is ${target}.`,
    );
// The pinned runtime also generates the blob, so the code cache matches it.
const linuxDistribution =
  linuxStagingTargets.length > 0
    ? getLinuxNodeDistribution(rootPackage, target)
    : null;
if (linuxDistribution && process.version !== linuxDistribution.version)
  throw new Error(
    `Staging the ${target} core daemon requires Node ${linuxDistribution.version}, its pinned cli-node runtime; current Node is ${process.version}.`,
  );

const buildsWin32Arm64 =
  target === 'win32-arm64' &&
  (stagingTargets === null || stagingTargets.includes('win32-arm64'));
const isWin32Arm64Staging = windowsStagingTarget === 'win32-arm64';
const isWin32Arm64Host = buildsWin32Arm64 && !stagingTargets;
const pipelinesSubtree = DAEMON_BUNDLED_PIPELINES_DIRECTORY.join('/');
const realRoot = (() => {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
})();
let arm64WorkDir = null;

function cleanupArm64WorkDir() {
  if (!arm64WorkDir) return;
  const dir = arm64WorkDir;
  arm64WorkDir = null;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (cleanupError) {
    console.warn(
      `Warning: could not remove win32-arm64 working directory: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
    );
  }
}

function assertCheckoutDirSafe(dirPath, label, walkExisting = false) {
  const entry = resolveOwnedReleasePath(dirPath, 'stage-dir', '', {
    anchorRoot: root,
    allowMissingRoot: true,
    mustExist: false,
    expectedKind: 'dir',
    label,
  });
  let checkPath = entry.fullPath;
  while (checkPath !== root && !existsSync(checkPath)) {
    checkPath = dirname(checkPath);
  }
  const actual = relative(realRoot, realpathSync(checkPath));
  const expected = relative(root, checkPath);
  const mismatch =
    process.platform === 'win32'
      ? actual.toLowerCase() !== expected.toLowerCase()
      : actual !== expected;
  if (actual.startsWith('..') || isAbsolute(actual) || mismatch)
    throw new Error(`Refusing symlink or directory junction in ${label}`);
  if (entry.stat === null) return;
  if (walkExisting)
    walkOwnedReleaseTree(entry.fullPath, 'stage-dir', '', {
      anchorRoot: root,
      label,
    });
}

function publishPerFile(trustedRoot, role, relPath, sourcePath, options) {
  const bytes = readFileSync(sourcePath);
  return publishOwnedBytes(
    trustedRoot,
    role,
    relPath,
    bytes,
    sha256Bytes(bytes),
    options,
  );
}

function removeOwnedFileOnly(trustedRoot, role, relPath, options) {
  const resolved = resolveOwnedReleasePath(trustedRoot, role, relPath, {
    ...options,
    mustExist: false,
    expectedKind: 'file',
  });
  if (resolved.stat === null) return false;
  unlinkSync(resolved.fullPath);
  return true;
}

function assertVerifiedArm64NodePty(nodePtyDir, platformTarget) {
  const { problems } = inspectStagedDaemonNodePty(nodePtyDir, {
    target: platformTarget,
  });
  if (problems.length > 0)
    throw new Error(
      `Staged daemon node-pty failed verification: ${problems.join('; ')}`,
    );
}

const executableName = (name, platformTarget) =>
  `${name}${platformTarget.startsWith('win32-') ? '.exe' : ''}`;
const daemonNames = stagingTargets
  ? listBrandIds().map((id) => daemonName(loadBrand(id)))
  : [];

let arm64PinnedDist = null;
if (buildsWin32Arm64) {
  arm64PinnedDist = getPinnedNodeDistribution(rootPackage, target);
  const exeSha =
    rootPackage?.['cli-node']?.artifacts?.['win32-arm64']?.executableSha256;
  if (typeof exeSha !== 'string' || !/^[a-f0-9]{64}$/.test(exeSha))
    throw new Error(
      'package.json cli-node.artifacts.win32-arm64.executableSha256 must be 64 lowercase hexadecimal characters',
    );
  if (process.version !== arm64PinnedDist.version)
    throw new Error(
      `Building the ${target} core daemon requires Node ${arm64PinnedDist.version}, its pinned cli-node runtime; current Node is ${process.version}.`,
    );
  resolveOwnedReleasePath(root, 'stage-dir', '', {
    mustExist: true,
    expectedKind: 'dir',
    label: 'checkout root',
  });
  const outDirRel = relative(root, outDir).split(sep).join('/');
  for (const entry of getWin32Arm64BuildPathInventory({
    staging: isWin32Arm64Staging,
    outDirRel,
    brandId: brand.id,
  })) {
    assertCheckoutDirSafe(
      join(root, ...entry.path.split('/')),
      `win32-arm64 ${entry.owner} (${entry.path})`,
      true,
    );
  }
}

// The staged daemon runs beside it; fail before bundling when it is stale.
if (stagesWindows) {
  const windowsArch = windowsStagingTarget.slice('win32-'.length);
  try {
    assertProcessHelper(root, windowsArch);
  } catch (error) {
    throw new Error(
      `Staging the Windows core daemon needs a fresh process helper in .cache/bin/${windowsStagingTarget}; run \`pnpm run build:windows-process-identity\` first.`,
      { cause: error },
    );
  }
}

const exePath = join(outDir, executableName(daemonName(brand), target));
/**
 * CAN-6986: whether this host's POSIX owned-child addon runs on `target`: the
 * Darwin build is universal, the Linux one matches the build host.
 */
const ownedChildFits = (target) =>
  process.platform === 'darwin'
    ? target.startsWith('darwin-')
    : process.platform === 'linux' && target === `linux-${process.arch}`;

/** Copies the owned-child addon beside a daemon; Linux packages need 0644. */
function stageOwnedChild(addon, destination) {
  const staged = join(destination, DAEMON_W5_CONFINEMENT_ADDON_FILE);
  cpSync(addon, staged);
  if (process.platform === 'linux') chmodSync(staged, 0o644);
}

const stagingDirectory = (stagingTarget) =>
  join(root, '.cache', 'bin', stagingTarget);
const stagedPaths = (stagingTargets ?? []).map((stagingTarget) =>
  join(
    stagingDirectory(stagingTarget),
    executableName(daemonName(brand), stagingTarget),
  ),
);
const stagedPipeSecurity = windowsStagingTarget
  ? join(stagingDirectory(windowsStagingTarget), WINDOWS_PIPE_SECURITY_FILE)
  : null;
const stagedConfinementAddon = windowsStagingTarget
  ? join(
      stagingDirectory(windowsStagingTarget),
      DAEMON_W5_CONFINEMENT_ADDON_FILE,
    )
  : null;

for (const payloadTarget of stagingTargets ?? [target])
  assertSecretProtectionTarget(payloadTarget);

let arm64BaseNode = null;
let arm64PayloadDir = null;
let arm64RenderedPipelinesSnapshot = null;
let arm64RenderedSkillsSnapshot = null;
let arm64PublishPlan = null;
if (buildsWin32Arm64) {
  // Validate bundled pipelines + skills and verify the whole publish plan's
  // destination kinds BEFORE any persistent write (including .cache/cli/node).
  console.log('Staging the bundled pipeline definitions…');
  const renderedTemp = mkdtempSync(join(tmpdir(), 'core-daemon-pipelines-'));
  try {
    renderBrandedPipelines(brand, join(renderedTemp, 'pipelines'));
    arm64RenderedPipelinesSnapshot = readValidatedWin32Arm64PipelinesSnapshot(
      join(renderedTemp, 'pipelines'),
    );
    const renderedSkillsDir = join(renderedTemp, 'skills');
    renderBrandedSkills(brand, renderedSkillsDir);
    arm64RenderedSkillsSnapshot = existsSync(renderedSkillsDir)
      ? walkOwnedReleaseTree(renderedSkillsDir, 'stage-dir', '', {
          captureBytes: true,
          label: 'daemon bundled skills source',
        })
      : { directories: [], files: [] };
  } finally {
    rmSync(renderedTemp, { recursive: true, force: true });
  }
  arm64PublishPlan = buildWin32Arm64PublishPlan({
    root,
    target,
    staging: isWin32Arm64Staging,
    outDir,
    daemonFile: executableName(daemonName(brand), target),
    brandDaemonName: daemonName(brand),
    daemonNames,
    pinnedNodeVersion: arm64PinnedDist.version,
    pipelinesSnapshot: arm64RenderedPipelinesSnapshot,
    skillsSnapshot: arm64RenderedSkillsSnapshot,
  });
  assertWin32Arm64PublishPlanSafe(arm64PublishPlan);
  arm64BaseNode = await ensureOfficialNodeBinary({
    nodeCacheRoot: join(root, '.cache', 'cli', 'node'),
    target,
    label: 'core daemon',
    packageJson: rootPackage,
    checkoutRoot: root,
  });
  const workParent = isWin32Arm64Staging
    ? outDir
    : join(root, '.cache', 'core-daemon-staging');
  ensureOwnedReleaseDirectory(workParent, 'stage-dir', '', {
    anchorRoot: root,
    allowMissingRoot: true,
    label: 'win32-arm64 core daemon working directory',
  });
  arm64WorkDir = mkdtempSync(join(workParent, 'win32-arm64-'));
  arm64PayloadDir = join(arm64WorkDir, 'payload');
  mkdirSync(arm64PayloadDir);
} else {
  mkdirSync(outDir, { recursive: true });
  clearSecretProtection(outDir);
  clearSecretProtection(join(outDir, 'native'));
  // A failed build must not leave the previous build's identity behind, nor a
  // previously staged daemon or addon for verification to accept. Packaging
  // copies the whole staging directory, so every brand's daemon goes: one bundle
  // ships one.
  rmSync(daemonIdentityPath(exePath), { force: true });
  rmSync(sourcesRecordPath(exePath), { force: true });
  for (const stagingTarget of stagingTargets ?? []) {
    clearSecretProtection(stagingDirectory(stagingTarget));
    for (const name of daemonNames) {
      const path = join(
        stagingDirectory(stagingTarget),
        executableName(name, stagingTarget),
      );
      rmSync(path, { force: true });
      rmSync(daemonIdentityPath(path), { force: true });
    }
    rmSync(join(stagingDirectory(stagingTarget), DAEMON_NODE_PTY_DIRECTORY), {
      recursive: true,
      force: true,
    });
    rmSync(join(stagingDirectory(stagingTarget), DAEMON_W5_WORKER_FILE), {
      force: true,
    });
  }
  if (stagesWindows) {
    rmSync(stagedPipeSecurity, { force: true });
    rmSync(stagedConfinementAddon, { force: true });
  }
  rmSync(join(outDir, DAEMON_NODE_PTY_DIRECTORY), {
    recursive: true,
    force: true,
  });
  rmSync(join(outDir, DAEMON_W5_WORKER_FILE), { force: true });
  const stagesHostConfinementAddon =
    process.platform === 'win32' && !stagingTargets;
  if (!stagesHostConfinementAddon)
    rmSync(join(outDir, DAEMON_W5_CONFINEMENT_ADDON_FILE), { force: true });
}

const buildDir = buildsWin32Arm64 ? arm64WorkDir : outDir;
const bundlePath = join(buildDir, 'main.bundle.js');
const blobPath = join(buildDir, 'sea-prep.blob');
const workerPath = join(buildDir, DAEMON_W5_WORKER_FILE);

// Bundled inputs, resolved from esbuild's working directory.
const bundledInputs = [];
const recordInputs = (result) =>
  bundledInputs.push(...metafileInputs(result.metafile, process.cwd()));

try {
  const secretProtectionDirectory = join(
    root,
    'packages/core-platform/native/secret-protection',
  );
  const secretProtectionInputs = filesUnder(secretProtectionDirectory);
  let secretProtection = null;
  let secretProtectionUnavailable = null;
  try {
    secretProtection = buildSecretProtection({
      out: join(buildDir, 'native', DAEMON_SECRET_PROTECTION_FILE),
    });
    if (!secretProtection)
      throw new Error('Native vault addon is unavailable on this host');
  } catch (error) {
    if (
      stagingTargets ||
      !(error instanceof SecretProtectionToolchainUnavailable)
    )
      throw error;
    secretProtectionUnavailable = error.message;
    console.warn(
      `Native vault prerequisite unavailable: ${error.message}; payload was not staged for this host-only development daemon. Packaging still requires it.`,
    );
  }

  if (secretProtection)
    await signNativeVaultBeforePin({
      file: secretProtection,
      root,
      staging: stagingTargets !== null,
    });
  const nativeCatalog = createNativeVaultCatalog({
    file: secretProtection,
    target,
    identity,
    version: rootPackage.version,
  });

  console.log('Bundling core daemon with esbuild…');
  // Ship the fixed worker in the SEA. Only workerData contains document text.
  const memoryMerge = await build({
    entryPoints: [
      join(root, 'apps/core-daemon/src/memory-sync-merge-worker.ts'),
    ],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    minify: true,
    write: false,
    metafile: true,
  });
  recordInputs(memoryMerge);
  // CAN-9911: the Codex compat build worker, embedded the same way; only
  // workerData carries the build's paths and names. Its build writes
  // BRAND.displayName into the copy's manifest, so it reads the brand being
  // built, as the main bundle does (CAN-7973).
  const codexCompatBuild = await build({
    entryPoints: [
      join(root, 'apps/core-daemon/src/codex-compat-build-worker.ts'),
    ],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    minify: true,
    write: false,
    metafile: true,
    alias: coreDaemonBrandAlias(root, brand.id, (id) =>
      prepareBrand(id, { log: false }),
    ),
  });
  recordInputs(codexCompatBuild);
  const mainBuild = await build({
    entryPoints: [join(root, 'apps', 'core-daemon', 'src', 'main.ts')],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    minify: true,
    outfile: bundlePath,
    external: ['node:*'],
    metafile: true,
    // CAN-9909 8a-H: the daemon serves its agent host in process, and that
    // host's helper runner loads the Claude SDK, an ES module that reads
    // import.meta.url when it loads; this CommonJS bundle gives it the
    // bundle's own URL.
    banner: {
      js: 'var __canopyDaemonImportMetaUrl = require("node:url").pathToFileURL(__filename).href;',
    },
    // CAN-7973: the canopy.json filler reads the brand being built.
    alias: coreDaemonBrandAlias(root, brand.id, (id) =>
      prepareBrand(id, { log: false }),
    ),
    define: {
      __MEMORY_SYNC_MERGE_WORKER__: JSON.stringify(
        memoryMerge.outputFiles[0].text,
      ),
      __CODEX_COMPAT_BUILD_WORKER__: JSON.stringify(
        codexCompatBuild.outputFiles[0].text,
      ),
      'import.meta.url': '__canopyDaemonImportMetaUrl',
      __CANOPY_COMPILED_RUNTIME__: 'true',
      // CAN-6997: the Cloud account E2E composition also needs its runtime
      // opt-in; production selection stays off.
      __CANOPY_E2E__: JSON.stringify(process.env.CANOPY_E2E_BUILD === '1'),
      // CAN-9907: the egress-guarded build profile, as pipelineHostDefines()
      // and the app pass it; only apps/core-daemon/src/egress-policy.ts reads
      // it (check:local-only-egress).
      __CANOPY_LOCAL_ONLY__: JSON.stringify(readLocalOnlyBuildEnv(process.env)),
      __CANOPY_SELF_HOST__: JSON.stringify(readSelfHostBuildEnv(process.env)),
      __CANOPY_NATIVE_ARTIFACT_CATALOG__: JSON.stringify(
        encodeNativeVaultCatalog(nativeCatalog),
      ),
      // The app's __CANOPY_APP_VERSION__ expression, so each release
      // candidate's daemon and app report the same build (CAN-4729).
      __CANOPY_DAEMON_BUILD_VERSION__: JSON.stringify(
        canopyBuildVersion(process.env, rootPackage.version),
      ),
      __CANOPY_DAEMON_BUILD_BRAND_ID__: JSON.stringify(brand.id),
      __CANOPY_DAEMON_BUILD_BRAND_DISPLAY_NAME__: JSON.stringify(
        brand.displayName,
      ),
      __CANOPY_DAEMON_BUILD_BRAND_TOOL_NAMESPACE__: JSON.stringify(
        brand.tools.namespace,
      ),
      // CAN-9907: the repository core.integration.sourceRepository.star stars.
      __CANOPY_DAEMON_BUILD_SOURCE_REPOSITORY_URL__: JSON.stringify(
        brand.web.marketing?.sourceRepository?.url ?? null,
      ),
      ...daemonSecureDirectoryDefines({ brand }),
      __CANOPY_DAEMON_BUILD_COWORK_DIR_NAME__: JSON.stringify(
        brand.storage.projectConfigDirNames[0],
      ),
      // CAN-9910 S1: project discovery scans each folder's pipelines.
      __CANOPY_DAEMON_BUILD_PROJECT_CONFIG_DIR_NAMES__: JSON.stringify(
        brand.storage.projectConfigDirNames,
      ),
      __CANOPY_DAEMON_BUILD_TOOLS_NAMESPACE__: JSON.stringify(
        brand.tools.namespace,
      ),
      // CAN-6997: the Cloud the account services verify keys against; null in
      // a local-only build or when no base URL is configured.
      __CANOPY_DAEMON_CLOUD_ENDPOINT__: JSON.stringify(
        readCloudBaseUrlForBundle(process.env)
          ? {
              baseUrl: readCloudBaseUrlForBundle(process.env),
              wellKnownNamespace: brand.web.wellKnownNamespace,
              apiNamespace: brand.web.apiNamespace,
            }
          : null,
      ),
      // CAN-6997: an E2E build only may re-point the daemon's Cloud at launch,
      // as the app does with CANOPY_E2E_CLOUD_BASE_URL; other builds define
      // null, so the branch and the variable name are eliminated.
      __CANOPY_DAEMON_E2E_CLOUD__: JSON.stringify(
        process.env.CANOPY_E2E_BUILD === '1'
          ? {
              wellKnownNamespace: brand.web.wellKnownNamespace,
              apiNamespace: brand.web.apiNamespace,
            }
          : null,
      ),
      // CAN-9909: pinned provider runtime artifacts and Ollama build gate for
      // native `worker.agent.provider.platform.get` in the SEA daemon bundle.
      __CANOPY_CURSOR_CLI__: JSON.stringify(
        rootPackage['cursor-cli'] ?? { version: 'unknown', artifacts: {} },
      ),
      __CANOPY_COPILOT_CLI__: JSON.stringify(
        rootPackage['copilot-cli'] ?? { version: 'unknown', artifacts: {} },
      ),
      __CANOPY_OPENCODE_CLI__: JSON.stringify(
        rootPackage['opencode-cli'] ?? { version: 'unknown', artifacts: {} },
      ),
      __CANOPY_ANTIGRAVITY_CLI__: JSON.stringify(
        rootPackage['antigravity-cli'] ?? { version: 'unknown', artifacts: {} },
      ),
      __CANOPY_OLLAMA_ENABLED__: JSON.stringify(
        process.env.CANOPY_OLLAMA_ENABLED === undefined
          ? true
          : ['1', 'true', 'yes', 'on'].includes(
              process.env.CANOPY_OLLAMA_ENABLED.trim().toLowerCase(),
            ),
      ),
      ...daemonIdentityDefines(identity),
    },
  });
  recordInputs(mainBuild);
  console.log('Bundling the W5 commit log worker…');
  recordInputs(await bundleDaemonW5Worker({ root, outfile: workerPath }));

  const hostBaseNode = linuxDistribution
    ? await ensureLinuxNodeBinary({
        nodeCacheRoot: join(root, '.cache', 'cli', 'node'),
        distribution: linuxDistribution,
      })
    : arm64BaseNode;

  console.log('Generating SEA blob…');
  generateSeaBlob({
    main: bundlePath,
    blobPath,
    configPath: join(buildDir, 'sea-config.json'),
    useCodeCache: true,
    ...CLOSED_SEA_RUNTIME,
    ...(hostBaseNode && { nodeBinaryPath: hostBaseNode }),
    cwd: root,
  });
  // V8 rejects a code cache from another architecture and warns on stderr at
  // every launch, so a cross-built daemon gets a blob without one.
  const portableBlobPath = join(buildDir, 'sea-prep.portable.blob');
  if (stagingTargets?.some((stagingTarget) => stagingTarget !== target)) {
    console.log('Generating portable SEA blob for cross-built targets…');
    generateSeaBlob({
      main: bundlePath,
      blobPath: portableBlobPath,
      configPath: join(buildDir, 'sea-config.portable.json'),
      useCodeCache: false,
      ...CLOSED_SEA_RUNTIME,
      cwd: root,
    });
  }

  /**
   * The bundled pipeline definitions the dormant definitions host reads
   * (CAN-5092), rendered with the brand's tokens from the current sources
   * on every build, never from a brand cache. They are platform-neutral, so
   * every target stages them.
   */
  function stageDaemonPipelineDefinitions(targetDir, platformTarget = target) {
    console.log('Staging the bundled pipeline definitions…');
    const rendered = mkdtempSync(join(tmpdir(), 'core-daemon-pipelines-'));
    try {
      renderBrandedPipelines(brand, join(rendered, 'pipelines'));
      stageDaemonBundledPipelines({
        sourceDir: join(rendered, 'pipelines'),
        targetDir,
        target: platformTarget,
        ...(platformTarget === 'win32-arm64' ? { anchorRoot: root } : {}),
      });
    } finally {
      rmSync(rendered, { recursive: true, force: true });
    }
  }

  /**
   * The bundled skills the daemon's skill list reads (CAN-4483), rendered
   * with the brand's tokens from the current sources the way the desktop's
   * own resources are, so the two trees match. Platform-neutral: every
   * target stages them.
   */
  function stageDaemonSkillsTree(targetDir) {
    console.log('Staging the bundled skills…');
    const rendered = mkdtempSync(join(tmpdir(), 'core-daemon-skills-'));
    try {
      renderBrandedSkills(brand, join(rendered, 'skills'));
      stageDaemonBundledSkills({
        sourceDir: join(rendered, 'skills'),
        targetDir,
      });
    } finally {
      rmSync(rendered, { recursive: true, force: true });
    }
  }

  function stageDaemonCodeGraphRuntime(targetDir, platformTarget) {
    console.log('Staging the code-graph runtime…');
    stageCodeGraphRuntime({ root, targetDir, target: platformTarget });
    for (const required of [
      join('resources', 'code-graph', 'manifest.json'),
      join('resources', 'code-graph', 'runtime', 'web-tree-sitter.wasm'),
      ...CODE_GRAPH_RUNTIME_MODULES.map((name) =>
        join('node_modules', name, 'package.json'),
      ),
    ])
      if (!existsSync(join(targetDir, required)))
        throw new Error(
          `The staged code-graph runtime is missing ${required}.`,
        );
    assertStagedCopilotSdk(targetDir, 'The staged Copilot SDK is incomplete');
  }

  // Each entry is its own CJS bundle, loaded by the execution host shell on a
  // worker thread. The graph runtime packages stay external and resolve from
  // the staged node_modules/.
  /**
   * The keys and values scripts/build-cli.mjs defines, so the execution
   * engine's executor builds in the pipeline host as it does in the CLI
   * (CAN-5086).
   */
  function pipelineHostDefines() {
    return {
      __CANOPY_COMPILED_RUNTIME__: 'true',
      ...buildIdentityDefines(
        brand.id,
        process.env.CANOPY_RELEASE_FLAVOR ?? 'dev',
        process.env.CANOPY_E2E_BUILD === '1' ||
          process.env.CANOPY_TEST_DATA_OVERRIDES === '1',
      ),
      __CANOPY_CLI_LINUX_ARM64_DEVELOPMENT__: JSON.stringify(
        target === 'linux-arm64' ||
          (stagingTargets ?? []).includes('linux-arm64'),
      ),
      __CANOPY_CLOUD_BASE_URL__: JSON.stringify(
        readCloudBaseUrlForBundle(process.env),
      ),
      // Same parser as electron.vite.config.ts and build-cli.mjs.
      __CANOPY_LOCAL_ONLY__: JSON.stringify(readLocalOnlyBuildEnv(process.env)),
      __CANOPY_SELF_HOST__: JSON.stringify(readSelfHostBuildEnv(process.env)),
      __CANOPY_RELEASE_FLAVOR__: JSON.stringify(
        process.env.CANOPY_RELEASE_FLAVOR ?? 'stable',
      ),
      __CANOPY_E2E__: JSON.stringify(process.env.CANOPY_E2E_BUILD === '1'),
      __CANOPY_MOCK_LLM_BASE_URL__:
        process.env.CANOPY_E2E_BUILD === '1'
          ? (JSON.stringify(process.env.CANOPY_MOCK_LLM_BASE_URL) ??
            'undefined')
          : 'undefined',
      __CANOPY_LINEAR_API_BASE_URL__:
        process.env.CANOPY_E2E_BUILD === '1'
          ? (JSON.stringify(process.env.CANOPY_LINEAR_API_BASE_URL) ??
            'undefined')
          : 'undefined',
      __CANOPY_CURSOR_CLI__: JSON.stringify(
        rootPackage['cursor-cli'] ?? { version: 'unknown', artifacts: {} },
      ),
      __CANOPY_COPILOT_CLI__: JSON.stringify(
        rootPackage['copilot-cli'] ?? { version: 'unknown', artifacts: {} },
      ),
      __CANOPY_OPENCODE_CLI__: JSON.stringify(
        rootPackage['opencode-cli'] ?? { version: 'unknown', artifacts: {} },
      ),
      __CANOPY_ANTIGRAVITY_CLI__: JSON.stringify(
        rootPackage['antigravity-cli'] ?? { version: 'unknown', artifacts: {} },
      ),
    };
  }

  async function stageExecutionHostEntries(
    targetDir,
    names = DAEMON_EXECUTION_HOST_ENTRIES,
  ) {
    const hostsDir = join(targetDir, 'execution-hosts');
    rmSync(hostsDir, { recursive: true, force: true });
    console.log('Bundling execution host entries…');
    for (const name of names) {
      const pipelineHost = name === DAEMON_PIPELINE_HOST_ENTRY;
      const brandModule = join(
        root,
        '.cache',
        'brand',
        brand.id,
        'desktop-brand.ts',
      );
      if (pipelineHost && !existsSync(brandModule))
        prepareBrand(brand.id, { log: false });
      const hostBuild = await build({
        entryPoints: [
          pipelineHost
            ? join(
                root,
                'packages',
                'execution-engine',
                'src',
                'node',
                'pipelines',
                'daemon-host',
                'entry.ts',
              )
            : join(
                root,
                'apps',
                'core-daemon',
                'src',
                'host-entries',
                name.replace(/\.js$/, '.ts'),
              ),
        ],
        bundle: true,
        platform: 'node',
        target: 'node24',
        format: 'cjs',
        minify: true,
        outfile: join(hostsDir, name),
        external: ['node:*', 'web-tree-sitter', 'typescript'],
        metafile: true,
        alias: {
          '@canopy/copilot-recipient': join(
            root,
            'packages',
            'copilot-recipient',
            'src',
          ),
          '@canopy/code-graph': join(root, 'packages', 'code-graph', 'src'),
          ...(pipelineHost && {
            '@canopy/execution-engine': join(
              root,
              'packages',
              'execution-engine',
              'src',
            ),
          }),
          ...(pipelineHost && { '@canopy/brand/current': brandModule }),
        },
        ...(pipelineHost && {
          tsconfig: join(root, 'tsconfig.base.json'),
        }),
        ...(pipelineHost && { define: pipelineHostDefines() }),
      });
      // The host builds from the execution engine alone (CAN-6173): a
      // desktop-shared module in its bundle is a boundary regression.
      const desktopShared = Object.keys(hostBuild.metafile.inputs).filter(
        (input) => input.split(/[\\/]/).includes('desktop-shared'),
      );
      if (desktopShared.length > 0)
        throw new Error(
          `The ${name} bundle includes desktop-shared modules: ${desktopShared.slice(0, 5).join(', ')}`,
        );
      recordInputs(hostBuild);
    }
  }

  function writeIdentity(executablePath) {
    writeFileSync(
      daemonIdentityPath(executablePath),
      `${JSON.stringify(identity, null, 2)}\n`,
    );
  }

  // Every staged runtime root, Copilot SDK included, under code-graph ownership.
  const arm64CodeGraphSubtrees = STAGED_RUNTIME_ROOTS;

  if (stagingTargets) {
    // Built before the daemon and staged after it, so a failed build of either
    // stages neither.
    const workingWinDir = windowsStagingTarget
      ? isWin32Arm64Staging
        ? arm64PayloadDir
        : join(outDir, windowsStagingTarget)
      : null;
    const workingAddon = workingWinDir
      ? join(workingWinDir, WINDOWS_PIPE_SECURITY_FILE)
      : null;
    const workingConfinementAddon = workingWinDir
      ? join(workingWinDir, DAEMON_W5_CONFINEMENT_ADDON_FILE)
      : null;
    if (stagesWindows) {
      console.log('Building the Windows pipe security addon…');
      buildWindowsPipeSecurity({ out: workingAddon });
      console.log('Building the W5 confinement addon…');
      buildOwnedChild({ out: workingConfinementAddon });
    }
    // CAN-6986: one POSIX owned-child build, copied beside each daemon it fits.
    const posixOwnedChild =
      process.platform !== 'win32' &&
      stagingTargets.some((staged) => ownedChildFits(staged))
        ? buildOwnedChild({
            out: join(
              outDir,
              'posix-owned-child',
              DAEMON_W5_CONFINEMENT_ADDON_FILE,
            ),
          })
        : null;
    // CAN-9055 B1: the daemon loads the peer-identity addon beside itself
    // (main.ts) and desktop main reads its cdhash through it. One universal
    // Darwin build, copied beside each staged macOS daemon.
    const darwinPeerIdentity =
      process.platform === 'darwin' &&
      stagingTargets.some((staged) => staged.startsWith('darwin-'))
        ? buildPeerIdentity({
            out: join(outDir, 'darwin-peer-identity', PEER_IDENTITY_FILE),
          })
        : null;
    for (const [index, stagingTarget] of stagingTargets.entries()) {
      const stagedPath = stagedPaths[index];
      const isArm64Target = stagingTarget === 'win32-arm64';
      console.log(`Building staged core daemon for ${stagingTarget}…`);
      const baseNodePath =
        stagingTarget === target
          ? (hostBaseNode ?? process.execPath)
          : await ensureOfficialNodeBinary({
              nodeCacheRoot: join(root, '.cache', 'cli', 'node'),
              target: stagingTarget,
              label: 'core daemon',
              packageJson: rootPackage,
              checkoutRoot: root,
            });
      const daemonFile = executableName(daemonName(brand), stagingTarget);
      const stageTargetDir = isArm64Target
        ? arm64PayloadDir
        : dirname(stagedPath);
      const workingPath = isArm64Target
        ? join(arm64PayloadDir, daemonFile)
        : join(outDir, stagingTarget, daemonFile);
      if (!isArm64Target) {
        // Built under its own name outside the packaged directory, then moved:
        // an interrupted build must not leave a plain Node binary (or a partial
        // file) where verification or packaging would pick it up.
        mkdirSync(dirname(workingPath), { recursive: true });
        mkdirSync(dirname(stagedPath), { recursive: true });
      }
      buildSeaBinary({
        baseNodePath,
        outputPath: workingPath,
        target: stagingTarget,
        blobPath: stagingTarget === target ? blobPath : portableBlobPath,
        cwd: root,
      });
      // Before the daemon moves in: a staged daemon always has its node-pty
      // and W5 worker.
      stageDaemonNodePty({
        root,
        target: stagingTarget,
        destination: join(stageTargetDir, DAEMON_NODE_PTY_DIRECTORY),
      });
      if (isArm64Target)
        assertVerifiedArm64NodePty(
          join(stageTargetDir, DAEMON_NODE_PTY_DIRECTORY),
          stagingTarget,
        );
      else {
        cpSync(workerPath, join(stageTargetDir, DAEMON_W5_WORKER_FILE));
        stageDaemonPipelineDefinitions(stageTargetDir, stagingTarget);
        stageDaemonSkillsTree(stageTargetDir);
      }
      // Every OS serves terminals, workflows and the code graph from these
      // hosts (CAN-5088, CAN-5086, CAN-5089; Windows CAN-5091, CAN-8013).
      stageDaemonCodeGraphRuntime(stageTargetDir, stagingTarget);
      await stageExecutionHostEntries(stageTargetDir);
      stageSecretProtection({
        source: secretProtection,
        destination: stageTargetDir,
        target: stagingTarget,
      });
      if (isArm64Target) {
        writeIdentity(workingPath);
        assertFinalNativeVaultBytes({
          daemonPath: workingPath,
          target: stagingTarget,
        });
        const { stageOpts, codeGraphOpts, stagingFileNames, otherBrandFiles } =
          arm64PublishPlan;
        assertWin32Arm64PublishPlanSafe(arm64PublishPlan);
        for (const subtree of arm64CodeGraphSubtrees)
          publishOwnedTreePerFile(
            root,
            'staged-bin-arm64',
            subtree,
            join(arm64PayloadDir, ...subtree.split('/')),
            codeGraphOpts,
          );
        removeOwnedReleasePath(
          root,
          'staged-bin-arm64',
          'node_modules/@typescript/native',
          { ...codeGraphOpts, allowNativeTsRemoval: true },
        );
        for (const subtree of [DAEMON_NODE_PTY_DIRECTORY, 'execution-hosts'])
          publishOwnedTreePerFile(
            root,
            'staged-bin-arm64',
            subtree,
            join(arm64PayloadDir, ...subtree.split('/')),
            subtree === DAEMON_NODE_PTY_DIRECTORY
              ? { label: 'win32-arm64 core daemon node-pty' }
              : stageOpts,
          );
        publishOwnedTreePerFile(
          root,
          'staged-bin-arm64',
          'resources/skills',
          null,
          {
            ...stageOpts,
            snapshot: arm64RenderedSkillsSnapshot,
          },
        );
        stageDaemonBundledPipelines({
          sourceDir: null,
          targetDir: stagingDirectory(stagingTarget),
          target: stagingTarget,
          anchorRoot: root,
          snapshot: arm64RenderedPipelinesSnapshot,
        });
        const stageSources = new Map([
          [DAEMON_W5_WORKER_FILE, workerPath],
          ...DAEMON_SECRET_PROTECTION_MEMBERS.map((m) => [
            m,
            join(arm64PayloadDir, m),
          ]),
          [WINDOWS_PIPE_SECURITY_FILE, workingAddon],
          [DAEMON_W5_CONFINEMENT_ADDON_FILE, workingConfinementAddon],
          [daemonFile, workingPath],
          [`${daemonFile}.identity.json`, daemonIdentityPath(workingPath)],
        ]);
        for (const rel of stagingFileNames)
          publishPerFile(
            root,
            'staged-bin-arm64',
            rel,
            stageSources.get(rel),
            stageOpts,
          );
        for (const rel of otherBrandFiles)
          removeOwnedFileOnly(root, 'staged-bin-arm64', rel, stageOpts);
        assertFinalNativeVaultBytes({
          daemonPath: stagedPath,
          target: stagingTarget,
        });
        console.log(`Staged core daemon ${stagingTarget} at ${stagedPath}`);
        console.log(
          `Staged ${WINDOWS_PIPE_SECURITY_FILE} at ${stagedPipeSecurity}`,
        );
        console.log(
          `Staged ${DAEMON_W5_CONFINEMENT_ADDON_FILE} at ${stagedConfinementAddon}`,
        );
        continue;
      }
      if (posixOwnedChild && ownedChildFits(stagingTarget))
        stageOwnedChild(posixOwnedChild, stageTargetDir);
      if (darwinPeerIdentity && stagingTarget.startsWith('darwin-'))
        cpSync(darwinPeerIdentity, join(stageTargetDir, PEER_IDENTITY_FILE));
      renameSync(workingPath, stagedPath);
      writeIdentity(stagedPath);
      assertFinalNativeVaultBytes({
        daemonPath: stagedPath,
        target: stagingTarget,
      });
      console.log(`Staged core daemon ${stagingTarget} at ${stagedPath}`);
    }
    if (stagesWindows && !isWin32Arm64Staging) {
      renameSync(workingAddon, stagedPipeSecurity);
      console.log(
        `Staged ${WINDOWS_PIPE_SECURITY_FILE} at ${stagedPipeSecurity}`,
      );
      renameSync(workingConfinementAddon, stagedConfinementAddon);
      console.log(
        `Staged ${DAEMON_W5_CONFINEMENT_ADDON_FILE} at ${stagedConfinementAddon}`,
      );
    }
  } else {
    const hostDir = isWin32Arm64Host ? arm64PayloadDir : outDir;
    const hostExe = join(hostDir, executableName(daemonName(brand), target));
    console.log('Building standalone host daemon…');
    buildSeaBinary({
      baseNodePath: hostBaseNode ?? process.execPath,
      outputPath: hostExe,
      target,
      blobPath,
      cwd: root,
    });
    if (secretProtection)
      stageSecretProtection({
        source: secretProtection,
        destination: hostDir,
        target,
      });
    writeIdentity(hostExe);
    if (secretProtection)
      assertFinalNativeVaultBytes({ daemonPath: hostExe, target });
    // A dev host without the addon's toolchain still gets a daemon; it then
    // composes no owner handover, so a reopened app fails closed (CAN-6986).
    if (process.platform !== 'win32') {
      try {
        const addon = buildOwnedChild({
          out: join(
            outDir,
            'posix-owned-child',
            DAEMON_W5_CONFINEMENT_ADDON_FILE,
          ),
        });
        if (addon) stageOwnedChild(addon, outDir);
      } catch (error) {
        console.warn(
          `Skipped ${DAEMON_W5_CONFINEMENT_ADDON_FILE} beside the dev daemon: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    stageDaemonCodeGraphRuntime(hostDir, target);
    if (!isWin32Arm64Host) {
      stageDaemonPipelineDefinitions(hostDir, target);
      stageDaemonSkillsTree(hostDir);
    }
    await stageExecutionHostEntries(hostDir);
    stageDaemonNodePty({
      root,
      target,
      destination: join(hostDir, DAEMON_NODE_PTY_DIRECTORY),
    });
    if (isWin32Arm64Host)
      assertVerifiedArm64NodePty(
        join(hostDir, DAEMON_NODE_PTY_DIRECTORY),
        target,
      );
  }

  if (process.platform === 'win32' && !stagingTargets) {
    const hostDir = isWin32Arm64Host ? arm64PayloadDir : outDir;
    execFileSync(
      process.execPath,
      [join(root, 'scripts/build-windows-process-identity.mjs')],
      { stdio: 'inherit', windowsHide: true },
    );
    stageProcessHelper(root, hostDir, process.arch);
    console.log('Building and staging the Windows pipe security addon…');
    buildWindowsPipeSecurity({
      out: join(hostDir, WINDOWS_PIPE_SECURITY_FILE),
    });
    console.log('Building and staging the W5 confinement addon…');
    buildOwnedChild({ out: join(hostDir, DAEMON_W5_CONFINEMENT_ADDON_FILE) });
  }

  const arm64RuntimeSubtrees = [
    pipelinesSubtree,
    DAEMON_NODE_PTY_DIRECTORY,
    'execution-hosts',
    ...arm64CodeGraphSubtrees,
  ];

  if (isWin32Arm64Host) {
    const hostFile = executableName(daemonName(brand), target);
    const { hostOpts, codeGraphOpts, hostFileNames } = arm64PublishPlan;
    assertWin32Arm64PublishPlanSafe(arm64PublishPlan);
    for (const subtree of arm64CodeGraphSubtrees)
      publishOwnedTreePerFile(
        outDir,
        'stage-dir',
        subtree,
        join(arm64PayloadDir, ...subtree.split('/')),
        codeGraphOpts,
      );
    removeOwnedReleasePath(
      outDir,
      'stage-dir',
      'node_modules/@typescript/native',
      {
        ...codeGraphOpts,
        allowNativeTsRemoval: true,
      },
    );
    stageDaemonBundledPipelines({
      sourceDir: null,
      targetDir: outDir,
      target,
      anchorRoot: root,
      snapshot: arm64RenderedPipelinesSnapshot,
    });
    for (const subtree of ['execution-hosts', DAEMON_NODE_PTY_DIRECTORY])
      publishOwnedTreePerFile(
        outDir,
        'stage-dir',
        subtree,
        join(arm64PayloadDir, ...subtree.split('/')),
        hostOpts,
      );
    publishOwnedTreePerFile(outDir, 'stage-dir', 'resources/skills', null, {
      ...hostOpts,
      snapshot: arm64RenderedSkillsSnapshot,
    });
    const hostSources = new Map([
      [DAEMON_W5_WORKER_FILE, workerPath],
      [PROCESS_HELPER, join(arm64PayloadDir, PROCESS_HELPER)],
      [
        WINDOWS_PIPE_SECURITY_FILE,
        join(arm64PayloadDir, WINDOWS_PIPE_SECURITY_FILE),
      ],
      [
        DAEMON_W5_CONFINEMENT_ADDON_FILE,
        join(arm64PayloadDir, DAEMON_W5_CONFINEMENT_ADDON_FILE),
      ],
      ...(secretProtection
        ? DAEMON_SECRET_PROTECTION_MEMBERS.map((m) => [
            m,
            join(arm64PayloadDir, m),
          ])
        : []),
      [hostFile, join(arm64PayloadDir, hostFile)],
      [
        `${hostFile}.identity.json`,
        join(arm64PayloadDir, `${hostFile}.identity.json`),
      ],
    ]);
    for (const rel of hostFileNames) {
      if (!hostSources.has(rel)) continue;
      publishPerFile(outDir, 'stage-dir', rel, hostSources.get(rel), hostOpts);
    }
    if (!secretProtection)
      for (const m of DAEMON_SECRET_PROTECTION_MEMBERS)
        removeOwnedFileOnly(outDir, 'stage-dir', m, hostOpts);
  }

  if (!stagingTargets) {
    const hostFile = executableName(daemonName(brand), target);
    // Every host records its staged runtime, so dev freshness sees a staged
    // file removed, changed or added (CAN-10638).
    const runtimeCompanions = (
      isWin32Arm64Host ? arm64RuntimeSubtrees : STAGED_RUNTIME_ROOTS
    ).flatMap((subtree) =>
      walkOwnedReleaseTree(
        join(outDir, ...subtree.split('/')),
        'stage-dir',
        '',
        { anchorRoot: root, label: `${target} ${subtree}` },
      )
        .files.filter((e) => basename(e.fullPath) !== '.DS_Store')
        .map((e) => e.fullPath)
        .sort(),
    );
    const record = writeSourcesRecord({
      root,
      artifactPath: exePath,
      facts: coreDaemonFacts({
        identity,
        ...(isWin32Arm64Host ? { packageJson: rootPackage } : {}),
      }),
      inputs: [
        ...secretProtectionInputs,
        ...bundledInputs,
        ...(await scriptInputs(root, fileURLToPath(import.meta.url))),
        ...coreDaemonStaticInputs({
          root,
          brandId: brand.id,
          platform: process.platform,
          arch: process.arch,
        }),
        // CAN-9909: the provider runtime pins baked into the bundle.
        join(root, 'package.json'),
      ],
      inputDirectories: [
        secretProtectionDirectory,
        ...(isWin32Arm64Host
          ? [
              join(root, 'node_modules', 'node-pty', 'src'),
              ...(existsSync(join(root, 'node_modules', 'node-pty', 'deps'))
                ? [join(root, 'node_modules', 'node-pty', 'deps')]
                : []),
            ]
          : []),
      ],
      secretProtectionUnavailable,
      companions: [
        ...(secretProtection
          ? DAEMON_SECRET_PROTECTION_MEMBERS.map((name) => join(outDir, name))
          : []),
        ...(isWin32Arm64Host
          ? [
              PROCESS_HELPER,
              WINDOWS_PIPE_SECURITY_FILE,
              DAEMON_W5_CONFINEMENT_ADDON_FILE,
              DAEMON_W5_WORKER_FILE,
              `${hostFile}.identity.json`,
            ].map((name) => join(outDir, name))
          : []),
        ...runtimeCompanions,
      ],
      startedAtMs,
    });
    console.log(
      record.written
        ? `Recorded ${record.inputs} daemon inputs in ${sourcesRecordPath(exePath)}`
        : `${record.changed} changed during the build, so no source record was written; the next dev run rebuilds the daemon.`,
    );
  }

  if (secretProtection)
    console.log(
      `Staged native vault addon ${DAEMON_SECRET_PROTECTION_FILE} and build receipt at ${stagingTargets ? stagingTargets.map(stagingDirectory).join(', ') : outDir}`,
    );

  console.log(
    `Done! Brand: ${brand.id}. Flavor: ${identity.flavor}. Executable: ${stagingTargets ? stagedPaths.join(', ') : exePath}`,
  );
} catch (error) {
  if (buildsWin32Arm64) throw error;
  for (const directory of [
    outDir,
    join(outDir, 'native'),
    ...(stagingTargets ?? []).map(stagingDirectory),
  ]) {
    clearSecretProtection(directory);
  }
  for (const path of [exePath, ...stagedPaths]) {
    rmSync(path, { force: true });
    rmSync(daemonIdentityPath(path), { force: true });
    rmSync(sourcesRecordPath(path), { force: true });
  }
  throw error;
} finally {
  cleanupArm64WorkDir();
}
