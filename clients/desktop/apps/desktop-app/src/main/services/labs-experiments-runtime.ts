import {
  STEER_BY_DEFAULT_EXPERIMENT,
  type LabsExperimentChoiceRequest,
} from '@canopy/protocol/experiments';
import {
  LABS_EXPERIMENTS,
  labsExperimentsSnapshotSchema,
  type LabsExperimentsSnapshot,
} from '@canopy/desktop-shared/lib/labs-experiments';
import { trackDesktopLocalSandboxAvailabilityWrite } from '@canopy/core-platform/local-sandbox/labs-choice';
import { CanopyOperationError } from '@canopy/core-runtime';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { getCanopyCloudBaseUrl } from '../canopy-cloud/config';
import { createDaemonFeatureFlagTransport } from '../canopy-runtime/daemon-feature-flags-route';
import { getFeatureFlagService } from '../feature-flags/service';
import {
  peekCanopyCloudAccount,
  subscribeCanopyCloudAccountChanges,
  subscribeCanopyCloudAccountConfirmations,
  type CanopyCloudAccountEntry,
} from '../lib/canopy-cloud-account-store';
import { setExperimentalFeaturesEnabled } from '../lib/experimental-features';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir } from '../lib/paths';

type Refusal = 'invalid_payload' | 'missing_capability' | 'surface_unavailable';
export class LabsExperimentError extends Error {
  constructor(
    readonly code: Refusal,
    message: string,
  ) {
    super(message);
  }
}

/** Until core-daemon answers (or while it is unreachable): nothing is on. */
function closedSnapshot(): LabsExperimentsSnapshot {
  return {
    generation: 0,
    revision: 0,
    scope: 'local',
    ready: false,
    choicesReady: false,
    earlyAccessEnabled: false,
    updatedAt: new Date().toISOString(),
    experiments: LABS_EXPERIMENTS.map((entry) => ({
      ...entry,
      pages: [...entry.pages],
      sidebarKeys: [...entry.sidebarKeys],
      availability: 'hidden' as const,
      choice: null,
      listed: false,
      enabled: false,
      ...(entry.requiresExperiment !== undefined && {
        blockedBy: entry.requiresExperiment,
      }),
    })),
  };
}

/** Main's read-only mirror of core-daemon's Labs (CAN-9905): no store or Cloud call. */
type Order = Pick<LabsExperimentsSnapshot, 'generation' | 'revision'>;
const newer = (next: Order, last: Order): boolean =>
  next.generation > last.generation ||
  (next.generation === last.generation && next.revision > last.revision);
export class LabsExperimentsMirror {
  private snapshot = closedSnapshot();
  /** The daemon order applied last; null while the closed snapshot is served. */
  private applied: Order | null = null;
  private listeners = new Set<(snapshot: LabsExperimentsSnapshot) => void>();
  private stopStream: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  /** Bumped on each lost stream: an older save reply is not applied. */
  private lifetime = 0;
  /** Ends main's sandbox gate hold over core-daemon's write in flight. */
  private releaseGate: ((settled: Error) => void) | null = null;
  private readonly transport = createDaemonFeatureFlagTransport(
    undefined,
    (raw) => {
      const parsed = labsExperimentsSnapshotSchema.safeParse(raw);
      if (parsed.success) this.apply(parsed.data, true);
      else logMainProcessWarn('[labs-experiments] Invalid snapshot.');
    },
  );
  getSnapshot(): LabsExperimentsSnapshot {
    return structuredClone(this.snapshot);
  }
  isExperimentEnabled(id: string): boolean {
    const { ready, experiments } = this.snapshot;
    return ready && experiments.some((e) => e.id === id && e.enabled);
  }
  onSnapshotChanged(
    listener: (snapshot: LabsExperimentsSnapshot) => void,
  ): () => void {
    this.listeners.add(listener);
    return (): void => void this.listeners.delete(listener);
  }
  async setChoice(
    request: LabsExperimentChoiceRequest,
  ): Promise<LabsExperimentsSnapshot> {
    const lifetime = this.lifetime;
    const snapshot = labsExperimentsSnapshotSchema.parse(
      await this.transport.setChoice(request).catch((error: unknown) => {
        const reason: unknown =
          error instanceof CanopyOperationError &&
          Reflect.get(Object(error.payload.details), 'reason');
        throw new LabsExperimentError(
          reason === 'invalid_payload' || reason === 'missing_capability'
            ? reason
            : 'surface_unavailable',
          error instanceof Error ? error.message : 'Labs are unavailable.',
        );
      }),
    );
    if (lifetime === this.lifetime && this.applied) this.apply(snapshot, true);
    return this.getSnapshot();
  }
  /** Follows the daemon's snapshots; reopens after a lost stream. */
  start(): void {
    if (this.disposed || this.stopStream || this.timer) return;
    const retry = (): void => {
      this.stopStream = null;
      this.lifetime++;
      if (this.applied) this.apply(closedSnapshot(), false);
      if (this.disposed) return;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.start();
      }, 5_000);
      this.timer.unref?.();
    };
    this.stopStream = (): void => undefined;
    this.transport
      .subscribe(() => undefined, retry)
      .then(
        (stop) => {
          if (this.disposed) stop();
          else if (this.stopStream) this.stopStream = stop;
        },
        (error: unknown) => {
          logMainProcessWarn('[labs-experiments] Daemon unavailable.', error);
          retry();
        },
      );
  }
  dispose(): void {
    this.disposed = true;
    this.holdGate(false);
    if (this.timer) clearTimeout(this.timer);
    this.stopStream?.();
  }
  /** Windows get main's own order, monotonic across outages and restarts. */
  private apply(snapshot: LabsExperimentsSnapshot, live: boolean): void {
    const last = this.applied;
    // Disposed: a late stream frame or save reply could take a gate hold.
    if (this.disposed || (live && last && !newer(snapshot, last))) return;
    this.applied = live ? snapshot : null;
    this.snapshot = {
      ...snapshot,
      generation:
        this.snapshot.generation +
        (live && last?.generation === snapshot.generation ? 0 : 1),
      revision: this.snapshot.revision + 1,
    };
    // Core-daemon writes choices.json: main's sandbox gate, which reads it
    // from disk, also waits out a write in flight.
    this.holdGate(live && snapshot.sandboxWritePending === true);
    setExperimentalFeaturesEnabled(snapshot.earlyAccessEnabled);
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(this.getSnapshot());
      } catch (error) {
        logMainProcessWarn('[labs-experiments] Listener failed.', error);
      }
    }
  }
  private holdGate(hold: boolean): void {
    if (hold && !this.releaseGate)
      trackDesktopLocalSandboxAvailabilityWrite(
        getDataDir(),
        new Promise<void>((_, settled) => (this.releaseGate = settled)),
      );
    if (!hold) this.releaseGate?.(new Error('Core-daemon settled the write.'));
    if (!hold) this.releaseGate = null;
  }
}

function accountFlagIdentity(account: CanopyCloudAccountEntry | null): string {
  return JSON.stringify([
    !!account && !isGuestAccount(account) && getCanopyCloudBaseUrl(),
    account?.apiKey,
    account?.account?.id,
    account?.account?.email,
    (account?.organizations ?? []).map(({ id }) => id).sort(),
    (account?.teams ?? []).map(({ id }) => id).sort(),
  ]);
}
let service: LabsExperimentsMirror | null = null;
let disposers: (() => void)[] = [];
export function getLabsExperimentsService(): LabsExperimentsMirror {
  if (service) return service;
  const flags = getFeatureFlagService();
  const account = peekCanopyCloudAccount();
  let flagIdentity = accountFlagIdentity(account);
  const instance = new LabsExperimentsMirror();
  service = instance;
  disposers = [
    subscribeCanopyCloudAccountChanges((account) => {
      const nextFlagIdentity = accountFlagIdentity(account);
      if (nextFlagIdentity !== flagIdentity) {
        // Clear old targeting before publishing another account's cached choices.
        flags.invalidateContext();
        flagIdentity = nextFlagIdentity;
      }
      void flags.refreshContext();
    }),
    // GitHub, Claude, and Codex targeting is probed live; a confirmed but
    // unchanged account is its periodic refresh. A confirmation also means
    // the server answered (core-daemon syncs Labs choices on its own).
    subscribeCanopyCloudAccountConfirmations(() => {
      void flags.refreshContext();
    }),
  ];
  return instance;
}
export function readSteerByDefaultEnabledInMain(): boolean | 'unavailable' {
  try {
    return getLabsExperimentsService().isExperimentEnabled(
      STEER_BY_DEFAULT_EXPERIMENT.id,
    );
  } catch (error) {
    logMainProcessWarn('[steer-by-default] Could not read Labs setting', error);
    return 'unavailable';
  }
}

export function initializeLabsExperimentsService(): Promise<void> {
  getLabsExperimentsService().start();
  return Promise.resolve();
}
export function disposeLabsExperimentsService(): Promise<void> {
  for (const dispose of disposers) dispose();
  disposers = [];
  service?.dispose();
  service = null;
  return Promise.resolve();
}
