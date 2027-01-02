import type { ApprovalMode } from '@canopy/protocol/approval-policy';

export interface DaemonChatCodexBackgroundWork {
  readonly chatId: string;
  readonly liveTaskCount: number;
  readonly unknown?: true;
}

export interface DaemonChatCodexLeftWork {
  readonly byPerson: boolean;
  readonly settings: string | null;
}

interface CodexWorkChat {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface DaemonChatCodexTasks {
  readonly scope: CodexWorkChat;
  readonly tasks: readonly {
    readonly taskId: string;
    readonly kind: 'command' | 'agent';
    readonly toolUseId?: string;
  }[];
}

type CodexWorkListener = (chat?: CodexWorkChat) => void;

export interface DaemonChatCodexBackgroundWorkSource {
  inScope(scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }): readonly DaemonChatCodexBackgroundWork[];
  tasks?(): readonly DaemonChatCodexTasks[];
  watchTasks?(listener: () => void): () => void;
  lowerMode?(
    scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    },
    mode: ApprovalMode,
  ): void;
  endChat(scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }): Promise<void>;
  endScope(scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }): Promise<void>;
  held?(): boolean;
  leftWork?(scope: CodexWorkChat): DaemonChatCodexLeftWork | undefined;
  subscribe?(
    listener: (change?: { readonly scope: CodexWorkChat }) => void,
  ): () => void;
}

let bound: DaemonChatCodexBackgroundWorkSource | undefined;
let unbindChanges: (() => void) | undefined;
let unbindTasks: (() => void) | undefined;
const taskListeners = new Set<() => void>();
const tasksChanged = (): void => {
  for (const listener of [...taskListeners])
    try {
      listener();
    } catch {}
};
const changeListeners = new Set<CodexWorkListener>();
const changed: CodexWorkListener = (chat) => {
  for (const listener of [...changeListeners])
    try {
      listener(chat);
    } catch {}
};

export function bindDaemonChatCodexBackgroundWork(
  source: DaemonChatCodexBackgroundWorkSource | undefined,
): void {
  unbindChanges?.();
  bound = source;
  unbindChanges = source?.subscribe?.((change) => changed(change?.scope));
  unbindTasks?.();
  unbindTasks = source?.watchTasks?.(tasksChanged);
  changed();
  tasksChanged();
}

export function readDaemonChatCodexTasks(): readonly DaemonChatCodexTasks[] {
  return bound?.tasks?.() ?? [];
}

export function watchDaemonChatCodexTasks(listener: () => void): () => void {
  taskListeners.add(listener);
  return () => void taskListeners.delete(listener);
}

export function hasDaemonChatCodexBackgroundWork(): boolean {
  return bound?.held?.() === true;
}

export function readDaemonChatCodexLeftWork(target: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): DaemonChatCodexLeftWork | undefined {
  return bound?.leftWork?.({
    workspaceId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
  });
}

export function subscribeDaemonChatCodexBackgroundWork(
  listener: CodexWorkListener,
): () => void {
  changeListeners.add(listener);
  return () => void changeListeners.delete(listener);
}

export function readDaemonChatCodexBackgroundWork(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): DaemonChatCodexBackgroundWork[] {
  return [
    ...(bound?.inScope({
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
    }) ?? []),
  ];
}

export function lowerDaemonChatCodexBackgroundMode(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  mode: ApprovalMode,
): void {
  bound?.lowerMode?.(
    {
      workspaceId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
    },
    mode,
  );
}

export function endDaemonChatCodexBackgroundWork(target: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): void {
  void bound
    ?.endChat({
      workspaceId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
    })
    .catch(() => undefined);
}

const SCOPE_END_BOUND_MS = 6_000;

export async function endDaemonChatCodexBackgroundScope(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<void> {
  const source = bound;
  if (!source) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    source
      .endScope({ workspaceId: scope.projectId, worktreeId: scope.worktreeId })
      .catch(() => undefined),
    new Promise<void>((done) => {
      timer = setTimeout(done, SCOPE_END_BOUND_MS);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}
