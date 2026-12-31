import { lstat, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { filesystemErrorCode } from '@canopy/core-runtime/node/workspace/cowork-folder';
import {
  CLAUDE_TERMINAL_LIMIT_MESSAGE,
  ClaudeTerminalLaunchError,
} from '@canopy/desktop-shared/types';
import {
  CLAUDE_TERMINAL_BOT_HOME_ROOT_ID,
  claudeTerminalIndirectPolicyKind,
  isClaudeTerminalBotScope,
} from '@canopy/protocol/canopy-core';
import {
  backgroundServiceRefusalMessage,
  currentSecurityPolicy,
} from '../agent-runs/background-service-refusal';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  assertCoworkWorkspaceRootPresent,
  CoworkFolderMissingError,
  loadCoworkWorkspaceRoot,
} from '../lib/cowork-folder-guard';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import {
  getBotHomeDirForProjectId,
  getCoworkWorkspaceRootDir,
} from '../lib/paths';
import { getWorkspaceType } from '../lib/workspace-registry';
import type {
  DaemonManagedTerminalRouteRequest,
  DaemonTerminalTarget,
} from './daemon-terminal-route';
import { reserveDaemonTerminalSlot } from './daemon-terminal-capacity';
import { workerTerminal } from './worker-terminal';

interface ClaudeTerminalChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId?: string;
}

export function reserveDaemonClaudeTerminalSlot(
  chat: ClaudeTerminalChat,
): () => void {
  const release =
    reserveDaemonTerminalSlot('reserved') ??
    reserveDaemonTerminalSlot('reserved', openTerminalsOf(chat));
  if (release) return release;
  throw new ClaudeTerminalLaunchError(
    'terminal_limit',
    CLAUDE_TERMINAL_LIMIT_MESSAGE,
  );
}

function openTerminalsOf(chat: ClaudeTerminalChat): number {
  if (chat.chatId === undefined) return 0;
  return (workerTerminal.daemonTerminals?.list() ?? []).filter(
    ({ kind, projectId, worktreeId, chatId }) =>
      kind === 'claude-code' &&
      projectId === chat.projectId &&
      worktreeId === chat.worktreeId &&
      chatId === chat.chatId,
  ).length;
}

const RECORDS_UNREADABLE =
  "This project's records couldn't be read, so its terminal can't open. Nothing was saved or deleted.";
const MISSING_FOLDER =
  "This project's folder couldn't be found, so its terminal can't open.";
const BOT_FOLDER =
  "This Bot's terminal can't start because its folder isn't the Bot's own, is a link or couldn't be checked.";
const OTHER_FOLDER =
  "This project's folder doesn't match its saved settings, so its terminal can't open. Reload the project and try again.";

function cannotStart(message: string): ClaudeTerminalLaunchError {
  return new ClaudeTerminalLaunchError('cannot_start', message);
}

async function refuseUnreachable(): Promise<never> {
  throw cannotStart(
    backgroundServiceRefusalMessage(await currentSecurityPolicy()),
  );
}

async function assertDaemonReachable(): Promise<void> {
  const { daemonTerminalSession } = await import('./daemon-terminal-route');
  try {
    await daemonTerminalSession();
  } catch {
    await refuseUnreachable();
  }
}

export async function assertDaemonCanLaunchClaudeTerminal(
  scope: ClaudeTerminalChat,
): Promise<void> {
  await assertDaemonReachable();
  try {
    await assertLaunchFolder(scope);
  } catch (error) {
    if (error instanceof CoworkFolderMissingError)
      throw cannotStart(error.message);
    throw error;
  }
}

export async function assertDaemonCanStartClaudeTerminal(
  scope: ClaudeTerminalChat,
): Promise<void> {
  if (getElectronDaemonHealth().isLatched()) await assertDaemonReachable();
  await assertLaunchFolder(scope);
}

async function assertLaunchFolder(scope: ClaudeTerminalChat): Promise<void> {
  if (!isClaudeTerminalBotScope(scope))
    return assertDaemonNamesCoworkFolder(scope);
  const home = getBotHomeDirForProjectId(scope.projectId);
  if (!(await isPlainBotHome(home, true).catch(() => false)))
    throw cannotStart(BOT_FOLDER);
}

async function assertDaemonNamesCoworkFolder(
  scope: ClaudeTerminalChat,
): Promise<void> {
  const kind = claudeTerminalIndirectPolicyKind(scope);
  if (
    kind !== 'standalone' &&
    kind !== 'cowork_home' &&
    getWorkspaceType(scope.projectId) !== 'cowork'
  )
    return;
  const workspaceId =
    kind === 'standalone'
      ? resolveCoworkWorkspaceId(scope.worktreeId)
      : scope.projectId;
  const loaded = await loadCoworkWorkspaceRoot(workspaceId);
  if (loaded === 'not_cowork')
    throw cannotStart(
      "This chat's terminal can't open because its Cowork project wasn't found.",
    );
  if (loaded === 'unreadable') throw cannotStart(RECORDS_UNREADABLE);
  try {
    await assertCoworkWorkspaceRootPresent(workspaceId);
  } catch (error) {
    if (error instanceof CoworkFolderMissingError) throw error;
    throw cannotStart(RECORDS_UNREADABLE);
  }
  const { checkDaemonLaunchFolder } = await import('./daemon-terminal-route');
  const folder = await checkDaemonLaunchFolder(
    scope,
    getCoworkWorkspaceRootDir(workspaceId),
  ).catch(refuseUnreachable);
  if (folder === 'unreadable') throw cannotStart(RECORDS_UNREADABLE);
  if (folder === 'missing') throw cannotStart(MISSING_FOLDER);
  if (folder === 'other') throw cannotStart(OTHER_FOLDER);
}

export async function selectDaemonBotClaudeTerminalTarget(
  request: Pick<
    DaemonManagedTerminalRouteRequest,
    'projectId' | 'worktreeId' | 'cwd'
  >,
): Promise<DaemonTerminalTarget> {
  if (!(await matchesBotTerminalHome(request.projectId, request.cwd)))
    throw cannotStart(BOT_FOLDER);
  return {
    scope: { workspaceId: request.projectId, worktreeId: request.worktreeId },
    cwdRootId: CLAUDE_TERMINAL_BOT_HOME_ROOT_ID,
    rootPath: getBotHomeDirForProjectId(request.projectId),
  };
}

async function isPlainBotHome(
  home: string,
  mayBeMissing: boolean,
): Promise<boolean> {
  for (const directory of [dirname(home), home]) {
    const entry = await lstat(directory).catch((error: unknown) => {
      if (mayBeMissing && filesystemErrorCode(error) === 'ENOENT') return null;
      throw error;
    });
    if (entry && (entry.isSymbolicLink() || !entry.isDirectory())) return false;
  }
  return true;
}

export async function matchesBotTerminalHome(
  projectId: string,
  cwd: string,
): Promise<boolean> {
  const home = getBotHomeDirForProjectId(projectId);
  try {
    if (!(await isPlainBotHome(home, false))) return false;
    if ((await realpath(cwd)) !== (await realpath(home))) return false;
  } catch {
    return false;
  }
  return true;
}

async function selectDaemonCoworkHomeTarget(
  scope: { readonly projectId: string; readonly worktreeId: string },
  cwd: string,
): Promise<DaemonTerminalTarget | null> {
  const { selectDaemonManagedTerminalTarget } =
    await import('./daemon-terminal-route');
  return selectDaemonManagedTerminalTarget({
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    cwd,
    managedKind: 'claude-code',
    reachedDaemon: true,
    holdsSlot: true,
  });
}

export interface DaemonClaudeTerminalPlacement {
  readonly reservation?: {
    readonly target?: DaemonTerminalTarget;
    readonly release: () => void;
  };
}

export async function daemonTakesClaudeTerminalLaunch(
  scope: ClaudeTerminalChat,
  cwd: string,
  slot?: () => void,
): Promise<DaemonClaudeTerminalPlacement> {
  let target: DaemonTerminalTarget | undefined;
  if (isClaudeTerminalBotScope(scope))
    target = await selectDaemonBotClaudeTerminalTarget({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      cwd,
    });
  else if (claudeTerminalIndirectPolicyKind(scope) === 'cowork_home') {
    target = (await selectDaemonCoworkHomeTarget(scope, cwd)) ?? undefined;
    if (!target) throw cannotStart(OTHER_FOLDER);
  }
  const release = slot ?? reserveDaemonClaudeTerminalSlot(scope);
  return { reservation: { ...(target && { target }), release } };
}
