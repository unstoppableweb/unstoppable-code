import type { CloneJobSnapshot } from '@canopy/protocol/clone-jobs';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import { INSTALLED_ITEM_CHANNELS } from '@canopy/desktop-shared/types/installed-items';
import {
  browserPluginInstallError,
  REMOTE_PLUGIN_INSTALL_FAILED_MESSAGE,
  type RemoteBuiltInPluginInstallResult,
  type RemoteInstalledPlugin,
  type RemotePluginInstallResult,
  type RemotePluginProviderOutcome,
  type RemotePluginProviderOutcomes,
} from '@canopy/protocol/plugins/remote-install';
import { REMOTE_MEMBER_CHANNELS } from '@canopy/protocol/remote-control/channels';
import { repositoryCloneErrorMessage } from '@canopy/protocol/remote-control/shell';
import { homedir } from 'node:os';
import {
  getCanopyDataDir,
  getCanopySecureDataDir,
} from '@canopy/execution-engine/canopy-paths';

const BROWSER_CLEANUP_FAILED_MESSAGE =
  "Couldn't remove the incomplete clone. Remove it on the computer.";

const BROWSER_CLONE_JOB_FIELDS = [
  'id',
  'repoName',
  'remoteUrl',
  'status',
  'phase',
  'phasePercent',
  'percent',
  'processedCount',
  'totalCount',
  'received',
  'throughput',
  'startedAt',
  'background',
  'cancellable',
  'workspaceId',
  'workspaceName',
] as const satisfies readonly Exclude<
  keyof CloneJobSnapshot,
  'destinationPath' | 'error'
>[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function browserCloneError(error: string, path: unknown): string {
  if (typeof path === 'string' && path !== '' && error.includes(path))
    return BROWSER_CLEANUP_FAILED_MESSAGE;
  return repositoryCloneErrorMessage(error);
}

function cloneJobWithoutPath(
  job: Record<string, unknown>,
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const field of BROWSER_CLONE_JOB_FIELDS)
    if (field in job) projected[field] = job[field];
  projected.destinationPath = null;
  projected.error =
    typeof job.error === 'string'
      ? browserCloneError(job.error, job.destinationPath)
      : null;
  return projected;
}

function cloneJobsWithoutPaths(jobs: unknown): Record<string, unknown>[] {
  return Array.isArray(jobs)
    ? jobs.filter(isRecord).map(cloneJobWithoutPath)
    : [];
}

const INSTALL_FAILED = {
  success: false,
  error: REMOTE_PLUGIN_INSTALL_FAILED_MESSAGE,
} as const;

type BrowserProviderInstallStatus = NonNullable<
  NonNullable<RemoteInstalledPlugin['globalInstallStatus']>['claude']
>;

function providerInstallStatus(
  value: unknown,
): BrowserProviderInstallStatus | undefined {
  if (
    !isRecord(value) ||
    typeof value.available !== 'boolean' ||
    typeof value.installed !== 'boolean'
  )
    return undefined;
  const { enabled, version } = value;
  return {
    available: value.available,
    installed: value.installed,
    ...(typeof enabled === 'boolean' ? { enabled } : {}),
    ...(typeof version === 'string' ? { version } : {}),
  };
}

function globalInstallStatus(
  value: unknown,
): Pick<RemoteInstalledPlugin, 'globalInstallStatus'> {
  if (!isRecord(value) || typeof value.checkedAt !== 'string') return {};
  const claude = providerInstallStatus(value.claude);
  const codex = providerInstallStatus(value.codex);
  return {
    globalInstallStatus: {
      checkedAt: value.checkedAt,
      ...(claude ? { claude } : {}),
      ...(codex ? { codex } : {}),
    },
  };
}

function providerSupport(
  value: unknown,
): Pick<RemoteInstalledPlugin, 'providerSupport'> {
  return isRecord(value) &&
    typeof value.claude === 'string' &&
    typeof value.codex === 'string'
    ? { providerSupport: { claude: value.claude, codex: value.codex } }
    : {};
}

function installedPlugin(value: unknown): RemoteInstalledPlugin | undefined {
  if (
    !isRecord(value) ||
    typeof value.name !== 'string' ||
    typeof value.marketplaceId !== 'string'
  )
    return undefined;
  const { displayName, version, builtIn, curated, cachedAt } = value;
  return {
    name: value.name,
    marketplaceId: value.marketplaceId,
    ...(typeof displayName === 'string' ? { displayName } : {}),
    ...(typeof version === 'string' ? { version } : {}),
    ...(typeof builtIn === 'boolean' ? { builtIn } : {}),
    ...(typeof curated === 'boolean' ? { curated } : {}),
    ...providerSupport(value.providerSupport),
    ...globalInstallStatus(value.globalInstallStatus),
    ...(typeof cachedAt === 'string' ? { cachedAt } : {}),
  };
}

function providerOutcome(
  value: unknown,
): RemotePluginProviderOutcome | undefined {
  if (!isRecord(value) || typeof value.installed !== 'boolean')
    return undefined;
  return {
    installed: value.installed,
    ...(value.error === undefined
      ? {}
      : { error: browserPluginInstallError(value.error) }),
  };
}

function providerOutcomes(value: unknown): RemotePluginProviderOutcomes {
  if (!isRecord(value)) return {};
  const claude = providerOutcome(value.claude);
  const codex = providerOutcome(value.codex);
  return { ...(claude ? { claude } : {}), ...(codex ? { codex } : {}) };
}

function installEnvelope(
  value: unknown,
): { success: boolean; error?: string } | undefined {
  if (!isRecord(value) || typeof value.success !== 'boolean') return undefined;
  return value.success
    ? { success: true }
    : { success: false, error: browserPluginInstallError(value.error) };
}

function browserPluginInstallResult(value: unknown): RemotePluginInstallResult {
  const envelope = installEnvelope(value);
  if (!envelope || !isRecord(value)) return INSTALL_FAILED;
  const plugin = installedPlugin(value.data);
  return { ...envelope, ...(plugin ? { data: plugin } : {}) };
}

function browserBuiltInPluginInstallResult(
  value: unknown,
): RemoteBuiltInPluginInstallResult {
  const envelope = installEnvelope(value);
  if (!envelope || !isRecord(value)) return INSTALL_FAILED;
  const data = value.data;
  const plugin = isRecord(data) ? installedPlugin(data.plugin) : undefined;
  return {
    ...envelope,
    ...(plugin && isRecord(data)
      ? {
          data: {
            plugin,
            providerOutcomes: providerOutcomes(data.providerOutcomes),
          },
        }
      : {}),
  };
}

const BROWSER_INSTALLED_ITEM_CHANGE_FAILED_MESSAGE =
  "Couldn't change this item. Check the desktop app for details.";

const INSTALLED_ITEM_FIXED_MESSAGE_CODES: ReadonlySet<string> = new Set([
  'not_found',
  'not_removable',
  'provider_pending',
  'refresh_failed',
  'state_unavailable',
  'uninstall_incomplete',
]);

function installedItemMutationError(error: unknown): unknown {
  if (!isRecord(error)) return error;
  return typeof error.code === 'string' &&
    INSTALLED_ITEM_FIXED_MESSAGE_CODES.has(error.code)
    ? error
    : { ...error, message: BROWSER_INSTALLED_ITEM_CHANGE_FAILED_MESSAGE };
}

function browserInstalledItemMutationResult(value: unknown): unknown {
  if (!isRecord(value) || !Array.isArray(value.errors)) return null;
  return { ...value, errors: value.errors.map(installedItemMutationError) };
}

const BROWSER_FINISH_CHECK_PATTERN = /^[a-z0-9-]{1,64}$/;
const BROWSER_FINISH_REFUSED_CHECK = 'finish-refused';

function browserWorktreeRecoveryFinishResult(value: unknown): unknown {
  if (!isRecord(value) || !('check' in value)) return value;
  return typeof value.check === 'string' &&
    BROWSER_FINISH_CHECK_PATTERN.test(value.check)
    ? value
    : { ...value, check: BROWSER_FINISH_REFUSED_CHECK };
}

function hostRoots(): readonly (readonly [string, string])[] {
  const roots: [string, string][] = [];
  const add = (read: () => string, label: string): void => {
    try {
      const root = read().replace(/[\\/]+$/u, '');
      if (root.length < 2) return;
      roots.push([root, label]);
      if (root.includes('\\')) roots.push([root.replace(/\\/gu, '/'), label]);
    } catch {}
  };
  add(getCanopyDataDir, "the app's data folder");
  add(getCanopySecureDataDir, "the app's data folder");
  add(homedir, '~');
  return roots.sort(([a], [b]) => b.length - a.length);
}

const OLLAMA_BLOB_PATH =
  /(?:[A-Za-z]:)?(?:[\\/][^\s'"`\\/]+)*[\\/]blobs[\\/]sha256[-:][0-9a-f]+/giu;

export function scrubHostPaths(text: string): string {
  let scrubbed = text.replace(OLLAMA_BLOB_PATH, 'a model file');
  for (const [root, label] of hostRoots())
    scrubbed = scrubbed.split(root).join(label);
  return scrubbed;
}

const RAW_FAILURE_TEXT = /[\\/]|\bE[A-Z]{3,}\b/u;

const BROWSER_ANTIGRAVITY_INSTALL_FAILED =
  'Antigravity CLI install failed. Try again.';

function antigravityStatusWithoutPath(value: unknown): unknown {
  const status = withoutKeys(value, ['executable']);
  if (!isRecord(status) || typeof status.error !== 'string') return status;
  return {
    ...status,
    error: RAW_FAILURE_TEXT.test(status.error)
      ? BROWSER_ANTIGRAVITY_INSTALL_FAILED
      : scrubHostPaths(status.error),
  };
}

function withoutKeys(value: unknown, keys: readonly string[]): unknown {
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !keys.includes(key)),
  );
}

function providerAuthStatusWithoutFingerprint(value: unknown): unknown {
  return withoutKeys(value, ['authFingerprint', 'accountKind']);
}

function codexLoginStateForBrowser(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.account)) return value;
  return {
    ...value,
    account: withoutKeys(value.account, ['authFingerprint', 'accountKind']),
  };
}

function hostRootTailLength(text: string): number {
  const roots = hostRoots().map(([root]) => root);
  const longest = Math.max(0, ...roots.map((root) => root.length));
  for (
    let start = Math.max(0, text.length - longest + 1);
    start < text.length;
    start++
  ) {
    const tail = text.slice(start);
    if (
      roots.some((root) => root.length > tail.length && root.startsWith(tail))
    )
      return text.length - start;
  }
  return 0;
}

function safeSplit(text: string): number {
  const roots = hostRoots().map(([root]) => root);
  let split = text.length - hostRootTailLength(text);
  for (let moved = true; moved;) {
    moved = false;
    for (const root of roots) {
      let at = text.indexOf(root);
      while (at !== -1 && at < split) {
        if (at + root.length > split) {
          split = at;
          moved = true;
        }
        at = text.indexOf(root, at + 1);
      }
    }
  }
  return split;
}

export class BrowserSignInTextScrubber {
  private readonly held = new Map<string, string>();

  project(
    channel: string,
    args: readonly unknown[],
  ): (readonly [string, unknown[]])[] | null {
    const [event] = args;
    if (channel === IPC_CHANNELS.authTerminalOutput) {
      if (
        !isRecord(event) ||
        typeof event.sessionId !== 'string' ||
        typeof event.data !== 'string'
      )
        return [[channel, [...args]]];
      const text = `${this.held.get(event.sessionId) ?? ''}${event.data}`;
      const held = text.length - safeSplit(text);
      if (held > 0) this.held.set(event.sessionId, text.slice(-held));
      else this.held.delete(event.sessionId);
      const ready = text.slice(0, text.length - held);
      if (ready === '') return [];
      return [[channel, [{ ...event, data: scrubHostPaths(ready) }]]];
    }
    if (channel === IPC_CHANNELS.authTerminalExit) {
      if (!isRecord(event) || typeof event.sessionId !== 'string')
        return [[channel, [...args]]];
      const rest = this.held.get(event.sessionId);
      this.held.delete(event.sessionId);
      return rest === undefined
        ? [[channel, [...args]]]
        : [
            [
              IPC_CHANNELS.authTerminalOutput,
              [{ sessionId: event.sessionId, data: scrubHostPaths(rest) }],
            ],
            [channel, [...args]],
          ];
    }
    return null;
  }
}

const BROWSER_HARNESS_SETUP_CHANNELS: ReadonlySet<string> = new Set(
  REMOTE_MEMBER_CHANNELS.harnessSetup.invoke,
);

export function browserHarnessErrorMessage(
  channel: string,
  message: string,
): string {
  if (!BROWSER_HARNESS_SETUP_CHANNELS.has(channel)) return message;
  return scrubHostPaths(message);
}

export function projectBrowserResult(channel: string, value: unknown): unknown {
  switch (channel) {
    case IPC_CHANNELS.codexLoginStart:
    case IPC_CHANNELS.codexLoginCancel:
    case IPC_CHANNELS.codexLoginRetryVerification:
      return codexLoginStateForBrowser(value);
    case IPC_CHANNELS.antigravityRuntimeStatus:
    case IPC_CHANNELS.antigravityRuntimeInstall:
      return antigravityStatusWithoutPath(value);
    case IPC_CHANNELS.settingsClaudeAuthStatus:
    case IPC_CHANNELS.settingsCodexAuthStatus:
      return providerAuthStatusWithoutFingerprint(value);
    case IPC_CHANNELS.cloneJobsList:
      return cloneJobsWithoutPaths(value);
    case PLUGINS_CHANNELS.INSTALL_PLUGIN:
      return browserPluginInstallResult(value);
    case PLUGINS_CHANNELS.INSTALL_BUILT_IN_PLUGIN:
      return browserBuiltInPluginInstallResult(value);
    case INSTALLED_ITEM_CHANNELS.SET_STATUS:
    case INSTALLED_ITEM_CHANNELS.UNINSTALL:
      return browserInstalledItemMutationResult(value);
    case IPC_CHANNELS.worktreeRecoveryFinish:
      return browserWorktreeRecoveryFinishResult(value);
    default:
      return value;
  }
}

export function projectBrowserPush(
  channel: string,
  args: readonly unknown[],
): unknown[] {
  if (
    channel === IPC_CHANNELS.organizationSuggestedBotsChanged ||
    channel === IPC_CHANNELS.botsChanged
  )
    return [];
  if (channel === IPC_CHANNELS.antigravityRuntimeProgress)
    return [antigravityStatusWithoutPath(args[0])];
  if (channel === IPC_CHANNELS.codexLoginState)
    return [codexLoginStateForBrowser(args[0])];
  if (channel !== IPC_CHANNELS.cloneJobsChanged) return [...args];
  return [cloneJobsWithoutPaths(args[0])];
}
