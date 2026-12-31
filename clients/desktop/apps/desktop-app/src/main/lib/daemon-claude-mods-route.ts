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
  type CatalogClaudeModsChatContext,
} from '@canopy/protocol/canopy-core';
import type {
  ClaudeModsChatContext,
  ClaudeModsGetArgs,
  ClaudeModsState,
  ClaudeModsUpdate,
  ClaudeModsUpdateResult,
} from '@canopy/protocol/claude-mods';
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
import { syncPreferencesFromAuthority } from './preferences-store';
import {
  resolveRegisteredChatWorktree,
  resolveWorktreeCwd,
} from './resolve-worktree';

/**
 * Electron main's daemon route for `claude-mods:get` and `claude-mods:update`
 * via `core.catalog.claudeMods.get` and `core.catalog.claudeMods.update`
 * (CAN-9911).
 *
 * Selected on macOS, Linux, and Windows (`win32: true`) over main's proven
 * desktop peer. Core-daemon owns the preferences read/write and plugin digest
 * inspection; main supplies the evaluated feature flag, translates the
 * borrowing `code-review-chat` scope to its target workspace/worktree ids,
 * refuses reads for a legacy plan chat (`RetiredChatScopeError`, before any
 * daemon dispatch), sends only a SHA-256 hash of its canonical
 * Claude config directory (never a host path), and applies post-commit live
 * session reload / consent-epoch notifications for Claude sessions hosted in
 * Electron main.
 */

export const DAEMON_CLAUDE_MODS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OP_GET = 'core.catalog.claudeMods.get' as const;
const OP_UPDATE = 'core.catalog.claudeMods.update' as const;

let owner = new AbortController();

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
  // A legacy plan chat borrows no worktree. Its updates still reach the
  // daemon unchanged: a revocation must never be refused, and an `allow`
  // answers `plugin-not-found` there.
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
    // Unregistered borrowing scope stays untouched so the daemon resolves it
    // as unavailable / plugin-not-found, matching previous in-process behavior.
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
  operation: typeof OP_GET | typeof OP_UPDATE,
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

export async function getClaudeModsInDaemon(
  args: ClaudeModsGetArgs,
): Promise<ClaudeModsState> {
  // Permanent, so refused before any daemon selection rather than reported
  // as a retryable outage.
  if (args.context && isRetiredPlanChatScope(args.context.projectId)) {
    throw new RetiredChatScopeError();
  }
  if (!selectDaemonClaudeMods()) {
    throw daemonUnavailableError('same_request');
  }
  const admissionEnabled = isClaudeModAdmissionEnabled();
  const context = resolveBorrowingContext(args.context);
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
    return await session.query(OP_GET, {
      admissionEnabled,
      ...(args.pluginId !== undefined ? { pluginId: args.pluginId } : {}),
      ...(context !== undefined ? { context } : {}),
      ...(claudeConfigDirHash !== undefined ? { claudeConfigDirHash } : {}),
    });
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

export async function updateClaudeModsInDaemon(
  update: ClaudeModsUpdate,
): Promise<ClaudeModsUpdateResult> {
  const admissionEnabled = isClaudeModAdmissionEnabled();
  if (!admissionEnabled) {
    return { ok: false, code: 'flag-off' };
  }
  if (!selectDaemonClaudeMods()) {
    return { ok: false, code: 'save-failed' };
  }

  const context =
    update.action === 'set-mods-disabled'
      ? undefined
      : resolveBorrowingContext(update.context);
  const normalizedUpdate: ClaudeModsUpdate =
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

  let session: ElectronDaemonClient;
  try {
    session = await acquireSession(OP_UPDATE, true);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_claude_mods', reason);
      logMainProcessWarn('Claude Mods update unavailable', {
        operation: OP_UPDATE,
        code: 'daemon_unreachable',
        reason,
      });
    }
    return { ok: false, code: 'save-failed' };
  }

  // Bump the consent epoch before sending a session-Mod disallow or kill
  // switch so an in-flight turn-end `admitClaudeSessionMods` in Electron main
  // cannot undo the person's revocation. This is safe ahead of the commit
  // because `admitClaudeSessionMods` writes via revision-checked conditional
  // preference updates (never queued in the outbox); any conflict re-runs its
  // updater and sees the bumped epoch. Bumping even if the instruction later
  // fails is intentionally fail-safe.
  if (
    (update.action === 'disallow' &&
      update.pluginId.endsWith('@claude-session')) ||
    (update.action === 'set-mods-disabled' && update.modsDisabled)
  ) {
    bumpClaudeModConsentEpoch();
  }

  let result: ClaudeModsUpdateResult;
  try {
    result = await session.instruction(OP_UPDATE, {
      admissionEnabled,
      update: normalizedUpdate,
      ...(claudeConfigDirHash !== undefined ? { claudeConfigDirHash } : {}),
    });
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_claude_mods', reason);
      // The daemon may have committed before the reply was lost; refresh or
      // drop main's preferences cache and force active sessions to re-evaluate
      // revocations / kill switches on their next turn.
      await syncPreferencesFromAuthority();
      if (update.action !== 'allow') {
        await reloadClaudeChatsForModChange('all');
      }
      return { ok: false, code: 'save-outcome-unknown' };
    }
    if (wrapped instanceof CanopyClientError) {
      throw new CanopyOperationError(wrapped.payload, wrapped);
    }
    throw wrapped;
  }

  if (result.ok) {
    // Synchronize Electron main's preferences client before marking Claude
    // sessions for reload so the next turn reads the committed admission /
    // kill-switch state instead of a stale pre-commit snapshot.
    await syncPreferencesFromAuthority();
    await reloadClaudeChatsForModChange(
      update.action === 'allow' ? 'skipped' : 'all',
    );
  } else if (result.code === 'save-outcome-unknown') {
    await syncPreferencesFromAuthority();
    if (update.action !== 'allow') {
      await reloadClaudeChatsForModChange('all');
    }
  }
  return result;
}

/** Tests only: abort and reset the shared main-process Claude Mods session. */
export function resetDaemonClaudeModsSessionForTests(): void {
  owner.abort();
  owner = new AbortController();
}
