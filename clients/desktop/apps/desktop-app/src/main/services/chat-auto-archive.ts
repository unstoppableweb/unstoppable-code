import { randomUUID } from 'node:crypto';
import type {
  ChatCommandRequest,
  ChatCommandResult,
  ChatRuntimeStatus,
  ChatStateSnapshot,
} from '@canopy/desktop-shared/types';
import { PRIMARY_CHAT_PROTECTED_CODE } from '@canopy/protocol/chat-targets';
import { isOrphanedSecretRequest } from '../mcp/pending-requests';
import { hasPendingInputWork } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatTurnStateScope } from './chat-turn-state-handoff';

export interface ArchiveIdleOptions {
  readonly allowUnread?: boolean;
}

export const AUTO_ARCHIVE_MAX_ATTEMPTS = 3;

export const AUTO_ARCHIVE_MAX_CONFLICTS = 8;

export type MarkedTurnEnd = 'completed' | 'not completed';

export interface ChatAutoArchiveRead {
  readonly snapshot: ChatStateSnapshot;
  readonly busyChatIds: ReadonlySet<string>;
  readonly markedTurnEnds: ReadonlyMap<string, MarkedTurnEnd>;
  readonly withdrawnChatIds: ReadonlySet<string>;
  readonly hiddenEndChatIds: ReadonlySet<string>;
}

export interface ChatAutoArchiveHost {
  read(scope: {
    projectId: string;
    worktreeId: string;
  }): Promise<ChatAutoArchiveRead>;
  closeBlocked(target: ChatTurnStateScope): boolean;
  locked(target: ChatTurnStateScope): boolean;
  awaitsWatcher(target: ChatTurnStateScope): Promise<boolean>;
  onScreen(target: ChatTurnStateScope): boolean | undefined;
  dispatch(
    request: ChatCommandRequest,
    beforeSend?: () => void,
  ): Promise<ChatCommandResult>;
  refusedForWork(result: ChatCommandResult): boolean;
  mayPass(error: unknown): boolean;
  warn(message: string, details: Record<string, unknown>): void;
}

export type AutoArchiveStanding = 'ready' | 'held' | 'at rest';

type ArchiveStanding = 'held' | 'refused' | 'at rest';

interface MarkedTurn {
  readonly target: ChatTurnStateScope;
  readonly turnId: string;
  failures: number;
  unexplainedAt?: number;
  offScreenAt?: number;
  logged: boolean;
}

function keyOf(target: ChatTurnStateScope): string {
  return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

const RUNTIME_STATUS_IDLE = {
  idle: true,
  completed: true,
  failed: true,
  cancelled: true,
  interrupted: true,
  queued: false,
  starting: false,
  streaming: false,
  awaiting_input: false,
  completing: false,
} as const satisfies Record<ChatRuntimeStatus, boolean>;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

class ChatCameOnScreenError extends Error {
  public constructor() {
    super('The chat came on screen before its archive was sent');
  }
}

function applied(result: ChatCommandResult): boolean {
  return result.outcome === 'applied' || result.outcome === 'already_applied';
}

export class ChatAutoArchiver {
  private readonly turns = new Map<string, MarkedTurn>();
  private readonly chains = new Map<string, Promise<void>>();

  public constructor(
    private readonly host: ChatAutoArchiveHost,
    private readonly unexplainedAfterMs = 0,
  ) {}

  private serialized<T>(
    target: ChatTurnStateScope,
    run: () => Promise<T>,
  ): Promise<T> {
    const key = keyOf(target);
    const result = (this.chains.get(key) ?? Promise.resolve()).then(run);
    const settled = Promise.allSettled([result]).then(() => {
      if (this.chains.get(key) === settled) this.chains.delete(key);
    });
    this.chains.set(key, settled);
    return result;
  }

  private turnOf(target: ChatTurnStateScope, turnId: string): MarkedTurn {
    const key = keyOf(target);
    const known = this.turns.get(key);
    if (known?.turnId === turnId) return known;
    const turn: MarkedTurn = { target, turnId, failures: 0, logged: false };
    this.turns.set(key, turn);
    return turn;
  }

  private staysOpen(
    target: ChatTurnStateScope,
    turn: MarkedTurn,
    message: string,
    details: Record<string, unknown>,
  ): void {
    if (turn.logged) return;
    turn.logged = true;
    this.host.warn(message, { ...target, turnId: turn.turnId, ...details });
  }

  private waitsForInput(
    target: ChatTurnStateScope,
    snapshot: ChatStateSnapshot,
    tab: ChatStateSnapshot['tabsFile']['tabs'][number],
  ): boolean {
    const runtime = snapshot.runtimeByChatId[target.chatId];
    const queue = snapshot.queue.find(
      (entry) => entry.chatId === target.chatId,
    );
    return (
      (runtime?.queuedMessageIds?.length ?? 0) > 0 ||
      (queue?.queue.length ?? 0) > 0 ||
      hasPendingInputWork(tab.inputDelivery) ||
      (snapshot.tabsFile.pendingQuestions ?? []).some(
        (question) =>
          question.chatId === target.chatId &&
          question.answeredAt === undefined &&
          question.dismissedAt === undefined &&
          !isOrphanedSecretRequest(question),
      ) ||
      Boolean(tab.pendingPlanExit)
    );
  }

  private reviewLeftOpen(
    target: ChatTurnStateScope,
    turn: MarkedTurn,
    tab: ChatStateSnapshot['tabsFile']['tabs'][number],
  ): AutoArchiveStanding {
    const drafted = tab.scheduledSendDraft !== undefined;
    if (drafted || this.host.onScreen(target) !== false) {
      turn.offScreenAt = undefined;
      return drafted ? 'at rest' : 'held';
    }
    turn.offScreenAt ??= performance.now();
    return performance.now() - turn.offScreenAt < this.unexplainedAfterMs
      ? 'held'
      : 'ready';
  }

  private assertStillOffScreen(
    turn: MarkedTurn,
    offScreenAt: number | undefined,
  ): void {
    if (
      offScreenAt === undefined ||
      (turn.offScreenAt === offScreenAt &&
        this.host.onScreen(turn.target) === false)
    )
      return;
    turn.offScreenAt = undefined;
    throw new ChatCameOnScreenError();
  }

  public shownChatsChanged(): void {
    for (const turn of Array.from(this.turns.values()))
      if (
        turn.offScreenAt !== undefined &&
        this.host.onScreen(turn.target) !== false
      )
        turn.offScreenAt = undefined;
  }

  public review(
    { projectId, worktreeId, chatId }: ChatTurnStateScope,
    {
      snapshot,
      busyChatIds,
      markedTurnEnds,
      withdrawnChatIds,
      hiddenEndChatIds,
    }: ChatAutoArchiveRead,
  ): AutoArchiveStanding {
    const target = { projectId, worktreeId, chatId };
    const tab = snapshot.tabsFile.tabs.find(({ id }) => id === chatId);
    const turnId = tab?.autoArchiveTurnId;
    if (
      !tab ||
      tab.kind === 'file' ||
      tab.autoArchive !== true ||
      turnId === undefined
    )
      return 'at rest';
    const turn = this.turnOf(target, turnId);
    if (
      turn.failures >= AUTO_ARCHIVE_MAX_ATTEMPTS ||
      this.waitsForInput(target, snapshot, tab)
    )
      return 'at rest';
    if (busyChatIds.has(chatId)) return 'held';
    const runtime = snapshot.runtimeByChatId[chatId];
    const lastEnded = runtime?.turn?.lastEnded;
    const terminalSaved =
      tab.reducedRootTerminalTurnIds?.includes(turnId) === true;
    if (
      (runtime !== undefined && !RUNTIME_STATUS_IDLE[runtime.status]) ||
      (runtime?.turn !== undefined && runtime.turn.phase !== 'idle') ||
      runtime?.turn?.current !== undefined ||
      (lastEnded === undefined &&
        runtime?.status !== 'completed' &&
        !terminalSaved)
    )
      return 'at rest';
    const savedEnd = markedTurnEnds.get(chatId);
    const completed =
      runtime?.status === 'completed' ||
      (runtime?.status === 'idle' && savedEnd === 'completed');
    if (
      lastEnded?.id === turnId &&
      completed &&
      savedEnd !== 'not completed' &&
      (terminalSaved || savedEnd === 'completed')
    ) {
      turn.unexplainedAt = undefined;
      if (
        !terminalSaved ||
        runtime.status !== 'completed' ||
        withdrawnChatIds.has(chatId) ||
        hiddenEndChatIds.has(chatId)
      )
        return this.reviewLeftOpen(target, turn, tab);
      turn.offScreenAt = undefined;
      return 'ready';
    }
    turn.unexplainedAt ??= performance.now();
    if (performance.now() - turn.unexplainedAt < this.unexplainedAfterMs)
      return 'held';
    this.staysOpen(
      target,
      turn,
      'A finished chat stays open; its marker is set',
      {
        lastEndedTurnId: lastEnded?.id,
        outcome: lastEnded?.outcome,
        status: runtime?.status,
        terminalSaved,
        savedEnd,
      },
    );
    return 'at rest';
  }

  public async heldInApp(target: ChatTurnStateScope): Promise<boolean> {
    return (
      (await this.host.awaitsWatcher(target)) ||
      this.host.locked(target) ||
      this.host.closeBlocked(target)
    );
  }

  public async archiveIdle(
    target: ChatTurnStateScope,
    options: ArchiveIdleOptions = {},
  ): Promise<boolean> {
    const scope = { ...target };
    try {
      return await this.serialized(scope, () =>
        this.archiveIdleNow(scope, options),
      );
    } catch (error) {
      this.host.warn('An idle chat could not be archived', {
        ...scope,
        error: messageOf(error),
      });
      return false;
    }
  }

  private async archiveIdleNow(
    target: ChatTurnStateScope,
    options: ArchiveIdleOptions,
  ): Promise<boolean> {
    for (
      let conflicts = 0;
      conflicts < AUTO_ARCHIVE_MAX_CONFLICTS;
      conflicts += 1
    ) {
      const { snapshot, busyChatIds, withdrawnChatIds } =
        await this.host.read(target);
      const tab = snapshot.tabsFile.tabs.find(
        (candidate) => candidate.id === target.chatId,
      );
      if (!tab || tab.kind === 'file') return false;
      const unread = tab.unread === true;
      if (unread && options.allowUnread !== true) return false;
      if (
        snapshot.tabsFile.activeTabId === target.chatId ||
        snapshot.tabsFile.lastActiveEditableChatId === target.chatId ||
        tab.scheduledSendDraft !== undefined
      )
        return false;
      if (
        this.waitsForInput(target, snapshot, tab) ||
        busyChatIds.has(target.chatId) ||
        withdrawnChatIds.has(target.chatId)
      )
        return false;
      const runtime = snapshot.runtimeByChatId[target.chatId];
      if (
        runtime !== undefined &&
        (!RUNTIME_STATUS_IDLE[runtime.status] ||
          runtime.activeTurn !== undefined ||
          runtime.turn?.current !== undefined)
      )
        return false;
      if (await this.heldInApp(target)) return false;
      const result = await this.host.dispatch({
        schemaVersion: 1,
        commandId: `archive-idle:${target.chatId}:${String(snapshot.revision)}`,
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        expectedRevision: snapshot.revision,
        command: {
          type: 'chat.archive_tab',
          tabId: target.chatId,
          unread,
          keepSession: true,
        },
      });
      if (result.outcome !== 'conflict') return applied(result);
    }
    return false;
  }

  public archiveMarked(target: ChatTurnStateScope): Promise<ArchiveStanding> {
    return this.serialized(target, () => this.archiveMarkedNow(target));
  }

  private async archiveMarkedNow(
    target: ChatTurnStateScope,
  ): Promise<ArchiveStanding> {
    for (let conflicts = 1; ; conflicts += 1) {
      const read = await this.host.read(target);
      const heldInApp = await this.heldInApp(target);
      const standing = this.review(target, read);
      if (standing !== 'ready') return standing;
      if (heldInApp) return 'held';
      const turnId = read.snapshot.tabsFile.tabs.find(
        ({ id }) => id === target.chatId,
      )?.autoArchiveTurnId;
      if (turnId === undefined) return 'at rest';
      const turn = this.turnOf(target, turnId);
      const { offScreenAt } = turn;
      let result: ChatCommandResult;
      try {
        result = await this.host.dispatch(
          {
            schemaVersion: 1,
            commandId: `auto-archive:${target.chatId}:${randomUUID()}`,
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            expectedRevision: read.snapshot.revision,
            command: {
              type: 'chat.archive_tab',
              tabId: target.chatId,
              unread: true,
              keepSession: true,
            },
          },
          () => this.assertStillOffScreen(turn, offScreenAt),
        );
      } catch (error) {
        if (error instanceof ChatCameOnScreenError) return 'held';
        if (!this.host.mayPass(error))
          this.countFailure(target, turn, { error: messageOf(error) });
        throw error;
      }
      if (applied(result)) {
        this.turns.delete(keyOf(target));
        return 'at rest';
      }
      if (result.refusal?.code === PRIMARY_CHAT_PROTECTED_CODE) {
        turn.failures = AUTO_ARCHIVE_MAX_ATTEMPTS;
        return 'at rest';
      }
      if (this.host.refusedForWork(result)) return 'refused';
      if (result.outcome !== 'conflict') {
        const { outcome, reason } = result;
        return this.countFailure(target, turn, { outcome, reason });
      }
      if (conflicts < AUTO_ARCHIVE_MAX_CONFLICTS) continue;
      this.staysOpen(
        target,
        turn,
        'Auto-archive kept losing to concurrent commits; it tries again later',
        { conflicts },
      );
      return 'refused';
    }
  }

  private countFailure(
    target: ChatTurnStateScope,
    turn: MarkedTurn,
    details: Record<string, unknown>,
  ): ArchiveStanding {
    turn.failures += 1;
    if (turn.failures < AUTO_ARCHIVE_MAX_ATTEMPTS) return 'refused';
    this.staysOpen(
      target,
      turn,
      'Auto-archive gave up on a chat; its marker stays set',
      { attempts: turn.failures, ...details },
    );
    return 'at rest';
  }
}

let installed: ChatAutoArchiver | null = null;

export function archiveIdleChat(
  target: ChatTurnStateScope,
  options?: ArchiveIdleOptions,
): Promise<boolean> {
  return installed?.archiveIdle(target, options) ?? Promise.resolve(false);
}

export function installChatAutoArchiver(
  host: ChatAutoArchiveHost,
  unexplainedAfterMs?: number,
): ChatAutoArchiver {
  installed = new ChatAutoArchiver(host, unexplainedAfterMs);
  return installed;
}
