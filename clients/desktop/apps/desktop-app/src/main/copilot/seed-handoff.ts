import type {
  VaultCopilotImportRecoverResult,
  VaultCopilotImportResult,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import type { CopilotConnectionProxy } from './connection-proxy';
import type { CopilotMigrationBarrier } from './grant-authority';
import type {
  CopilotMigrationSource,
  CopilotMigrationSourceRead,
} from './credential-store';

export type CopilotSeedImportAdmission =
  | { readonly kind: 'ready' | 'unproven'; readonly daemonEpoch: string }
  | { readonly kind: 'not-composed' | 'not-owner' | 'unavailable' };

export interface CopilotSeedImportPort {
  admitImport(): Promise<CopilotSeedImportAdmission>;
  importSealed(
    generation: string,
    predecessorGeneration: string | null,
    grantBytes: Uint8Array,
  ): Promise<VaultCopilotImportResult>;
  recoverImport(): Promise<VaultCopilotImportRecoverResult['outcome']>;
  ownsDaemon(): boolean;
}

export interface CopilotSeedHandoffOptions {
  readonly port: CopilotSeedImportPort;
  readonly readSelection: () => Promise<
    Pick<PreferencesData, 'copilotVaultSelection'>
  >;
  readonly syncPreferences: () => Promise<void>;
  readonly beginBarrier: () => CopilotMigrationBarrier;
  readonly activity: Pick<CopilotConnectionProxy, 'busy'>;
  readonly log?: (line: string) => void;
}

export interface CopilotSeedHandoff {
  run(): Promise<void>;
  attached(daemonEpoch: string): Promise<void>;
  paused(): Promise<void>;
  moving(): boolean;
}

const QUIESCE_MS = 30_000;
const RECOVER_ATTEMPTS = 3;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 300_000;

interface AttachedService {
  readonly daemonEpoch: string;
  retryAt: number;
  waitMs: number;
}

type Admission =
  | { readonly kind: 'admit'; readonly predecessor: string | null }
  | { readonly kind: 'skip'; readonly reason: string }
  | { readonly kind: 'settled'; readonly reason: string };

function admission(
  selection: PreferencesData['copilotVaultSelection'],
): Admission {
  if (selection === undefined) return { kind: 'admit', predecessor: null };
  if (selection === null) return { kind: 'skip', reason: 'malformed' };
  if (selection.state === 'selected')
    return { kind: 'settled', reason: 'selected' };
  if (selection.identity.origin !== 'import')
    return { kind: 'skip', reason: 'setup' };
  if (selection.state === 'prepared')
    return { kind: 'admit', predecessor: selection.pinGeneration };
  return selection.pin === null
    ? { kind: 'admit', predecessor: selection.pinGeneration }
    : { kind: 'settled', reason: 'disconnected' };
}

function sentNothing(error: unknown): boolean {
  return (
    error instanceof Error &&
    'repair' in error &&
    error.repair === 'restart-background-service'
  );
}

export function createCopilotSeedHandoff(
  options: CopilotSeedHandoffOptions,
): CopilotSeedHandoff {
  const { port } = options;
  const log = (event: string): void => {
    try {
      options.log?.(`copilot.handoff.${event}`);
    } catch {}
  };
  let running: Promise<void> | undefined;
  let pause: Promise<void> | undefined;
  let settled = false;
  let uncertain = false;
  let fenced = false;
  let service: AttachedService | undefined;

  async function read(): Promise<PreferencesData['copilotVaultSelection']> {
    return (await options.readSelection()).copilotVaultSelection;
  }

  type Sent = VaultCopilotImportResult | { readonly kind: 'lost' | 'unsent' };
  async function send(
    captured: Extract<CopilotMigrationSourceRead, { kind: 'present' }>,
    predecessor: string | null,
  ): Promise<Sent> {
    const bytes = Buffer.from(JSON.stringify(captured.grant), 'utf8');
    const before = uncertain;
    uncertain = true;
    log('sent');
    let result: Sent;
    try {
      const answer = await port.importSealed(
        captured.generation,
        predecessor,
        bytes,
      );
      if (answer.kind !== 'unresolved') uncertain = false;
      result = answer;
    } catch (error) {
      if (sentNothing(error)) {
        uncertain = before;
        result = { kind: 'unsent' };
      } else {
        result = { kind: 'lost' };
      }
    } finally {
      bytes.fill(0);
    }
    log(
      result.kind === 'refused'
        ? `result:refused:${result.reason}`
        : `result:${result.kind}`,
    );
    return result;
  }

  async function recover(): Promise<Exclude<
    VaultCopilotImportRecoverResult['outcome'],
    'unresolved'
  > | null> {
    for (let attempt = 1; attempt <= RECOVER_ATTEMPTS; attempt++) {
      let outcome: VaultCopilotImportRecoverResult['outcome'] | 'lost';
      try {
        outcome = await port.recoverImport();
      } catch {
        outcome = 'lost';
      }
      log(`recover:${attempt}:${outcome}`);
      if (outcome !== 'unresolved' && outcome !== 'lost') {
        uncertain = false;
        return outcome;
      }
    }
    return null;
  }

  async function capture(
    source: CopilotMigrationSource,
  ): Promise<CopilotMigrationSourceRead> {
    const captured = await source.capture();
    log(`captured:${captured.kind}`);
    return captured;
  }

  async function exchange(
    source: CopilotMigrationSource,
    first: string | null,
  ): Promise<boolean> {
    let predecessor = first;
    let staleResends = 1;
    let resupplies = 1;
    let captured = await capture(source);
    if (captured.kind !== 'present') return false;
    let result = await send(captured, predecessor);
    for (;;) {
      if (result.kind === 'published') return true;
      if (result.kind === 'unsent') return false;
      if (result.kind === 'refused') {
        if (result.reason === 'occupied') settled = true;
        if (result.reason !== 'stale' || staleResends-- <= 0) return false;
      } else {
        const outcome = await recover();
        if (outcome === null) return false;
        if (outcome === 'published') return true;
        if (resupplies-- <= 0) return false;
        const after = admission(await read());
        if (after.kind !== 'admit') return false;
        predecessor = after.predecessor;
      }
      captured = await capture(source);
      if (captured.kind !== 'present') return false;
      result = await send(captured, predecessor);
    }
  }

  async function finish(barrier: CopilotMigrationBarrier): Promise<void> {
    let absent = false;
    if (!uncertain) {
      try {
        absent = (await read()) === undefined;
      } catch {
        absent = false;
      }
    }
    fenced = !absent;
    if (absent) {
      barrier.release();
      log('released');
    } else {
      barrier.detach();
      log('detached');
    }
  }

  async function handoff(
    barrier: CopilotMigrationBarrier,
    predecessor: string | null,
  ): Promise<void> {
    const quiet = await barrier.quiesce(AbortSignal.timeout(QUIESCE_MS));
    if (quiet.kind !== 'quiescent') {
      log('quiesce:blocked');
      await finish(barrier);
      return;
    }
    let published = false;
    try {
      published = await quiet.proof.withSource((source) =>
        exchange(source, predecessor),
      );
    } catch {
      published = false;
    }
    if (!published) {
      await finish(barrier);
      return;
    }
    settled = true;
    try {
      await options.syncPreferences();
    } finally {
      barrier.detach();
      log('detached');
    }
  }

  async function attempt(tried?: AttachedService): Promise<void> {
    let selection: PreferencesData['copilotVaultSelection'];
    try {
      selection = await read();
    } catch {
      log('skipped:unreadable-selection');
      return;
    }
    const admitted = admission(selection);
    if (admitted.kind === 'settled') settled = true;
    if (admitted.kind !== 'admit') {
      log(`skipped:${admitted.reason}`);
      return;
    }
    if (!port.ownsDaemon()) {
      log('skipped:not-owner');
      return;
    }
    const answer = await port.admitImport();
    if (answer.kind !== 'ready') {
      if (
        tried &&
        answer.kind === 'unproven' &&
        answer.daemonEpoch === tried.daemonEpoch
      )
        tried.retryAt = Infinity;
      log(`skipped:${answer.kind}`);
      return;
    }
    if (options.activity.busy()) {
      log('skipped:busy');
      return;
    }
    log('admitted');
    let barrier: CopilotMigrationBarrier;
    try {
      barrier = options.beginBarrier();
    } catch {
      log('skipped:barrier');
      return;
    }
    let resume = (): void => undefined;
    pause = new Promise<void>((resolve) => {
      resume = resolve;
    });
    try {
      await handoff(barrier, admitted.predecessor);
    } finally {
      pause = undefined;
      resume();
    }
  }

  function start(tried?: AttachedService): Promise<void> {
    if (settled) return Promise.resolve();
    running ??= attempt(tried)
      .catch(() => undefined)
      .finally(() => {
        running = undefined;
        if (!tried) return;
        const waitMs = fenced ? RETRY_MIN_MS : tried.waitMs;
        tried.retryAt = Math.max(tried.retryAt, performance.now() + waitMs);
        tried.waitMs = Math.min(tried.waitMs * 2, RETRY_MAX_MS);
      });
    return running;
  }

  return {
    run: () => start(),
    attached(daemonEpoch): Promise<void> {
      if (service?.daemonEpoch !== daemonEpoch)
        service = { daemonEpoch, retryAt: 0, waitMs: RETRY_MIN_MS };
      return performance.now() < service.retryAt
        ? Promise.resolve()
        : start(service);
    },
    paused: () => pause ?? Promise.resolve(),
    moving: () => pause !== undefined,
  };
}

let installed: CopilotSeedHandoff | undefined;

export function installCopilotSeedHandoff(handoff: CopilotSeedHandoff): void {
  installed ??= handoff;
}

export function triggerCopilotSeedHandoff(
  daemonEpoch: string,
): Promise<void> | undefined {
  return installed?.attached(daemonEpoch);
}

export function copilotSeedHandoffRunning(): boolean {
  return installed?.moving() === true;
}

export function copilotSeedHandoffPaused(): Promise<void> {
  return installed?.paused() ?? Promise.resolve();
}
