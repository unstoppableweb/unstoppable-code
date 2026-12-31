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
  readonly build: string;
}
export interface GitHubCredentialFence {
  readonly source: GitHubCredentialIdentity;
  readonly pin: VaultSecretPin;
  readonly legacyGeneration: string;
}
export interface GitHubCredentialFenceStore {
  read(): Promise<GitHubCredentialFence | null>;
  write(fence: GitHubCredentialFence): Promise<void>;
}

export function fenceReadFailureFromCode(
  code: unknown,
): GitHubCredentialFenceReadFailure {
  return typeof code === 'string' && /^E[A-Z0-9]{1,31}$/.test(code)
    ? `E${code.slice(1)}`
    : 'read_failed';
}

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

export type VaultFamilyPresence = 'stored' | 'absent' | 'unreadable';
export type GitHubCredentialMutation =
  | { readonly kind: 'committed' }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'conflict' }
  | Exclude<GitHubCredentialResolution, { readonly kind: 'available' }>;
export interface VaultFamilyAuthority<Purpose extends string = string> {
  resolve(purpose: Purpose): Promise<GitHubCredentialResolution>;
  set(input: GitHubCredentialWrite): Promise<GitHubCredentialMutation>;
  clear(): Promise<GitHubCredentialMutation>;
  importIfAbsent(
    input: GitHubCredentialWrite,
  ): Promise<GitHubCredentialMutation>;
}
export interface VaultFamilyPresenceSource {
  presence(): Promise<VaultFamilyPresence>;
}
export interface VaultFamilyImportSource {
  importedFrom(generation: string): Promise<boolean>;
}
export interface VaultFamilyLegacySource {
  legacyHeld(generation: string): Promise<boolean | null>;
}
export interface GitHubCredentialAuthority
  extends
    VaultFamilyAuthority<GitHubCredentialPurpose>,
    GitHubCredentialSource {}
export interface GitHubCredentialAuthorityOptions {
  readonly identity: GitHubCredentialIdentity;
  readonly repository: () => Promise<VaultRepository>;
  readonly probeKeyIfDue: () => Promise<void>;
  readonly writer: () => Promise<VaultFamilyWriter>;
  readonly fences: GitHubCredentialFenceStore;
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
  readonly fences?: GitHubCredentialFenceStore;
  readonly journal?: () => Promise<VaultFamilyJournal>;
  readonly reportsDamage?: true;
}

interface Found {
  readonly entry: VaultEntryMetadata;
  readonly legacyGeneration: string | null;
}

type FenceRead =
  | { readonly kind: 'fence'; readonly fence: GitHubCredentialFence | null }
  | Failure;

type FamilyState =
  | { readonly kind: 'unwritten'; readonly stored: null }
  | { readonly kind: 'cleared'; readonly stored: string }
  | { readonly kind: 'damaged'; readonly stored: string | null }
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
  | {
      readonly kind: 'unpinned';
      readonly stored: string | null;
      readonly entry: VaultEntryMetadata;
    }
  | {
      readonly kind: 'held' | 'placeholder' | 'pinned-unusable';
      readonly stored: string | null;
      readonly entry: VaultEntryMetadata;
      readonly record: VaultFamilyCustodyRecord;
    };

interface WriteRequest {
  readonly ifAbsent: boolean;
  readonly generation: string;
  readonly material: Uint8Array;
  readonly label: string;
}

export function createGitHubCredentialAuthority(
  options: GitHubCredentialAuthorityOptions,
): GitHubCredentialAuthority &
  VaultFamilyPresenceSource &
  VaultFamilyLegacySource {
  return createVaultFamilyAuthority<GitHubCredentialPurpose>({
    ...options,
    row: GITHUB_PAT_FAMILY_ROW,
  });
}

export function createVaultFamilyAuthority<Purpose extends string = string>(
  options: VaultFamilyAuthorityOptions,
): VaultFamilyAuthority<Purpose> &
  VaultFamilyPresenceSource &
  VaultFamilyImportSource &
  VaultFamilyLegacySource {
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
  const createOnly = seed === 'create-only' || seed === 'install-once';
  const reinstallsCleared = seed === 'install-once' && row.clear === 'never';
  const purposes: readonly string[] = [...row.readPurposes];
  const identity = Object.freeze({
    brandId: options.identity.brandId,
    build: options.identity.build,
  });
  const identityBound = Boolean(
    identity.brandId.trim() && identity.build.trim(),
  );
  const damaged = (): Failure => ({
    kind: 'blocked',
    reason: blockReason('corrupt'),
    ...(options.reportsDamage && { damaged: true }),
  });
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
  async function remove(
    entry: VaultEntryMetadata,
    stored: string | null,
  ): Promise<
    { readonly kind: 'committed' } | { readonly kind: 'gone' } | Failure
  > {
    const deletes = await familyWriter();
    const idempotencyKey = randomUUID();
    const submit = (): ReturnType<VaultFamilyWriter['delete']> =>
      deletes.delete({
        ref: entry.ref,
        expectedRevision: entry.revision,
        idempotencyKey,
      });
    const custody = await custodyJournal();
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
      if (!probed) return classify(repository, true);
      return { kind: 'locked', stored: read.stored, entry };
    }
    const { record } = read;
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
            : state.entry.state === 'corrupt'
              ? damaged()
              : entryFailure(state.entry.state);
      }
    }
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
    if (rows.length !== 1) return blocked('unconfirmed');
    const entry = rows[0];
    if (!entry) return absent('absent');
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
    if (ifAbsent && seed === 'converge') {
      const read = await readFence();
      if (read.kind !== 'fence') return read;
      const { fence } = read;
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
  async function sidecarHolds(
    repository: VaultRepository,
    generation: string,
  ): Promise<boolean | null> {
    const rows = await entries(repository);
    const [entry] = rows;
    if (!entry) return false;
    if (rows.length > 1) return null;
    const read = await readFence();
    if (read.kind !== 'fence') return null;
    const { fence } = read;
    return (
      fence !== null &&
      sameIdentity(fence.source, identity) &&
      samePin(fence.pin, { ref: entry.ref, revision: entry.revision }) &&
      fence.legacyGeneration === generation &&
      !locallyUnconfirmed.has(entry.ref.entryId)
    );
  }
  async function journalHolds(
    repository: VaultRepository,
    generation: string,
  ): Promise<boolean | null> {
    const state = await classify(repository);
    switch (state.kind) {
      case 'unwritten':
        return false;
      case 'cleared':
        return owned && !reinstallsCleared;
      case 'held':
        return boundTo(state.record, generation);
      case 'unpinned':
        return owned ? null : false;
      case 'placeholder':
        return owned && state.record.by === 'seed' ? false : null;
      default:
        return null;
    }
  }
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
        if (ifAbsent) return state.failure;
        entry = state.entry;
        break;
      case 'unwritten':
        break;
      case 'cleared':
        if (ifAbsent && createOnly && !reinstallsCleared)
          return absent('stale');
        break;
      case 'unpinned':
        if (ifAbsent && createOnly) return blocked('unconfirmed');
        entry = state.entry;
        break;
      default:
        entry = state.entry;
        if (!ifAbsent) break;
        if (seed === 'converge') {
          if (state.kind === 'held' && boundTo(state.record, generation))
            return { kind: 'unchanged' };
          break;
        }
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
    const material = Uint8Array.from(input.material);
    const source = { ...input.source };
    const generation = input.legacyGeneration;
    return serial<GitHubCredentialMutation>(async () => {
      if (!identityBound || !sameIdentity(source, identity))
        return blocked('denied');
      if (ifAbsent && (seed === null || seed === 'newest-wins'))
        return blocked('denied');
      if (
        label === null ||
        !generation ||
        !material.length ||
        material.length > row.maxBytes
      )
        return blocked('denied');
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
        if (read.kind === 'blocked')
          return read.reason === 'corrupt'
            ? damaged()
            : blocked(blockReason(read.reason));
        let delivered = false;
        try {
          const checked = await admit(read.pin);
          if (checked.kind !== 'admitted')
            return checked.reason === 'absent' || checked.reason === 'stale'
              ? absent(checked.reason)
              : blocked(checked.reason, checked.fenceReadFailure);
          delivered = true;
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
    legacyHeld: (generation) =>
      serial<boolean | null>(async () => {
        if (!identityBound) return null;
        const repository = await options.repository();
        return journalSlot === null
          ? sidecarHolds(repository, generation)
          : journalHolds(repository, generation);
      }, null),
    set: (input) => write(input, false),
    importIfAbsent: (input) => write(input, true),
    clear: () =>
      serial<GitHubCredentialMutation>(async () => {
        if (!identityBound || row.clear === 'never') return blocked('denied');
        const repository = await options.repository();
        let custody: VaultFamilyJournal | null;
        let stored: string | null;
        try {
          custody = await custodyJournal();
          stored = custody ? custody.readStored() : null;
        } catch (error) {
          return fenceFailure(error);
        }
        const found = await entries(repository);
        if (!found.length)
          return custody && !custody.markCleared(stored)
            ? blocked('unconfirmed')
            : { kind: 'committed' };
        for (const entry of found) {
          const result = await remove(entry, stored);
          if (result.kind === 'gone') {
            if (custody && !custody.markCleared(stored))
              return blocked('unconfirmed');
          } else if (result.kind !== 'committed') return result;
          if (custody) stored ??= VAULT_FAMILY_CLEARED;
        }
        return { kind: 'committed' };
      }, blocked('unavailable')),
  };
}
