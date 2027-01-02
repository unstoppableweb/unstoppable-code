import { setMaxListeners } from 'node:events';
import type {
  PipelineOwnerLease,
  PipelineOwnerLeaseObservation,
} from '@canopy/core-runtime/node/pipeline/host';
import type { ExecutionState } from '../../../types/pipeline';

export type PipelineOwnerInspection =
  | { state: 'running'; startIdentity: string }
  | { state: 'absent' }
  | { state: 'unverifiable' };

export type PipelineOwnerInspector = (
  pid: number,
) => Promise<PipelineOwnerInspection>;

export type PipelineOwnerFields = Pick<
  ExecutionState,
  'owner_pid' | 'owner_start_identity' | 'owner_lease_epoch'
>;

export type PipelineInstalledOwner = PipelineOwnerFields &
  Pick<ExecutionState, 'status'>;

export type PipelineOwnerWriteRefusal =
  | 'owned_by_other_process'
  | 'owner_fenced';

export interface PipelineOwnerFence {
  ownerFields(): PipelineOwnerFields;
  isKnownOrphaned(state: PipelineOwnerFields): Promise<boolean>;
  refuseWrite(
    installed: PipelineInstalledOwner | null,
  ): Promise<PipelineOwnerWriteRefusal | null>;
  readonly fenced: AbortSignal;
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error))
    return undefined;
  const { code } = error;
  return typeof code === 'string' ? code : undefined;
}

function isLive(status: ExecutionState['status']): boolean {
  return status === 'pending' || status === 'running';
}

async function isOrphanedProcessOwner(
  state: PipelineOwnerFields,
  inspect: PipelineOwnerInspector | null,
): Promise<boolean> {
  const pid = state.owner_pid;
  if (
    pid === undefined ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    pid === process.pid
  )
    return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (errorCode(error) === 'ESRCH') return true;
  }
  const recorded = state.owner_start_identity;
  if (recorded === undefined || !inspect) return false;
  const current = await inspect(pid).catch((): PipelineOwnerInspection => ({
    state: 'unverifiable',
  }));
  if (current.state === 'absent') return true;
  return current.state === 'running' && current.startIdentity !== recorded;
}

async function refuseForeignProcessOwner(
  installed: PipelineInstalledOwner | null,
  inspect: PipelineOwnerInspector | null,
): Promise<PipelineOwnerWriteRefusal | null> {
  if (
    installed !== null &&
    isLive(installed.status) &&
    installed.owner_pid !== undefined &&
    installed.owner_pid !== process.pid &&
    !(await isOrphanedProcessOwner(installed, inspect))
  )
    return 'owned_by_other_process';
  return null;
}

function unboundedSignal(controller: AbortController): AbortSignal {
  setMaxListeners(0, controller.signal);
  return controller.signal;
}

const NEVER_FENCED = unboundedSignal(new AbortController());

function createLocalPipelineOwnerFence(
  inspect: PipelineOwnerInspector | null,
): PipelineOwnerFence & { readonly ready: Promise<void> } {
  let selfIdentity: string | null = null;
  const ready = inspect
    ? inspect(process.pid)
        .catch((): PipelineOwnerInspection => ({ state: 'unverifiable' }))
        .then((self) => {
          if (self.state === 'running') selfIdentity = self.startIdentity;
        })
    : Promise.resolve();
  return {
    ready,
    ownerFields: () => ({
      owner_pid: process.pid,
      ...(selfIdentity !== null && { owner_start_identity: selfIdentity }),
    }),
    isKnownOrphaned: (state) => isOrphanedProcessOwner(state, inspect),
    refuseWrite: (installed) => refuseForeignProcessOwner(installed, inspect),
    fenced: NEVER_FENCED,
  };
}

export type PipelineLeaseFenceState = 'held' | 'lapsed' | 'superseded';

export interface PipelineLeaseOwnerFence extends PipelineOwnerFence {
  readonly leaseEpoch: number;
  state(): PipelineLeaseFenceState;
  observe(observation: PipelineOwnerLeaseObservation): void;
  dispose(): void;
}

const TIMER_MAX_MS = 2_147_483_647;

export function createLeasePipelineOwnerFence(options: {
  readonly lease: PipelineOwnerLease;
  readonly now?: () => number;
}): PipelineLeaseOwnerFence {
  const now = options.now ?? Date.now;
  const leaseEpoch = options.lease.leaseEpoch;
  let expiresAt = options.lease.expiresAt;
  let state: PipelineLeaseFenceState = 'held';
  let timer: ReturnType<typeof setTimeout> | null = null;
  const controller = new AbortController();

  const close = (next: Exclude<PipelineLeaseFenceState, 'held'>): void => {
    if (state !== 'held') return;
    state = next;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    controller.abort(next);
  };
  const current = (): PipelineLeaseFenceState => {
    if (state === 'held' && now() >= expiresAt) close('lapsed');
    return state;
  };
  const armLapse = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (current() !== 'held') return;
    timer = setTimeout(
      armLapse,
      Math.min(Math.max(expiresAt - now(), 0), TIMER_MAX_MS),
    );
    timer.unref?.();
  };
  armLapse();

  return {
    leaseEpoch,
    state: current,
    observe: (observation) => {
      if (current() !== 'held') return;
      if (observation.kind === 'superseded') {
        if (
          observation.leaseEpoch === undefined ||
          observation.leaseEpoch > leaseEpoch
        )
          close('superseded');
        return;
      }
      const renewed = observation.lease;
      if (renewed.leaseEpoch > leaseEpoch) return close('superseded');
      if (renewed.leaseEpoch < leaseEpoch || renewed.expiresAt <= expiresAt)
        return;
      expiresAt = renewed.expiresAt;
      armLapse();
    },
    dispose: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    ownerFields: () => ({
      owner_pid: process.pid,
      owner_lease_epoch: leaseEpoch,
    }),
    isKnownOrphaned: async (recorded) => {
      const epoch = recorded.owner_lease_epoch;
      if (epoch !== undefined && epoch !== leaseEpoch)
        return epoch < leaseEpoch;
      return isOrphanedProcessOwner(recorded, null);
    },
    refuseWrite: async (installed) => {
      if (current() !== 'held') return 'owner_fenced';
      const epoch = installed?.owner_lease_epoch;
      if (epoch !== undefined && epoch > leaseEpoch) {
        close('superseded');
        return 'owned_by_other_process';
      }
      if (epoch !== undefined && epoch < leaseEpoch) return null;
      return refuseForeignProcessOwner(installed, null);
    },
    fenced: unboundedSignal(controller),
  };
}

let installed: PipelineOwnerFence = createLocalPipelineOwnerFence(null);

export function installPipelineOwnerFence(fence: PipelineOwnerFence): void {
  installed = fence;
}

export function pipelineOwnerFence(): PipelineOwnerFence {
  return installed;
}

export async function configurePipelineOwnerFence(
  inspect: PipelineOwnerInspector | null,
): Promise<void> {
  const fence = createLocalPipelineOwnerFence(inspect);
  installPipelineOwnerFence(fence);
  await fence.ready;
}

export function pipelineOwnerFields(): PipelineOwnerFields {
  return installed.ownerFields();
}

export function claimPipelineOwner(state: PipelineOwnerFields): void {
  const fields = pipelineOwnerFields();
  state.owner_pid = fields.owner_pid;
  if (fields.owner_start_identity === undefined)
    delete state.owner_start_identity;
  else state.owner_start_identity = fields.owner_start_identity;
  if (fields.owner_lease_epoch === undefined) delete state.owner_lease_epoch;
  else state.owner_lease_epoch = fields.owner_lease_epoch;
}

export function isKnownOrphanedExecution(
  state: PipelineOwnerFields,
): Promise<boolean> {
  return installed.isKnownOrphaned(state);
}
