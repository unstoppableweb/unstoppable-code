import type { LocalMemoryPolicy } from '../tools-handlers';
import type { LearningTurn } from './state';

export interface ChatLearningTurnBeginOptions {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly userMessageId?: string;
  readonly skillSuggestionEligible?: boolean;
  readonly assistantMode?: unknown;
  readonly chatMode?: string;
}

export interface ChatLearningRecorderPorts {
  isFlagEnabled(): boolean;
  isLearningEnabled(): Promise<boolean>;
  accountId(): string | null | undefined;
  resolvePolicy(options: {
    projectId: string;
    worktreeId: string;
  }): Promise<LocalMemoryPolicy>;
  resolveScopeDir(
    scope:
      | { readonly scope: 'user' }
      | { readonly scope: 'workspace'; readonly workspaceId: string },
  ): string;
  queueTurn(dir: string, turn: LearningTurn): Promise<void>;
  subscribePreferences(
    listener: (preferences: {
      readonly localMemoryEnabled: boolean;
      readonly localMemoryLearnFromChats: boolean;
    }) => void,
  ): void;
  now?: () => number;
}

export interface ChatLearningTurnRecorder {
  begin(
    key: string,
    auditId: string,
    options: ChatLearningTurnBeginOptions,
  ): void;
  complete(key: string, auditId: string, status: string): void;
  onDisabled(listener: () => void): () => void;
}

/** Records IDs, never prompt/stream contents. No pipelines, CLI or synthetic turns. */
export function createChatLearningTurnRecorder(
  ports: ChatLearningRecorderPorts,
): ChatLearningTurnRecorder {
  const now = ports.now ?? Date.now;
  const gateListeners = new Set<() => void>();
  let gateRevision = 0;
  let committedEnabled: boolean | null = null;

  interface CapturedTurn {
    dir: string;
    turn: LearningTurn;
  }
  const open = new Map<
    string,
    { auditId: string; capture: Promise<CapturedTurn | null> }
  >();

  ports.subscribePreferences((preferences) => {
    const enabled =
      preferences.localMemoryEnabled && preferences.localMemoryLearnFromChats;
    if (enabled === committedEnabled) return;
    committedEnabled = enabled;
    gateRevision += 1;
    open.clear();
    if (enabled) return;
    for (const listener of gateListeners) listener();
  });

  async function capture(
    options: ChatLearningTurnBeginOptions,
    accountId: string | null,
  ): Promise<CapturedTurn | null> {
    if (!(await ports.isLearningEnabled()) || !options.userMessageId)
      return null;
    const policy = await ports.resolvePolicy(options);
    if (policy.kind === 'blocked' || policy.kind === 'bot') return null;
    const scope =
      policy.kind === 'scoped'
        ? { scope: 'workspace' as const, workspaceId: policy.workspaceId }
        : { scope: 'user' as const };
    const dir = ports.resolveScopeDir(scope);
    if (ports.accountId() !== accountId) return null;
    return {
      dir,
      turn: {
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        chatId: options.chatId,
        userMessageId: options.userMessageId,
        at: now(),
        accountId,
        accountBindingVersion: 1,
        ...(policy.kind === 'scoped' && policy.owner
          ? { owner: policy.owner }
          : {}),
      },
    };
  }

  return {
    onDisabled(listener: () => void): () => void {
      gateListeners.add(listener);
      return () => {
        gateListeners.delete(listener);
      };
    },
    begin(
      key: string,
      auditId: string,
      options: ChatLearningTurnBeginOptions,
    ): void {
      open.delete(key);
      if (
        !ports.isFlagEnabled() ||
        committedEnabled === false ||
        options.skillSuggestionEligible !== true ||
        options.assistantMode !== undefined ||
        options.chatMode === 'terminal' ||
        !options.userMessageId
      ) {
        return;
      }
      const revision = gateRevision;
      const accountId = ports.accountId();
      if (accountId === undefined) return;
      open.set(key, {
        auditId,
        capture: capture(options, accountId)
          .then((result) => (revision === gateRevision ? result : null))
          .catch(() => null),
      });
    },
    complete(key: string, auditId: string, status: string): void {
      const pending = open.get(key);
      open.delete(key);
      if (!pending || pending.auditId !== auditId || status !== 'success') {
        return;
      }
      void pending.capture
        .then(async (captured) => {
          if (!captured || !(await ports.isLearningEnabled())) return;
          await ports.queueTurn(captured.dir, captured.turn);
        })
        .catch(() => undefined);
    },
  };
}
