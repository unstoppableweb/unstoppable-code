import { randomUUID } from 'node:crypto';

export const desktopRunId = randomUUID();

export interface WorkspaceStartupBarrier {
  wait: () => Promise<void>;
  complete: () => void;
  cancel: () => void;
  refuse: (error: Error) => void;
}

export function createWorkspaceStartupBarrier(): WorkspaceStartupBarrier {
  let cancelled = false;
  let complete = (): void => undefined;
  let refuse: (error: Error) => void = (): void => undefined;
  const ready = new Promise<void>((resolve, reject) => {
    complete = resolve;
    refuse = reject;
  });
  void ready.catch(() => undefined);
  return {
    wait: () => ready,
    complete: (): void => {
      if (!cancelled) complete();
    },
    cancel: (): void => {
      cancelled = true;
    },
    refuse: (error: Error): void => {
      if (!cancelled) refuse(error);
    },
  };
}

export const workspaceStartup: WorkspaceStartupBarrier =
  createWorkspaceStartupBarrier();
