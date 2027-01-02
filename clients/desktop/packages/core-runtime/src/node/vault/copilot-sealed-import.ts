import { Buffer } from 'node:buffer';
import { constants, type Stats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import type { CopilotImportBinding } from './repository/copilot-authority-codec';
import type { CopilotPilotState } from './repository/copilot-pilot-state';
import {
  COPILOT_MIGRATION_SLOT,
  type MigrationAttempt,
  type MigrationIdentity,
} from './repository/migration-codec';
import {
  CopilotVaultGrantSchema,
  type CopilotGrantHead,
  type CopilotSelectionPort,
  type CopilotVaultAccount,
} from './copilot-grant-contracts';
import {
  createCopilotImportControls,
  type CopilotImportControls,
} from './copilot-import';
import {
  observeCopilotLegacyCiphertext,
  type CopilotLegacyCiphertextPort,
} from './copilot-legacy-source';
import type { MigrationAttemptContext } from './migration-ports';
import type { RemoteControlDeviceKeyMirrorEpoch } from './remote-control-device-key-mirror';

export const COPILOT_LEGACY_CREDENTIAL_FILE = 'copilot-account.enc';
const LEGACY_MAX_BYTES = 1_048_576;

function missing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function sameFile(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

async function readLegacyCiphertext(
  path: string,
): ReturnType<CopilotLegacyCiphertextPort['read']> {
  let before: Stats;
  try {
    before = await lstat(path);
  } catch (error) {
    return { kind: missing(error) ? 'absent' : 'unreadable' };
  }
  if (
    !before.isFile() ||
    before.nlink !== 1 ||
    before.size < 1 ||
    before.size > LEGACY_MAX_BYTES
  )
    return { kind: 'malformed' };
  const file = await open(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  const buffer = Buffer.alloc(before.size + 1);
  try {
    const opened = await file.stat();
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const after = await file.stat();
    const named = await lstat(path);
    if (
      bytesRead !== before.size ||
      !opened.isFile() ||
      !sameFile(opened, before) ||
      !sameFile(after, before) ||
      !sameFile(named, before) ||
      named.nlink !== 1
    ) {
      buffer.fill(0);
      return { kind: 'outcome_unknown' };
    }
    return { kind: 'present', bytes: buffer.subarray(0, bytesRead) };
  } catch {
    buffer.fill(0);
    return { kind: 'outcome_unknown' };
  } finally {
    await file.close();
  }
}

export function createCopilotLegacyGenerationReader(options: {
  readonly path: string;
}): () => Promise<string | null> {
  const { path } = options;
  const port: CopilotLegacyCiphertextPort = {
    read: () => readLegacyCiphertext(path),
  };
  return async (): Promise<string | null> => {
    const observed = await observeCopilotLegacyCiphertext(port);
    if (observed.kind === 'present') return observed.generation;
    if (observed.kind === 'absent') return null;
    throw new Error('Legacy generation unavailable.');
  };
}

export type CopilotSealedImportEpoch = RemoteControlDeviceKeyMirrorEpoch;
export type CopilotSealedImportSelection = Parameters<
  typeof createCopilotImportControls
>[0]['selection'] &
  Required<Pick<CopilotSelectionPort, 'abandon'>>;

export interface CopilotSealedImportRequest {
  readonly generation: string;
  readonly predecessorGeneration: string | null;
  readonly envelope: Uint8Array;
}

export type CopilotSealedImportResult =
  | { readonly kind: 'published' }
  | {
      readonly kind: 'refused';
      readonly reason: 'stale' | 'denied' | 'busy' | 'occupied';
    }
  | { readonly kind: 'unresolved' };

export interface CopilotSealedImport {
  importSealed(
    request: CopilotSealedImportRequest,
  ): Promise<CopilotSealedImportResult>;
  recover(): Promise<'resupply' | 'published' | 'unresolved'>;
  current(): boolean;
  stop(): void;
}

interface SeedAttempt {
  readonly id: string;
  readonly epoch: number;
  readonly identity: MigrationIdentity;
}

type Admission =
  | { readonly kind: 'answer'; readonly result: CopilotSealedImportResult }
  | { readonly kind: 'resume'; readonly binding: CopilotImportBinding }
  | { readonly kind: 'replace'; readonly operationId: string }
  | { readonly kind: 'seed' };

const refused = (
  reason: 'stale' | 'denied' | 'busy' | 'occupied',
): CopilotSealedImportResult => ({ kind: 'refused', reason });

export function createCopilotSealedImport(options: {
  readonly state: CopilotPilotState;
  readonly identity: {
    readonly brand: string;
    readonly build: string;
    readonly sourceFlavor: string;
    readonly sourceMode: string;
  };
  readonly legacyGeneration: () => Promise<string | null>;
  readonly epoch: CopilotSealedImportEpoch;
  readonly selection: CopilotSealedImportSelection;
  readonly published: (head: CopilotGrantHead) => void;
  readonly closeAdmission: () => void;
}): CopilotSealedImport {
  const { state, epoch } = options;
  const source = { ...options.identity };
  let stopped = false;
  let busy = false;
  let reading: string | null = null;
  const selection: CopilotSealedImportSelection = {
    confirm: (request) => options.selection.confirm(request),
    disable: (request) => options.selection.disable(request),
    abandon: (identity) => options.selection.abandon(identity),
    async prepare(identity, predecessor): Promise<boolean> {
      const expected = reading;
      if (!(await options.selection.prepare(identity, predecessor)))
        return false;
      try {
        return (
          expected !== null && (await options.legacyGeneration()) === expected
        );
      } catch {
        return false;
      }
    },
  };

  function fromSource(identity: MigrationIdentity): boolean {
    return (
      identity.brand === source.brand &&
      identity.sourceFlavor === source.sourceFlavor &&
      identity.sourceMode === source.sourceMode &&
      identity.slot === COPILOT_MIGRATION_SLOT
    );
  }
  function admitted(): boolean {
    if (stopped) return false;
    try {
      const b = state.read().binding;
      return !!b && fromSource(b.identity);
    } catch {
      return false;
    }
  }
  function createControls(): CopilotImportControls {
    return createCopilotImportControls({
      state,
      admitted,
      selection,
      closeAdmission: () => options.closeAdmission(),
      published: (head) => options.published(head),
    });
  }
  let controls = createControls();
  async function retire(operationId: string): Promise<void> {
    const retiring = controls;
    try {
      await retiring.cancel(operationId);
    } finally {
      retiring.stop();
      if (!stopped) controls = createControls();
    }
  }
  function epochOpen(): boolean {
    try {
      return epoch.state() === 'open';
    } catch {
      return false;
    }
  }
  function context(attempt: SeedAttempt): MigrationAttemptContext {
    return {
      attemptId: attempt.id,
      epoch: attempt.epoch,
      source: {
        flavorId: attempt.identity.sourceFlavor,
        secureMode: attempt.identity.sourceMode,
      },
      generation: attempt.identity.generation,
    };
  }

  function barred(generation: string): boolean {
    const { binding: b, controls: records } = state.read();
    if (b?.identity.generation === generation)
      return b.phase === 'cancelling' || b.phase === 'retired';
    return records.some((c) => c.identity.generation === generation);
  }

  function seedIdentity(generation: string): MigrationIdentity {
    return {
      brand: source.brand,
      build: source.build,
      sourceFlavor: source.sourceFlavor,
      sourceMode: source.sourceMode,
      slot: COPILOT_MIGRATION_SLOT,
      generation,
    };
  }
  function unbound(attempt: MigrationAttempt, generation: string): boolean {
    const { identity } = attempt;
    return (
      attempt.id === state.migration.read().head.attemptId &&
      attempt.disposition !== 'cancelled' &&
      identity.generation === generation &&
      fromSource(identity) &&
      attempt.epoch >= state.read().migrationEpoch &&
      state.migration.resolveExact(attempt.id).kind === 'not_accepted'
    );
  }
  function seedable(generation: string): boolean {
    return !state.migration
      .read()
      .attempts.some(
        (a) => a.identity.generation === generation && !unbound(a, generation),
      );
  }

  function accepted(b: CopilotImportBinding): boolean {
    const attempt = state.migration
      .read()
      .attempts.find((a) => a.id === b.attemptId);
    return !attempt || attempt.destination !== null;
  }

  function admit(generation: string): Admission {
    const bundle = state.read();
    const b = bundle.binding;
    const occupied: Admission = { kind: 'answer', result: refused('occupied') };
    const unresolved: Admission = {
      kind: 'answer',
      result: { kind: 'unresolved' },
    };
    if (barred(generation)) return occupied;
    if (b?.identity.generation === generation)
      return { kind: 'resume', binding: b };
    if (
      !seedable(generation) ||
      bundle.authority.head ||
      bundle.authority.removal
    )
      return occupied;
    if (b?.phase === 'cancelling') return unresolved;
    const live = b && b.phase !== 'retired' ? b : null;
    if (live && accepted(live)) return unresolved;
    if (
      (b && accepted(b)) ||
      state.migration.read().attempts.some((a) => a.destination !== null)
    )
      return occupied;
    if (live)
      return fromSource(live.identity)
        ? { kind: 'replace', operationId: live.operationId }
        : occupied;
    if (bundle.authority.mutation || state.migration.entryPin() !== null)
      return occupied;
    const journal = state.migration.read();
    const held = journal.attempts.find((a) => a.id === journal.head.attemptId);
    if (held && !fromSource(held.identity)) return occupied;
    return { kind: 'seed' };
  }

  function seedAttempt(generation: string): SeedAttempt | 'occupied' {
    const bundle = state.read();
    const journal = state.migration.read();
    const held = journal.attempts.find((a) => a.id === journal.head.attemptId);
    if (held) {
      if (state.migration.resolveExact(held.id).kind !== 'not_accepted')
        return 'occupied';
      if (unbound(held, generation)) return held;
    }
    if (held)
      state.migration.supersede(
        Math.max(journal.head.epoch, bundle.migrationEpoch) + 1,
        'seed-import-superseded',
      );
    return state.migration.prepare(
      seedIdentity(generation),
      Math.max(state.migration.read().head.epoch, bundle.migrationEpoch),
    );
  }

  async function supply(
    request: CopilotSealedImportRequest,
    plain: Uint8Array,
    account: CopilotVaultAccount,
  ): Promise<CopilotSealedImportResult> {
    const admission = admit(request.generation);
    if (admission.kind === 'answer') return admission.result;
    if (admission.kind === 'replace') {
      await retire(admission.operationId);
      return { kind: 'unresolved' };
    }
    let attempt: SeedAttempt;
    let predecessorGeneration = request.predecessorGeneration;
    if (admission.kind === 'resume') {
      if (controls.current()) return { kind: 'published' };
      const recovered = await controls.recover();
      if (recovered !== 'resupply') return { kind: recovered };
      const b = admission.binding;
      attempt = {
        id: b.attemptId,
        epoch: b.migrationEpoch,
        identity: b.identity,
      };
      predecessorGeneration = b.predecessorGeneration;
    } else {
      const seeded = seedAttempt(request.generation);
      if (seeded === 'occupied') return refused('occupied');
      attempt = seeded;
    }
    const ctx = context(attempt);
    const idempotencyKey = state.migration.importKey(attempt.id);
    await controls.begin({
      ...ctx,
      idempotencyKey,
      account,
      predecessorGeneration,
    });
    await controls.import({
      ...ctx,
      idempotencyKey,
      value: plain,
      isCurrent: epochOpen,
    });
    state.migration.reconcile(attempt.id, attempt.epoch);
    state.migration.select(attempt.id, attempt.epoch);
    await controls.finalize(ctx);
    return { kind: 'published' };
  }

  async function importOnce(
    request: CopilotSealedImportRequest,
  ): Promise<CopilotSealedImportResult> {
    if (!epochOpen()) return refused('denied');
    let generation: string | null;
    try {
      generation = await options.legacyGeneration();
    } catch {
      return refused('stale');
    }
    if (generation === null || generation !== request.generation)
      return refused('stale');
    if (stopped) return refused('busy');
    let plain: Uint8Array;
    try {
      plain = epoch.unseal(
        COPILOT_MIGRATION_SLOT,
        request.generation,
        request.envelope,
      );
    } catch {
      return refused('denied');
    }
    try {
      let account: CopilotVaultAccount;
      try {
        const grant = CopilotVaultGrantSchema.parse(
          JSON.parse(
            Buffer.from(
              plain.buffer,
              plain.byteOffset,
              plain.byteLength,
            ).toString('utf8'),
          ),
        );
        account = { host: grant.host, login: grant.login, id: grant.id };
      } catch {
        return refused('denied');
      }
      reading = generation;
      try {
        return await supply(request, plain, account);
      } catch {
        return { kind: 'unresolved' };
      }
    } finally {
      reading = null;
      plain.fill(0);
    }
  }

  return {
    async importSealed(request): Promise<CopilotSealedImportResult> {
      if (busy || stopped) return refused('busy');
      busy = true;
      try {
        return await importOnce(request);
      } finally {
        busy = false;
      }
    },
    async recover(): Promise<'resupply' | 'published' | 'unresolved'> {
      if (busy || stopped) return 'unresolved';
      busy = true;
      try {
        const b = state.read().binding;
        if (b?.phase === 'cancelling') await retire(b.operationId);
        else if (b && b.phase !== 'retired') return await controls.recover();
        return 'resupply';
      } catch {
        return 'unresolved';
      } finally {
        busy = false;
      }
    },
    current: (): boolean => !stopped && controls.current(),
    stop(): void {
      stopped = true;
      controls.stop();
    },
  };
}
