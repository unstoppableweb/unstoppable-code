import './user-default-owner';
import { processExitRecord } from './process-exit-record';
import { realpathSync } from 'node:fs';
import type { CallbackPageStyle } from '@canopy/core-runtime/node/branded-callback-page';
import { mcpOAuthTokenLegacyPaths } from '@canopy/core-runtime/node/mcp-oauth';
import { CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED } from '@canopy/core-runtime/node/cloud-account/activation';
import { compiledBuildIdentity } from '@canopy/core-runtime/node/build-identity';
import {
  resolveSecureDataDir,
  resolveLegacyCredentialPaths,
  resolveLegacyDataRootFilePaths,
  resolveLegacyPatPaths,
  type BrandSecureDirectoryNames,
} from '@canopy/core-runtime/node/secure-data-dir';
import { isSea } from 'node:sea';
import { dirname, join, resolve } from 'node:path';
import type { ShutdownReport } from '@canopy/core-runtime';
import {
  WINDOWS_PIPE_SECURITY_FILE,
  PEER_IDENTITY_FILE,
  createPeerIdentityServices,
  WINDOWS_PROCESS_FILE,
  hostPlatformOperatingSystem,
  createPlatformEndpointServices,
  hostPlatformServices,
  loadWindowsPipeSecurity,
} from '@canopy/core-platform';
import { createSecretProtectionOwner } from '@canopy/core-platform/secret-protection/owner';
import {
  CANOPY_DAEMON_EXIT_USAGE,
  isOlderCanopyBuild,
} from '@canopy/core-transport';
import { recordServiceReady } from '@canopy/core-runtime/node/service/last-good';
import {
  isServiceRestarting,
  LINKED_LAST_GOOD,
  noteServiceHeldMessage,
} from '@canopy/core-runtime/node/service/layout';
import { createDaemonRootMigration } from './root-migration';
import {
  CanopyDaemonUsageError,
  parseCanopyDaemonArguments,
} from './arguments';
import { consumeDaemonHandoff } from './claim-handoff';
import { assertDaemonDataFolderReady, daemonDataFolder } from './data-folder';
import { consumeAmbientGitHubTokens } from './execution-hosts';
import { daemonOwnedChildAddon } from './companion-paths';
import { readDaemonCloudEndpoint } from './cloud-account';
import {
  copilotSealedImportFromBuild,
  startCanopyDaemon,
  type StartCanopyDaemonOptions,
} from './daemon';
import {
  setInvalidRemoteDefaultSink,
  type InvalidRemoteDefaultSource,
} from '@canopy/core-runtime/node/git';
import {
  daemonDeviceKeyMigration,
  daemonMigrationFacts,
  MIGRATION_PRODUCTION_ENABLED,
  logPreparedMigration,
  prepareDaemonMigration,
  releaseUnclaimedLauncherChannel,
} from './migration';
import {
  nodeDaemonLifetimeHost,
  runDaemonLifetime,
  type DaemonLifetime,
  type DaemonOutcome,
} from './lifetime';
import { failureOutcome, shutdownOutcome } from './process-control';
import { deliverPendingSignals, listenForStopSignals } from './stop-signals';
import {
  DAEMON_AGENT_WORKER,
  daemonExecutionHostEntries,
} from './execution-hosts';
import { DAEMON_WORKER_READY, readDaemonWorkerHandoff } from './worker-handoff';
import { startCanopyDaemonWorker } from './worker-process';
import { runRequestedCodexMcpLauncher } from './codex-mcp-launcher-entry';
import { runRequestedSqliteMainCopier } from './sqlite-main-copier';
import { runRequestedExecutionHostShell } from '@canopy/core-platform/execution-host/shell';
import { absorbClosedStderr } from './stderr-closure';
import { createDaemonEgressPolicy } from './egress-policy';
import { applyEnvironmentProxy } from './environment-proxy';
import { isBlockedByEgress } from './integration-credential-validate';
import { startDaemonHeapGuard } from './heap-guard';
import {
  recordLastGoodWhenFree,
  stopWithoutRecording,
} from './service-last-good';
import { waitAsService, type ServiceWait } from './service-prelude';
import { createDaemonStartupTiming } from './startup-timing';
import { processUserDefaultOwner } from '@canopy/core-platform/default-owner';

declare const __CANOPY_DAEMON_BUILD_VERSION__: string | undefined;
declare const __CANOPY_DAEMON_SECURE_DIR_NAMES__:
  | BrandSecureDirectoryNames
  | undefined;
declare const __CANOPY_DAEMON_SERVICE_WAIT__:
  | Promise<ServiceWait | undefined>
  | undefined;
declare const __CANOPY_DAEMON_BUILD_BRAND_ID__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_CLI_NAME__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_BRAND_DISPLAY_NAME__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_CALLBACK_PAGE_STYLE__:
  | CallbackPageStyle
  | undefined;
declare const __CANOPY_DAEMON_BUILD_BRAND_TOOL_NAMESPACE__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_SOURCE_REPOSITORY_URL__:
  | string
  | null
  | undefined;
declare const __CANOPY_DAEMON_BUILD_COWORK_DIR_NAME__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_TOOLS_NAMESPACE__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_PROJECT_CONFIG_DIR_NAMES__:
  | readonly string[]
  | undefined;

declare const __CANOPY_DAEMON_CLOUD_ENDPOINT__: unknown;
declare const __CANOPY_GOOGLE_OAUTH_CLIENT_SECRET__: string | undefined;
declare const __CANOPY_DAEMON_LAUNCHDARKLY_CLIENT_SIDE_ID__: string | undefined;
declare const __CANOPY_DAEMON_E2E_CLOUD__:
  | { readonly wellKnownNamespace: string; readonly apiNamespace: string }
  | null
  | undefined;

function e2eCloudEndpoint(): unknown {
  if (
    typeof __CANOPY_DAEMON_E2E_CLOUD__ === 'undefined' ||
    __CANOPY_DAEMON_E2E_CLOUD__ === null
  )
    return null;
  const baseUrl = process.env.CANOPY_E2E_CLOUD_BASE_URL;
  return baseUrl ? { ...__CANOPY_DAEMON_E2E_CLOUD__, baseUrl } : null;
}

function e2eGitHubBaseUrl(): string | undefined {
  if (
    typeof __CANOPY_DAEMON_E2E_CLOUD__ === 'undefined' ||
    __CANOPY_DAEMON_E2E_CLOUD__ === null
  )
    return undefined;
  return process.env.CANOPY_GITHUB_OAUTH_BASE_URL?.trim() || undefined;
}

declare const __CANOPY_DAEMON_BUILD_ID__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_FLAVOR__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_LAUNCHER_IDENTIFIER__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_SECURE_MODE__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_TEAM_ID__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_NUMBER__: string | undefined;

const EXIT_USAGE = CANOPY_DAEMON_EXIT_USAGE;

function daemonWindowsProcessPath(): string {
  if (isSea())
    return join(dirname(realpathSync(process.execPath)), WINDOWS_PROCESS_FILE);
  return process.arch === 'x64' || process.arch === 'arm64'
    ? resolve(
        import.meta.dirname,
        '../../..',
        '.cache/bin',
        process.arch === 'arm64' ? 'win32-arm64' : 'win32-x64',
        WINDOWS_PROCESS_FILE,
      )
    : '';
}

function reportInvalidRemoteDefault(source: InvalidRemoteDefaultSource): void {
  process.stderr.write(
    `Suppressed a remote default branch that is not a valid branch name (${source}).\n`,
  );
}

function installedServiceRestart(): NonNullable<
  StartCanopyDaemonOptions['serviceRestart']
> {
  const root = dirname(dirname(realpathSync(process.execPath)));
  return {
    isRestarting: () => isServiceRestarting(root),
    noteHeld: (message) => noteServiceHeldMessage(root, message),
  };
}

async function runWorker(dataRoot: string): Promise<DaemonOutcome> {
  setInvalidRemoteDefaultSink(reportInvalidRemoteDefault);
  const stops = listenForStopSignals(process);
  const heapGuard = startDaemonHeapGuard({ host: 'core-daemon-worker' });
  try {
    const handoff = await readDaemonWorkerHandoff(process.stdin);
    const worker = await startCanopyDaemonWorker({
      dataRoot,
      handoff,
      environment: { ...process.env },
      pipeSecurityModule: join(
        dirname(process.execPath),
        WINDOWS_PIPE_SECURITY_FILE,
      ),
    });
    await new Promise<void>((resolve, reject) =>
      process.stdout.write(DAEMON_WORKER_READY, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    const reason = await stops.next(worker.disconnected);
    let report: ShutdownReport;
    try {
      report = await worker.stop(reason);
    } finally {
      await worker.seal();
    }
    return shutdownOutcome(report);
  } finally {
    heapGuard.stop();
  }
}

async function main(lifetime: DaemonLifetime): Promise<DaemonOutcome> {
  setInvalidRemoteDefaultSink(reportInvalidRemoteDefault);
  const defaultOwner = processUserDefaultOwner();
  if (
    defaultOwner?.state === 'failed' &&
    defaultOwner.stage !== 'addon_unavailable'
  )
    process.stderr.write(
      `Could not make the user the default owner of new files (${defaultOwner.stage}).\n`,
    );
  let parsed;
  try {
    parsed = parseCanopyDaemonArguments(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof CanopyDaemonUsageError)) throw error;
    return {
      code: EXIT_USAGE,
      message: `${error.message}\nUsage: --data-root <path> --runtime-mode <prod|rc|dev> [--lifetime <service|session>]`,
    };
  }
  if (typeof __CANOPY_DAEMON_SECURE_DIR_NAMES__ === 'undefined')
    return { code: 1, message: 'Daemon secure directory names unavailable.' };
  const buildIdentity = compiledBuildIdentity(
    typeof __CANOPY_DAEMON_BUILD_BRAND_ID__ === 'string'
      ? __CANOPY_DAEMON_BUILD_BRAND_ID__
      : '',
  );
  const folder = daemonDataFolder(parsed.dataRoot, buildIdentity);
  assertDaemonDataFolderReady(
    folder,
    buildIdentity,
    __CANOPY_DAEMON_SECURE_DIR_NAMES__,
  );
  parsed = { ...parsed, dataRoot: folder.dataRoot };
  if (parsed.profile === 'worker') return runWorker(parsed.dataRoot);
  const os = hostPlatformOperatingSystem();
  if (parsed.w5Recovery) {
    const { recoveryAuth } = await consumeDaemonHandoff({
      env: process.env,
      openStream: () => process.stdin,
    });
    if (!recoveryAuth) throw new Error('Recovery handoff unavailable.');
    const { runDaemonW5Recovery } = await import('./w5-recovery');
    const pipeSecurity =
      os === 'win32'
        ? loadWindowsPipeSecurity(
            join(dirname(process.execPath), WINDOWS_PIPE_SECURITY_FILE),
          )
        : undefined;
    const ownedChildPath =
      os === 'win32' ? daemonOwnedChildAddon(os) : undefined;
    const windowsHost =
      os === 'win32'
        ? {
            windowsProcessPath: daemonWindowsProcessPath(),
            ...(ownedChildPath !== undefined && { ownedChildPath }),
          }
        : {};
    await runDaemonW5Recovery({
      dataRoot: parsed.dataRoot,
      nonce: parsed.w5Recovery,
      auth: recoveryAuth,
      os,
      platformFor: (validateStartupClaim) =>
        hostPlatformServices(
          createPlatformEndpointServices(os, {
            validateStartupClaim,
            ...(pipeSecurity && { namedPipeSecurity: pipeSecurity }),
          }),
          windowsHost,
        ),
      buildVersion:
        typeof __CANOPY_DAEMON_BUILD_VERSION__ === 'string'
          ? __CANOPY_DAEMON_BUILD_VERSION__
          : '0.0.0-dev',
    });
    return { code: 0, message: '' };
  }
  const wait = await (typeof __CANOPY_DAEMON_SERVICE_WAIT__ === 'undefined'
    ? waitAsService()
    : __CANOPY_DAEMON_SERVICE_WAIT__);
  if (!wait) absorbClosedStderr(process.stderr, os);
  const stops = listenForStopSignals(process);
  if (wait) {
    await deliverPendingSignals();
    if (wait.stopping.aborted) return { code: 0, message: '' };
  }
  const waitedMs = wait?.waitedMs ?? 0;
  const startupTiming = createDaemonStartupTiming({
    now: () => Math.round(performance.now() - waitedMs),
    ...(typeof __CANOPY_DAEMON_BUILD_VERSION__ === 'string' && {
      buildVersion: __CANOPY_DAEMON_BUILD_VERSION__,
    }),
  });
  startupTiming.mark('storage_checked');
  const peerIdentity = createPeerIdentityServices({
    os,
    nativePath: join(dirname(process.execPath), PEER_IDENTITY_FILE),
  });
  const releaseBuild = {
    buildId:
      typeof __CANOPY_DAEMON_BUILD_ID__ === 'string'
        ? __CANOPY_DAEMON_BUILD_ID__
        : '',
    flavor:
      typeof __CANOPY_DAEMON_BUILD_FLAVOR__ === 'string'
        ? __CANOPY_DAEMON_BUILD_FLAVOR__
        : 'development',
    launcherIdentifier:
      typeof __CANOPY_DAEMON_BUILD_LAUNCHER_IDENTIFIER__ === 'string'
        ? __CANOPY_DAEMON_BUILD_LAUNCHER_IDENTIFIER__
        : '',
    secureMode:
      typeof __CANOPY_DAEMON_BUILD_SECURE_MODE__ === 'string'
        ? __CANOPY_DAEMON_BUILD_SECURE_MODE__
        : '',
  };
  const migration = prepareDaemonMigration({
    requested: parsed.migrationChannel === true,
    os,
    peerIdentity,
    enabled: MIGRATION_PRODUCTION_ENABLED,
    build: releaseBuild,
  });
  logPreparedMigration(parsed.migrationChannel === true, migration);
  if (parsed.migrationChannel && migration.kind === 'not_launcher')
    releaseUnclaimedLauncherChannel();
  const { closureReceipt, gitReceipt, ...options } = parsed;
  if (closureReceipt) lifetime.requestClosureReceipt();
  if (gitReceipt) lifetime.requestGitReceipt();
  const handoff = await consumeDaemonHandoff({
    env: process.env,
    openStream: () => process.stdin,
  });
  const skillGitHubTokens = consumeAmbientGitHubTokens(process.env);
  const { claimHandle, ownerSecret, ownerProcess, migrationAuth } = handoff;
  startupTiming.mark('handoff_consumed');
  const buildVersion =
    typeof __CANOPY_DAEMON_BUILD_VERSION__ === 'string'
      ? __CANOPY_DAEMON_BUILD_VERSION__
      : '0.0.0-dev';
  const deviceKeyMigration = daemonDeviceKeyMigration({
    prepared: migration,
    migrationAuth,
    facts: daemonMigrationFacts({
      buildId: releaseBuild.buildId,
      flavorId: releaseBuild.launcherIdentifier,
      secureMode: releaseBuild.secureMode,
      teamId:
        typeof __CANOPY_DAEMON_BUILD_TEAM_ID__ === 'string'
          ? __CANOPY_DAEMON_BUILD_TEAM_ID__
          : '',
      buildVersion,
      buildNumber:
        typeof __CANOPY_DAEMON_BUILD_NUMBER__ === 'string'
          ? __CANOPY_DAEMON_BUILD_NUMBER__
          : '',
      executablePath: process.execPath,
      peerIdentity,
    }),
    peerIdentity,
    dataRoot: parsed.dataRoot,
    brand: buildIdentity.brandId,
    buildVersion,
  });
  const cloudEndpoint = readDaemonCloudEndpoint(
    e2eCloudEndpoint() ??
      (typeof __CANOPY_DAEMON_CLOUD_ENDPOINT__ === 'undefined'
        ? null
        : __CANOPY_DAEMON_CLOUD_ENDPOINT__),
  );
  const copilotSealedImport = copilotSealedImportFromBuild(
    {
      brand: buildIdentity.brandId,
      build: buildVersion,
      sourceFlavor: releaseBuild.launcherIdentifier,
      sourceMode: releaseBuild.secureMode,
    },
    e2eGitHubBaseUrl(),
  );
  const egressPolicy = createDaemonEgressPolicy();
  await applyEnvironmentProxy({
    environment: process.env,
    isBlocked: (proxyOrigin) =>
      isBlockedByEgress(proxyOrigin, options.dataRoot, egressPolicy),
    report: (message) => {
      process.stderr.write(`${message}\n`);
    },
  });
  const heapGuard = startDaemonHeapGuard({ host: 'core-daemon' });
  const secureDataRoot = resolveSecureDataDir({
    dataRoot: options.dataRoot,
    environment: process.env,
  }).path;
  const daemon = await startCanopyDaemon({
    startupSignal: stops.signal,
    startupTiming,
    heapGuard,
    recordStartupSeal: (sealed) => lifetime.recordSeal(sealed),
    nativeProtectionFor: (platform, identity) =>
      createSecretProtectionOwner({
        ...identity,
        ...buildIdentity,
        os: platform.os,
        supervision: platform.supervision,
        secureFiles: platform.secureFiles,
        secureDataRoot,
      }),
    ...options,
    secureDataRoot,
    legacyPatPaths: resolveLegacyPatPaths({
      dataRoot: options.dataRoot,
      environment: process.env,
    }),
    legacyLinearPaths: resolveLegacyCredentialPaths({
      dataRoot: options.dataRoot,
      environment: process.env,
      fileName: 'linear-token.enc',
    }),
    legacyModelGatewayPaths: resolveLegacyDataRootFilePaths({
      dataRoot: options.dataRoot,
      environment: process.env,
      fileName: 'model-gateway-credentials.json',
    }),
    legacyMcpOAuthTokenPaths: mcpOAuthTokenLegacyPaths({
      dataRoot: options.dataRoot,
      environment: process.env,
    }),
    ...(typeof __CANOPY_GOOGLE_OAUTH_CLIENT_SECRET__ === 'string' && {
      bundledGoogleOAuthClientSecret: __CANOPY_GOOGLE_OAUTH_CLIENT_SECRET__,
    }),
    legacyLocalModelGatewayPaths: [
      join(
        resolveSecureDataDir({
          dataRoot: options.dataRoot,
          environment: process.env,
        }).path,
        'local-model-gateway.json',
      ),
    ],
    githubCredentialIdentity: buildIdentity,
    rootMigration: createDaemonRootMigration({
      identity: buildIdentity,
      dataRoot: options.dataRoot,
      environment: process.env,
    }),
    environment: { ...process.env },
    skillGitHubTokens,
    brandId: buildIdentity.brandId,
    ...(typeof __CANOPY_DAEMON_BUILD_BRAND_DISPLAY_NAME__ === 'string' && {
      brandDisplayName: __CANOPY_DAEMON_BUILD_BRAND_DISPLAY_NAME__,
    }),
    ...(typeof __CANOPY_DAEMON_BUILD_CALLBACK_PAGE_STYLE__ !== 'undefined' && {
      callbackPageStyle: __CANOPY_DAEMON_BUILD_CALLBACK_PAGE_STYLE__,
    }),
    ...(typeof __CANOPY_DAEMON_BUILD_BRAND_TOOL_NAMESPACE__ === 'string' && {
      brandToolNamespace: __CANOPY_DAEMON_BUILD_BRAND_TOOL_NAMESPACE__,
    }),
    ...(typeof __CANOPY_DAEMON_BUILD_SOURCE_REPOSITORY_URL__ === 'string' && {
      sourceRepositoryUrl: __CANOPY_DAEMON_BUILD_SOURCE_REPOSITORY_URL__,
    }),
    coworkManagedDirName:
      typeof __CANOPY_DAEMON_BUILD_COWORK_DIR_NAME__ === 'string'
        ? __CANOPY_DAEMON_BUILD_COWORK_DIR_NAME__
        : '',
    ...(typeof __CANOPY_DAEMON_BUILD_PROJECT_CONFIG_DIR_NAMES__ !==
      'undefined' && {
      projectConfigDirNames: __CANOPY_DAEMON_BUILD_PROJECT_CONFIG_DIR_NAMES__,
    }),
    ...(typeof __CANOPY_DAEMON_BUILD_TOOLS_NAMESPACE__ === 'string' && {
      toolsNamespace: __CANOPY_DAEMON_BUILD_TOOLS_NAMESPACE__,
    }),
    ...(claimHandle && { claimHandle }),
    ...(ownerSecret && { ownerSecret }),
    ...(ownerProcess && { ownerProcess }),
    ...(hostPlatformOperatingSystem() === 'win32' && {
      windowsProcessPath: daemonWindowsProcessPath(),
    }),
    pipeSecurityModule: join(
      dirname(process.execPath),
      WINDOWS_PIPE_SECURITY_FILE,
    ),
    ...(isSea() && {
      executionHostsDirectory: daemonExecutionHostEntries().directory,
    }),
    terminals: {},
    scripts: true,
    pipelines: {},
    agentWorker: DAEMON_AGENT_WORKER,
    cloudAccount: {
      cloud: cloudEndpoint,
    },
    ...(typeof __CANOPY_DAEMON_LAUNCHDARKLY_CLIENT_SIDE_ID__ === 'string' && {
      featureFlags: {
        clientSideId: __CANOPY_DAEMON_LAUNCHDARKLY_CLIENT_SIDE_ID__,
      },
    }),
    buildVersion,
    ...(options.lifetime === 'service' &&
      isSea() &&
      os !== 'win32' && { serviceRestart: installedServiceRestart() }),
    buildFlavor: releaseBuild.flavor,
    isPackaged: isSea(),
    ...(deviceKeyMigration && { migration: deviceKeyMigration }),
    ...(copilotSealedImport && { copilotSealedImport }),
  })
    .catch(async (error: unknown) => {
      heapGuard.stop();
      await Promise.race([
        startupTiming.flush(),
        new Promise<void>((done) => setTimeout(done, 1_000).unref()),
      ]);
      throw error;
    })
    .finally(() => ownerSecret?.fill(0));
  const lastGood =
    options.lifetime === 'service' &&
    isSea() &&
    os !== 'win32' &&
    typeof __CANOPY_DAEMON_BUILD_CLI_NAME__ === 'string'
      ? recordLastGoodWhenFree({
          record: () =>
            recordServiceReady({
              executable: process.execPath,
              cliName: __CANOPY_DAEMON_BUILD_CLI_NAME__,
              buildVersion,
              store: LINKED_LAST_GOOD,
              pointsAtCurrent: true,
              isOlderBuild: isOlderCanopyBuild,
            }),
          report: (message) => {
            process.stderr.write(message);
          },
        })
      : undefined;
  let e2eCompositionReceipt: string | undefined;
  let e2eReceiptFailure: { readonly error: unknown } | undefined;
  if (
    typeof __CANOPY_DAEMON_E2E_CLOUD__ !== 'undefined' &&
    __CANOPY_DAEMON_E2E_CLOUD__ !== null
  ) {
    e2eCompositionReceipt = join(
      options.dataRoot,
      'runtime/e2e-cloud-composition.json',
    );
    try {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(
        e2eCompositionReceipt,
        JSON.stringify({
          selectorReceived: process.env.CANOPY_E2E_DAEMON_CLOUD_ACCOUNT === '1',
          activationSelected: CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED,
          cloudEndpointConfigured: cloudEndpoint !== null,
        }),
        { mode: 0o600 },
      );
    } catch (error) {
      e2eReceiptFailure = { error };
    }
  }
  const reason = e2eReceiptFailure
    ? 'e2e composition receipt failed'
    : await stops.next(daemon.idle);
  let report: ShutdownReport;
  try {
    report = await stopWithoutRecording(lastGood, () => daemon.stop(reason));
  } finally {
    heapGuard.stop();
    lifetime.recordSeal(await daemon.seal());
    lifetime.recordGitSelections(daemon.gitSelections());
    if (e2eCompositionReceipt) {
      const { rm } = await import('node:fs/promises');
      await rm(e2eCompositionReceipt, { force: true }).catch(
        (error: unknown) => {
          if (!e2eReceiptFailure) throw error;
        },
      );
    }
  }
  if (
    typeof __CANOPY_DAEMON_E2E_CLOUD__ !== 'undefined' &&
    __CANOPY_DAEMON_E2E_CLOUD__ !== null
  ) {
    try {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(
        join(options.dataRoot, `e2e-daemon-shutdown-${process.pid}.json`),
        JSON.stringify({
          pid: process.pid,
          reason,
          phases: report.phases.map(({ id, name, status, error }) => ({
            id,
            name,
            status,
            error,
          })),
        }),
        { mode: 0o600 },
      );
    } catch {}
  }
  if (e2eReceiptFailure) throw e2eReceiptFailure.error;
  const outcome = shutdownOutcome(report);
  return options.lifetime === 'service' &&
    outcome.code === 0 &&
    !stops.signal.aborted
    ? { code: 1, message: `The background service stopped itself: ${reason}.` }
    : outcome;
}

const entryArgs = process.argv.slice(2);
if (
  !runRequestedSqliteMainCopier(entryArgs) &&
  !runRequestedCodexMcpLauncher(entryArgs) &&
  !runRequestedExecutionHostShell(entryArgs, daemonExecutionHostEntries())
)
  void runDaemonLifetime(
    nodeDaemonLifetimeHost(processExitRecord),
    main,
    failureOutcome,
  );
