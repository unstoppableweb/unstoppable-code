#!/usr/bin/env node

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
  RETIRED_RUNTIME_PATHS,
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
  DAEMON_BUNDLED_PIPELINES_DIRECTORY,
  DAEMON_EXECUTION_HOST_ENTRIES,
  DAEMON_ARCHIVE_IO_HOST_ENTRY,
  DAEMON_DICTATION_HOST_ENTRY,
  DAEMON_PIPELINE_HOST_ENTRY,
  DAEMON_SECRET_PROTECTION_FILE,
  DAEMON_SECRET_PROTECTION_MEMBERS,
  NONO_BINARY_DIRECTORY,
  NONO_BINARY_PATH,
  SPEECH_RUNTIME_MODULES,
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
import { stageSandboxExec } from './build-local-sandbox-exec.mjs';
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
  DEVELOPMENT_FLAVOR,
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
import { stageRuntimeModules } from './lib/runtime-module-staging.mjs';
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
  readDaemonLaunchDarklyClientSideId,
} from './lib/dev-core-daemon.mjs';
import {
  filesUnder,
  metafileInputs,
  scriptInputs,
  sourcesRecordPath,
  writeSourcesRecord,
} from './lib/core-daemon-sources.mjs';

const startedAtMs = Date.now();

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
const ownedChildFits = (target) =>
  process.platform === 'darwin'
    ? target.startsWith('darwin-')
    : process.platform === 'linux' && target === `linux-${process.arch}`;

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

const PRELUDE_MAX_BYTES = 128 * 1024;

function assertNoUmdInputs({ metafile }) {
  const umd = Object.keys(metafile.inputs).filter((input) =>
    input.split(/[\\/]/).includes('umd'),
  );
  if (umd.length > 0)
    throw new Error(
      `The daemon bundle includes UMD files, which cannot load there: ${umd.slice(0, 5).join(', ')}`,
    );
}

function assertPreludeIsSmall(name, { metafile, outputFiles }) {
  const service = Object.keys(metafile.inputs)
    .map((input) => input.replaceAll('\\', '/'))
    .filter(
      (input) =>
        input.endsWith('apps/core-daemon/src/main.ts') ||
        input.includes('packages/protocol/src/canopy-core/'),
    );
  if (service.length > 0)
    throw new Error(
      `The ${name} prelude includes the daemon service: ${service.slice(0, 5).join(', ')}`,
    );
  const bytes = Buffer.byteLength(outputFiles[0].text);
  if (bytes > PRELUDE_MAX_BYTES)
    throw new Error(
      `The ${name} prelude is ${bytes} bytes; the limit is ${PRELUDE_MAX_BYTES}.`,
    );
  console.log(`Prelude ${name}: ${bytes} bytes`);
}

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
  const chatLearning = await build({
    entryPoints: [join(root, 'apps/core-daemon/src/chat-learning-worker.ts')],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    minify: true,
    write: false,
    metafile: true,
  });
  recordInputs(chatLearning);
  const transcriptMasking = await build({
    entryPoints: [
      join(root, 'apps/core-daemon/src/transcript-masking-worker.ts'),
    ],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    minify: true,
    write: false,
    metafile: true,
  });
  recordInputs(transcriptMasking);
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
  const externalStoreRead = await build({
    entryPoints: [
      join(
        root,
        'packages/core-runtime/src/node/external-projects/store-read-worker.ts',
      ),
    ],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    minify: true,
    write: false,
    metafile: true,
  });
  recordInputs(externalStoreRead);
  const openCodeSchemaWorker = await build({
    entryPoints: [
      join(
        root,
        'packages/desktop-shared/src/node/opencode/schema-validation-worker.ts',
      ),
    ],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    minify: true,
    write: false,
    metafile: true,
  });
  recordInputs(openCodeSchemaWorker);
  const hostPrelude = await build({
    entryPoints: [join(root, 'apps', 'core-daemon', 'src', 'host-prelude.ts')],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'iife',
    minify: true,
    write: false,
    external: ['node:*'],
    metafile: true,
  });
  recordInputs(hostPrelude);
  assertPreludeIsSmall('host', hostPrelude);
  const identityDefines = {
    __CANOPY_COMPILED_RUNTIME__: 'true',
    __CANOPY_DAEMON_BUILD_BRAND_ID__: JSON.stringify(brand.id),
    ...daemonSecureDirectoryDefines({ brand }),
    ...daemonIdentityDefines(identity),
  };
  const servicePrelude = await build({
    entryPoints: [
      join(root, 'apps', 'core-daemon', 'src', 'service-prelude.ts'),
    ],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'iife',
    globalName: '__canopyServicePrelude',
    minify: true,
    write: false,
    external: ['node:*'],
    metafile: true,
    define: identityDefines,
  });
  recordInputs(servicePrelude);
  assertPreludeIsSmall('service', servicePrelude);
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
    banner: {
      js: [
        'var __canopyDaemonImportMetaUrl = require("node:url").pathToFileURL(__filename).href;',
        'if (process.argv[2]?.startsWith("--canopy-execution-host=")) {',
        hostPrelude.outputFiles[0].text,
        'return;',
        '}',
        'const __canopyDaemon = (function (__CANOPY_DAEMON_SERVICE_WAIT__, __CANOPY_DAEMON_EXIT_RECORD__) {;',
      ].join('\n'),
    },
    footer: {
      js: [
        '});',
        'if (process.argv.includes("--lifetime")) {',
        servicePrelude.outputFiles[0].text,
        'void __canopyServicePrelude.startService(__canopyDaemon);',
        '} else __canopyDaemon();',
      ].join('\n'),
    },
    alias: {
      ...coreDaemonBrandAlias(root, brand.id, (id) =>
        prepareBrand(id, { log: false }),
      ),
      'jsonc-parser': createRequire(import.meta.url).resolve(
        'jsonc-parser/lib/esm/main.js',
      ),
    },
    define: {
      __MEMORY_SYNC_MERGE_WORKER__: JSON.stringify(
        memoryMerge.outputFiles[0].text,
      ),
      __CHAT_LEARNING_WORKER__: JSON.stringify(
        chatLearning.outputFiles[0].text,
      ),
      __TRANSCRIPT_MASKING_WORKER__: JSON.stringify(
        transcriptMasking.outputFiles[0].text,
      ),
      __CODEX_COMPAT_BUILD_WORKER__: JSON.stringify(
        codexCompatBuild.outputFiles[0].text,
      ),
      __EXTERNAL_PROJECT_STORE_READ_WORKER__: JSON.stringify(
        externalStoreRead.outputFiles[0].text,
      ),
      __CANOPY_OPENCODE_SCHEMA_WORKER_SOURCE__: JSON.stringify(
        openCodeSchemaWorker.outputFiles[0].text,
      ),
      'import.meta.url': '__canopyDaemonImportMetaUrl',
      ...identityDefines,
      __CANOPY_E2E__: JSON.stringify(process.env.CANOPY_E2E_BUILD === '1'),
      __CANOPY_LOCAL_ONLY__: JSON.stringify(readLocalOnlyBuildEnv(process.env)),
      __CANOPY_SELF_HOST__: JSON.stringify(readSelfHostBuildEnv(process.env)),
      __CANOPY_NATIVE_ARTIFACT_CATALOG__: JSON.stringify(
        encodeNativeVaultCatalog(nativeCatalog),
      ),
      __CANOPY_DAEMON_BUILD_VERSION__: JSON.stringify(
        canopyBuildVersion(process.env, rootPackage.version),
      ),
      __CANOPY_DAEMON_BUILD_BRAND_DISPLAY_NAME__: JSON.stringify(
        brand.displayName,
      ),
      __CANOPY_DAEMON_BUILD_CALLBACK_PAGE_STYLE__: JSON.stringify({
        logoSvg: readFileSync(brand.__paths.logoSvg, 'utf8'),
        light: brand.theme.default.light,
        dark: brand.theme.default.dark,
      }),
      __CANOPY_DAEMON_BUILD_BRAND_TOOL_NAMESPACE__: JSON.stringify(
        brand.tools.namespace,
      ),
      __CANOPY_DAEMON_BUILD_SOURCE_REPOSITORY_URL__: JSON.stringify(
        brand.web.marketing?.sourceRepository?.url ?? null,
      ),
      __CANOPY_DAEMON_BUILD_COWORK_DIR_NAME__: JSON.stringify(
        brand.storage.projectConfigDirNames[0],
      ),
      __CANOPY_DAEMON_BUILD_PROJECT_CONFIG_DIR_NAMES__: JSON.stringify(
        brand.storage.projectConfigDirNames,
      ),
      __CANOPY_DAEMON_BUILD_CLI_NAME__: JSON.stringify(brand.cliName),
      __CANOPY_DAEMON_BUILD_TOOLS_NAMESPACE__: JSON.stringify(
        brand.tools.namespace,
      ),
      __CANOPY_DAEMON_CLOUD_ENDPOINT__: JSON.stringify(
        readCloudBaseUrlForBundle(process.env)
          ? {
              baseUrl: readCloudBaseUrlForBundle(process.env),
              wellKnownNamespace: brand.web.wellKnownNamespace,
              apiNamespace: brand.web.apiNamespace,
            }
          : null,
      ),
      __CANOPY_DAEMON_E2E_CLOUD__: JSON.stringify(
        process.env.CANOPY_E2E_BUILD === '1'
          ? {
              wellKnownNamespace: brand.web.wellKnownNamespace,
              apiNamespace: brand.web.apiNamespace,
            }
          : null,
      ),
      __CANOPY_GOOGLE_OAUTH_CLIENT_SECRET__: JSON.stringify(
        process.env.CANOPY_GOOGLE_OAUTH_CLIENT_SECRET?.trim() ?? '',
      ),
      __CANOPY_DAEMON_LAUNCHDARKLY_CLIENT_SIDE_ID__: JSON.stringify(
        readDaemonLaunchDarklyClientSideId(process.env),
      ),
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
      __CANOPY_CLIPROXYAPI__: JSON.stringify(
        rootPackage.cliproxyapi ?? { version: 'unknown', artifacts: {} },
      ),
      __CANOPY_OLLAMA_ENABLED__: JSON.stringify(
        process.env.CANOPY_OLLAMA_ENABLED === undefined
          ? true
          : ['1', 'true', 'yes', 'on'].includes(
              process.env.CANOPY_OLLAMA_ENABLED.trim().toLowerCase(),
            ),
      ),
    },
  });
  assertNoUmdInputs(mainBuild);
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

  function stageDaemonRuntimeModules(targetDir, platformTarget) {
    console.log('Staging the runtime modules…');
    stageRuntimeModules({ root, targetDir, target: platformTarget });
    assertStagedCopilotSdk(targetDir, 'The staged Copilot SDK is incomplete');
  }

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
      __CANOPY_JIRA_API_BASE_URL__:
        process.env.CANOPY_E2E_BUILD === '1'
          ? (JSON.stringify(process.env.CANOPY_JIRA_API_BASE_URL) ??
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
      const engineHost = pipelineHost
        ? 'pipelines'
        : name === DAEMON_ARCHIVE_IO_HOST_ENTRY
          ? 'archive'
          : name === DAEMON_DICTATION_HOST_ENTRY
            ? 'speech-engine'
            : null;
      const brandModule = join(
        root,
        '.cache',
        'brand',
        brand.id,
        'desktop-brand.ts',
      );
      if (engineHost && !existsSync(brandModule))
        prepareBrand(brand.id, { log: false });
      const hostBuild = await build({
        entryPoints: [
          engineHost
            ? join(
                root,
                'packages',
                'execution-engine',
                'src',
                'node',
                engineHost,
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
        external: ['node:*', ...SPEECH_RUNTIME_MODULES],
        metafile: true,
        alias: {
          '@canopy/copilot-recipient': join(
            root,
            'packages',
            'copilot-recipient',
            'src',
          ),
          ...(engineHost && {
            '@canopy/execution-engine': join(
              root,
              'packages',
              'execution-engine',
              'src',
            ),
          }),
          ...(engineHost && { '@canopy/brand/current': brandModule }),
        },
        ...(engineHost && {
          tsconfig: join(root, 'tsconfig.base.json'),
        }),
        ...(pipelineHost && { define: pipelineHostDefines() }),
      });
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

  const arm64RuntimeModuleSubtrees = STAGED_RUNTIME_ROOTS;

  if (stagingTargets) {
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
      stageDaemonRuntimeModules(stageTargetDir, stagingTarget);
      await stageExecutionHostEntries(stageTargetDir);
      await stageSandboxExec(stageTargetDir, stagingTarget);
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
        const {
          stageOpts,
          runtimeModuleOpts,
          stagingFileNames,
          otherBrandFiles,
        } = arm64PublishPlan;
        assertWin32Arm64PublishPlanSafe(arm64PublishPlan);
        for (const subtree of arm64RuntimeModuleSubtrees)
          publishOwnedTreePerFile(
            root,
            'staged-bin-arm64',
            subtree,
            join(arm64PayloadDir, ...subtree.split('/')),
            runtimeModuleOpts,
          );
        for (const path of RETIRED_RUNTIME_PATHS)
          removeOwnedReleasePath(root, 'staged-bin-arm64', path, {
            ...runtimeModuleOpts,
            allowRetiredRemoval: true,
          });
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
    stageDaemonRuntimeModules(hostDir, target);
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
    ...arm64RuntimeModuleSubtrees,
  ];

  if (isWin32Arm64Host) {
    const hostFile = executableName(daemonName(brand), target);
    const { hostOpts, runtimeModuleOpts, hostFileNames } = arm64PublishPlan;
    assertWin32Arm64PublishPlanSafe(arm64PublishPlan);
    for (const subtree of arm64RuntimeModuleSubtrees)
      publishOwnedTreePerFile(
        outDir,
        'stage-dir',
        subtree,
        join(arm64PayloadDir, ...subtree.split('/')),
        runtimeModuleOpts,
      );
    for (const path of RETIRED_RUNTIME_PATHS)
      removeOwnedReleasePath(outDir, 'stage-dir', path, {
        ...runtimeModuleOpts,
        allowRetiredRemoval: true,
      });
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
    const pinnedNono = join(root, '.cache', 'bin', target, NONO_BINARY_PATH);
    const stagedNono = join(outDir, NONO_BINARY_PATH);
    const includeNono =
      (process.platform === 'linux' || process.platform === 'darwin') &&
      existsSync(pinnedNono);
    if (includeNono) {
      mkdirSync(join(outDir, NONO_BINARY_DIRECTORY), { recursive: true });
      cpSync(pinnedNono, stagedNono);
    } else if (process.platform !== 'win32') {
      rmSync(stagedNono, { force: true });
    }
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
        root,
        ...(isWin32Arm64Host ? { packageJson: rootPackage } : {}),
      }),
      inputs: [
        ...(includeNono ? [pinnedNono] : []),
        ...secretProtectionInputs,
        ...bundledInputs,
        ...(await scriptInputs(root, fileURLToPath(import.meta.url))),
        ...coreDaemonStaticInputs({
          root,
          brandId: brand.id,
          platform: process.platform,
          arch: process.arch,
        }),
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
        ...(includeNono ? [stagedNono] : []),
        ...(await stageSandboxExec(outDir, target, {
          developmentHost: identity.flavor === DEVELOPMENT_FLAVOR,
        })),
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
