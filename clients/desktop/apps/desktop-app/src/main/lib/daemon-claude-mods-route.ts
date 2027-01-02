import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { RetiredChatScopeError } from './retired-chat-scope-guard';
import { bumpClaudeModConsentEpoch } from '@canopy/desktop-shared/node/claude/claude-mod-consent-epoch';
import { resolveClaudeModConfigDirectory } from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import { isRetiredPlanChatScope } from '@canopy/desktop-shared/lib/retired-chat-scopes';
import { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  CORE_CATALOG_CLAUDE_MODS_GRANTS,
  type CanopyCallerDescriptor,
  type CatalogClaudeAgentSettingsCheckCodexParams,
  type CatalogClaudeAgentSettingsCheckCodexResult,
  type CatalogClaudeAgentSettingsCheckParams,
  type CatalogClaudeAgentSettingsCheckResult,
  type CatalogClaudeAgentSettingsEndParams,
  type CatalogClaudeAgentSettingsEndedParams,
  type CatalogClaudeAgentSettingsEndedResult,
  type CatalogClaudeAgentSettingsNoteParams,
  type CatalogClaudeModsChatContext,
} from '@canopy/protocol/canopy-core';
import type {
  AgentSettingsAnswer,
  ClaudeModsChatContext,
  ClaudeModsGetArgs,
  ClaudeModsState,
  ClaudeModsUpdate,
  ClaudeModsUpdateResult,
  ClaudeProjectServersAnswer,
} from '@canopy/protocol/claude-mods';
import type { ClaudeModSurfaceCommandArgs } from '@canopy/protocol/extension-ui';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getFeatureFlagService } from '../feature-flags';
import {
  daemonHostPlatform,
  daemonNotOfferedError,
  daemonUnavailableError,
  selectDaemonMcpCurated,
} from './daemon-mcp-curated-route';
import { logMainProcessWarn } from './main-process-logging';
import { reloadClaudeChatsForModChange } from './claude-mod-admission-service';
import { getDataDir, isSameDataRoot } from './paths';
import {
  readPreferencesFile,
  syncPreferencesFromAuthority,
} from './preferences-store';
import {
  resolveRegisteredChatWorktree,
  resolveWorktreeCwd,
} from './resolve-worktree';

export const DAEMON_CLAUDE_MODS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OP_GET = 'core.catalog.claudeMods.get' as const;
const OP_GET_PROJECT_SERVERS =
  'core.catalog.claudeMods.projectServers.get' as const;
const OP_ANSWER_PROJECT_SERVERS =
  'core.catalog.claudeMods.projectServers.answer' as const;
const OP_GET_AGENT_SETTINGS =
  'core.catalog.claudeMods.agentSettings.get' as const;
const OP_CHECK_AGENT_SETTINGS =
  'core.catalog.claudeMods.agentSettings.check' as const;
const OP_CHECK_CODEX_SETTINGS =
  'core.catalog.claudeMods.agentSettings.checkCodex' as const;
const OP_AGENT_SETTINGS_ENDED =
  'core.catalog.claudeMods.agentSettings.ended' as const;
const OP_NOTE_AGENT_SETTINGS =
  'core.catalog.claudeMods.agentSettings.note' as const;
const OP_END_AGENT_SETTINGS =
  'core.catalog.claudeMods.agentSettings.end' as const;
const OP_AGREE_AGENT_SETTINGS =
  'core.catalog.claudeMods.agentSettings.agree' as const;
const OP_SURFACE = 'core.catalog.claudeMods.surfaceCommand' as const;
const OP_UPDATE = 'core.catalog.claudeMods.update' as const;

const owner = new AbortController();

export function usesDaemonForClaudeMods(): boolean {
  const platform = daemonHostPlatform();
  return platform !== null && DAEMON_CLAUDE_MODS_PLATFORMS[platform];
}

export function selectDaemonClaudeMods(): boolean {
  return selectDaemonMcpCurated(DAEMON_CLAUDE_MODS_PLATFORMS);
}

function isClaudeModAdmissionEnabled(): boolean {
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
  );
}

async function hashClaudeConfigDir(configDir: string): Promise<string> {
  let canonical: string;
  try {
    canonical = await realpath(configDir);
  } catch {
    canonical = resolve(configDir);
  }
  const normalized =
    daemonHostPlatform() === 'win32' ? canonical.toLowerCase() : canonical;
  return createHash('sha256').update(normalized).digest('hex');
}

function resolveBorrowingContext(
  context: ClaudeModsChatContext | undefined,
): CatalogClaudeModsChatContext | undefined {
  if (!context) return undefined;
  if (context.projectId !== CODE_REVIEW_CHAT_PROJECT_ID) {
    return context;
  }
  try {
    const resolved = resolveRegisteredChatWorktree(
      context.projectId,
      context.worktreeId,
    );
    return {
      projectId: resolved.projectId,
      worktreeId: resolved.worktreeId,
      chatId: context.chatId,
      ...(context.repoId !== undefined ? { repoId: context.repoId } : {}),
    };
  } catch {
    return context;
  }
}

async function computeClaudeConfigDirHash(
  context: CatalogClaudeModsChatContext | undefined,
): Promise<string> {
  let cwd = homedir();
  if (context) {
    try {
      cwd = resolveWorktreeCwd(
        context.projectId,
        context.worktreeId,
        context.repoId,
      );
    } catch {
      cwd = homedir();
    }
  }
  const configDir = resolveClaudeModConfigDirectory({
    environment: context
      ? { runtime: 'agent', workspaceId: context.projectId }
      : { runtime: 'agent' },
    cwd,
  });
  return hashClaudeConfigDir(configDir);
}

async function acquireSession(
  operation:
    | typeof OP_GET
    | typeof OP_UPDATE
    | typeof OP_SURFACE
    | typeof OP_GET_PROJECT_SERVERS
    | typeof OP_ANSWER_PROJECT_SERVERS
    | typeof OP_GET_AGENT_SETTINGS
    | typeof OP_CHECK_AGENT_SETTINGS
    | typeof OP_CHECK_CODEX_SETTINGS
    | typeof OP_AGENT_SETTINGS_ENDED
    | typeof OP_NOTE_AGENT_SETTINGS
    | typeof OP_END_AGENT_SETTINGS
    | typeof OP_AGREE_AGENT_SETTINGS,
  write: boolean,
): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('catalog_claude_mods', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    logMainProcessWarn('Claude Mods operation unavailable', {
      operation,
      code: 'data_root_mismatch',
    });
    throw daemonUnavailableError(write ? 'never' : 'same_request');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:catalog-claude-mods',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [
      CORE_CATALOG_CLAUDE_MODS_GRANTS.read,
      CORE_CATALOG_CLAUDE_MODS_GRANTS.write,
    ],
  };
  let session: ElectronDaemonClient;
  try {
    session = (await getElectronDaemonConnections().get(caller, owner.signal))
      .client;
  } catch (error) {
    throw owner.signal.aborted || daemonUnreachableReason(error) !== null
      ? error
      : markUnreachable(error, 'connection_lost');
  }
  if (!session.manifest.has('operations', operation)) {
    throw daemonNotOfferedError();
  }
  return session;
}

export async function sendClaudeModSurfaceCommandInDaemon(
  args: ClaudeModSurfaceCommandArgs,
): Promise<{ reply: Promise<unknown> }> {
  if (!selectDaemonClaudeMods()) throw daemonUnavailableError('never');
  const session = await acquireSession(OP_SURFACE, true);
  return { reply: session.instruction(OP_SURFACE, args) };
}

export async function getClaudeModsInDaemon(
  args: ClaudeModsGetArgs,
): Promise<ClaudeModsState> {
  if (args.context && isRetiredPlanChatScope(args.context.projectId)) {
    throw new RetiredChatScopeError();
  }
  if (!selectDaemonClaudeMods()) {
    throw daemonUnavailableError('same_request');
  }
  const admissionEnabled = isClaudeModAdmissionEnabled();
  const context = resolveBorrowingContext(args.context);
  if (args.agentSettings && context) {
    const { agentSettings } = await readAgentSettingsInDaemon(context);
    return {
      enabled: admissionEnabled,
      modsDisabled: false,
      authorityUnreadable: false,
      agentSettings,
    };
  }
  const claudeConfigDirHash =
    admissionEnabled && args.pluginId !== undefined
      ? await computeClaudeConfigDirHash(context)
      : undefined;

  let session: ElectronDaemonClient;
  try {
    session = await acquireSession(OP_GET, false);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_claude_mods', reason);
      logMainProcessWarn('Claude Mods read unavailable', {
        operation: OP_GET,
        code: 'daemon_unreachable',
        reason,
      });
      throw daemonUnavailableError('same_request');
    }
    throw error;
  }

  try {
    const state = await session.query(OP_GET, {
      admissionEnabled,
      ...(args.pluginId !== undefined ? { pluginId: args.pluginId } : {}),
      ...(context !== undefined ? { context } : {}),
      ...(claudeConfigDirHash !== undefined ? { claudeConfigDirHash } : {}),
    });
    return args.projectServers &&
      session.manifest.has('operations', OP_GET_PROJECT_SERVERS)
      ? {
          ...state,
          ...(await session.query(OP_GET_PROJECT_SERVERS, {
            admissionEnabled,
            ...(context !== undefined ? { context } : {}),
          })),
        }
      : state;
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_claude_mods', reason);
      throw daemonUnavailableError('same_request');
    }
    if (wrapped instanceof CanopyClientError) {
      throw new CanopyOperationError(wrapped.payload, wrapped);
    }
    throw wrapped;
  }
}

type ClaudeModsWriteRefusal = Extract<ClaudeModsUpdateResult, { ok: false }>;
type ClaudeModsWritten = Extract<ClaudeModsUpdateResult, { ok: true }>;

async function sendClaudeModsWrite<Result extends { readonly ok: true }>(
  operation:
    | typeof OP_UPDATE
    | typeof OP_ANSWER_PROJECT_SERVERS
    | typeof OP_AGREE_AGENT_SETTINGS,
  send: (
    session: ElectronDaemonClient,
  ) => Promise<Result | ClaudeModsWriteRefusal>,
  reload: 'skipped' | 'all' | 'none',
): Promise<Result | ClaudeModsWriteRefusal> {
  let session: ElectronDaemonClient;
  try {
    session = await acquireSession(operation, true);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_claude_mods', reason);
      logMainProcessWarn('Claude Mods update unavailable', {
        operation,
        code: 'daemon_unreachable',
        reason,
      });
    }
    return { ok: false, code: 'save-failed' };
  }

  let result: Result | ClaudeModsWriteRefusal;
  try {
    result = await send(session);
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_claude_mods', reason);
      await syncPreferencesFromAuthority();
      if (reload === 'all') await reloadClaudeChatsForModChange('all');
      return { ok: false, code: 'save-outcome-unknown' };
    }
    if (wrapped instanceof CanopyClientError) {
      throw new CanopyOperationError(wrapped.payload, wrapped);
    }
    throw wrapped;
  }

  if (result.ok) {
    await syncPreferencesFromAuthority();
    if (reload !== 'none') await reloadClaudeChatsForModChange(reload);
  } else if (result.code === 'save-outcome-unknown') {
    await syncPreferencesFromAuthority();
    if (reload === 'all') await reloadClaudeChatsForModChange('all');
  }
  return result;
}

async function answerProjectServersInDaemon({
  pluginId,
  contentDigest,
  allowed,
  context,
  folder,
}: ClaudeProjectServersAnswer): Promise<ClaudeModsUpdateResult> {
  const chat = resolveBorrowingContext(context);
  const where = chat
    ? { context: chat }
    : folder === undefined
      ? undefined
      : { folder };
  if (!where) return { ok: false, code: 'invalid-input' };
  const { claudeProjectServerRefusals = [] } = await readPreferencesFile();
  const isOffInApp = claudeProjectServerRefusals.some(
    (each) => each.pluginId === pluginId,
  );
  const result = await sendClaudeModsWrite(
    OP_ANSWER_PROJECT_SERVERS,
    (session) =>
      session.instruction(OP_ANSWER_PROJECT_SERVERS, {
        admissionEnabled: true,
        pluginId,
        contentDigest,
        allowed,
        where,
      }),
    !allowed || isOffInApp ? 'all' : 'none',
  );
  if (!result.ok) return result;
  const state = await getClaudeModsInDaemon({
    projectServers: true,
    ...(context !== undefined ? { context } : {}),
  }).catch((): ClaudeModsState => ({
    enabled: true,
    modsDisabled: false,
    authorityUnreadable: true,
  }));
  return { ok: true, state };
}

async function readAgentSettingsInDaemon(
  context: CatalogClaudeModsChatContext,
): Promise<Pick<ClaudeModsState, 'agentSettings'>> {
  const session = await acquireSession(OP_GET_AGENT_SETTINGS, false);
  return session.query(OP_GET_AGENT_SETTINGS, { context });
}

export async function checkAgentSettingsInDaemon(
  folder: string,
  reach: CatalogClaudeAgentSettingsCheckParams['reach'],
): Promise<CatalogClaudeAgentSettingsCheckResult> {
  if (!selectDaemonClaudeMods()) throw daemonUnavailableError('never');
  const session = await acquireSession(OP_CHECK_AGENT_SETTINGS, false);
  return session.query(OP_CHECK_AGENT_SETTINGS, { folder, reach });
}

export async function checkCodexSettingsInDaemon(
  params: CatalogClaudeAgentSettingsCheckCodexParams,
): Promise<CatalogClaudeAgentSettingsCheckCodexResult> {
  if (!selectDaemonClaudeMods()) throw daemonUnavailableError('never');
  const session = await acquireSession(OP_CHECK_CODEX_SETTINGS, false);
  return session.query(OP_CHECK_CODEX_SETTINGS, params);
}

export async function nextEndedAgentSettingsInDaemon(
  after: CatalogClaudeAgentSettingsEndedParams['after'],
  signal: AbortSignal,
): Promise<CatalogClaudeAgentSettingsEndedResult> {
  const session = await acquireSession(OP_AGENT_SETTINGS_ENDED, false);
  return session.query(OP_AGENT_SETTINGS_ENDED, { after }, { signal });
}

export async function noteAgentSettingsInDaemon(
  writes: CatalogClaudeAgentSettingsNoteParams,
): Promise<void> {
  if (!selectDaemonClaudeMods()) throw daemonUnavailableError('never');
  const session = await acquireSession(OP_NOTE_AGENT_SETTINGS, true);
  await session.instruction(OP_NOTE_AGENT_SETTINGS, writes);
}

export async function endAgentSettingsNoteInDaemon(
  end: CatalogClaudeAgentSettingsEndParams,
): Promise<void> {
  if (!selectDaemonClaudeMods()) throw daemonUnavailableError('never');
  const session = await acquireSession(OP_END_AGENT_SETTINGS, true);
  await session.instruction(OP_END_AGENT_SETTINGS, end);
}

async function agreeToAgentSettingsInDaemon({
  files,
  context: asked,
}: AgentSettingsAnswer): Promise<ClaudeModsUpdateResult> {
  const context = resolveBorrowingContext(asked);
  if (!context) return { ok: false, code: 'invalid-input' };
  const result = await sendClaudeModsWrite(
    OP_AGREE_AGENT_SETTINGS,
    (session) =>
      session.instruction(OP_AGREE_AGENT_SETTINGS, {
        context,
        files: files.map(({ path, fingerprint }) => ({ path, fingerprint })),
      }),
    'none',
  );
  if (!result.ok) return result;
  return {
    ok: true,
    state: await getClaudeModsInDaemon({ agentSettings: true, context }),
  };
}

export async function updateClaudeModsInDaemon(
  update: ClaudeModsUpdate,
): Promise<ClaudeModsUpdateResult> {
  if (update.action === 'agree-agent-settings')
    return selectDaemonClaudeMods()
      ? agreeToAgentSettingsInDaemon(update)
      : { ok: false, code: 'save-failed' };
  const admissionEnabled = isClaudeModAdmissionEnabled();
  if (!admissionEnabled) {
    return { ok: false, code: 'flag-off' };
  }
  if (!selectDaemonClaudeMods()) {
    return { ok: false, code: 'save-failed' };
  }
  if (update.action === 'answer-project-servers')
    return answerProjectServersInDaemon(update);

  const context =
    update.action === 'set-mods-disabled'
      ? undefined
      : resolveBorrowingContext(update.context);
  const normalizedUpdate: typeof update =
    update.action === 'set-mods-disabled'
      ? update
      : {
          ...update,
          ...(context !== undefined ? { context } : {}),
        };
  const claudeConfigDirHash =
    update.action === 'allow'
      ? await computeClaudeConfigDirHash(context)
      : undefined;

  return sendClaudeModsWrite<ClaudeModsWritten>(
    OP_UPDATE,
    (session) => {
      if (
        (update.action === 'disallow' &&
          update.pluginId.endsWith('@claude-session')) ||
        (update.action === 'set-mods-disabled' && update.modsDisabled)
      ) {
        bumpClaudeModConsentEpoch();
      }
      return session.instruction(OP_UPDATE, {
        admissionEnabled,
        update: normalizedUpdate,
        ...(claudeConfigDirHash !== undefined ? { claudeConfigDirHash } : {}),
      });
    },
    update.action === 'allow' ? 'skipped' : 'all',
  );
}
