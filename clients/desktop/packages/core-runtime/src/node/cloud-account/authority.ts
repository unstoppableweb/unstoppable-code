import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseAuthoritativeOrganizationSnapshot } from '@canopy/protocol/canopy-server/account-snapshot';
import type {
  CloudAccountCustody,
  CloudAccountCustodyCommit,
  CloudAccountCustodyDocument,
  CloudAccountCustodyPin,
  CloudAccountCustodyUnavailable,
  CloudAccountProvenance,
} from './custody';
import { withConnectReceipt } from './custody';
import { organizationMembershipIds } from './organization-loss';
import {
  cloudAccountDiffersBeyondUpdatedAt,
  hasCloudAccountCredential,
  hasCloudAccountIdentityChanged,
  isGuestCloudAccount,
  matchesCloudAccountTransition,
  readCloudAccountRecord,
  withoutCloudAccountDaemonIssuer,
  type CloudAccountEntryJson,
  type CloudAccountRecord,
} from './record';
import {
  CloudAccountOperationQueue,
  CloudAccountOperationQueueTimeoutError,
  CloudAccountSessionStatus,
  type CloudAccountSessionProbe,
} from './session';

export type CloudAccountAuthorityFailure =
  | { readonly kind: 'inactive' }
  | {
      readonly kind: 'unavailable';
      readonly reason:
        | CloudAccountCustodyUnavailable
        | 'outcome_unknown'
        | 'busy';
    };

export interface CloudAccountAuthoritySnapshot {
  readonly record: CloudAccountRecord | null;
  readonly credentialGeneration: number;
  readonly sessionExpired: boolean;
  readonly provenance?: CloudAccountProvenance;
  readonly credentialRefused?: true;
  readonly policyUnavailable?: true;
}

export type CloudAccountAuthorityRead =
  | ({ readonly kind: 'ok' } & CloudAccountAuthoritySnapshot)
  | CloudAccountAuthorityFailure;

export type CloudAccountRefreshSaveResult =
  | {
      readonly kind: 'saved';
      readonly record: CloudAccountRecord;
      readonly changed: boolean;
    }
  | { readonly kind: 'superseded'; readonly record: CloudAccountRecord | null }
  | { readonly kind: 'invalid' }
  | CloudAccountAuthorityFailure;

export type CloudAccountRejectionResult =
  | { readonly kind: 'recorded' }
  | { readonly kind: 'stale' }
  | CloudAccountAuthorityFailure;

export type CloudAccountResetResult =
  | { readonly kind: 'not-needed'; readonly record: CloudAccountRecord | null }
  | { readonly kind: 'reset' }
  | CloudAccountAuthorityFailure;

export type CloudAccountProvisionResult =
  | {
      readonly kind: 'provisioned' | 'unchanged' | 'cleared';
      readonly credentialGeneration: number;
    }
  | { readonly kind: 'superseded' }
  | { readonly kind: 'invalid' }
  | CloudAccountAuthorityFailure;

export type { CloudAccountSessionProbe };

export interface CloudAccountChangeNotice {
  readonly probe?: CloudAccountSessionProbe;
}

export interface CloudAccountAuthorityEvents {
  onChange?(record: CloudAccountRecord | null): void;
  onConfirm?(probe?: CloudAccountSessionProbe): void;
  onSessionStatus?(): void;
}

export interface CloudAccountAuthority {
  read(options?: {
    readonly settleMutations?: boolean;
  }): Promise<CloudAccountAuthorityRead>;
  onCustodyInvalidated?(listener: () => void): () => void;
  onAccountChanged(
    listener: (notice?: CloudAccountChangeNotice) => void,
  ): () => void;
  beginProbe(): CloudAccountSessionProbe;
  isProbeSuperseded(probe: CloudAccountSessionProbe): boolean;
  provision(
    entry: CloudAccountEntryJson | null,
    expectedCredentialDigest: string | null,
    signal: AbortSignal | undefined,
    expectedCredentialGeneration: number,
    credentialRejected?: boolean,
  ): Promise<CloudAccountProvisionResult>;
  connectVerified(input: {
    readonly commandId: string;
    readonly credentialDigest: string;
    readonly replace: boolean;
    readonly signal: AbortSignal;
    readonly admit?: (previous: CloudAccountRecord | null) => boolean;
    readonly verify: (
      previous: CloudAccountRecord | null,
      credentialGeneration: number,
      probe: CloudAccountSessionProbe,
      signal: AbortSignal,
    ) => Promise<CloudAccountEntryJson>;
    readonly onCommitted?: () => void;
  }): Promise<
    | CloudAccountProvisionResult
    | { readonly kind: 'guest-protected' }
    | { readonly kind: 'credential-rejected' }
    | { readonly kind: 'refused' }
  >;
  saveIfUnchanged(
    entry: CloudAccountEntryJson,
    expected: CloudAccountRecord,
    options?: {
      readonly probe?: CloudAccountSessionProbe;
      readonly organizationsRefreshed?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<CloudAccountRefreshSaveResult>;
  applyProbeResult(
    expected: CloudAccountRecord,
    probe: CloudAccountSessionProbe,
    outcome: 'accepted' | 'rejected' | 'forbidden' | 'unknown',
    signal?: AbortSignal,
  ): Promise<CloudAccountRejectionResult>;
  isCredentialRefused(credentialGeneration: number, apiKey?: string): boolean;
  recordCredentialRejected(
    credentialGeneration: number,
    outcome?: 'rejected' | 'forbidden' | 'unknown',
    probe?: CloudAccountSessionProbe,
  ): Promise<CloudAccountRejectionResult>;
  resetUnreadable(signal?: AbortSignal): Promise<CloudAccountResetResult>;
  withAccountFence<T>(operation: () => Promise<T>): Promise<T>;
}

type Held =
  | {
      readonly kind: 'ok';
      readonly document: CloudAccountCustodyDocument;
      readonly pin: CloudAccountCustodyPin;
    }
  | CloudAccountAuthorityFailure;

export function cloudAccountCredentialDigest(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex');
}

function failure(
  commit: CloudAccountCustodyCommit,
): CloudAccountAuthorityFailure {
  if (commit.kind === 'unavailable')
    return { kind: 'unavailable', reason: commit.reason };
  return { kind: 'unavailable', reason: 'outcome_unknown' };
}

function rejectionError(reason: unknown, message: string): Error {
  return reason instanceof Error ? reason : new Error(message);
}

export function cloudAccountSnapshotProvenance(
  record: CloudAccountRecord,
  credentialGeneration: number,
): CloudAccountProvenance {
  const identified = record.accountId !== null;
  const membership =
    identified &&
    record.entry.organizationsVerified === true &&
    parseAuthoritativeOrganizationSnapshot(record.entry.organizations) !== null;
  return {
    credentialGeneration,
    credential:
      record.entry.modelPolicyVerified === true && membership
        ? 'accepted'
        : 'unknown',
    membership,
    policy:
      identified &&
      record.entry.modelPolicyVerified === true &&
      !record.modelPolicyEnforcementUnavailable,
  };
}

export function createCloudAccountAuthority(options: {
  readonly custody: CloudAccountCustody;
  readonly events?: CloudAccountAuthorityEvents;
  readonly now?: () => Date;
  readonly queueTimeoutMs?: number;
}): CloudAccountAuthority {
  const { custody } = options;
  const events = options.events ?? {};
  const now = options.now ?? ((): Date => new Date());
  const queue = new CloudAccountOperationQueue(options.queueTimeoutMs);
  const invalidationListeners = new Set<() => void>();
  const accountChangeListeners = new Set<
    (notice?: CloudAccountChangeNotice) => void
  >();
  let accountNotices = 0;
  let noticeProbe: CloudAccountSessionProbe | undefined;
  const accountChanged = (): void => {
    accountNotices++;
    const notice: CloudAccountChangeNotice = noticeProbe
      ? { probe: noticeProbe }
      : {};
    for (const listener of accountChangeListeners) emit(() => listener(notice));
  };
  const unverifiedDigests = new Map<string, number>();
  const pendingRefusals = new Map<number, number>();
  const probeRefusals = new Map<string, number>();
  function refuseByProbe(
    record: CloudAccountRecord,
    probe: CloudAccountSessionProbe,
  ): void {
    const digest = cloudAccountCredentialDigest(record.apiKey);
    probeRefusals.set(
      digest,
      Math.max(probe.sequence, probeRefusals.get(digest) ?? -1),
    );
  }
  function acceptByProbe(
    record: CloudAccountRecord,
    probe: CloudAccountSessionProbe,
  ): void {
    const digest = cloudAccountCredentialDigest(record.apiKey);
    if (probe.sequence > (probeRefusals.get(digest) ?? -1))
      probeRefusals.delete(digest);
  }
  const unavailablePolicyGenerations = new Map<number, number>();
  function markPolicyUnavailable(generation: number, sequence: number): void {
    unavailablePolicyGenerations.set(
      generation,
      Math.max(sequence, unavailablePolicyGenerations.get(generation) ?? -1),
    );
  }
  function settlePolicyMarkers(generation: number, settled: boolean): boolean {
    for (const marked of unavailablePolicyGenerations.keys())
      if (marked < generation) unavailablePolicyGenerations.delete(marked);
    return settled && unavailablePolicyGenerations.delete(generation);
  }
  let signInsBegun = 0;
  let newestCommittedSignIn = 0;
  function confirm(generation: number, probe: CloudAccountSessionProbe): void {
    if (probe.sequence > (pendingRefusals.get(generation) ?? -1))
      pendingRefusals.delete(generation);
  }
  function distrust(
    record: CloudAccountRecord,
    probe: CloudAccountSessionProbe,
  ): void {
    const digest = cloudAccountCredentialDigest(record.apiKey);
    unverifiedDigests.set(
      digest,
      Math.max(probe.sequence, unverifiedDigests.get(digest) ?? -1),
    );
  }
  function confirmSnapshot(
    record: CloudAccountRecord,
    generation: number,
    probe: CloudAccountSessionProbe,
  ): void {
    confirm(generation, probe);
    const proof = cloudAccountSnapshotProvenance(record, generation);
    const digest = cloudAccountCredentialDigest(record.apiKey);
    if (
      proof.credential === 'accepted' &&
      proof.membership &&
      proof.policy &&
      probe.sequence > (unverifiedDigests.get(digest) ?? -1)
    )
      unverifiedDigests.delete(digest);
    if (proof.credential === 'accepted') acceptByProbe(record, probe);
  }
  const invalidateCustody = (): void => {
    for (const listener of invalidationListeners) emit(listener);
  };
  const session = new CloudAccountSessionStatus<CloudAccountRecord, string>(
    (record) => (hasCloudAccountCredential(record) ? record.apiKey : null),
    (left, right) => left === right,
  );
  session.addListener(() => {
    accountChanged();
    events.onSessionStatus?.();
  });

  const emit = (run: () => void): void => {
    try {
      run();
    } catch {}
  };

  let generationFloor = 0;
  async function readCustody(): ReturnType<CloudAccountCustody['read']> {
    const read = await custody.read();
    if (read.kind === 'ok')
      generationFloor = Math.max(
        generationFloor,
        read.document.credentialGeneration,
      );
    return read;
  }

  async function held(): Promise<Held> {
    const read = await readCustody();
    if (read.kind === 'absent') return { kind: 'inactive' };
    if (read.kind === 'unavailable')
      return { kind: 'unavailable', reason: read.reason };
    return read;
  }

  function retainCredentialRejection(
    current: CloudAccountCustodyDocument | undefined,
    credentialChanged: boolean,
    next: CloudAccountProvenance,
  ): CloudAccountProvenance {
    return !credentialChanged &&
      next.credential !== 'accepted' &&
      (current?.provenance?.credential === 'rejected' ||
        session.isExpired(current?.record ?? null))
      ? { ...next, credential: 'rejected' }
      : next;
  }

  async function persist(
    current: Extract<Held, { kind: 'ok' }>,
    record: CloudAccountRecord | null,
    credentialChanged: boolean,
    signal?: AbortSignal,
    provenance = current.document.provenance,
  ): Promise<
    | {
        readonly kind: 'committed';
        readonly document: CloudAccountCustodyDocument;
        readonly pin: CloudAccountCustodyPin;
      }
    | { readonly kind: 'superseded' }
    | CloudAccountAuthorityFailure
  > {
    const commit = await custody.commit({
      expected: current.pin,
      state: 'active',
      connectReceipts: current.document.connectReceipts ?? {},
      ...(signal ? { signal } : {}),
      credentialGeneration:
        current.document.credentialGeneration + (credentialChanged ? 1 : 0),
      record,
      ...(provenance
        ? {
            provenance: retainCredentialRejection(
              current.document,
              credentialChanged,
              provenance,
            ),
          }
        : {}),
    });
    if (commit.kind === 'committed') {
      if (credentialChanged) session.resetCredential();
      return { kind: 'committed', document: commit.document, pin: commit.pin };
    }
    if (commit.kind === 'superseded') return commit;
    if (commit.kind === 'outcome_unknown') accountChanged();
    if (commit.kind === 'outcome_unknown' && credentialChanged)
      session.invalidateProbes();
    return failure(commit);
  }

  function withMembershipCheckpoint(
    previous: CloudAccountRecord,
    entry: CloudAccountEntryJson,
    organizationsRefreshed: boolean,
  ): CloudAccountRecord | null {
    const parsed = readCloudAccountRecord({
      ...entry,
      organizationAccessLossState: undefined,
    });
    if (!parsed) return null;
    const nextIds = organizationMembershipIds(parsed.entry.organizations);
    const organizationIds =
      organizationsRefreshed &&
      parsed.entry.organizationsVerified === true &&
      nextIds !== null
        ? nextIds
        : (previous.organizationAccessLossState?.organizationIds ??
          organizationMembershipIds(previous.entry.organizations));
    return readCloudAccountRecord({
      ...parsed.entry,
      organizationAccessLossState:
        parsed.accountId &&
        parsed.accountId === previous.accountId &&
        organizationIds !== null
          ? {
              version: 1,
              accountId: parsed.accountId,
              organizationIds,
              pending: [],
            }
          : undefined,
    });
  }

  async function serial<T>(
    run: () => Promise<T>,
  ): Promise<T | CloudAccountAuthorityFailure> {
    try {
      return await queue.run(run);
    } catch (error) {
      if (error instanceof CloudAccountOperationQueueTimeoutError)
        return { kind: 'unavailable', reason: 'busy' };
      throw error;
    }
  }

  function effective(
    document: CloudAccountCustodyDocument,
  ): Pick<CloudAccountAuthoritySnapshot, 'sessionExpired' | 'provenance'> {
    const { record, credentialGeneration } = document;
    const storedProof =
      document.provenance ??
      (record
        ? cloudAccountSnapshotProvenance(record, credentialGeneration)
        : undefined);
    const provenance: CloudAccountProvenance | undefined =
      storedProof &&
      (pendingRefusals.has(credentialGeneration) ||
        (record &&
          unverifiedDigests.has(cloudAccountCredentialDigest(record.apiKey))))
        ? {
            ...storedProof,
            credential: 'unknown',
            membership: false,
            policy: false,
          }
        : storedProof;
    return {
      sessionExpired:
        session.isExpired(record) ||
        document.provenance?.credential === 'rejected',
      ...(provenance
        ? {
            provenance: unavailablePolicyGenerations.has(credentialGeneration)
              ? { ...provenance, policy: false }
              : provenance,
          }
        : {}),
    };
  }

  function settleAndNotify(
    before: CloudAccountCustodyDocument,
    after: CloudAccountCustodyDocument,
    settle: () => boolean,
    probe?: CloudAccountSessionProbe,
  ): void {
    const previous = effective(before);
    const notices = accountNotices;
    const outer = noticeProbe;
    noticeProbe = probe;
    try {
      const entryChanged = settle();
      if (accountNotices !== notices) return;
      if (entryChanged || !isDeepStrictEqual(previous, effective(after)))
        accountChanged();
    } finally {
      noticeProbe = outer;
    }
  }

  async function read(): Promise<CloudAccountAuthorityRead> {
    const current = await held();
    if (current.kind !== 'ok') return current;
    const { record, credentialGeneration } = current.document;
    const view = effective(current.document);
    const stored = current.document.provenance;
    const refused =
      view.sessionExpired ||
      pendingRefusals.has(credentialGeneration) ||
      (record !== null &&
        probeRefusals.has(cloudAccountCredentialDigest(record.apiKey))) ||
      (stored?.credentialGeneration === credentialGeneration &&
        (stored.credential === 'rejected' ||
          stored.credential === 'forbidden'));
    const policyUnavailable =
      unavailablePolicyGenerations.has(credentialGeneration);
    return {
      kind: 'ok',
      record,
      credentialGeneration,
      ...view,
      ...(refused ? { credentialRefused: true as const } : {}),
      ...(policyUnavailable ? { policyUnavailable: true as const } : {}),
    };
  }

  interface VerifiedConnect {
    readonly commandId: string;
    readonly credentialDigest: string;
    readonly requestDigest: string;
    readonly generation: number;
    readonly probe: CloudAccountSessionProbe;
    readonly order: number;
    readonly final: boolean;
  }
  type SignInOutcome =
    | CloudAccountProvisionResult
    | { readonly kind: 'credential-rejected' }
    | { readonly kind: 'reverify'; readonly previous: CloudAccountRecord };
  function provision(
    entry: CloudAccountEntryJson | null,
    expectedCredentialDigest: string | null,
    signal: AbortSignal | undefined,
    expectedCredentialGeneration: number,
    credentialRejected = false,
    verified?: VerifiedConnect,
  ): Promise<SignInOutcome> {
    const clientProbe = credentialRejected ? session.begin() : undefined;
    if (verified && entry !== null && session.isCurrent(verified.probe)) {
      const candidate = readCloudAccountRecord(entry);
      const proof = candidate
        ? cloudAccountSnapshotProvenance(candidate, verified.generation)
        : null;
      if (
        !proof ||
        proof.credential !== 'accepted' ||
        !proof.membership ||
        !proof.policy
      ) {
        unverifiedDigests.set(
          verified.credentialDigest,
          Math.max(
            verified.probe.sequence,
            unverifiedDigests.get(verified.credentialDigest) ?? -1,
          ),
        );
        if (expectedCredentialDigest === verified.credentialDigest)
          accountChanged();
      }
    }
    return serial(async (): Promise<SignInOutcome> => {
      const next =
        entry === null
          ? null
          : readCloudAccountRecord({
              ...entry,
              organizationAccessLossState: undefined,
            });
      if (entry !== null && !hasCloudAccountCredential(next))
        return { kind: 'invalid' };
      signal?.throwIfAborted();
      const read = await readCustody();
      signal?.throwIfAborted();
      if (read.kind === 'unavailable')
        return { kind: 'unavailable', reason: read.reason };
      const held = read.kind === 'ok' ? read : null;
      const current = held?.document.record ?? null;
      const digest = hasCloudAccountCredential(current)
        ? cloudAccountCredentialDigest(current.apiKey)
        : null;
      if (digest !== expectedCredentialDigest) return { kind: 'superseded' };
      const generation = held?.document.credentialGeneration ?? 0;
      if (generation !== expectedCredentialGeneration)
        return { kind: 'superseded' };
      if (verified && generation !== verified.generation)
        return { kind: 'superseded' };
      if (verified && verified.order < newestCommittedSignIn)
        return { kind: 'superseded' };
      if (
        verified &&
        next !== null &&
        held !== null &&
        current !== null &&
        next.apiKey === current.apiKey &&
        !hasCloudAccountIdentityChanged(current, next) &&
        (session.isSuperseded(verified.probe) ||
          verified.probe.sequence <
            (unavailablePolicyGenerations.get(generation) ?? -1))
      ) {
        if (!verified.final) return { kind: 'reverify', previous: current };
        if (
          session.isExpired(current) ||
          held.document.provenance?.credential === 'rejected'
        )
          return { kind: 'credential-rejected' };
        signal?.throwIfAborted();
        const answered = await custody.commit({
          expected: held.pin,
          state: 'active',
          credentialGeneration: generation,
          record: current,
          ...(held.document.provenance
            ? { provenance: held.document.provenance }
            : {}),
          connectReceipts: withConnectReceipt(
            held.document.connectReceipts,
            verified.commandId,
            {
              credentialDigest: verified.requestDigest,
              credentialGeneration: verified.generation,
              completed: true,
            },
          ),
          ...(signal ? { signal } : {}),
        });
        if (answered.kind === 'superseded') return answered;
        if (answered.kind !== 'committed') return failure(answered);
        return { kind: 'unchanged', credentialGeneration: generation };
      }

      if (
        !verified &&
        next !== null &&
        current !== null &&
        next.apiKey === current.apiKey &&
        !hasCloudAccountIdentityChanged(current, next)
      ) {
        if (clientProbe && held && !session.isSuperseded(clientProbe)) {
          session.record(clientProbe, current, 'rejected');
          accountChanged();
          const saved = await persist(held, current, false, signal, {
            credentialGeneration: generation,
            credential: 'rejected',
            membership: false,
            policy: false,
          });
          if (saved.kind !== 'committed') return saved;
        }
        return { kind: 'unchanged', credentialGeneration: generation };
      }
      const clearingPending =
        next === null &&
        Object.values(held?.document.connectReceipts ?? {}).some(
          (receipt) =>
            !receipt.completed && receipt.credentialGeneration === generation,
        );
      if (
        !verified &&
        next !== null &&
        !clearingPending &&
        isDeepStrictEqual(next.entry, current?.entry ?? null) &&
        held !== null
      )
        return { kind: 'unchanged', credentialGeneration: generation };
      const credentialChanged =
        next === null ||
        clearingPending ||
        (next?.apiKey ?? null) !== (current?.apiKey ?? null) ||
        (next !== null && hasCloudAccountIdentityChanged(current, next));
      const credentialGeneration =
        generation + (credentialChanged || held === null ? 1 : 0);
      generationFloor = Math.max(generationFloor, credentialGeneration);
      const accepted =
        current && next && !hasCloudAccountIdentityChanged(current, next)
          ? withMembershipCheckpoint(
              current,
              next.entry,
              verified !== undefined,
            )
          : next;
      if (next && !accepted) return { kind: 'invalid' };
      const previousProof =
        held?.document.provenance ??
        (current
          ? cloudAccountSnapshotProvenance(current, generation)
          : undefined);
      const withoutCredential = (
        record: CloudAccountRecord,
      ): CloudAccountEntryJson => ({
        ...record.entry,
        apiKey: undefined,
        updatedAt: undefined,
        organizationAccessLossState: undefined,
      });
      const retainPolicy =
        current !== null &&
        accepted !== null &&
        !credentialRejected &&
        !session.isExpired(current) &&
        !pendingRefusals.has(generation) &&
        !unavailablePolicyGenerations.has(generation) &&
        !unverifiedDigests.has(cloudAccountCredentialDigest(current.apiKey)) &&
        previousProof?.credentialGeneration === generation &&
        (previousProof.credential === 'accepted' ||
          previousProof.credential === 'unknown') &&
        previousProof.membership &&
        previousProof.policy &&
        isDeepStrictEqual(
          withoutCredential(current),
          withoutCredential(accepted),
        );
      signal?.throwIfAborted();
      const commit = await custody.commit({
        expected: held?.pin ?? null,
        state: 'active',
        credentialGeneration,
        record: accepted,
        provenance:
          accepted && verified
            ? cloudAccountSnapshotProvenance(accepted, credentialGeneration)
            : retainCredentialRejection(held?.document, credentialChanged, {
                credentialGeneration,
                credential:
                  accepted && credentialRejected ? 'rejected' : 'unknown',
                membership: retainPolicy,
                policy: retainPolicy,
              }),
        connectReceipts: verified
          ? withConnectReceipt(
              held?.document.connectReceipts,
              verified.commandId,
              {
                credentialDigest: verified.requestDigest,
                credentialGeneration: verified.generation,
                completed: true,
              },
            )
          : (held?.document.connectReceipts ?? {}),
        ...(signal ? { signal } : {}),
      });
      if (commit.kind === 'superseded') return { kind: 'superseded' };
      if (commit.kind !== 'committed') {
        if (commit.kind === 'outcome_unknown') accountChanged();
        if (commit.kind === 'outcome_unknown' && credentialChanged) {
          session.invalidateProbes();
          const latest = await readCustody();
          if (
            latest.kind === 'ok' &&
            latest.document.record?.apiKey !== current?.apiKey
          ) {
            session.resetCredential();
            if (!latest.document.record) invalidateCustody();
          }
        }
        return commit.kind === 'unavailable'
          ? { kind: 'unavailable', reason: commit.reason }
          : { kind: 'unavailable', reason: 'outcome_unknown' };
      }
      if (verified && accepted) {
        if (credentialChanged) session.resetCredential();
        const result = credentialChanged ? session.begin() : verified.probe;
        confirmSnapshot(accepted, credentialGeneration, result);
        session.record(result, accepted, 'accepted');
        newestCommittedSignIn = Math.max(newestCommittedSignIn, verified.order);
        settlePolicyMarkers(credentialGeneration, true);
      } else {
        settlePolicyMarkers(credentialGeneration, false);
        if (credentialChanged) session.resetCredential();
        if (accepted && credentialRejected)
          session.record(session.begin(), accepted, 'rejected');
      }
      accountChanged();
      emit(() => events.onChange?.(accepted));
      if (!accepted) invalidateCustody();
      return {
        kind: next === null ? 'cleared' : 'provisioned',
        credentialGeneration,
      };
    });
  }

  interface RegisteredConnect {
    readonly kind: 'registered';
    readonly previous: CloudAccountRecord | null;
    readonly generation: number;
  }
  type ConnectInput = Parameters<CloudAccountAuthority['connectVerified']>[0];
  const connectRequestDigest = (input: ConnectInput): string =>
    input.replace
      ? input.credentialDigest
      : createHash('sha256')
          .update(JSON.stringify(['keep-held', input.credentialDigest]))
          .digest('hex');
  type ConnectOutcome = Awaited<
    ReturnType<CloudAccountAuthority['connectVerified']>
  >;
  const registerConnect = (
    input: ConnectInput,
    signal: AbortSignal,
  ): Promise<RegisteredConnect | ConnectOutcome> =>
    serial(async () => {
      signal.throwIfAborted();
      const before = await readCustody();
      signal.throwIfAborted();
      if (before.kind === 'unavailable') return before;
      const document = before.kind === 'ok' ? before.document : undefined;
      const generation = document?.credentialGeneration ?? 0;
      const previous = document?.record ?? null;
      const receipt = document?.connectReceipts?.[input.commandId];
      if (receipt) {
        if (receipt.credentialDigest !== connectRequestDigest(input))
          return { kind: 'superseded' };
        if (receipt.completed)
          return { kind: 'unchanged', credentialGeneration: generation };
        if (receipt.credentialGeneration !== generation)
          return { kind: 'superseded' };
      }
      if (previous && isGuestCloudAccount(previous))
        return { kind: 'guest-protected' };
      if (input.admit && !input.admit(previous)) return { kind: 'refused' };
      const receiptOrder = Object.keys(document?.connectReceipts ?? {});
      if (receiptOrder[receiptOrder.length - 1] !== input.commandId) {
        const commit = await custody.commit({
          expected: before.kind === 'ok' ? before.pin : null,
          state: 'active',
          record: previous,
          credentialGeneration: generation,
          ...(document?.provenance ? { provenance: document.provenance } : {}),
          connectReceipts: withConnectReceipt(
            document?.connectReceipts,
            input.commandId,
            {
              credentialDigest: connectRequestDigest(input),
              credentialGeneration: generation,
              completed: false,
            },
          ),
          signal,
        });
        if (commit.kind === 'superseded') return commit;
        if (commit.kind !== 'committed') return failure(commit);
      }
      return { kind: 'registered', previous, generation };
    });

  interface ConnectCommand {
    readonly digest: string;
    readonly lifetime: AbortController;
    waiters: number;
    readonly promise: Promise<ConnectOutcome>;
  }
  const commands = new Map<string, ConnectCommand>();

  async function runConnect(
    input: ConnectInput,
    signal: AbortSignal,
  ): Promise<ConnectOutcome> {
    const registered = await registerConnect(input, signal);
    if (registered.kind !== 'registered') return registered;
    const { generation } = registered;
    let { previous } = registered;
    const order = ++signInsBegun;
    for (let final = false; ; final = true) {
      signal.throwIfAborted();
      const probe = session.begin();
      const entry = await input.verify(previous, generation, probe, signal);
      signal.throwIfAborted();
      const outcome = await provision(
        entry,
        hasCloudAccountCredential(previous)
          ? cloudAccountCredentialDigest(previous.apiKey)
          : null,
        signal,
        generation,
        false,
        {
          commandId: input.commandId,
          credentialDigest: input.credentialDigest,
          requestDigest: connectRequestDigest(input),
          generation,
          probe,
          order,
          final,
        },
      );
      if (outcome.kind === 'provisioned')
        try {
          input.onCommitted?.();
        } catch {}
      if (outcome.kind !== 'reverify') return outcome;
      previous = outcome.previous;
    }
  }

  function startConnect(input: ConnectInput): ConnectCommand {
    const lifetime = new AbortController();
    const command: ConnectCommand = {
      digest: connectRequestDigest(input),
      lifetime,
      waiters: 0,
      promise: runConnect(input, lifetime.signal),
    };
    commands.set(input.commandId, command);
    const settle = (retain: boolean): void => {
      if (!retain && commands.get(input.commandId) === command)
        commands.delete(input.commandId);
    };
    void command.promise.then(
      (outcome) =>
        settle(
          outcome.kind === 'unavailable' &&
            outcome.reason === 'outcome_unknown',
        ),
      () => settle(false),
    );
    return command;
  }

  function awaitConnect(
    command: ConnectCommand,
    input: ConnectInput,
  ): Promise<ConnectOutcome> {
    const { signal } = input;
    command.waiters += 1;
    return new Promise<ConnectOutcome>((resolve, reject) => {
      let waiting = true;
      const onAbort = (): void => {
        if (!waiting) return;
        waiting = false;
        command.waiters -= 1;
        if (command.waiters === 0) command.lifetime.abort(signal.reason);
        reject(rejectionError(signal.reason, 'The sign-in was cancelled.'));
      };
      const settled = (): boolean => {
        signal.removeEventListener('abort', onAbort);
        if (!waiting) return false;
        waiting = false;
        command.waiters -= 1;
        return true;
      };
      signal.addEventListener('abort', onAbort, { once: true });
      command.promise.then(
        (outcome) => {
          if (settled()) resolve(outcome);
        },
        (error: unknown) => {
          if (!settled()) return;
          if (command.lifetime.signal.aborted) resolve(connect(input));
          else reject(rejectionError(error, 'The sign-in failed.'));
        },
      );
    });
  }

  function connect(input: ConnectInput): Promise<ConnectOutcome> {
    const pending = commands.get(input.commandId);
    if (pending && pending.digest !== connectRequestDigest(input))
      return Promise.resolve({ kind: 'superseded' });
    if (input.signal.aborted)
      return Promise.reject(
        rejectionError(input.signal.reason, 'The sign-in was cancelled.'),
      );
    return awaitConnect(pending ?? startConnect(input), input);
  }

  const authority: CloudAccountAuthority = {
    read: (readOptions) =>
      readOptions?.settleMutations ? serial(read) : read(),
    onAccountChanged: (listener) => {
      accountChangeListeners.add(listener);
      return () => {
        accountChangeListeners.delete(listener);
      };
    },
    onCustodyInvalidated: (listener) => {
      invalidationListeners.add(listener);
      return () => {
        invalidationListeners.delete(listener);
      };
    },
    beginProbe: () => session.begin(),
    isProbeSuperseded: (probe) => session.isSuperseded(probe),
    isCredentialRefused: (credentialGeneration, apiKey) =>
      pendingRefusals.has(credentialGeneration) ||
      (apiKey !== undefined &&
        probeRefusals.has(cloudAccountCredentialDigest(apiKey))),
    withAccountFence: (operation) => queue.run(operation),

    provision: async (
      entry,
      expectedCredentialDigest,
      signal,
      expectedCredentialGeneration,
      credentialRejected,
    ) => {
      const outcome = await provision(
        entry === null ? null : withoutCloudAccountDaemonIssuer(entry),
        expectedCredentialDigest,
        signal,
        expectedCredentialGeneration,
        credentialRejected,
      );
      return outcome.kind === 'reverify' ||
        outcome.kind === 'credential-rejected'
        ? { kind: 'superseded' }
        : outcome;
    },
    connectVerified: connect,

    saveIfUnchanged: (entry, expected, saveOptions = {}) => {
      const observation = saveOptions.probe ?? session.begin();
      if (saveOptions.probe && session.isCurrent(saveOptions.probe)) {
        const candidate = readCloudAccountRecord(entry);
        const proof = candidate
          ? cloudAccountSnapshotProvenance(candidate, 0)
          : null;
        if (
          !candidate ||
          candidate.apiKey !== expected.apiKey ||
          hasCloudAccountIdentityChanged(expected, candidate) ||
          !proof ||
          proof.credential !== 'accepted' ||
          !proof.membership ||
          !proof.policy
        ) {
          distrust(expected, saveOptions.probe);
          accountChanged();
        }
      }
      return serial(async (): Promise<CloudAccountRefreshSaveResult> => {
        saveOptions.signal?.throwIfAborted();
        const current = await held();
        saveOptions.signal?.throwIfAborted();
        if (current.kind !== 'ok') return current;
        const previous = current.document.record;
        if (
          (saveOptions.probe && session.isSuperseded(saveOptions.probe)) ||
          observation.sequence <
            (unavailablePolicyGenerations.get(
              current.document.credentialGeneration,
            ) ?? -1) ||
          !matchesCloudAccountTransition(previous, expected)
        )
          return { kind: 'superseded', record: previous };
        const next = withMembershipCheckpoint(
          previous ?? expected,
          entry,
          saveOptions.organizationsRefreshed === true,
        );
        if (
          !next ||
          next.apiKey !== expected.apiKey ||
          hasCloudAccountIdentityChanged(expected, next)
        ) {
          if (session.isCurrent(observation)) {
            distrust(expected, observation);
            accountChanged();
            session.observe(observation);
            const saved = await persist(
              current,
              previous,
              false,
              saveOptions.signal,
              {
                credentialGeneration: current.document.credentialGeneration,
                credential: 'unknown',
                membership: false,
                policy: false,
              },
            );
            if (saved.kind === 'superseded')
              return { kind: 'superseded', record: previous };
            if (saved.kind !== 'committed') return saved;
          }
          return { kind: 'invalid' };
        }
        const changed = cloudAccountDiffersBeyondUpdatedAt(next, previous);
        const write = (): ReturnType<typeof persist> =>
          persist(
            current,
            next,
            false,
            saveOptions.signal,
            saveOptions.probe
              ? cloudAccountSnapshotProvenance(
                  next,
                  current.document.credentialGeneration,
                )
              : session.isExpired(previous)
                ? {
                    credentialGeneration: current.document.credentialGeneration,
                    credential: 'rejected',
                    membership: false,
                    policy: false,
                  }
                : current.document.provenance &&
                    current.document.provenance.credential !== 'accepted'
                  ? {
                      ...current.document.provenance,
                      membership:
                        current.document.provenance.membership && !changed,
                      policy: current.document.provenance.policy && !changed,
                    }
                  : cloudAccountSnapshotProvenance(
                      next,
                      current.document.credentialGeneration,
                    ),
          );
        const outcome = await write();
        if (outcome.kind === 'superseded')
          return { kind: 'superseded', record: previous };
        if (outcome.kind !== 'committed') {
          markPolicyUnavailable(
            current.document.credentialGeneration,
            observation.sequence,
          );
          accountChanged();
          return outcome;
        }
        settleAndNotify(
          current.document,
          outcome.document,
          () => {
            const policyWasUnavailable = settlePolicyMarkers(
              current.document.credentialGeneration,
              true,
            );
            if (saveOptions.probe) {
              session.record(saveOptions.probe, next, 'accepted');
              confirmSnapshot(
                next,
                current.document.credentialGeneration,
                saveOptions.probe,
              );
            }
            return changed || policyWasUnavailable;
          },
          observation,
        );
        emit(() =>
          changed
            ? events.onChange?.(next)
            : events.onConfirm?.(saveOptions.probe),
        );
        return { kind: 'saved', record: next, changed };
      });
    },

    applyProbeResult: async (
      expected,
      probe,
      outcome,
      signal,
    ): Promise<CloudAccountRejectionResult> => {
      if (outcome !== 'accepted' && session.isCurrent(probe)) {
        distrust(expected, probe);
        if (outcome === 'rejected' || outcome === 'forbidden')
          refuseByProbe(expected, probe);
        accountChanged();
      }
      return serial(async (): Promise<CloudAccountRejectionResult> => {
        signal?.throwIfAborted();
        if (!session.isCurrent(probe)) return { kind: 'stale' };
        const current = await held();
        signal?.throwIfAborted();
        if (current.kind !== 'ok') return current;
        const record = current.document.record;
        if (
          !record ||
          record.apiKey !== expected.apiKey ||
          hasCloudAccountIdentityChanged(expected, record)
        )
          return { kind: 'stale' };
        if (outcome !== 'accepted') accountChanged();
        if (outcome === 'accepted' || outcome === 'rejected')
          session.record(probe, record, outcome);
        else session.observe(probe);

        const saved = await persist(current, record, false, signal, {
          credentialGeneration: current.document.credentialGeneration,
          credential: outcome,
          membership: false,
          policy: false,
        });
        if (saved.kind === 'superseded') return { kind: 'stale' };
        if (saved.kind !== 'committed') return saved;
        if (outcome === 'accepted')
          settleAndNotify(current.document, saved.document, () => {
            acceptByProbe(record, probe);
            return false;
          });
        return { kind: 'recorded' };
      });
    },

    recordCredentialRejected: (
      credentialGeneration,
      outcome = 'rejected',
      refusalProbe = session.begin(),
    ) => {
      if (session.isSuperseded(refusalProbe))
        return Promise.resolve({ kind: 'stale' });
      pendingRefusals.set(
        credentialGeneration,
        Math.max(
          pendingRefusals.get(credentialGeneration) ?? -1,
          refusalProbe.sequence,
        ),
      );
      if (credentialGeneration === generationFloor) accountChanged();
      return serial(async (): Promise<CloudAccountRejectionResult> => {
        const current = await held();
        if (current.kind !== 'ok') return current;
        const record = current.document.record;
        if (
          current.document.credentialGeneration !== credentialGeneration ||
          !hasCloudAccountCredential(record) ||
          session.isSuperseded(refusalProbe)
        ) {
          settleAndNotify(current.document, current.document, () => {
            if (
              pendingRefusals.get(credentialGeneration) ===
              refusalProbe.sequence
            )
              pendingRefusals.delete(credentialGeneration);
            return false;
          });
          return { kind: 'stale' };
        }
        accountChanged();
        if (outcome === 'rejected')
          session.record(refusalProbe, record, 'rejected');
        else session.observe(refusalProbe);

        const saved = await persist(current, record, false, undefined, {
          credentialGeneration,
          credential: outcome,
          membership: false,
          policy: false,
        });
        if (saved.kind === 'superseded') return { kind: 'stale' };
        return saved.kind === 'committed' ? { kind: 'recorded' } : saved;
      });
    },

    resetUnreadable: (signal) =>
      serial(async (): Promise<CloudAccountResetResult> => {
        const current = await held();
        if (current.kind === 'ok')
          return { kind: 'not-needed', record: current.document.record };
        if (current.kind === 'inactive') return current;
        const generation = Math.max(now().getTime(), generationFloor + 1);
        generationFloor = generation;
        const write = (): ReturnType<CloudAccountCustody['resetUnreadable']> =>
          custody.resetUnreadable(generation, signal);
        const outcome = await write();
        switch (outcome.kind) {
          case 'committed':
            settlePolicyMarkers(generation, false);
            session.resetCredential();
            accountChanged();
            invalidateCustody();
            emit(() => events.onChange?.(null));
            return { kind: 'reset' };
          case 'readable': {
            const latest = await held();
            return latest.kind === 'ok'
              ? { kind: 'not-needed', record: latest.document.record }
              : latest;
          }
          case 'absent':
            return { kind: 'inactive' };
          case 'superseded':
            return { kind: 'unavailable', reason: 'outcome_unknown' };
          case 'unavailable':
          case 'outcome_unknown':
            if (outcome.kind === 'outcome_unknown') {
              session.invalidateProbes();
              accountChanged();
            }
            return failure(outcome);
        }
      }),
  };
  return authority;
}
