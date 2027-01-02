import { randomUUID } from 'node:crypto';
import type {
  VaultBlockReason,
  VaultEntryMetadata,
  VaultFamilyWriter,
  VaultRepository,
  VaultSecretPin,
} from '../../vault/contracts';
import { readCloudAccountRecord, type CloudAccountRecord } from './record';

export const CLOUD_ACCOUNT_VAULT_FAMILY = 'cloud-account';

export type CloudAccountCustodyState = 'active';

export interface CloudAccountConnectReceipt {
  readonly credentialDigest: string;
  readonly credentialGeneration: number;
  readonly completed: boolean;
}

export interface CloudAccountProvenance {
  readonly credentialGeneration: number;
  readonly credential: 'unknown' | 'accepted' | 'rejected' | 'forbidden';
  readonly membership: boolean;
  readonly policy: boolean;
}

export interface CloudAccountCustodyDocument {
  readonly version: 1;
  readonly endpointAuthority: string | null;
  readonly state: CloudAccountCustodyState;
  readonly credentialGeneration: number;
  readonly record: CloudAccountRecord | null;
  readonly provenance?: CloudAccountProvenance;
  readonly connectReceipts?: Readonly<
    Record<string, CloudAccountConnectReceipt>
  >;
}

export interface CloudAccountCustodyPin {
  readonly pin: VaultSecretPin;
}

export type CloudAccountCustodyUnavailable =
  | Exclude<VaultBlockReason, 'expired'>
  | 'unconfirmed'
  | 'ambiguous'
  | 'endpoint_mismatch'
  | 'malformed';

export type CloudAccountCustodyRead =
  | { readonly kind: 'absent' }
  | {
      readonly kind: 'ok';
      readonly document: CloudAccountCustodyDocument;
      readonly pin: CloudAccountCustodyPin;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: CloudAccountCustodyUnavailable;
    };

export type CloudAccountCustodyCommit =
  | {
      readonly kind: 'committed';
      readonly document: CloudAccountCustodyDocument;
      readonly pin: CloudAccountCustodyPin;
    }
  | { readonly kind: 'superseded' }
  | {
      readonly kind: 'unavailable';
      readonly reason: CloudAccountCustodyUnavailable;
    }
  | { readonly kind: 'outcome_unknown' };

export interface CloudAccountCustody {
  read(): Promise<CloudAccountCustodyRead>;
  commit(input: {
    readonly expected: CloudAccountCustodyPin | null;
    readonly state: CloudAccountCustodyState;
    readonly credentialGeneration: number;
    readonly record: CloudAccountRecord | null;
    readonly provenance?: CloudAccountProvenance;
    readonly connectReceipts?: Readonly<
      Record<string, CloudAccountConnectReceipt>
    >;
    readonly signal?: AbortSignal;
  }): Promise<CloudAccountCustodyCommit>;
  resetUnreadable(
    credentialGeneration: number,
    signal?: AbortSignal,
  ): Promise<CloudAccountCustodyReset>;
}

export interface CloudAccountCustodyOptions {
  readonly endpointAuthority?: string | null;
  readonly repository: () => Promise<VaultRepository>;
  readonly writer: () => Promise<VaultFamilyWriter>;
  readonly probeKeyIfDue?: () => Promise<void>;
}

const LABELS: Readonly<Record<CloudAccountCustodyState, string>> = {
  active: 'Cloud account',
};

function stateOfLabel(label: string): CloudAccountCustodyState | null {
  if (label === LABELS.active) return 'active';
  return null;
}

const RESETTABLE: ReadonlySet<CloudAccountCustodyUnavailable> = new Set([
  'malformed',
  'ambiguous',
  'corrupt',
  'key_missing',
  'endpoint_mismatch',
]);

export type CloudAccountCustodyReset =
  | { readonly kind: 'absent' }
  | { readonly kind: 'readable' }
  | CloudAccountCustodyCommit;

const MAX_CONNECT_RECEIPTS = 64;

export function withConnectReceipt(
  receipts: CloudAccountCustodyDocument['connectReceipts'],
  commandId: string,
  receipt: CloudAccountConnectReceipt,
): Readonly<Record<string, CloudAccountConnectReceipt>> {
  const others = Object.entries(receipts ?? {}).filter(
    ([command]) => command !== commandId,
  );
  return Object.fromEntries([...others, [commandId, receipt]]);
}

function retainedConnectReceipts(
  receipts: CloudAccountCustodyDocument['connectReceipts'],
): Readonly<Record<string, CloudAccountConnectReceipt>> {
  return Object.fromEntries(
    Object.entries(receipts ?? {}).slice(-MAX_CONNECT_RECEIPTS),
  );
}

function encode(
  document: {
    readonly state: CloudAccountCustodyState;
    readonly credentialGeneration: number;
    readonly record: CloudAccountRecord | null;
    readonly provenance?: CloudAccountProvenance;
    readonly connectReceipts?: Readonly<
      Record<string, CloudAccountConnectReceipt>
    >;
  },
  endpointAuthority: string | null,
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      version: 1,
      endpointAuthority,
      state: document.state,
      credentialGeneration: document.credentialGeneration,
      entry: document.record
        ? {
            ...document.record.entry,
            organizationAccessLossState: document.record
              .organizationAccessLossState
              ? { ...document.record.organizationAccessLossState, pending: [] }
              : undefined,
          }
        : null,
      provenance: document.provenance,
      connectReceipts: retainedConnectReceipts(document.connectReceipts),
    }),
  );
}

function decodeProvenance(
  value: unknown,
  generation: number,
): CloudAccountProvenance | undefined {
  if (value === undefined) return undefined;
  const unverified: CloudAccountProvenance = {
    credentialGeneration: generation,
    credential: 'unknown',
    membership: false,
    policy: false,
  };
  if (typeof value !== 'object' || value === null) return unverified;
  const credential: unknown = Reflect.get(value, 'credential');
  const membership: unknown = Reflect.get(value, 'membership');
  const policy: unknown = Reflect.get(value, 'policy');
  if (
    Reflect.get(value, 'credentialGeneration') !== generation ||
    (credential !== 'unknown' &&
      credential !== 'accepted' &&
      credential !== 'rejected' &&
      credential !== 'forbidden') ||
    typeof membership !== 'boolean' ||
    typeof policy !== 'boolean'
  )
    return unverified;
  return Object.freeze({
    credentialGeneration: generation,
    credential,
    membership,
    policy,
  });
}

function decode(material: Uint8Array): CloudAccountCustodyDocument | null {
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(material),
    );
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const version: unknown = Reflect.get(value, 'version');
  const endpointAuthority: unknown =
    Reflect.get(value, 'endpointAuthority') ?? null;
  const state: unknown = Reflect.get(value, 'state');
  const generation: unknown = Reflect.get(value, 'credentialGeneration');
  const entry: unknown = Reflect.get(value, 'entry');
  const receipts: unknown = Reflect.get(value, 'connectReceipts') ?? {};
  if (
    typeof receipts !== 'object' ||
    receipts === null ||
    Array.isArray(receipts)
  )
    return null;
  const connectReceipts: Record<string, CloudAccountConnectReceipt> = {};
  for (const [command, payload] of Object.entries(receipts)) {
    if (
      !/^[a-f0-9]{64}$/.test(command) ||
      typeof payload !== 'object' ||
      payload === null
    )
      return null;
    const credentialDigest: unknown = Reflect.get(payload, 'credentialDigest');
    const credentialGeneration: unknown = Reflect.get(
      payload,
      'credentialGeneration',
    );
    const completed: unknown = Reflect.get(payload, 'completed');
    if (
      typeof credentialDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(credentialDigest) ||
      typeof credentialGeneration !== 'number' ||
      !Number.isSafeInteger(credentialGeneration) ||
      credentialGeneration < 0 ||
      typeof completed !== 'boolean'
    )
      return null;
    connectReceipts[command] = Object.freeze({
      credentialDigest,
      credentialGeneration,
      completed,
    });
  }

  if (
    version !== 1 ||
    (endpointAuthority !== null && typeof endpointAuthority !== 'string') ||
    state !== 'active' ||
    typeof generation !== 'number' ||
    !Number.isSafeInteger(generation) ||
    generation < 0
  )
    return null;
  if (entry === null)
    return Object.freeze({
      version: 1,
      endpointAuthority,
      state,
      credentialGeneration: generation,
      connectReceipts: Object.freeze(connectReceipts),
      record: null,
    });
  const rawProvenance: unknown = Reflect.get(value, 'provenance');
  const provenance = decodeProvenance(rawProvenance, generation);
  const record = readCloudAccountRecord(entry);
  return record
    ? Object.freeze({
        version: 1,
        endpointAuthority,
        state,
        credentialGeneration: generation,
        connectReceipts: Object.freeze(connectReceipts),
        record,
        ...(provenance ? { provenance } : {}),
      })
    : null;
}

export { decode as decodeCloudAccountDocument };

export function createCloudAccountCustody(
  options: CloudAccountCustodyOptions,
): CloudAccountCustody {
  const endpointAuthority = options.endpointAuthority ?? null;
  let writer: Promise<VaultFamilyWriter> | undefined;
  async function familyWriter(): Promise<VaultFamilyWriter | null> {
    writer ??= options.writer().catch((error: unknown) => {
      writer = undefined;
      throw error;
    });
    let minted: VaultFamilyWriter;
    try {
      minted = await writer;
    } catch {
      return null;
    }
    if (minted.family !== CLOUD_ACCOUNT_VAULT_FAMILY)
      throw new Error('Wrong credential writer.');
    return minted;
  }
  const VAULT_THREW = Object.freeze({
    kind: 'unavailable',
    reason: 'unavailable',
  } as const);
  async function entries(
    repository: VaultRepository,
  ): Promise<readonly VaultEntryMetadata[]> {
    return (await repository.list()).filter(
      (entry) => entry.family === CLOUD_ACCOUNT_VAULT_FAMILY,
    );
  }

  async function read(): Promise<CloudAccountCustodyRead> {
    try {
      return await readHeld();
    } catch {
      return VAULT_THREW;
    }
  }

  async function readHeld(): Promise<CloudAccountCustodyRead> {
    const repository = await options.repository();
    const held = await entries(repository);
    if (held.length === 0) return { kind: 'absent' };
    if (held.length > 1) return { kind: 'unavailable', reason: 'ambiguous' };
    const [metadata] = held;
    if (!metadata) return { kind: 'absent' };
    const outcome = await repository.get(metadata.ref);
    switch (outcome.kind) {
      case 'not_found':
        return { kind: 'absent' };
      case 'unconfirmed':
        return { kind: 'unavailable', reason: 'unconfirmed' };
      case 'blocked':
        return {
          kind: 'unavailable',
          reason: outcome.reason === 'expired' ? 'unavailable' : outcome.reason,
        };
      case 'available': {
        const document = decode(outcome.material);
        outcome.material.fill(0);
        if (document && document.endpointAuthority !== endpointAuthority)
          return { kind: 'unavailable', reason: 'endpoint_mismatch' };
        return document && stateOfLabel(metadata.label) === document.state
          ? { kind: 'ok', document, pin: { pin: outcome.pin } }
          : { kind: 'unavailable', reason: 'malformed' };
      }
    }
  }

  type CommitInput = Parameters<CloudAccountCustody['commit']>[0];

  async function commit(
    input: CommitInput,
  ): Promise<CloudAccountCustodyCommit> {
    if (
      !Number.isSafeInteger(input.credentialGeneration) ||
      input.credentialGeneration < 0
    )
      throw new TypeError('Invalid credential generation.');
    if (input.expected === null) {
      const current = await read();
      if (current.kind !== 'absent')
        return current.kind === 'unavailable'
          ? current
          : { kind: 'superseded' };
    }
    return write(input);
  }

  async function write(input: CommitInput): Promise<CloudAccountCustodyCommit> {
    const familyWriterValue = await familyWriter();
    if (!familyWriterValue) return VAULT_THREW;
    input.signal?.throwIfAborted();
    const material = encode(input, endpointAuthority);
    const put = (): ReturnType<VaultFamilyWriter['put']> =>
      familyWriterValue.put({
        label: LABELS[input.state],
        material,
        expiresAt: null,
        idempotencyKey: randomUUID(),
        ...(input.expected
          ? {
              ref: input.expected.pin.ref,
              expectedRevision: input.expected.pin.revision,
            }
          : {
              entryId: null,
              expectedRevision: null,
              family: CLOUD_ACCOUNT_VAULT_FAMILY,
            }),
      });
    const attempt = async (): Promise<
      Awaited<ReturnType<typeof put>> | { readonly kind: 'outcome_unknown' }
    > => {
      input.signal?.throwIfAborted();
      try {
        return await put();
      } catch {
        return { kind: 'outcome_unknown' };
      }
    };
    try {
      let outcome = await attempt();
      if (outcome.kind === 'blocked' && options.probeKeyIfDue) {
        await options.probeKeyIfDue().catch(() => undefined);
        outcome = await attempt();
      }
      switch (outcome.kind) {
        case 'committed': {
          const document = decode(material);
          if (!document) return { kind: 'outcome_unknown' };
          return { kind: 'committed', document, pin: { pin: outcome.pin } };
        }
        case 'revision_conflict':
        case 'superseded':
        case 'not_found':
          return { kind: 'superseded' };
        case 'blocked':
          return { kind: 'unavailable', reason: outcome.reason };
        case 'outcome_unknown':
          return { kind: 'outcome_unknown' };
        case 'unavailable':
          return { kind: 'unavailable', reason: 'unavailable' };
        case 'refused':
          return {
            kind: 'unavailable',
            reason:
              outcome.reason === 'managed_family' ? 'denied' : 'unconfirmed',
          };
        case 'idempotency_conflict':
          return { kind: 'outcome_unknown' };
      }
    } finally {
      material.fill(0);
    }
  }

  async function remove(metadata: VaultEntryMetadata): Promise<boolean> {
    const familyWriterValue = await familyWriter();
    if (!familyWriterValue) return false;
    try {
      const outcome = await familyWriterValue.delete({
        ref: metadata.ref,
        expectedRevision: metadata.revision,
        idempotencyKey: randomUUID(),
      });
      return outcome.kind === 'committed' || outcome.kind === 'not_found';
    } catch {
      return false;
    }
  }

  async function resetUnreadable(
    credentialGeneration: number,
    signal?: AbortSignal,
  ): Promise<CloudAccountCustodyReset> {
    if (!Number.isSafeInteger(credentialGeneration) || credentialGeneration < 0)
      throw new TypeError('Invalid credential generation.');
    let held: readonly VaultEntryMetadata[];
    try {
      held = await entries(await options.repository());
    } catch {
      return VAULT_THREW;
    }
    if (held.length === 0) return { kind: 'absent' };
    const current = await read();
    if (current.kind === 'absent') return { kind: 'absent' };
    if (current.kind === 'ok') return { kind: 'readable' };
    if (!RESETTABLE.has(current.reason)) return current;
    if (held.some((metadata) => stateOfLabel(metadata.label) === null))
      return { kind: 'unavailable', reason: 'ambiguous' };
    const replaced = await write({
      expected: null,
      state: 'active',
      credentialGeneration,
      record: null,
      ...(signal ? { signal } : {}),
    });
    if (replaced.kind !== 'committed') return replaced;
    for (const metadata of held)
      if (!(await remove(metadata))) return { kind: 'outcome_unknown' };
    return replaced;
  }

  return { read, commit, resetUnreadable };
}
