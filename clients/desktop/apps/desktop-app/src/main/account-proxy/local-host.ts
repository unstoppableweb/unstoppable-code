import { hash as bcryptHash } from 'bcryptjs';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { claimLocalAccountProxy } from '@canopy/core-platform/local-account-proxy-claim';
import { pidOwnsLoopbackListener } from '@canopy/core-platform/loopback-listeners';
import { processCommandLine } from '@canopy/core-platform/process-command-line';
import {
  bindLocalAccountProxyHost,
  shutdownLocalAccountProxy,
} from '@canopy/core-runtime/node/account-proxy/local-runtime';
import {
  accountProxyExecutableName,
  getAccountProxyRuntimeArtifact,
  type AccountProxyRuntimeArtifact,
} from '@canopy/core-runtime/node/account-proxy/runtime-metadata';
import {
  getAccountProxyLocalDir,
  getAccountProxyLocalRuntimeDir,
} from '../lib/paths';
import { ManagedRuntimeInstaller } from '../lib/managed-runtime-installer';
import { allowsAutomaticCall } from '../local-only/policy';
import {
  registerCanopyProcess,
  reserveLoopbackPort,
} from '../lib/loopback-listeners';
import { registerLocalAccountProxyShutdown } from './local-shutdown';

export {
  clearLocalAccountProxyLeftovers,
  getLocalAccountProxyLaunch,
  getLocalAccountProxyPort,
  getLocalAccountProxyRuntime,
  isLocalAccountProxyStarting,
  LocalAccountProxyError,
  onLocalAccountProxyChanged,
  pickLocalAccountProxyPort,
  recordedLocalAccountProxyPids,
  recordedLocalAccountProxyPorts,
  startLocalAccountProxy,
  stopLocalAccountProxy,
} from '@canopy/core-runtime/node/account-proxy/local-runtime';

const MANAGEMENT_HASH_ROUNDS = 10;

const appFetch: typeof fetch = (...args) => fetch(...args);

function isE2eBuild(): boolean {
  return typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__;
}

function e2eArtifact(
  pinned: AccountProxyRuntimeArtifact | undefined,
): AccountProxyRuntimeArtifact | undefined {
  if (!isE2eBuild()) return pinned;
  if (!pinned || !process.env.CANOPY_E2E_ACCOUNT_PROXY_RUNTIME) return pinned;
  const value: unknown = JSON.parse(
    process.env.CANOPY_E2E_ACCOUNT_PROXY_RUNTIME,
  );
  if (
    typeof value !== 'object' ||
    value === null ||
    !('url' in value) ||
    typeof value.url !== 'string' ||
    !value.url.startsWith('http://127.0.0.1:') ||
    !('integrity' in value) ||
    typeof value.integrity !== 'string' ||
    !('executableSha256' in value) ||
    typeof value.executableSha256 !== 'string' ||
    !('archiveBytes' in value) ||
    typeof value.archiveBytes !== 'number'
  )
    throw new Error('Invalid account proxy runtime fixture.');
  return {
    ...pinned,
    url: value.url,
    archive: 'tgz',
    integrity: value.integrity,
    executableSha256: value.executableSha256,
    archiveBytes: value.archiveBytes,
  };
}

function runtimeArtifact(): AccountProxyRuntimeArtifact | undefined {
  try {
    return e2eArtifact(
      getAccountProxyRuntimeArtifact(
        hostPlatformOperatingSystem(),
        process.arch,
      ),
    );
  } catch {
    return undefined;
  }
}

function runtimeInstaller(
  artifact: AccountProxyRuntimeArtifact,
): ManagedRuntimeInstaller {
  const executableName = accountProxyExecutableName(
    hostPlatformOperatingSystem(),
  );
  return new ManagedRuntimeInstaller({
    root: getAccountProxyLocalRuntimeDir(),
    artifact,
    executableName,
    archivePath: executableName,
    archiveFormat: artifact.archive,
    source: 'github-release',
    label: 'Account proxy',
    fetchArchive: appFetch,
    allowLoopback: isE2eBuild(),
  });
}

bindLocalAccountProxyHost({
  fetch: appFetch,
  owner: 'desktop',
  claim: () => claimLocalAccountProxy(getAccountProxyLocalDir()),
  directory: getAccountProxyLocalDir,
  artifact: runtimeArtifact,
  installer: runtimeInstaller,
  allowsModelCatalog: () => allowsAutomaticCall('account-proxy.model-catalog'),
  hashManagementKey: (key) => bcryptHash(key, MANAGEMENT_HASH_ROUNDS),
  commandLine: processCommandLine,
  ownsListener: pidOwnsLoopbackListener,
  reservePort: reserveLoopbackPort,
  registerProcess: registerCanopyProcess,
});
registerLocalAccountProxyShutdown(shutdownLocalAccountProxy);
