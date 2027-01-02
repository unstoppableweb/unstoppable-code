import type { CanopyDaemonProcessInspector } from '@canopy/core-client/node';
import { isProcessRunning } from '../lib/process-running';

export const OWNER_UNREADABLE_LIMIT_MS = 60_000;
const INSPECT_LIMIT_MS = 5_000;

export type OtherOwnerState = 'running' | 'unconfirmed' | 'exited';

export interface OtherOwnerProcess {
  state(): Promise<OtherOwnerState>;
}

export function followOtherOwner(
  pid: number,
  inspector: CanopyDaemonProcessInspector,
): OtherOwnerProcess {
  let startIdentity: string | undefined;
  let unreadableSince: number | undefined;
  let exited = false;
  let checking: Promise<OtherOwnerState> | undefined;

  const exitedNow = (): OtherOwnerState => {
    exited = true;
    return 'exited';
  };

  const check = async (): Promise<OtherOwnerState> => {
    if (exited || !isProcessRunning(pid)) return exitedNow();
    let found: Awaited<
      ReturnType<CanopyDaemonProcessInspector['inspectProcess']>
    >;
    try {
      found = await inspector.inspectProcess(
        pid,
        AbortSignal.timeout(INSPECT_LIMIT_MS),
      );
    } catch {
      unreadableSince ??= performance.now();
      return performance.now() - unreadableSince < OWNER_UNREADABLE_LIMIT_MS
        ? 'running'
        : 'unconfirmed';
    }
    if (found === null) return exitedNow();
    startIdentity ??= found.startIdentity;
    if (startIdentity !== found.startIdentity) return exitedNow();
    unreadableSince = undefined;
    return 'running';
  };

  const state = (): Promise<OtherOwnerState> =>
    (checking ??= check().finally(() => {
      checking = undefined;
    }));
  void state();
  return { state };
}
