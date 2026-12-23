import { randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  VaultAdmission,
  VaultBlockReason,
  VaultEntryMetadata,
  VaultFamilyWriter,
  VaultMutationFailure,
  VaultRepository,
  VaultSecretPin,
} from '../../vault/contracts';
import type {
  GitHubCredentialAdmission,
  GitHubCredentialFenceReadFailure,
  GitHubCredentialPurpose,
  GitHubCredentialUse,
  GitHubCredentialReason,
  GitHubCredentialResolution,
  GitHubCredentialSource,
} from '../git/github-credential-lease';
import {
  GITHUB_PAT_FAMILY_ROW,
  LINEAR_TOKEN_OWNED_FAMILY_ROW,
  servedVaultFamilySeed,
  vaultFamilyJournalSlot,
  type DaemonVaultFamilyRow,
} from './families';
import {
  VAULT_FAMILY_CLEARED,
  VAULT_FAMILY_OWNED_PUT_GENERATION,
  VaultFamilyCustodyError,
  type VaultFamilyCustodyRecord,
  type VaultFamilyJournal,
  type VaultFamilyJournalRead,
} from './repository/family-custody';

export interface GitHubCredentialIdentity {
  readonly brandId: string;
  /** Compiled product build (stable, rc, internal or dev), not an artifact ID. */
  readonly build: string;
}
export interface GitHubCredentialFence {
  readonly source: GitHubCredentialIdentity;
  readonly pin: VaultSecretPin;
  /** Generation of legacy ciphertext, never a digest of the PAT. */
  readonly legacyGeneration: string;
}
export interface GitHubCredentialFenceStore {
  /** Missing or well-formed rejected records return null; read failures throw. */
  read(): Promise<GitHubCredentialFence | null>;
  write(fence: GitHubCredentialFence): Promise<void>;
}

/** Only an errno-shaped code survives; anything else becomes read_failed. */
export function fenceReadFailureFromCode(
  code: unknown,
): GitHubCredentialFenceReadFailure {
  return typeof code === 'string' && /^E[A-Z0-9]{1,31}$/.test(code)
    ? `E${code.slice(1)}`
    : 'read_failed';
}

/** Carries only content-free diagnostics across the fence-store boundary. */
export class GitHubCredentialFenceReadError extends Error {
  readonly reason: GitHubCredentialFenceReadFailure;
  constructor(reason: GitHubCredentialFenceReadFailure) {
    super('Credential fence read unavailable.');
    this.reason = reason.startsWith('E')
      ? fenceReadFailureFromCode(reason)
      : reason;
  }
}
export interface GitHubCredentialWrite {
  readonly source: GitHubCredentialIdentity;
  readonly legacyGeneration: string;
  readonly material: Uint8Array;
}

/** Whether a stored family copy exists, read without its material. */
export type VaultFamilyPresence = 'stored' | 'absent' | 'unreadable';
export type GitHubCredentialMutation =
  | { readonly kind: 'committed' }
  | { readonly kind: 'unchanged' }
  /** An `install-once` seed over different held bytes; nothing was written. */
  | { readonly kind: 'conflict' }
  | Exclude<GitHubCredentialResolution, { readonly kind: 'available' }>;
/**
 * One family's authority (CAN-10238): save, clear, seed and resolve, with
 * the same write fence and generation for every family; its row picks the
 * family, label, size bound, purposes, seed meaning and clear policy.
 */
export interface VaultFamilyAuthority<Purpose extends string = string> {
  resolve(purpose: Purpose): Promise<GitHubCredentialResolution>;
  set(input: GitHubCredentialWrite): Promise<GitHubCredentialMutation>;
  /**
   * Refused (`denied`) for a `clear: 'never'` row. A journaled row's clear
   * (q-6) commits only while the custody record is the one it read, with or
   * without entries, never waits for the key, and leaves the cleared marker
   * where there was no record, so a create-only seed stays out.
   */
  clear(): Promise<GitHubCredentialMutation>;
  /**
   * The row's served seed (`servedVaultFamilySeed`): `converge` is
   * `unchanged` only for a copy fenced to this identity and generation (a
   * journaled copy must also be available) and otherwise writes like `set`;
   * `create-only` is `unchanged` for an available copy its record pins,
   * `stale` for a cleared family, replaces only a placeholder its own failed
   * create (or failed replace of it) left, and otherwise fails,
   * never overwriting committed bytes; `install-once` is `create-only`, except
   * a held copy is `unchanged` only for equal bytes and otherwise a
   * `conflict`, and a cleared family of a never-cleared row takes the seed;
   * an unserved seed, or a `newest-wins` one (its family merges it), is
   * refused (`denied`).
   */
  importIfAbsent(
    input: GitHubCredentialWrite,
  ): Promise<GitHubCredentialMutation>;
}
/**
 * CAN-10593: presence through the same lookup `resolve` runs (a mirror copy
 * the legacy file outran is deleted, as there), never reading the material.
 * `absent` covers a cleared or unwritten family; any blocked state is
 * `unreadable`.
 */
export interface VaultFamilyPresenceSource {
  presence(): Promise<VaultFamilyPresence>;
}
/**
 * Whether the held copy is a seed's import of exactly this legacy
 * generation, read in the authority's queue. A copy a later save wrote
 * (`by: 'set'`) never counts, so only an import authorizes deleting the
 * file it came from. False for a row without a custody journal.
 */
export interface VaultFamilyImportSource {
  importedFrom(generation: string): Promise<boolean>;
}
export interface GitHubCredentialAuthority
  extends
    VaultFamilyAuthority<GitHubCredentialPurpose>,
    GitHubCredentialSource {}
export interface GitHubCredentialAuthorityOptions {
  /** The daemon's own trusted composition identity, never a peer's. */
  readonly identity: GitHubCredentialIdentity;
  readonly repository: () => Promise<VaultRepository>;
  /** Trusted throttled, prompt-free probe when a write finds no held key. */
  readonly probeKeyIfDue: () => Promise<void>;
  /** Minted once by trusted daemon composition; this authority retains it. */
  readonly writer: () => Promise<VaultFamilyWriter>;
  readonly fences: GitHubCredentialFenceStore;
  /** A2 supplies the real legacy ciphertext generation reader. Null means gone. */
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
}

type Failure = Exclude<
  GitHubCredentialResolution,
  { readonly kind: 'available' }
>;
const blocked = (
  reason: Exclude<GitHubCredentialReason, 'absent' | 'stale'>,
  fenceReadFailure?: GitHubCredentialFenceReadFailure,
): Failure =>
  fenceReadFailure
    ? { kind: 'blocked', reason, fenceReadFailure }
    : { kind: 'blocked', reason };
const absent = (reason: 'absent' | 'stale'): Failure => ({
  kind: 'absent',
  reason,
});
function blockReason(
  reason: VaultBlockReason,
): Exclude<GitHubCredentialReason, 'absent' | 'stale'> {
  return reason === 'corrupt' || reason === 'expired' ? 'unavailable' : reason;
}
/** Why a listed entry that isn't available can't be used. */
function entryFailure(state: VaultEntryMetadata['state']): Failure {
  return state === 'available' ||
    state === 'unconfirmed' ||
    state === 'delete_unconfirmed'
    ? blocked('unconfirmed')
    : blocked(blockReason(state));
}
function admission(outcome: VaultAdmission): GitHubCredentialAdmission {
  switch (outcome.kind) {
    case 'admitted':
      return outcome;
    case 'stale':
    case 'revoked':
      return { kind: 'refused', reason: 'stale' };
    case 'unconfirmed':
      return { kind: 'refused', reason: 'unconfirmed' };
    case 'blocked':
      return { kind: 'refused', reason: blockReason(outcome.reason) };
  }
}
function mutationFailure(outcome: VaultMutationFailure): Failure {
  switch (outcome.kind) {
    case 'not_found':
      return absent('absent');
    case 'outcome_unknown':
      return blocked('unconfirmed');
    case 'refused':
      return blocked(
        outcome.reason === 'managed_family' ? 'denied' : 'unconfirmed',
      );
    case 'unavailable':
      return outcome.step && outcome.io
        ? {
            kind: 'blocked',
            reason: 'unavailable',
            storage: { step: outcome.step, io: outcome.io },
          }
        : blocked('unavailable');
    default:
      return blocked('unconfirmed');
  }
}
function sameIdentity(
  a: GitHubCredentialIdentity,
  b: GitHubCredentialIdentity,
): boolean {
  return a.brandId === b.brandId && a.build === b.build;
}
function samePin(a: VaultSecretPin, b: VaultSecretPin): boolean {
  return (
    a.ref.vaultId === b.ref.vaultId &&
    a.ref.entryId === b.ref.entryId &&
    a.revision === b.revision
  );
}

export interface VaultFamilyAuthorityOptions extends Omit<
  GitHubCredentialAuthorityOptions,
  'fences'
> {
  readonly row: DaemonVaultFamilyRow;
  /** The sidecar fence of a row without a custody journal. */
  readonly fences?: GitHubCredentialFenceStore;
  /**
   * A journaled row's custody journal (CF-0b), issued by trusted composition
   * before the family's first write; the authority retains it.
   */
  readonly journal?: () => Promise<VaultFamilyJournal>;
}

/**
 * A usable entry and the legacy generation it was checked against (null for
 * owned custody, which no legacy file binds).
 */
interface Found {
  readonly entry: VaultEntryMetadata;
  readonly legacyGeneration: string | null;
}

/** The sidecar fence a row without a custody journal reads. */
type FenceRead =
  | { readonly kind: 'fence'; readonly fence: GitHubCredentialFence | null }
  | Failure;

/**
 * A journaled family's state (CF-0b). Every journaled entry point reads it
 * the same way: the raw record first, then the entries, so a write landing
 * in between moves the record and the CAS on `stored` refuses. The record is
 * verified only for a single entry: an empty family needs no key.
 */
type FamilyState =
  | { readonly kind: 'unwritten'; readonly stored: null }
  /** A record (any bytes, the cleared marker included) and no entry. */
  | { readonly kind: 'cleared'; readonly stored: string }
  | { readonly kind: 'damaged'; readonly stored: string | null }
  /** A record this row can't read: malformed, failing its MAC, or another custody's. */
  | {
      readonly kind: 'unreadable';
      readonly stored: string | null;
      readonly entry: VaultEntryMetadata;
      readonly failure: Failure;
    }
  | {
      readonly kind: 'locked';
      readonly stored: string;
      readonly entry: VaultEntryMetadata;
    }
  /** No record, or one naming another entry or revision (but see `seedRetry`). */
  | {
      readonly kind: 'unpinned';
      readonly stored: string | null;
      readonly entry: VaultEntryMetadata;
    }
  /**
   * The record pins the entry: `held` is available, `placeholder` a put whose
   * entry commit failed (unconfirmed), `pinned-unusable` any other state.
   */
  | {
      readonly kind: 'held' | 'placeholder' | 'pinned-unusable';
      readonly stored: string | null;
      readonly entry: VaultEntryMetadata;
      readonly record: VaultFamilyCustodyRecord;
    };

/** A validated write; `material` is the authority's own copy. */
interface WriteRequest {
  readonly ifAbsent: boolean;
  readonly generation: string;
  readonly material: Uint8Array;
  readonly label: string;
}

/** The PAT's row through the generic authority; behavior unchanged (CAN-4415). */
export function createGitHubCredentialAuthority(
  options: GitHubCredentialAuthorityOptions,
): GitHubCredentialAuthority & VaultFamilyPresenceSource {
  return createVaultFamilyAuthority<GitHubCredentialPurpose>({
    ...options,
    row: GITHUB_PAT_FAMILY_ROW,
  });
}

export function createVaultFamilyAuthority<Purpose extends string = string>(
  options: VaultFamilyAuthorityOptions,
): VaultFamilyAuthority<Purpose> &
  VaultFamilyPresenceSource &
  VaultFamilyImportSource {
  const { row } = options;
  const family = row.family;
  const journalSlot = vaultFamilyJournalSlot(row);
  const sidecar = options.fences;
  if (journalSlot === null && !sidecar)
    throw new TypeError('A row without a custody journal needs its fence.');
  if (journalSlot !== null && !options.journal)
    throw new TypeError('A journaled row needs its custody journal.');
  const owned = row.custody === 'owned';
  const label = row.label;
  const seed = servedVaultFamilySeed(row);
  /** Seeds that never overwrite committed bytes. */
  const createOnly = seed === 'create-only' || seed === 'install-once';
  /**
   * A never-cleared install-once family loses its entry only out of band, the
   * documented conflict recovery: its next seed installs again.
   */
  const reinstallsCleared = seed === 'install-once' && row.clear === 'never';
  const purposes: readonly string[] = [...row.readPurposes];
  const identity = Object.freeze({
    brandId: options.identity.brandId,
    build: options.identity.build,
  });
  const identityBound = Boolean(
    identity.brandId.trim() && identity.build.trim(),
  );
  let tail: Promise<unknown> = Promise.resolve();
  let writer: VaultFamilyWriter | undefined;
  let journal: VaultFamilyJournal | undefined;
  const locallyUnconfirmed = new Set<string>();
  function serial<T>(run: () => Promise<T>, unavailable: T): Promise<T> {
    const operation = tail.then(run).catch(() => unavailable);
    tail = operation;
    return operation;
  }
  async function familyWriter(): Promise<VaultFamilyWriter> {
    writer ??= await options.writer();
    if (writer.family !== family) throw new Error('Wrong credential writer.');
    return writer;
  }
  async function custodyJournal(): Promise<VaultFamilyJournal | null> {
    if (!options.journal) return null;
    journal ??= await options.journal();
    if (journal.family !== family) throw new Error('Wrong custody journal.');
    return journal;
  }
  function fenceFailure(error: unknown): Failure {
    return blocked(
      'unavailable',
      error instanceof GitHubCredentialFenceReadError
        ? error.reason
        : error instanceof VaultFamilyCustodyError
          ? 'parse_failed'
          : 'read_failed',
    );
  }
  async function readFence(): Promise<FenceRead> {
    try {
      return { kind: 'fence', fence: sidecar ? await sidecar.read() : null };
    } catch (error) {
      return fenceFailure(error);
    }
  }
  async function entries(
    repository: VaultRepository,
  ): Promise<readonly VaultEntryMetadata[]> {
    return (await repository.list()).filter((entry) => entry.family === family);
  }
  /** `gone` when another delete removed the entry first. */
  async function remove(
    entry: VaultEntryMetadata,
    stored: string | null,
  ): Promise<
    { readonly kind: 'committed' } | { readonly kind: 'gone' } | Failure
  > {
    // Delete closes admission without loading the key. Fence read failures
    // never reach here: they block resolution and keep the credential.
    const deletes = await familyWriter();
    const idempotencyKey = randomUUID();
    const submit = (): ReturnType<VaultFamilyWriter['delete']> =>
      deletes.delete({
        ref: entry.ref,
        expectedRevision: entry.revision,
        idempotencyKey,
      });
    const custody = await custodyJournal();
    // A journaled delete commits only while the record is the one read.
    const result = custody
      ? await custody.bind(
          idempotencyKey,
          { kind: 'delete', expected: stored },
          submit,
        )
      : await submit();
    if (result.kind === 'committed' || result.kind === 'not_found') {
      locallyUnconfirmed.delete(entry.ref.entryId);
      return result.kind === 'committed'
        ? { kind: 'committed' }
        : { kind: 'gone' };
    }
    return mutationFailure(result);
  }
  /**
   * A create-only (or install-once) seed's replace of its own placeholder
   * that failed too: the record names a later revision of the same, still
   * unconfirmed entry. Only seeds wrote that entry (such a seed never writes
   * after a set), so it stays a placeholder and the next import retries it.
   */
  function seedRetry(
    record: VaultFamilyCustodyRecord,
    entry: VaultEntryMetadata,
  ): boolean {
    const { pin } = record.fence;
    return (
      createOnly &&
      record.by === 'seed' &&
      entry.state === 'unconfirmed' &&
      pin.ref.vaultId === entry.ref.vaultId &&
      pin.ref.entryId === entry.ref.entryId &&
      pin.revision > entry.revision
    );
  }
  async function classify(
    repository: VaultRepository,
    probed = false,
  ): Promise<FamilyState | Failure> {
    let custody: VaultFamilyJournal | null;
    let stored: string | null;
    try {
      custody = await custodyJournal();
      if (!custody) return blocked('unavailable');
      stored = custody.readStored();
    } catch (error) {
      return fenceFailure(error);
    }
    const rows = await entries(repository);
    const entry = rows[0];
    if (!entry)
      return stored === null
        ? { kind: 'unwritten', stored: null }
        : { kind: 'cleared', stored };
    // Never pick a winner from a damaged family singleton.
    if (rows.length > 1) return { kind: 'damaged', stored };
    let read: VaultFamilyJournalRead;
    try {
      read = custody.decode(stored);
      if (read.kind === 'locked' && !probed) await options.probeKeyIfDue();
    } catch (error) {
      return error instanceof VaultFamilyCustodyError
        ? { kind: 'unreadable', stored, entry, failure: fenceFailure(error) }
        : fenceFailure(error);
    }
    if (read.kind === 'locked') {
      // The entries listed above predate any key the probe loaded: start over.
      if (!probed) return classify(repository, true);
      return { kind: 'locked', stored: read.stored, entry };
    }
    const { record } = read;
    // Another custody's record is another build's switch: never this row's fence.
    if (record !== null && record.custody !== row.custody)
      return {
        kind: 'unreadable',
        stored,
        entry,
        failure: blocked('unavailable', 'parse_failed'),
      };
    if (
      record === null ||
      !(
        samePin(record.fence.pin, {
          ref: entry.ref,
          revision: entry.revision,
        }) || seedRetry(record, entry)
      )
    )
      return { kind: 'unpinned', stored, entry };
    const kind =
      entry.state === 'available'
        ? 'held'
        : entry.state === 'unconfirmed'
          ? 'placeholder'
          : 'pinned-unusable';
    return { kind, stored, entry, record };
  }
  /** Owned copies always count; a mirror copy only under this build and generation. */
  function boundTo(
    record: VaultFamilyCustodyRecord,
    generation: string | null,
  ): boolean {
    return (
      owned ||
      (sameIdentity(record.fence.source, identity) &&
        generation !== null &&
        record.fence.legacyGeneration === generation)
    );
  }
  async function journaledLookup(
    repository: VaultRepository,
  ): Promise<Found | Failure> {
    const state = await classify(repository);
    switch (state.kind) {
      case 'blocked':
      case 'absent':
        return state;
      case 'unwritten':
      case 'cleared':
        return absent('absent');
      case 'damaged':
        return blocked('unconfirmed');
      case 'unreadable':
        return state.failure;
      case 'locked':
        return blocked('locked');
      case 'unpinned':
        // The vault holds the only owned copy: an unbound one is kept.
        if (owned) return blocked('unconfirmed');
        break;
      default: {
        const generation =
          owned || !sameIdentity(state.record.fence.source, identity)
            ? null
            : await options.legacyGeneration(identity);
        if (boundTo(state.record, generation))
          return state.kind === 'held'
            ? { entry: state.entry, legacyGeneration: generation }
            : entryFailure(state.entry.state);
      }
    }
    // A mirror copy the record doesn't bind to the current legacy file.
    const deleted = await remove(state.entry, state.stored);
    return deleted.kind === 'committed' || deleted.kind === 'gone'
      ? absent('stale')
      : deleted;
  }
  async function sidecarLookup(
    repository: VaultRepository,
  ): Promise<Found | Failure> {
    const rows = await entries(repository);
    if (!rows.length) return absent('absent');
    // Never pick a winner from a damaged family singleton.
    if (rows.length !== 1) return blocked('unconfirmed');
    const entry = rows[0];
    if (!entry) return absent('absent');
    // Only a missing fence (null) is unbound; a failed read deletes nothing.
    const read = await readFence();
    if (read.kind !== 'fence') return read;
    const { fence } = read;
    const bound =
      fence &&
      sameIdentity(fence.source, identity) &&
      samePin(fence.pin, { ref: entry.ref, revision: entry.revision });
    const generation = bound ? await options.legacyGeneration(identity) : null;
    if (
      !fence ||
      !bound ||
      generation === null ||
      generation !== fence.legacyGeneration
    ) {
      const deleted = await remove(entry, null);
      return deleted.kind === 'committed' || deleted.kind === 'gone'
        ? absent('stale')
        : deleted;
    }
    if (locallyUnconfirmed.has(entry.ref.entryId))
      return blocked('unconfirmed');
    return { entry, legacyGeneration: generation };
  }
  const lookup = journalSlot === null ? sidecarLookup : journaledLookup;
  /** Admitted with the generation the lookup bound this pin to. */
  async function admit(
    pin: VaultSecretPin,
  ): Promise<
    | { readonly kind: 'admitted'; readonly legacyGeneration: string | null }
    | Exclude<GitHubCredentialAdmission, { readonly kind: 'admitted' }>
  > {
    const repository = await options.repository();
    const found = await lookup(repository);
    if (!('entry' in found))
      return found.kind === 'blocked' && found.fenceReadFailure
        ? {
            kind: 'refused',
            reason: found.reason,
            fenceReadFailure: found.fenceReadFailure,
          }
        : { kind: 'refused', reason: found.reason };
    if (!samePin(pin, { ref: found.entry.ref, revision: found.entry.revision }))
      return { kind: 'refused', reason: 'stale' };
    const admitted = admission(repository.admit(pin));
    return admitted.kind === 'admitted'
      ? { kind: 'admitted', legacyGeneration: found.legacyGeneration }
      : admitted;
  }
  async function putEntry(
    repository: VaultRepository,
    entry: VaultEntryMetadata | undefined,
    { label, material }: WriteRequest,
  ): Promise<{
    readonly idempotencyKey: string;
    readonly put: () => ReturnType<VaultFamilyWriter['put']>;
  }> {
    if (repository.status().protection.state !== 'available')
      await options.probeKeyIfDue();
    const puts = await familyWriter();
    const idempotencyKey = randomUUID();
    return {
      idempotencyKey,
      put: () =>
        puts.put({
          ...(entry
            ? { ref: entry.ref, expectedRevision: entry.revision }
            : { entryId: null, expectedRevision: null, family }),
          label,
          material,
          expiresAt: null,
          idempotencyKey,
        }),
    };
  }
  async function sidecarWrite(
    repository: VaultRepository,
    request: WriteRequest,
  ): Promise<GitHubCredentialMutation> {
    const { ifAbsent, generation } = request;
    const rows = await entries(repository);
    if (rows.length > 1) return blocked('unconfirmed');
    const entry = rows[0];
    // Read even with no row: an unreadable fence refuses before any write.
    if (ifAbsent && seed === 'converge') {
      const read = await readFence();
      if (read.kind !== 'fence') return read;
      const { fence } = read;
      // Only a copy fenced to this generation counts as present: a stale one
      // (a missed write-through) is what resolve would delete, so replace it.
      if (
        entry &&
        fence &&
        sameIdentity(fence.source, identity) &&
        samePin(fence.pin, { ref: entry.ref, revision: entry.revision }) &&
        fence.legacyGeneration === generation &&
        !locallyUnconfirmed.has(entry.ref.entryId)
      )
        return { kind: 'unchanged' };
    }
    const { put } = await putEntry(repository, entry, request);
    const result = await put();
    if (result.kind === 'blocked') return blocked(blockReason(result.reason));
    if (result.kind !== 'committed') return mutationFailure(result);
    if (!sidecar) return blocked('unconfirmed');
    // Put commits first. Until the atomic fence write, the old/missing fence
    // mismatches this revision: every crash between the two deletes on resolve.
    locallyUnconfirmed.add(result.pin.ref.entryId);
    try {
      await sidecar.write({
        source: identity,
        pin: result.pin,
        legacyGeneration: generation,
      });
    } catch {
      return blocked('unconfirmed');
    }
    locallyUnconfirmed.delete(result.pin.ref.entryId);
    return { kind: 'committed' };
  }
  /**
   * An install-once seed over a held copy: `unchanged` only for the same
   * bytes, compared in constant time; any other copy is a `conflict`, and the
   * copy and its record stay as they are.
   */
  async function installedMatch(
    repository: VaultRepository,
    entry: VaultEntryMetadata,
    material: Uint8Array,
  ): Promise<GitHubCredentialMutation> {
    const read = await repository.get(entry.ref);
    if (read.kind === 'blocked') return blocked(blockReason(read.reason));
    if (read.kind !== 'available') return blocked('unconfirmed');
    try {
      if (!samePin(read.pin, { ref: entry.ref, revision: entry.revision }))
        return blocked('unconfirmed');
      return read.material.length === material.length &&
        timingSafeEqual(read.material, material)
        ? { kind: 'unchanged' }
        : { kind: 'conflict' };
    } finally {
      read.material.fill(0);
    }
  }
  async function journaledWrite(
    repository: VaultRepository,
    request: WriteRequest,
  ): Promise<GitHubCredentialMutation> {
    const { ifAbsent, generation } = request;
    const state = await classify(repository);
    let entry: VaultEntryMetadata | undefined;
    switch (state.kind) {
      case 'blocked':
      case 'absent':
        return state;
      case 'damaged':
        return blocked('unconfirmed');
      case 'locked':
        return blocked('locked');
      case 'unreadable':
        // A set replaces a record this row can't read (damaged, another
        // custody's, or a newer codec after a downgrade) on its raw bytes, so
        // the family stays writable; a seed never does.
        if (ifAbsent) return state.failure;
        entry = state.entry;
        break;
      case 'unwritten':
        break;
      case 'cleared':
        // A vault-authoritative family stays cleared until an explicit set.
        if (ifAbsent && createOnly && !reinstallsCleared)
          return absent('stale');
        break;
      case 'unpinned':
        // An owned copy the record doesn't name may hold committed bytes.
        if (ifAbsent && createOnly) return blocked('unconfirmed');
        entry = state.entry;
        break;
      default:
        entry = state.entry;
        if (!ifAbsent) break;
        if (seed === 'converge') {
          // Only a copy fenced to this generation counts as present: anything
          // else (a stale copy, a failed create's placeholder) is rewritten.
          if (state.kind === 'held' && boundTo(state.record, generation))
            return { kind: 'unchanged' };
          break;
        }
        // create-only never overwrites committed bytes, and replaces only the
        // placeholder of its own failed create, never one a failed set left.
        if (state.kind === 'held')
          return seed === 'install-once'
            ? installedMatch(repository, state.entry, request.material)
            : { kind: 'unchanged' };
        if (state.kind === 'pinned-unusable')
          return entryFailure(state.entry.state);
        if (state.record.by !== 'seed') return blocked('unconfirmed');
    }
    const { idempotencyKey, put } = await putEntry(repository, entry, request);
    const custody = await custodyJournal();
    if (!custody) return blocked('unavailable');
    // The custody record commits with the put's intent: no fence gap.
    const result = await custody.bind(
      idempotencyKey,
      {
        kind: 'put',
        expected: state.stored,
        custody: owned ? 'owned' : 'mirror',
        source: identity,
        legacyGeneration: generation,
        by: ifAbsent ? 'seed' : 'set',
      },
      put,
    );
    if (result.kind === 'blocked') return blocked(blockReason(result.reason));
    if (result.kind !== 'committed') return mutationFailure(result);
    return { kind: 'committed' };
  }
  function write(
    input: GitHubCredentialWrite,
    ifAbsent: boolean,
  ): Promise<GitHubCredentialMutation> {
    // Snapshot before queueing: the caller may zero its buffer immediately.
    const material = Uint8Array.from(input.material);
    const source = { ...input.source };
    const generation = input.legacyGeneration;
    return serial<GitHubCredentialMutation>(async () => {
      if (!identityBound || !sameIdentity(source, identity))
        return blocked('denied');
      // A newest-wins seed merges records, which only its family's own
      // document code can do; these bytes are opaque here.
      if (ifAbsent && (seed === null || seed === 'newest-wins'))
        return blocked('denied');
      // A row without its own label never writes through this authority.
      if (
        label === null ||
        !generation ||
        !material.length ||
        material.length > row.maxBytes
      )
        return blocked('denied');
      // Only a trusted explicit Linear save can originate without a file.
      // Import (even into owned custody) still rechecks inside this queue.
      if (
        ifAbsent ||
        !owned ||
        row.family !== LINEAR_TOKEN_OWNED_FAMILY_ROW.family ||
        generation !== VAULT_FAMILY_OWNED_PUT_GENERATION
      ) {
        const current = await options.legacyGeneration(identity);
        if (current === null || current !== generation) return absent('stale');
      }
      const repository = await options.repository();
      const request = { ifAbsent, generation, material, label };
      return journalSlot === null
        ? sidecarWrite(repository, request)
        : journaledWrite(repository, request);
    }, blocked('unavailable')).finally(() => material.fill(0));
  }
  return {
    resolve: (purpose) =>
      serial<GitHubCredentialResolution>(async () => {
        if (!identityBound) return blocked('denied');
        if (!purposes.includes(purpose)) return blocked('denied');
        const repository = await options.repository();
        const found = await lookup(repository);
        if (!('entry' in found)) return found;
        const read = await repository.get(found.entry.ref);
        if (read.kind === 'not_found') return absent('absent');
        if (read.kind === 'unconfirmed') return blocked('unconfirmed');
        if (read.kind === 'blocked') return blocked(blockReason(read.reason));
        let delivered = false;
        try {
          const checked = await admit(read.pin);
          if (checked.kind !== 'admitted')
            return checked.reason === 'absent' || checked.reason === 'stale'
              ? absent(checked.reason)
              : blocked(checked.reason, checked.fenceReadFailure);
          delivered = true;
          // The generation the admission checked this pin against, so a
          // caller labeling the copy never relies on its own outer reads.
          const { legacyGeneration } = checked;
          return {
            kind: 'available',
            material: read.material,
            ...(legacyGeneration === null ? {} : { legacyGeneration }),
            admit: <T>(use: () => T): Promise<GitHubCredentialUse<T>> =>
              serial<GitHubCredentialUse<T>>(
                async () => {
                  const checked = await admit(read.pin);
                  return checked.kind === 'admitted'
                    ? { kind: 'admitted', value: use() }
                    : checked;
                },
                { kind: 'refused', reason: 'unavailable' },
              ),
          };
        } finally {
          if (!delivered) read.material.fill(0);
        }
      }, blocked('unavailable')),
    presence: () =>
      serial<VaultFamilyPresence>(async () => {
        if (!identityBound) return 'unreadable';
        const found = await lookup(await options.repository());
        if ('entry' in found) return 'stored';
        return found.kind === 'absent' ? 'absent' : 'unreadable';
      }, 'unreadable'),
    importedFrom: (generation) =>
      serial<boolean>(async () => {
        if (!identityBound || journalSlot === null || !generation) return false;
        const state = await classify(await options.repository());
        return (
          state.kind === 'held' &&
          state.record.by === 'seed' &&
          sameIdentity(state.record.fence.source, identity) &&
          state.record.fence.legacyGeneration === generation
        );
      }, false),
    set: (input) => write(input, false),
    importIfAbsent: (input) => write(input, true),
    clear: () =>
      serial<GitHubCredentialMutation>(async () => {
        if (!identityBound || row.clear === 'never') return blocked('denied');
        const repository = await options.repository();
        // Fenced (q-6): each delete commits only under the record read here,
        // before the entries, so any write since (each moves the record)
        // refuses it even when the entry revision still matches. The raw
        // record needs no key, so a clear never waits for an unlock.
        let custody: VaultFamilyJournal | null;
        let stored: string | null;
        try {
          custody = await custodyJournal();
          stored = custody ? custody.readStored() : null;
        } catch (error) {
          return fenceFailure(error);
        }
        const found = await entries(repository);
        // An empty family's clear is fenced the same way, by the CAS alone.
        if (!found.length)
          return custody && !custody.markCleared(stored)
            ? blocked('unconfirmed')
            : { kind: 'committed' };
        for (const entry of found) {
          const result = await remove(entry, stored);
          // A delete refused as not found ran no CAS: a write since the
          // snapshot (a clear then a set) must still fail this clear.
          if (result.kind === 'gone') {
            if (custody && !custody.markCleared(stored))
              return blocked('unconfirmed');
          } else if (result.kind !== 'committed') return result;
          // Each bound delete leaves the marker where there was no record.
          if (custody) stored ??= VAULT_FAMILY_CLEARED;
        }
        // A retained fence names a deleted ref and cannot authorize a new create.
        return { kind: 'committed' };
      }, blocked('unavailable')),
  };
}
