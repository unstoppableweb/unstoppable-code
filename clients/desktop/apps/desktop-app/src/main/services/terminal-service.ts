import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isScriptActionRelativePath } from '@canopy/protocol/script-actions';
import { TERMINAL_SHELL_UNAVAILABLE_PREFIX } from '@canopy/protocol/terminal';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktrees,
} from '../lib/workspace-persistence';
import {
  SINGLE_REPO_USAGE_REPO_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/desktop-shared/types';
import { resolveTerminalRelativeCwd } from '@canopy/desktop-shared/node/terminal-relative-cwd';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { waitForWorktreeGitSetup } from '../lib/worktree-git-setup';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import {
  ClaudeTerminalLaunchError,
  TERMINAL_USER_CLOSE_SIGNAL,
  type ManagedTerminalCommand,
  type TerminalKillRequest,
  type TerminalResizeRequest,
  type TerminalRestoreRequest,
  type TerminalSession,
  type TerminalShellProfile,
  type TerminalShellProfileId,
  type TerminalSpawnRequest,
  type TerminalWriteRequest,
  type TerminalWriteDisposition,
} from '@canopy/desktop-shared/types';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import { assertNotSplitLocked } from './split-lock-service';
import {
  isBlockedManagedEnvName,
  isRestorableExitSignal,
  type RemoteTerminalKillOutcome,
} from '@canopy/core-runtime/node/terminal';
import {
  desktopManagedTerminalEnvironmentFor,
  desktopShellTerminalEnvironmentFor,
  desktopTerminalEnvironmentFor,
  desktopTerminalShells,
  workerTerminal,
} from '../terminal/worker-terminal';
import {
  matchesBotTerminalHome,
  type DaemonClaudeTerminalPlacement,
} from '../terminal/daemon-claude-terminal-bot-target';
import { reserveDaemonTerminalSlot } from '../terminal/daemon-terminal-capacity';
import type { DaemonTerminalRouteContext } from '../terminal/daemon-terminal-route';
import { isDaemonTerminalUnavailable } from '../terminal/daemon-terminal-unavailable';
import { listDaemonTerminalProfiles } from '../terminal/daemon-terminal-profile-route';
import { detectGitExecutable } from '../lib/git-executable';
import {
  getDaemonDomainRoute,
  DAEMON_DOMAIN_IDS,
} from '../canopy-runtime/electron-daemon-runtime-client';
import type { TerminalDaemonRoute } from '../canopy-runtime/daemon-terminal-reads-cutover';
import { terminalPersistenceStore } from '../terminal/persistence';
import { withWorkspaceTargetRuntimeStartReservation } from '../lib/workspace-target-exclusion';
import { getBundledClaudeBinaryPath } from '../pipelines/config-paths';
import { recordDaemonRoute } from '../canopy-runtime/daemon-route-telemetry';
import { guardBotEntry, isCustomBotProject } from '../bots/bot-entry-guard';

export const MAX_TERMINAL_WRITE_BYTES = 64 * 1024;
const MAX_TERMINAL_WRITE_RECEIPTS = 4096;
interface TerminalWriteReceipt {
  refused: boolean;
  pending: number;
}
const terminalWriteReceipts = new Map<string, TerminalWriteReceipt>();
const settledTerminalWriteReceipts = new Set<string>();

function settleTerminalWriteReceipt(receiptKey: string): void {
  settledTerminalWriteReceipts.delete(receiptKey);
  settledTerminalWriteReceipts.add(receiptKey);
  for (const oldest of settledTerminalWriteReceipts) {
    if (settledTerminalWriteReceipts.size <= MAX_TERMINAL_WRITE_RECEIPTS) break;
    settledTerminalWriteReceipts.delete(oldest);
    terminalWriteReceipts.delete(oldest);
  }
}

const PROMPT_WRITE_STEPS = [
  'clear-0',
  'clear-1',
  'clear-2',
  'guarded-0',
  'guarded-1',
  'guarded-2',
  'forced-0',
  'paste',
  'undo-0',
  'undo-1',
  'undo-2',
] as const;

export function rememberTerminalInitialPrompt(
  terminalId: string,
  idempotencyKey: string,
): void {
  validateTerminalId(terminalId);
  try {
    validateId(idempotencyKey, 'initialPromptIdempotencyKey');
  } catch (error) {
    throw new TerminalServiceError(
      'invalid_payload',
      error instanceof Error ? error.message : String(error),
    );
  }
  for (const suffix of [...PROMPT_WRITE_STEPS, 'submit'])
    countTerminalWriteAsDone(terminalId, `${idempotencyKey}-${suffix}`);
}

export function countTerminalWriteAsDone(
  terminalId: string,
  idempotencyKey: string,
): void {
  const receiptKey = `${terminalId}:${idempotencyKey}`;
  terminalWriteReceipts.set(receiptKey, { refused: false, pending: 0 });
  settleTerminalWriteReceipt(receiptKey);
}

export class TerminalServiceError extends Error {
  public constructor(
    public readonly code: 'invalid_payload' | 'invalid_target' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'TerminalServiceError';
  }
}

function validateTerminalDimension(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TerminalServiceError(
      'invalid_payload',
      `Invalid ${label}: must be a positive integer`,
    );
  }
}

function validateTerminalId(terminalId: string): void {
  try {
    validateId(terminalId, 'terminalId');
  } catch (error) {
    throw new TerminalServiceError(
      'invalid_target',
      error instanceof Error ? error.message : String(error),
    );
  }
}

function validateInitialCommand(initialCommand: unknown): void {
  if (initialCommand === undefined) return;
  if (
    typeof initialCommand !== 'string' ||
    initialCommand.trim().length === 0 ||
    Buffer.byteLength(initialCommand, 'utf8') > MAX_TERMINAL_WRITE_BYTES
  ) {
    throw new TerminalServiceError(
      'invalid_payload',
      'Invalid initial terminal command',
    );
  }
}

interface TerminalOperationScope {
  projectId?: string;
  worktreeId?: string;
}

function validateTerminalOperationScope(scope: TerminalOperationScope): void {
  try {
    if (scope.projectId) validateId(scope.projectId, 'projectId');
    if (scope.worktreeId) validateId(scope.worktreeId, 'worktreeId');
  } catch (error) {
    throw new TerminalServiceError(
      'invalid_target',
      error instanceof Error ? error.message : String(error),
    );
  }
}

function assertTerminalAuthorized(
  terminalId: string,
  scope: TerminalOperationScope,
): void {
  const session = workerTerminal
    .list()
    .find((candidate) => candidate.id === terminalId);
  if (!session) {
    throw new TerminalServiceError(
      'not_found',
      `Terminal not found: ${terminalId}`,
    );
  }
  if (
    (scope.projectId && session.projectId !== scope.projectId) ||
    (scope.worktreeId && session.worktreeId !== scope.worktreeId)
  ) {
    throw new TerminalServiceError(
      'not_found',
      `Terminal not found: ${terminalId}`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateTerminalProfileId(
  value: unknown,
): asserts value is TerminalShellProfileId | undefined {
  if (value === undefined) {
    return;
  }
  if (
    value === 'default' ||
    value === 'zsh' ||
    value === 'bash' ||
    value === 'cmd' ||
    value === 'powershell' ||
    value === 'git-bash'
  ) {
    return;
  }
  throw new TerminalServiceError(
    'invalid_payload',
    'Invalid terminal profile id',
  );
}

function normalizeComparablePath(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function validateManagedCommand(
  command: ManagedTerminalCommand,
  options: { allowPathPrepend?: boolean } = {},
): void {
  if (command.kind !== 'claude-code' && command.kind !== 'claude-worker') {
    throw new TerminalServiceError(
      'invalid_payload',
      'Invalid managed terminal command kind',
    );
  }
  if (
    typeof command.executable !== 'string' ||
    !path.isAbsolute(command.executable)
  ) {
    throw new TerminalServiceError(
      'invalid_payload',
      'Invalid managed terminal executable: must be an absolute path',
    );
  }
  const bundledClaudePath = getBundledClaudeBinaryPath();
  if (
    normalizeComparablePath(command.executable) !==
    normalizeComparablePath(bundledClaudePath)
  ) {
    throw new TerminalServiceError(
      'invalid_payload',
      'Invalid managed terminal executable: must use the bundled Claude binary',
    );
  }
  if (
    !Array.isArray(command.args) ||
    !command.args.every((arg) => typeof arg === 'string')
  ) {
    throw new TerminalServiceError(
      'invalid_payload',
      'Invalid managed terminal args: must be an array of strings',
    );
  }
  if (command.env !== undefined) {
    if (!isRecord(command.env)) {
      throw new TerminalServiceError(
        'invalid_payload',
        'Invalid managed terminal env: must be a string record',
      );
    }
    for (const [name, value] of Object.entries(command.env)) {
      if (typeof name !== 'string' || typeof value !== 'string') {
        throw new TerminalServiceError(
          'invalid_payload',
          'Invalid managed terminal env: must be a string record',
        );
      }
      if (isBlockedManagedEnvName(name)) {
        throw new TerminalServiceError(
          'invalid_payload',
          `Invalid managed terminal env: blocked key ${name}`,
        );
      }
    }
  }
  if (command.pathPrepend !== undefined) {
    if (!options.allowPathPrepend) {
      throw new TerminalServiceError(
        'invalid_payload',
        'Invalid managed terminal pathPrepend: only internal launches may set path overrides',
      );
    }
    if (
      !Array.isArray(command.pathPrepend) ||
      !command.pathPrepend.every(
        (entry) => typeof entry === 'string' && path.isAbsolute(entry),
      )
    ) {
      throw new TerminalServiceError(
        'invalid_payload',
        'Invalid managed terminal pathPrepend: entries must be absolute paths',
      );
    }
  }
  if (typeof command.title !== 'string' || command.title.trim().length === 0) {
    throw new TerminalServiceError(
      'invalid_payload',
      'Invalid managed terminal title',
    );
  }
}

function validateSpawnRequest(request: TerminalSpawnRequest): void {
  try {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    validateOptionalRepoId(request.selectedRepoId, 'selectedRepoId');
  } catch (error) {
    throw new TerminalServiceError(
      'invalid_target',
      error instanceof Error ? error.message : String(error),
    );
  }
  assertNotSplitLocked(
    request.projectId,
    request.worktreeId,
    'opening a terminal',
  );
  validateTerminalDimension(request.cols, 'cols');
  validateTerminalDimension(request.rows, 'rows');
  validateTerminalProfileId(request.terminalProfileId);
  validateInitialCommand(request.initialCommand);
  if (
    request.managedCommand &&
    (request.terminalProfileId !== undefined ||
      request.initialCommand !== undefined)
  ) {
    throw new TerminalServiceError(
      'invalid_payload',
      'Managed terminal commands cannot set a shell profile or initial command',
    );
  }
}

export function spawnTerminal(
  request: TerminalSpawnRequest,
  { localWindow = false }: { localWindow?: boolean } = {},
): TerminalSession {
  validateSpawnRequest(request);
  let relativeCwd: string | undefined;
  if (request.relativeCwd !== undefined && request.relativeCwd !== '') {
    try {
      relativeCwd = resolveTerminalRelativeCwd(
        resolveWorktreeCwd(
          request.projectId,
          request.worktreeId,
          request.selectedRepoId,
        ),
        request.relativeCwd,
      );
    } catch {
      throw new TerminalServiceError(
        'invalid_target',
        'Invalid relative terminal directory.',
      );
    }
  }
  if (request.managedCommand) {
    validateManagedCommand(request.managedCommand);
  }
  return workerTerminal.create({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    cols: request.cols,
    rows: request.rows,
    repoId: request.selectedRepoId,
    managedCommand: request.managedCommand,
    cwd: relativeCwd,
    ...(localWindow &&
      !request.managedCommand && {
        environment: desktopShellTerminalEnvironmentFor(
          request.projectId,
          request.worktreeId,
        ),
      }),
    ...(request.managedCommand
      ? {}
      : {
          profileId: request.terminalProfileId,
          initialCommand: request.initialCommand,
        }),
  });
}

async function authorizeRelativeTerminalTarget(
  request: TerminalSpawnRequest,
): Promise<void> {
  if (request.relativeCwd === undefined || request.relativeCwd === '') return;
  if (!isScriptActionRelativePath(request.relativeCwd))
    throw new TerminalServiceError(
      'invalid_target',
      'Invalid relative terminal directory.',
    );
  try {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    validateOptionalRepoId(request.selectedRepoId, 'selectedRepoId');
    const { config, authority } = await readWorkspaceConfigDetailed(
      request.projectId,
    );
    if (authority !== 'ok' || config.type === 'cowork') throw new Error();
    const worktrees = await readWorkspaceWorktrees(request.projectId);
    if (!worktrees.some((worktree) => worktree.uuid === request.worktreeId))
      throw new Error();
    if (
      request.selectedRepoId &&
      request.selectedRepoId !== WORKSPACE_ROOT_REPO_ID
    ) {
      const valid =
        config.type === 'single-repo'
          ? request.selectedRepoId === SINGLE_REPO_USAGE_REPO_ID
          : config.repos.some((repo) => repo.id === request.selectedRepoId);
      if (!valid) throw new Error();
    }
  } catch {
    throw new TerminalServiceError(
      'invalid_target',
      'Terminal target does not belong to this workspace.',
    );
  }
}

export async function spawnTerminalForRenderer(
  request: TerminalSpawnRequest,
  route?: DaemonTerminalRouteContext,
  canStart?: () => boolean,
): Promise<TerminalSession> {
  validateSpawnRequest(request);
  const setup = await waitForWorktreeGitSetup(
    request.projectId,
    request.worktreeId,
  );
  if (setup === 'failed' || setup === 'cancelled') {
    throw new TerminalServiceError(
      'invalid_target',
      `${TERMINAL_SHELL_UNAVAILABLE_PREFIX}Couldn't open terminal: worktree setup ${setup}.`,
    );
  }
  await authorizeRelativeTerminalTarget(request);
  const cwd = resolveWorktreeCwd(
    request.projectId,
    request.worktreeId,
    request.selectedRepoId,
  );
  await guardBotEntry(request.projectId, [
    path.resolve(cwd, request.relativeCwd ?? ''),
  ]);
  const directory = await stat(cwd).catch((error: unknown) => {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      throw new TerminalServiceError(
        'invalid_target',
        `${TERMINAL_SHELL_UNAVAILABLE_PREFIX}Couldn't open terminal: working directory does not exist: ${cwd}`,
      );
    }
    throw error;
  });
  if (!directory.isDirectory()) {
    throw new TerminalServiceError(
      'invalid_target',
      `${TERMINAL_SHELL_UNAVAILABLE_PREFIX}Couldn't open terminal: working directory is not a directory: ${cwd}`,
    );
  }
  if (
    request.managedCommand === undefined &&
    (request.terminalProfileId === undefined ||
      request.terminalProfileId === 'default')
  ) {
    await workerTerminal.prewarmShell();
  }
  if (
    request.managedCommand === undefined &&
    request.terminalProfileId === 'git-bash' &&
    isWindowsHost()
  ) {
    await detectGitExecutable().catch(() => undefined);
  }
  if (canStart?.() === false) {
    throw new TerminalServiceError(
      'invalid_target',
      'The terminal request is no longer active.',
    );
  }
  if (route?.localWindow) {
    const placed = await spawnDaemonTerminal(request, route);
    if (placed) return placed;
  } else {
    recordDaemonRoute('terminals', 'caller');
  }
  return spawnTerminal(request, { localWindow: route?.localWindow === true });
}

async function withDaemonTerminalStart(
  projectId: string,
  worktreeId: string,
  start: (onMirrored: () => void) => Promise<TerminalSession | null>,
  reservedRelease?: () => void,
): Promise<TerminalSession | null> {
  const release = reservedRelease ?? reserveDaemonTerminalSlot('other');
  if (release === null) return null;
  try {
    return await withWorkspaceTargetRuntimeStartReservation(
      projectId,
      worktreeId,
      () => start(release),
    );
  } finally {
    release();
  }
}

async function spawnDaemonTerminal(
  request: TerminalSpawnRequest,
  route: DaemonTerminalRouteContext,
): Promise<TerminalSession | null> {
  validateSpawnRequest(request);
  const routing =
    getDaemonDomainRoute<TerminalDaemonRoute>(DAEMON_DOMAIN_IDS.terminal) ??
    (await import('../terminal/daemon-terminal-route'));
  const target = await routing.selectDaemonTerminalTarget(request, route);
  if (!target) return null;
  const shell = desktopTerminalShells.profile(request.terminalProfileId);
  try {
    const session = await withDaemonTerminalStart(
      request.projectId,
      request.worktreeId,
      (onMirrored) =>
        routing.getDaemonTerminals().create({
          onMirrored,
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          scope: target.scope,
          cwdRootId: target.cwdRootId,
          cwdRelativePath: '',
          cwd: target.rootPath,
          shell,
          environment: desktopShellTerminalEnvironmentFor(
            request.projectId,
            request.worktreeId,
          ),
          cols: request.cols,
          rows: request.rows,
          ...(request.terminalProfileId !== undefined && {
            profileId: request.terminalProfileId,
          }),
          ...(request.initialCommand !== undefined && {
            initialCommand: request.initialCommand,
          }),
        }),
    );
    if (!session) return null;
    routing.noteDaemonTerminalServed();
    return session;
  } catch (error) {
    if (routing.noteDaemonTerminalFallback(error, route)) return null;
    throw error;
  }
}

const DAEMON_RESTORE_SCROLLBACK_MAX_CHARS = 1024 * 1024;

async function restoreDaemonTerminal(
  request: TerminalRestoreRequest,
  route: DaemonTerminalRouteContext,
): Promise<TerminalSession | null> {
  const persisted = terminalPersistenceStore.getTerminalMetadata(
    request.terminalId,
  );
  if (
    !persisted ||
    (persisted.session.kind ?? 'shell') !== 'shell' ||
    !isRestorableExitSignal(persisted.signal)
  ) {
    recordDaemonRoute('terminals', 'not_restorable');
    return null;
  }
  const { session } = persisted;
  const routing =
    getDaemonDomainRoute<TerminalDaemonRoute>(DAEMON_DOMAIN_IDS.terminal) ??
    (await import('../terminal/daemon-terminal-route'));
  if (!routing.fitsDaemonTerminalId(request.terminalId)) {
    recordDaemonRoute('terminals', 'legacy_id');
    return null;
  }
  const target = await routing.selectDaemonTerminalTarget(
    { projectId: session.projectId, worktreeId: session.worktreeId },
    route,
  );
  if (!target) return null;
  const bound = await routing.negotiateDaemonRestore();
  const recorded = bound.records;
  if (
    recorded &&
    !(await terminalPersistenceStore.prepareDaemonRestore(request.terminalId))
  )
    return null;
  const release = recorded
    ? (): void => undefined
    : await terminalPersistenceStore.prefetchPersistedEntry(request.terminalId);
  const scrollback = recorded
    ? ''
    : (terminalPersistenceStore
        .getPersistedTerminalEntry(request.terminalId)
        ?.scrollbackLines.join('\n') ?? '');
  release();
  const current = terminalPersistenceStore.getTerminalMetadata(
    request.terminalId,
  );
  if (!current || current.revision !== persisted.revision) return null;
  const directory = routing.daemonRestoreDirectory(
    target.rootPath,
    session.cwd,
  );
  try {
    const restored = await withDaemonTerminalStart(
      session.projectId,
      session.worktreeId,
      (onMirrored): Promise<TerminalSession | null> => {
        const current = terminalPersistenceStore.getTerminalMetadata(
          request.terminalId,
        );
        if (!current || current.revision !== persisted.revision)
          return Promise.resolve(null);
        return routing.recreateDaemonTerminal(bound, {
          onMirrored,
          terminalId: request.terminalId,
          projectId: session.projectId,
          worktreeId: session.worktreeId,
          scope: target.scope,
          cwdRootId: target.cwdRootId,
          cwdRelativePath: directory.cwdRelativePath,
          cwd: directory.cwd,
          shell: desktopTerminalShells.persisted(session),
          environment:
            session.initialCommand === undefined
              ? desktopShellTerminalEnvironmentFor(
                  session.projectId,
                  session.worktreeId,
                )
              : desktopTerminalEnvironmentFor(
                  session.projectId,
                  session.worktreeId,
                ),
          cols: request.cols,
          rows: request.rows,
          createdAt: Date.now(),
          scrollback:
            scrollback.length > DAEMON_RESTORE_SCROLLBACK_MAX_CHARS
              ? scrollback.slice(-DAEMON_RESTORE_SCROLLBACK_MAX_CHARS)
              : scrollback,
          ...(session.initialCommand !== undefined && {
            initialCommand: session.initialCommand,
          }),
        });
      },
    );
    if (!restored) return null;
    routing.noteDaemonTerminalServed();
    return restored;
  } catch (error) {
    if (routing.noteDaemonTerminalFallback(error, route)) return null;
    throw error;
  }
}

const restoringTerminals = new Map<string, Promise<TerminalSession>>();

export async function restoreTerminalForRenderer(
  request: TerminalRestoreRequest,
  session: TerminalSession | undefined,
  route?: DaemonTerminalRouteContext,
): Promise<TerminalSession> {
  if (session && isCustomBotProject(session.projectId)) {
    await guardBotEntry(session.projectId, [session.cwd]);
  }
  const pending = restoringTerminals.get(request.terminalId);
  if (pending) {
    if (route?.localWindow) return pending;
    try {
      return await pending;
    } catch (error) {
      if (!isDaemonTerminalUnavailable(error)) throw error;
      const current =
        workerTerminal.get(request.terminalId) ??
        terminalPersistenceStore.getTerminalMetadata(request.terminalId)
          ?.session ??
        session;
      if (current)
        assertNotSplitLocked(
          current.projectId,
          current.worktreeId,
          'restoring a terminal',
        );
      return restoreTerminalForRenderer(request, current, route);
    }
  }
  const daemon = workerTerminal.daemonTerminals;
  if (daemon?.has(request.terminalId))
    return daemon.reattach(request.terminalId, request.cols, request.rows);
  if (workerTerminal.get(request.terminalId))
    return restoreInProcess(request, session, route);

  const restoring = restorePersistedTerminal(request, session, route).finally(
    () => {
      restoringTerminals.delete(request.terminalId);
    },
  );
  restoringTerminals.set(request.terminalId, restoring);
  return restoring;
}

async function restorePersistedTerminal(
  request: TerminalRestoreRequest,
  session: TerminalSession | undefined,
  route?: DaemonTerminalRouteContext,
): Promise<TerminalSession> {
  if (route?.localWindow) {
    const restored = await restoreDaemonTerminal(request, route);
    if (restored) return restored;
  } else recordDaemonRoute('terminals', 'caller');
  return restoreInProcess(request, session, route);
}

async function restoreInProcess(
  request: TerminalRestoreRequest,
  session: TerminalSession | undefined,
  route?: DaemonTerminalRouteContext,
): Promise<TerminalSession> {
  return withPrefetchedHistory(request.terminalId, () => {
    const currentDaemon = workerTerminal.daemonTerminals;
    if (currentDaemon?.has(request.terminalId))
      return currentDaemon.reattach(
        request.terminalId,
        request.cols,
        request.rows,
      );
    return workerTerminal.restore({
      terminalId: request.terminalId,
      cols: request.cols,
      rows: request.rows,
      ...(route?.localWindow === true &&
        session !== undefined &&
        (session.kind === undefined || session.kind === 'shell') &&
        session.initialCommand === undefined && {
          environment: desktopShellTerminalEnvironmentFor(
            session.projectId,
            session.worktreeId,
          ),
        }),
    });
  });
}

async function withPrefetchedHistory<T>(
  terminalId: string,
  restore: () => T,
): Promise<T> {
  if (workerTerminal.get(terminalId)) return restore();
  const release =
    await terminalPersistenceStore.prefetchPersistedEntry(terminalId);
  try {
    const session =
      terminalPersistenceStore.getPersistedTerminalEntry(terminalId)?.session ??
      terminalPersistenceStore.getTerminalMetadata(terminalId)?.session;
    if (session)
      assertNotSplitLocked(
        session.projectId,
        session.worktreeId,
        'restoring a terminal',
      );
    return restore();
  } finally {
    release();
  }
}

function isWindowsHost(): boolean {
  try {
    return hostPlatformOperatingSystem() === 'win32';
  } catch {
    return false;
  }
}

export async function listTerminalProfiles(): Promise<TerminalShellProfile[]> {
  return listDaemonTerminalProfiles();
}

function validateManagedSpawnRequest(
  request: TerminalSpawnRequest & { cwd?: string },
): void {
  if (!request.managedCommand) {
    throw new TerminalServiceError(
      'invalid_payload',
      'Managed terminal command is required',
    );
  }
  try {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    validateOptionalRepoId(request.selectedRepoId, 'selectedRepoId');
  } catch (error) {
    throw new TerminalServiceError(
      'invalid_target',
      error instanceof Error ? error.message : String(error),
    );
  }
  assertNotSplitLocked(
    request.projectId,
    request.worktreeId,
    'opening a terminal',
  );
  validateTerminalDimension(request.cols, 'cols');
  validateTerminalDimension(request.rows, 'rows');
  validateManagedCommand(request.managedCommand, { allowPathPrepend: true });
}

function managedCommandOf(
  request: TerminalSpawnRequest & { cwd?: string },
): ManagedTerminalCommand {
  const command = request.managedCommand;
  if (!command)
    throw new TerminalServiceError(
      'invalid_payload',
      'Managed terminal command is required',
    );
  return command;
}

function daemonCannotPlace(): ClaudeTerminalLaunchError {
  return new ClaudeTerminalLaunchError(
    'cannot_start',
    "This terminal can't start because the background service can't place it.",
  );
}

export async function spawnDaemonOwnedClaudeTerminal(
  request: TerminalSpawnRequest & { cwd: string },
  placement: DaemonClaudeTerminalPlacement,
): Promise<TerminalSession> {
  validateManagedSpawnRequest(request);
  const command = managedCommandOf(request);
  const routing =
    getDaemonDomainRoute<TerminalDaemonRoute>(DAEMON_DOMAIN_IDS.terminal) ??
    (await import('../terminal/daemon-terminal-route'));
  const key = routing.managedStartKey({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    ...(command.chatId !== undefined && { chatId: command.chatId }),
  });
  await routing.prepareManagedStart(key);
  const placed = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    selectedRepoId: request.selectedRepoId,
    relativeCwd: request.relativeCwd,
    cwd: request.cwd,
    managedKind: command.kind,
    reachedDaemon: true,
  };
  const isBot = isBotProjectId(request.projectId);
  const { reservation } = placement;
  const target = isBot
    ? reservation?.target
    : await routing.selectDaemonManagedTerminalTarget({
        ...placed,
        ...(reservation && { holdsSlot: true }),
      });
  if (
    !target ||
    (isBot &&
      (target.scope.workspaceId !== request.projectId ||
        target.scope.worktreeId !== request.worktreeId ||
        !(await matchesBotTerminalHome(request.projectId, request.cwd))))
  )
    throw daemonCannotPlace();
  if (isCustomBotProject(request.projectId))
    await guardBotEntry(request.projectId, [request.cwd, target.rootPath]);
  await routing.sweepOrphanedDaemonManagedTerminals();
  const managed = await withDaemonTerminalStart(
    request.projectId,
    request.worktreeId,
    (onMirrored) =>
      routing.trackManagedDaemonStart(key, () =>
        routing.getDaemonTerminals().create({
          onMirrored,
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          scope: target.scope,
          cwdRootId: target.cwdRootId,
          cwdRelativePath: '',
          cwd: target.rootPath,
          shell: {
            shell: command.executable,
            args: command.args,
            shellBasename: path.basename(command.executable),
          },
          environment: desktopManagedTerminalEnvironmentFor(
            request.projectId,
            request.worktreeId,
            command,
          ),
          cols: request.cols,
          rows: request.rows,
          managed: {
            kind: command.kind,
            title: command.title,
            ...(command.focusOnSpawn !== undefined && {
              focusOnSpawn: command.focusOnSpawn,
            }),
            ...(command.chatId !== undefined && { chatId: command.chatId }),
            ...(command.sessionKey !== undefined && {
              sessionKey: command.sessionKey,
            }),
          },
        }),
      ),
    reservation?.release,
  );
  if (!managed) throw daemonCannotPlace();
  routing.noteDaemonTerminalServed();
  return managed;
}

export function hasTerminalWriteReceipt(
  terminalId: string,
  idempotencyKey: string,
): boolean {
  return terminalWriteReceipts.has(`${terminalId}:${idempotencyKey}`);
}

export function forgetTerminalPromptWrites(
  terminalId: string,
  inputId: string,
): void {
  for (const step of PROMPT_WRITE_STEPS) {
    const receiptKey = `${terminalId}:${inputId}-${step}`;
    terminalWriteReceipts.delete(receiptKey);
    settledTerminalWriteReceipts.delete(receiptKey);
  }
}

export function writeTerminal(
  request: TerminalWriteRequest & TerminalOperationScope,
  canCommit?: () => boolean,
  onSettled?: (taken: boolean) => void,
): TerminalWriteDisposition {
  validateTerminalId(request.terminalId);
  validateTerminalOperationScope(request);
  if (request.idempotencyKey) {
    try {
      validateId(request.idempotencyKey, 'idempotencyKey');
    } catch (error) {
      throw new TerminalServiceError(
        'invalid_payload',
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  if (Buffer.byteLength(request.data, 'utf8') > MAX_TERMINAL_WRITE_BYTES) {
    throw new TerminalServiceError(
      'invalid_payload',
      'Terminal write exceeds maximum data size',
    );
  }
  assertTerminalAuthorized(request.terminalId, request);
  const receiptKey = request.idempotencyKey
    ? `${request.terminalId}:${request.idempotencyKey}`
    : undefined;
  const receipt = receiptKey
    ? terminalWriteReceipts.get(receiptKey)
    : undefined;
  if (
    receipt &&
    !(canCommit && workerTerminal.daemonTerminals?.has(request.terminalId))
  )
    return 'already_written';
  const state = receipt ?? { refused: false, pending: 0 };
  let passed = false;
  const guard =
    canCommit &&
    ((): boolean => {
      if (!passed && receipt && !state.refused) return false;
      if (!canCommit()) {
        state.refused = true;
        return false;
      }
      passed = true;
      state.refused = false;
      return true;
    });
  state.pending += 1;
  if (receiptKey) {
    settledTerminalWriteReceipts.delete(receiptKey);
    if (!receipt) terminalWriteReceipts.set(receiptKey, state);
  }
  const settled = (): void => {
    state.pending -= 1;
    if (
      receiptKey &&
      state.pending === 0 &&
      terminalWriteReceipts.get(receiptKey) === state
    )
      settleTerminalWriteReceipt(receiptKey);
  };
  try {
    workerTerminal.write(
      request.terminalId,
      request.data,
      guard,
      guard &&
        ((): void => {
          if (!passed) return;
          passed = false;
          state.refused = true;
        }),
      (taken) => {
        settled();
        onSettled?.(taken);
      },
    );
  } catch (error) {
    if (receiptKey && !receipt) terminalWriteReceipts.delete(receiptKey);
    settled();
    throw error;
  }
  return receipt && !state.refused ? 'already_written' : 'written';
}

export function resizeTerminal(
  request: TerminalResizeRequest & TerminalOperationScope,
  canCommit?: () => boolean,
): void {
  validateTerminalId(request.terminalId);
  validateTerminalOperationScope(request);
  validateTerminalDimension(request.cols, 'cols');
  validateTerminalDimension(request.rows, 'rows');
  assertTerminalAuthorized(request.terminalId, request);
  workerTerminal.resize(
    request.terminalId,
    request.cols,
    request.rows,
    canCommit,
  );
}

export function closeTerminal(
  request: TerminalKillRequest & TerminalOperationScope,
  canCommit?: () => boolean,
): void {
  validateTerminalId(request.terminalId);
  validateTerminalOperationScope(request);
  assertTerminalAuthorized(request.terminalId, request);
  workerTerminal.kill(request.terminalId, {
    signal: TERMINAL_USER_CLOSE_SIGNAL,
    canCommit,
  });
}

export function closeTerminalSettled(
  request: TerminalKillRequest & TerminalOperationScope,
  canCommit: () => boolean,
): Promise<RemoteTerminalKillOutcome> {
  validateTerminalId(request.terminalId);
  validateTerminalOperationScope(request);
  assertTerminalAuthorized(request.terminalId, request);
  return new Promise((resolve) => {
    workerTerminal.kill(request.terminalId, {
      signal: TERMINAL_USER_CLOSE_SIGNAL,
      canCommit,
      onSettled: resolve,
    });
  });
}
