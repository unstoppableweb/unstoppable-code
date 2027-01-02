import { useEffect, useRef, useState } from 'react';
import type { FileTreeSandboxNotAwake } from '@/stores/fileListStore';
import type { CloudSandboxState } from '@/stores/chat/web-core/sandbox-states';
import { bareScope, qualifiedId } from '@/stores/chat/web-core/translate';

export const CLOUD_FILES_WAKE_RETRY_DELAYS_MS: readonly number[] = [
  1_500, 3_000, 5_000,
];
export const CLOUD_FILES_WAKE_RETRY_MAX_MS = 5_000;
export const CLOUD_FILES_WAKE_WINDOW_MS = 120_000;

type FilesWake =
  | { readonly kind: 'idle' }
  | { readonly kind: 'waking' }
  | { readonly kind: 'woken'; readonly at: number }
  | { readonly kind: 'done' };

const IDLE: FilesWake = { kind: 'idle' };

function readCanWake(notAwake: FileTreeSandboxNotAwake): boolean {
  return (
    notAwake.code === 'SANDBOX_STOPPING' ||
    (notAwake.code === 'SANDBOX_NOT_READY' && notAwake.wakeAllowed)
  );
}

export interface CloudFilesWakeInput {
  readonly active: boolean;
  readonly projectId: string | null;
  readonly worktreeId: string | null;
  readonly notAwake: FileTreeSandboxNotAwake | undefined;
  readonly busy: boolean;
  readonly sandbox: CloudSandboxState | null;
  readonly relist: () => Promise<void>;
}

export function useCloudFilesWake({
  active,
  projectId,
  worktreeId,
  notAwake,
  busy,
  sandbox,
  relist,
}: CloudFilesWakeInput): boolean {
  const scope =
    active && projectId !== null && worktreeId !== null
      ? `${projectId}/${worktreeId}`
      : null;
  const [open, setOpen] = useState<{
    readonly scope: string | null;
    readonly generation: number;
  }>({ scope, generation: 0 });
  if (open.scope !== scope) setOpen({ scope, generation: open.generation + 1 });
  const [wake, setWake] = useState<{
    readonly generation: number;
    readonly state: FilesWake;
  }>({ generation: 0, state: IDLE });
  const filesWake = wake.generation === open.generation ? wake.state : IDLE;
  const triedRef = useRef<number | null>(null);
  const relistRef = useRef(relist);
  useEffect(() => {
    relistRef.current = relist;
  });

  const asleep = scope !== null && notAwake !== undefined;
  const reportedWaking = sandbox === 'waking';
  const wakeUnderWay =
    scope !== null &&
    (busy ||
      reportedWaking ||
      filesWake.kind === 'waking' ||
      filesWake.kind === 'woken');

  useEffect(() => {
    if (
      scope === null ||
      projectId === null ||
      worktreeId === null ||
      notAwake === undefined ||
      triedRef.current === open.generation
    )
      return;
    if (busy) {
      triedRef.current = open.generation;
      return;
    }
    if (!readCanWake(notAwake)) return;
    const generation = open.generation;
    triedRef.current = generation;
    setWake({ generation, state: { kind: 'waking' } });
    const target = bareScope({ projectId, worktreeId });
    const settle = (state: FilesWake): void =>
      setWake((current) =>
        current.generation === generation ? { generation, state } : current,
      );
    void Promise.resolve()
      .then(() =>
        window.api.cloudChats.wakeFiles({
          key: qualifiedId(target.worktreeId),
          ...target,
        }),
      )
      .then(
        (result: unknown) => {
          if (
            typeof result === 'object' &&
            result !== null &&
            'ok' in result &&
            result.ok === true
          ) {
            settle({ kind: 'woken', at: Date.now() });
            void relistRef.current();
          } else settle({ kind: 'done' });
        },
        () => settle({ kind: 'done' }),
      );
  }, [busy, notAwake, open.generation, projectId, scope, worktreeId]);

  useEffect(() => {
    if (notAwake === undefined && filesWake.kind === 'woken')
      setWake({ generation: open.generation, state: { kind: 'done' } });
  }, [filesWake.kind, notAwake, open.generation]);

  const reportedReady = asleep && sandbox === 'ready';
  useEffect(() => {
    if (reportedReady) void relistRef.current();
  }, [reportedReady]);

  const [attempt, setAttempt] = useState(0);
  const retrying =
    asleep &&
    (busy || reportedWaking || filesWake.kind === 'woken') &&
    wakeUnderWay;
  useEffect(() => {
    if (!retrying) {
      setAttempt(0);
      return;
    }
    const delay =
      CLOUD_FILES_WAKE_RETRY_DELAYS_MS[
        Math.min(attempt, CLOUD_FILES_WAKE_RETRY_DELAYS_MS.length - 1)
      ] ?? CLOUD_FILES_WAKE_RETRY_MAX_MS;
    const timer = setTimeout(() => {
      if (
        !busy &&
        filesWake.kind === 'woken' &&
        Date.now() - filesWake.at > CLOUD_FILES_WAKE_WINDOW_MS
      ) {
        setWake({ generation: open.generation, state: { kind: 'done' } });
        return;
      }
      void relistRef.current().finally(() => setAttempt((n) => n + 1));
    }, delay);
    return (): void => clearTimeout(timer);
  }, [attempt, busy, filesWake, open.generation, retrying]);

  return wakeUnderWay;
}
