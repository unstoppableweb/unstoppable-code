import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { PlatformSecureFileServices } from '@canopy/core-runtime';
import type { CopilotLocalHostOptions } from '@canopy/copilot-recipient/local-host';
import {
  createCopilotVaultGrantAuthority,
  copilotGrantLifetime,
  createCopilotMigrationUse,
  type CopilotGrantAuthorityOptions,
  type CopilotPilotInitialization,
  type CopilotPilotState,
  type CopilotSelectionPreferences,
  type CopilotSelectionReceiptPort,
  type CopilotSelectionRepository,
  type CopilotUseCompletion,
  type CopilotVaultGrant,
  type CopilotGrantResult,
  type CopilotVaultGrantAuthority,
  CopilotAuthorityRecordSchema,
  type CopilotAuthorityRecord,
} from '@canopy/core-runtime/node/vault';
import {
  createCopilotLocalRecipientHost,
  type CopilotLocalRuntime,
  type CopilotRecipientBinding,
  type CopilotProcessOwner,
} from '@canopy/copilot-recipient/local-host';
import { openCopilotLocalChannel } from '@canopy/copilot-recipient/local-channel';
import {
  CopilotLocalFrameSchema,
  type CopilotRecipientAudience,
  type CopilotRecipientPurpose,
  type CopilotRecipientOutcome,
  type CopilotRecipientResult,
} from '@canopy/protocol/copilot-recipient';
import type { CopilotSelectionIdentity } from '@canopy/protocol/copilot-selection';
import type { DaemonPreferenceDocument } from './preferences';

const owners = new WeakSet<object>();
type Selection = CopilotGrantAuthorityOptions['selection'] & {
  abandon(identity: CopilotSelectionIdentity): Promise<void>;
  prepare(
    identity: CopilotSelectionIdentity,
    expectedGeneration: string | null,
    /** The nonce P4 minted with a lineage setup intent; absent lets the host mint one. */
    pinGeneration?: string,
  ): Promise<boolean>;
};
export type CopilotProbeFailure = 'network' | 'policy' | 'no-access';
export interface CopilotVaultPilotOptions extends Omit<
  CopilotGrantAuthorityOptions,
  'probe' | 'recipient' | 'selection'
> {
  completed?: CopilotLocalHostOptions['completed'];
  capable(): boolean;
  /** Trusted boot recovery; the existing receipt reaper, never a credential recovery port. */
  recoverRuntimeReceipts?(): Promise<void>;
  /** Stable trusted receipt-directory owner across wrappers/families; absent uses the host's default namespace. */
  runtimeReceiptOwner?: object;
  /** Qualification handoff's synchronous P1/binding/host/publication agreement; absent for P6 setup. */
  qualificationAdmission?(): boolean;
  selection: Selection;
  /** Forward this setup override, or the projected launch owner, to the runtime spawner. */
  start(
    policyKey: string | undefined,
    signal: AbortSignal,
    owner?: CopilotProcessOwner,
  ): Promise<CopilotLocalRuntime>;
  classifyProbeFailure(error: unknown): CopilotProbeFailure;
}
type CopilotPilotSetupResult = (
  | CopilotGrantResult
  | { kind: 'probe-failed'; reason: CopilotProbeFailure }
) & { readonly setupOperationId?: string };
export interface CopilotVaultPilot {
  readonly authority: CopilotVaultGrantAuthority;
  recoverRuntimeReceipts(): Promise<void>;
  demand(): Promise<CopilotGrantResult>;
  removePending(operationId: string): Promise<CopilotGrantResult>;
  setup(
    grant: CopilotVaultGrant,
    expectedPinGeneration: string | null,
    signal?: AbortSignal,
  ): Promise<CopilotPilotSetupResult>;
  open(
    purpose: CopilotRecipientPurpose,
    audience: CopilotRecipientAudience,
    policyKey: string | undefined,
    write: (encoded: string) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<{
    opened: CopilotRecipientOutcome;
    receive(encoded: string): Promise<void>;
    disconnect(): void;
  }>;
  revoke(): void;
  reopen(): void;
  quiesce(): Promise<void>;
  close(): void;
}
/** Internal trusted composition. No daemon entrypoint or grant is selected by this factory. */
export function createCopilotVaultPilot(
  options: CopilotVaultPilotOptions,
): CopilotVaultPilot {
  if (owners.has(options.journal))
    throw new Error('Copilot authority is already composed.');
  owners.add(options.journal);
  const hosts = new Set<ReturnType<typeof createCopilotLocalRecipientHost>>();
  let publication = 0;
  let closed = false;
  let expectedSelection: string | null = null;
  let settingUp = false;
  let revoked = false;
  let setupExpiry = 0;
  let setupSignal: AbortSignal | undefined;
  let probeFailure: CopilotProbeFailure | undefined;
  const lifetime = copilotGrantLifetime(options);
  function recoverRuntimeReceipts(): Promise<void> {
    if (closed || lifetime.closed())
      return Promise.reject(new Error('Copilot runtime is unavailable.'));
    return lifetime.recoverReceipts(
      options.runtimeReceiptOwner,
      options.recoverRuntimeReceipts?.bind(options),
    );
  }
  function revoke(): void {
    publication++;
    for (const host of hosts) host.recipient.revoke();
  }
  let observed: CopilotAuthorityRecord | undefined;
  let observedSequence = -1;
  function observe(record: CopilotAuthorityRecord): void {
    const validated = CopilotAuthorityRecordSchema.parse(record);
    if (validated.sequence >= observedSequence) {
      observed = validated;
      observedSequence = validated.sequence;
    }
  }
  const authority = createCopilotVaultGrantAuthority({
    ...options,
    familyLifetime:
      options.familyLifetime ??
      (options.journal.lifetime?.familyId ? undefined : options.journal),
    journal: {
      ...options.journal,
      async read() {
        try {
          const record = await options.journal.read();
          observe(record);
          return record;
        } catch (error) {
          observed = undefined;
          throw error;
        }
      },
      async compareExchange(sequence, next) {
        const committed = await options.journal.compareExchange(sequence, next);
        if (committed) observe(next);
        return committed;
      },
    },
    recipient: {
      admitted: (handle, head, generation) =>
        [...hosts].some((host) =>
          host.recipient.admitted(handle, head, generation),
        ),
      deliver(handle, access, expiresAt) {
        // Delivery is synchronous; a handle belongs to exactly one private host.
        let delivered = false;
        for (const host of hosts) {
          const binding = snapshot();
          if (
            binding &&
            host.recipient.admitted(handle, binding.head, binding.generation)
          ) {
            host.recipient.deliver(handle, access, expiresAt);
            delivered = true;
            break;
          }
        }
        if (!delivered) throw new Error('Copilot recipient unavailable.');
      },
      revoke,
    },
    probe: async (access, account, signal) => {
      signal = AbortSignal.any([signal, ...(setupSignal ? [setupSignal] : [])]);
      const state = await options.journal.read();
      const mutation = state.mutation;
      if (
        !mutation ||
        mutation.kind !== 'create' ||
        mutation.origin !== 'setup' ||
        closed
      )
        throw new Error('Copilot setup is unavailable.');
      const setupIdentity: CopilotSelectionIdentity = {
        operationId: mutation.operationId,
        epoch: mutation.epoch,
        account,
        origin: 'setup',
      };
      const ownedSignal = lifetime.setupSignal(setupIdentity);
      if (!ownedSignal) throw new Error('Copilot setup is unavailable.');
      signal = AbortSignal.any([signal, ownedSignal]);
      const witness = state.setupLineage;
      const pinGeneration =
        witness &&
        (witness.phase === 'creating' || witness.phase === 'cancelling') &&
        witness.successor.operationId === mutation.operationId &&
        witness.successor.epoch === mutation.epoch &&
        witness.successorGeneration !== null
          ? witness.successorGeneration
          : undefined;
      if (
        !(await options.selection.prepare(
          setupIdentity,
          expectedSelection,
          pinGeneration,
        ))
      )
        throw new Error('Copilot setup was superseded.');
      if (
        lifetime.closed() ||
        signal.aborted ||
        lifetime.setupSignal(setupIdentity) !== ownedSignal
      )
        throw new Error('Copilot setup was superseded.');
      const captured = publication;
      const head = {
        ...mutation,
        pin: {
          ref: { vaultId: 'setup', entryId: mutation.operationId },
          revision: 1,
        },
      };
      const host = createCopilotLocalRecipientHost({
        capable: () => options.capable(),
        current: () =>
          !closed &&
          !lifetime.closed() &&
          !signal.aborted &&
          publication === captured &&
          lifetime.setupSignal(setupIdentity) === ownedSignal,
        start: async (runtimeSignal) => {
          await recoverRuntimeReceipts();
          runtimeSignal.throwIfAborted();
          if (
            closed ||
            lifetime.closed() ||
            signal.aborted ||
            publication !== captured ||
            lifetime.setupSignal(setupIdentity) !== ownedSignal
          )
            throw new Error('Copilot runtime is unavailable.');
          const runtime = await options.start(undefined, runtimeSignal, {
            kind: 'discovery',
            id: 'copilot-setup-probe',
          });
          return {
            ...runtime,
            async execute(purpose, context): Promise<CopilotRecipientResult> {
              try {
                return await runtime.execute(purpose, context);
              } catch (error) {
                probeFailure = options.classifyProbeFailure(error);
                throw new Error('Copilot entitlement probe failed.');
              }
            },
          };
        },
        present: (handle) => {
          host.recipient.deliver(
            handle,
            access,
            Math.min(setupExpiry, (options.now ?? Date.now)() + 30_000),
          );
          return Promise.resolve();
        },
      });
      hosts.add(host);
      const abortHost = (): void => host.recipient.revoke();
      signal.addEventListener('abort', abortHost, { once: true });
      if (signal.aborted) abortHost();
      let outcome: unknown;
      const channel = await openCopilotLocalChannel(
        host,
        {
          head,
          authorityGeneration: 0,
          publicationGeneration: captured,
          purpose: 'setup-probe',
          audience: { kind: 'create', operationId: mutation.operationId },
          deadline: performance.now() + 30_000,
        },
        (encoded) => {
          const frame = CopilotLocalFrameSchema.parse(JSON.parse(encoded));
          if (frame.kind === 'response') outcome = frame.outcome;
          return Promise.resolve();
        },
      );
      const abort = (): void => channel.disconnect();
      signal.addEventListener('abort', abort, { once: true });
      try {
        signal.throwIfAborted();
        if (channel.opened.kind !== 'opened')
          throw new Error('Copilot setup is unavailable.');
        await channel.receive(
          JSON.stringify({
            requestId: 1,
            command: {
              version: 1,
              kind: 'run',
              handle: channel.opened.handle,
              generation: captured,
              purpose: 'setup-probe',
              audience: { kind: 'create', operationId: mutation.operationId },
            },
          }),
        );
        const frame = CopilotLocalFrameSchema.parse({
          kind: 'response',
          requestId: 1,
          outcome,
        });
        if (
          frame.kind !== 'response' ||
          frame.outcome.kind !== 'completed' ||
          frame.outcome.result.kind !== 'setup-probe'
        )
          throw new Error('Copilot entitlement probe failed.');
      } finally {
        signal.removeEventListener('abort', abort);
        signal.removeEventListener('abort', abortHost);
        channel.disconnect();
        host.close();
        hosts.delete(host);
      }
    },
  });
  lifetime.onQuiesce(() => {
    closed = true;
    revoke(); // Reuse local-host cancellation for active work and pending starts.
  });
  function snapshot():
    | { head: NonNullable<CopilotAuthorityRecord['head']>; generation: number }
    | undefined {
    if (options.qualificationAdmission && !options.qualificationAdmission())
      return undefined;
    const generation = authority.recipientGeneration();
    return generation !== undefined && observed?.head && !observed.removal
      ? { head: observed.head, generation }
      : undefined;
  }
  return Object.freeze({
    authority,
    recoverRuntimeReceipts,
    demand: () => authority.demand(),
    removePending: (operationId: string) =>
      authority.removePending(operationId),
    async setup(
      grant: CopilotVaultGrant,
      expectedPinGeneration: string | null,
      signal: AbortSignal = new AbortController().signal,
    ): Promise<CopilotPilotSetupResult> {
      if (closed || lifetime.closed() || settingUp)
        return { kind: 'blocked', reason: 'busy' };
      settingUp = true;
      setupExpiry = Date.parse(grant.accessTokenExpiresAt);
      setupSignal = signal;
      let setupOperationId: string | undefined;
      expectedSelection = expectedPinGeneration;
      probeFailure = undefined;
      try {
        const result = await authority.create(
          grant,
          'setup',
          (operationId) => {
            setupOperationId = operationId;
          },
          signal,
        );
        const outcome: CopilotPilotSetupResult = probeFailure
          ? { kind: 'probe-failed', reason: probeFailure }
          : result;
        return setupOperationId &&
          (outcome.kind === 'blocked' || outcome.kind === 'probe-failed')
          ? { ...outcome, setupOperationId }
          : outcome;
      } catch {
        return { kind: 'blocked', reason: 'unavailable', setupOperationId };
      } finally {
        settingUp = false;
        setupSignal = undefined;
      }
    },
    async open(
      purpose: CopilotRecipientPurpose,
      audience: CopilotRecipientAudience,
      policyKey: string | undefined,
      write: (encoded: string) => Promise<void>,
      signal?: AbortSignal,
    ) {
      signal?.throwIfAborted();
      if (closed || purpose === 'setup-probe' || hosts.size >= 32)
        throw new Error('Copilot runtime is unavailable.');
      await authority.status();
      signal?.throwIfAborted();
      const admittedSnapshot = snapshot();
      if (!admittedSnapshot) throw new Error('Copilot runtime is unavailable.');
      const captured = publication;
      const binding: CopilotRecipientBinding = {
        head: admittedSnapshot.head,
        authorityGeneration: admittedSnapshot.generation,
        publicationGeneration: captured,
        audience,
        purpose,
        deadline: performance.now() + 120_000,
      };
      const host = createCopilotLocalRecipientHost({
        capable: () => options.capable(),
        start: async (signal) => {
          await recoverRuntimeReceipts();
          signal.throwIfAborted();
          const live = snapshot();
          if (
            closed ||
            publication !== captured ||
            !live ||
            live.generation !== binding.authorityGeneration ||
            live.head.epoch !== binding.head.epoch
          )
            throw new Error('Copilot runtime is unavailable.');
          return options.start(policyKey, signal);
        },
        current: (candidate) => {
          const live = snapshot();
          return (
            !closed &&
            !!live &&
            candidate.authorityGeneration === live.generation &&
            captured === publication &&
            candidate.head.epoch === live.head.epoch &&
            candidate.head.account.id === live.head.account.id &&
            candidate.head.account.host === live.head.account.host &&
            candidate.head.pin.ref.vaultId === live.head.pin.ref.vaultId &&
            candidate.head.pin.ref.entryId === live.head.pin.ref.entryId
          );
        },
        present: (handle, epoch) => authority.present(handle, epoch),
        completed: options.completed,
      });
      hosts.add(host);
      const cancel = (): void => host.close();
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      try {
        const channel = await openCopilotLocalChannel(host, binding, write);
        return {
          ...channel,
          disconnect(): void {
            signal?.removeEventListener('abort', cancel);
            channel.disconnect();
            host.close();
            hosts.delete(host);
          },
        };
      } catch {
        signal?.removeEventListener('abort', cancel);
        host.close();
        hosts.delete(host);
        throw new Error('Copilot runtime is unavailable.');
      }
    },
    revoke(): void {
      revoked = true;
      authority.revoke();
    },
    reopen(): void {
      if (!closed && revoked) {
        revoked = false;
        authority.reopen();
      }
    },
    close(): void {
      closed = true;
      void authority.quiesce();
      for (const host of hosts) host.close();
      hosts.clear();
    },
    quiesce(): Promise<void> {
      closed = true;
      return authority.quiesce();
    },
  });
}

function selectionKeys(
  preferences: CopilotSelectionPreferences,
): CopilotSelectionPreferences {
  return {
    copilotVaultSelection: preferences.copilotVaultSelection,
    copilotAccount: preferences.copilotAccount,
    copilotEnabled: preferences.copilotEnabled,
  };
}

/**
 * CAN-10637 (q-4 b): the Copilot selection receipt's three keys in the
 * daemon's own preferences document. No document, or one whose authority
 * isn't readable, fails closed, as main's served defaults do.
 */
export function daemonCopilotSelectionRepository(
  document: () => DaemonPreferenceDocument | undefined,
): CopilotSelectionRepository {
  function held(): DaemonPreferenceDocument {
    const current = document();
    if (!current) throw new Error('Copilot runtime is unavailable.');
    return current;
  }
  return {
    async read() {
      const read = await held().readTyped();
      if (read.authority !== 'ok' && read.authority !== 'absent')
        throw new Error('Copilot runtime is unavailable.');
      return selectionKeys(read.preferences);
    },
    async update(updater) {
      const { next } = await held().updateTyped((latest) =>
        updater(selectionKeys(latest)),
      );
      return selectionKeys(next);
    },
  };
}

/** Main's qualification handoff control, under the data root (CAN-4513 P9). */
const COPILOT_HANDOFF_FOLDER = 'copilot-qualification';
const COPILOT_HANDOFF_CONTROL = 'handoff-control.v1.json';

function absent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/**
 * How the pilot journal opens when the vault has none yet. Only an absent
 * handoff control is a fresh vault; anything else, an unreadable path or a
 * handoff folder that isn't a real, owner-only directory included, opens
 * only an existing journal.
 */
export function daemonCopilotPilotInitialization(
  dataRoot: string,
  secureFiles: Pick<PlatformSecureFileServices, 'permissions'>,
): () => Promise<CopilotPilotInitialization> {
  const folder = join(dataRoot, COPILOT_HANDOFF_FOLDER);
  const path = join(folder, COPILOT_HANDOFF_CONTROL);
  const fresh = { kind: 'initialize-unused', hostFence: 'absent' } as const;
  return async () => {
    // lstat, as main's reader: a symlinked folder is never followed to ENOENT.
    // Main's reader refuses a folder that isn't owner-only before it looks
    // for the control, so a missing control there proves nothing either.
    try {
      if (!(await lstat(folder)).isDirectory()) return { kind: 'existing' };
      const permission = await secureFiles.permissions({
        path: folder,
        kind: 'directory',
        mode: 'owner-only',
        action: 'verify',
      });
      if (permission.state !== 'private') return { kind: 'existing' };
    } catch (error) {
      return absent(error) ? fresh : { kind: 'existing' };
    }
    try {
      await lstat(path);
    } catch (error) {
      if (absent(error)) return fresh;
    }
    return { kind: 'existing' };
  };
}

/** The provider side trusted composition supplies (C2's production sources). */
export interface DaemonCopilotPilotRuntime {
  readonly start: CopilotVaultPilotOptions['start'];
  capable(): boolean;
  readonly classifyProbeFailure: CopilotVaultPilotOptions['classifyProbeFailure'];
  readonly refresh: CopilotVaultPilotOptions['refresh'];
  readonly recoverRuntimeReceipts?: CopilotVaultPilotOptions['recoverRuntimeReceipts'];
}

export type DaemonCopilotPilotVerification =
  | 'verified'
  | 'unverified'
  | 'not-ready';

export interface DaemonCopilotPilotHandle {
  readonly pilot: CopilotVaultPilot;
  /**
   * The published import's use probe: one fresh model discovery through the
   * pilot, recorded as the attempt's use. Single-flight (a call joins a run
   * in flight); never throws.
   */
  verify(): Promise<DaemonCopilotPilotVerification>;
  /**
   * The import published (or recovery republished) the grant: reopens the
   * pilot's recipient admission and starts the use probe behind the reply.
   * Nothing once stopped.
   */
  published(): void;
  /**
   * Revokes recipient admission, which cancels a use probe in flight, and
   * settles when that probe has. Nothing reopens or probes afterwards.
   */
  stop(): Promise<void>;
}

/**
 * CAN-10637: the daemon's Copilot vault pilot over the one pilot state the
 * vault issues, and its use probe. Composes nothing else; the caller wires
 * the import's publication to it.
 */
export function composeDaemonCopilotPilot(options: {
  readonly state: CopilotPilotState;
  readonly repository: CopilotVaultPilotOptions['repository'];
  readonly probeKeyIfDue: CopilotVaultPilotOptions['probeKeyIfDue'];
  readonly selection: CopilotSelectionReceiptPort;
  /** Tests only: stands for a new process (the default is this one). */
  readonly processLifetime?: object;
  readonly runtime: DaemonCopilotPilotRuntime;
  /** Whether the import's publication is current. */
  current(): boolean;
}): DaemonCopilotPilotHandle {
  const { state, runtime } = options;
  let report: ((evidence: CopilotUseCompletion) => void) | undefined;
  const pilot = createCopilotVaultPilot({
    journal: state.journal,
    repository: options.repository,
    writer: () => Promise.resolve(state.writer),
    probeKeyIfDue: options.probeKeyIfDue,
    refresh: (grant, signal) => runtime.refresh(grant, signal),
    selection: options.selection,
    ...(options.processLifetime && {
      processLifetime: options.processLifetime,
    }),
    capable: () => runtime.capable(),
    classifyProbeFailure: (error) => runtime.classifyProbeFailure(error),
    start: (policyKey, signal, owner) =>
      runtime.start(policyKey, signal, owner),
    ...(runtime.recoverRuntimeReceipts && {
      recoverRuntimeReceipts: (): Promise<void> =>
        runtime.recoverRuntimeReceipts?.() ?? Promise.resolve(),
    }),
    completed: (evidence) => report?.(evidence),
  });
  // Closed until an import or recovery has revalidated and published the
  // persisted grant: a restart never admits a recipient on its own.
  pilot.revoke();
  let stopped = false;
  const use = createCopilotMigrationUse({
    state,
    current: () => options.current(),
    async discoverModels(operationId, completed): Promise<void> {
      // Only this operation's completion is evidence.
      report = (evidence): void => {
        if (evidence.binding.audience.operationId === operationId)
          completed(evidence);
      };
      try {
        const audience = { kind: 'create' as const, operationId };
        const channel = await pilot.open('models', audience, undefined, () =>
          Promise.resolve(),
        );
        try {
          if (channel.opened.kind !== 'opened')
            throw new Error('Copilot runtime is unavailable.');
          await channel.receive(
            JSON.stringify({
              requestId: 1,
              command: {
                version: 1,
                kind: 'run',
                handle: channel.opened.handle,
                generation: channel.opened.generation,
                purpose: 'models',
                audience,
              },
            }),
          );
        } finally {
          channel.disconnect();
        }
      } finally {
        report = undefined;
      }
    },
  });
  async function verifyOnce(): Promise<DaemonCopilotPilotVerification> {
    if (stopped || !options.current()) return 'not-ready';
    const { binding: b, authority } = state.read();
    // Disconnect clears the authority head; the attempt's record outlives it.
    if (
      !b ||
      b.phase !== 'published' ||
      !authority.head ||
      authority.removal ||
      authority.head.epoch !== b.accountEpoch
    )
      return 'not-ready';
    const journal = state.migration.read();
    const attempt = journal.attempts.find((a) => a.id === b.attemptId);
    if (
      !attempt ||
      journal.head.attemptId !== attempt.id ||
      journal.head.authority !== 'vault'
    )
      return 'not-ready';
    const resolved = state.migration.resolve(attempt.id);
    if (attempt.state === 'verified' || attempt.state === 'legacy_deleted')
      return resolved.kind === 'committed' ? 'verified' : 'not-ready';
    if (attempt.state !== 'imported_unverified') return 'not-ready';
    if (resolved.kind !== 'committed') return 'unverified';
    const used = await use.use({
      attemptId: attempt.id,
      epoch: attempt.epoch,
      source: {
        flavorId: attempt.identity.sourceFlavor,
        secureMode: attempt.identity.sourceMode,
      },
      generation: attempt.identity.generation,
      pin: resolved.pin,
      successorKeys: resolved.successorKeys,
    });
    if (used.kind !== 'used') return 'unverified';
    state.migration.recordUse(attempt.id, attempt.epoch, used.receipt);
    return 'verified';
  }
  let running: Promise<DaemonCopilotPilotVerification> | undefined;
  function verify(): Promise<DaemonCopilotPilotVerification> {
    if (stopped) return running ?? Promise.resolve('not-ready');
    running ??= verifyOnce()
      .catch((): DaemonCopilotPilotVerification => 'unverified')
      .finally(() => {
        running = undefined;
      });
    return running;
  }
  return Object.freeze({
    pilot,
    verify,
    published(): void {
      if (stopped) return;
      pilot.reopen();
      void verify();
    },
    async stop(): Promise<void> {
      stopped = true;
      pilot.revoke();
      await running;
    },
  });
}
