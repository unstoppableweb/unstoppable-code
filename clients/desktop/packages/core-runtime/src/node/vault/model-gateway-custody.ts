import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import type { CloudAccountAuthority } from '../cloud-account/authority';
import type { CloudAccountRecord } from '../cloud-account/record';
import type { IntegrationCredentialFamily } from './credential-module';
import type { ModelGatewayCustodyFamily } from './model-gateway-family';
import { vaultFamilyExecutionReadServed } from './execution-read-module';
import { MODEL_GATEWAY_CUSTODY_PURPOSE } from './families';
import type {
  GitHubCredentialMutation,
  VaultFamilyAuthority,
} from './github-credential-authority';
import type { GitHubCredentialResolution } from '../git/github-credential-lease';
import {
  LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
  parseLocalModelGatewayDocument,
} from './local-model-gateway-document';
import {
  accountUsesDeviceModelGateway,
  applyModelGatewayClaimLegacy,
  applyModelGatewayClear,
  applyModelGatewayClearForEndpoint,
  applyModelGatewayClearForRemovedGateway,
  applyModelGatewayRejection,
  applyModelGatewaySave,
  configuredModelGatewayBaseUrl,
  configuredModelGatewayKind,
  emptyModelGatewayDocument,
  encodeModelGatewayDocument,
  listModelGatewayIds,
  ModelGatewayEndpointError,
  modelGatewayOwnerFields,
  modelGatewayRecordGatewayId,
  parseModelGatewayDocument,
  pickModelGatewayRecord,
  resolveModelGatewayCredentialOwner,
  type ModelGatewayCredentialSlot,
  type ModelGatewayDocument,
  type ModelGatewayOwnerFields,
  type ModelGatewayRejectionIdentity,
} from './model-gateway-document';

/*
 * CAN-10597 (G-1): the daemon's account gateway key custody over the
 * `model-gateway` family (every account's slots). The `local-model-gateway`
 * family (the device gateway, account `device`) is reserved beside it and
 * served here only through its create-only seed; its custody and operations
 * are G-1b's. One mutation queue serves both families' writes, and each seed
 * path's `importIfAbsent` joins it, so a seed can never land between a
 * mutation's read and its write (and be overwritten by it). Every mutation
 * resolves the document, applies the ported pure model, then puts the whole
 * document through the family's own custody put (`model-gateway-family.ts`),
 * never the owned family set. A last-key clear writes an empty document;
 * nothing here calls the family clear. Every mutation runs through one fenced
 * entry (`mutation`), the only holder of the writer: a request aborted before
 * its put writes nothing.
 *
 * The owner checks read the daemon's Cloud account authority, read-only;
 * this custody never writes the `cloud-account` family. An operation carrying
 * `expectedAccountId` answers `accountChanged` whenever the daemon's account
 * differs from it, a null account included; the caller awaits provisioning
 * and retries once (decision 2a). The daemon never waits itself.
 *
 * Main routes an organization's key to the device gateway while the account
 * names no Personal organization (`deviceGatewayTarget`). Until G-1b serves
 * that record, an operation such an account may route there answers
 * `notServed`, so the caller keeps main's store for it; nothing here reads
 * or writes the device record.
 *
 * Inside one queued operation only the Cloud account can change: no vault
 * document can, since only this custody writes them and the seed joins its
 * queue. So every operation reads the document it needs, then the owner, and
 * decides synchronously from that one owner read. The account can still
 * change between that read and the vault commit inside the put; main has the
 * same window around its store write, and it is accepted.
 *
 * Inert: while either row is reserved every operation answers `notServed`.
 * No result, event or failure carries a key except the lease's `value`.
 */

export type ModelGatewayCustodyFailure =
  /**
   * A row is reserved, the lease's family isn't admitted, or the key may be
   * the device gateway's, which this core doesn't serve yet (G-1b).
   */
  | { readonly kind: 'notServed' }
  /** The daemon's Cloud account isn't the caller's `expectedAccountId`. */
  | { readonly kind: 'accountChanged' }
  /** The vault, or the Cloud account record, can't be read or written now. */
  | { readonly kind: 'storageUnavailable' }
  /** The vault refused the write. */
  | { readonly kind: 'writeFailed' }
  /**
   * The vault put may have committed; nothing here retries it. The change is
   * announced as if it had, so a subscriber retires what it leased and re-reads.
   * The vault holds the entry unconfirmed (every read answers
   * `storageUnavailable`) until its reconciliation; nothing here clears it.
   */
  | { readonly kind: 'outcomeUnknown' }
  /** The mutation's request aborted before its put: nothing written. */
  | { readonly kind: 'cancelled' };

/**
 * Every mutation's request fence, checked by the one mutation queue entry
 * all writes go through: a request aborted while it waits in the queue, or
 * before its put is dispatched, answers `cancelled` and writes nothing, so a
 * call its caller saw time out never lands late. An abort after the put
 * started leaves the mutation to finish.
 */
export interface ModelGatewayMutationFence {
  readonly signal?: AbortSignal;
  /**
   * Called just before the put, after the last abort check: an abort past it
   * is outcome-unknown, never `cancelled`.
   */
  readonly markDispatched?: () => void;
}

const NOT_SERVED = Object.freeze({ kind: 'notServed' } as const);
const ACCOUNT_CHANGED = Object.freeze({ kind: 'accountChanged' } as const);
const STORAGE_UNAVAILABLE = Object.freeze({
  kind: 'storageUnavailable',
} as const);
const WRITE_FAILED = Object.freeze({ kind: 'writeFailed' } as const);
const OUTCOME_UNKNOWN = Object.freeze({ kind: 'outcomeUnknown' } as const);
const CANCELLED = Object.freeze({ kind: 'cancelled' } as const);

export interface ModelGatewayCustodyOptions {
  /** The `model-gateway` family. */
  readonly account: ModelGatewayCustodyFamily;
  /** The `local-model-gateway` family: its row and create-only seed only. */
  readonly device: ModelGatewayCustodyFamily;
  /** The daemon's Cloud account authority, read-only. */
  readonly cloudAccount: Pick<CloudAccountAuthority, 'read'>;
  /** Tests only. */
  readonly now?: () => Date;
}

/** Which family a change committed to; never a key, account or gateway. */
export interface ModelGatewayCustodyChange {
  readonly family: 'model-gateway' | 'local-model-gateway';
}

/** An account's pre-probe authorization, re-checked under the queue. */
export interface ModelGatewayAuthorization {
  readonly accountId: string;
  readonly slotKey: string;
  /**
   * The gateway the slot resolved to (null for an unnamed gateway): both
   * defaults share one slot key, so a moved default is caught here.
   */
  readonly gatewayId: string | null;
}

export interface ModelGatewaySaveInput extends ModelGatewayMutationFence {
  readonly expectedAccountId?: string | null;
  readonly organizationId: string;
  readonly gatewayId?: string;
  readonly baseUrlAtSave: string;
  /** A blank key clears the gateway's keys. */
  readonly apiKey: string;
  readonly lastValidatedAt?: string;
  readonly validated?: boolean;
  readonly lastError?: string;
  /**
   * The {@link ModelGatewayCustody.authorize} result the caller probed
   * under: a save whose slot moved since answers `accountChanged`.
   */
  readonly authorized?: ModelGatewayAuthorization;
}

/** The key's status for a client: never the key, a masked suffix at most. */
export interface ModelGatewayCredentialStatus {
  readonly hasKey: boolean;
  /** `prefix…last4`, as the desktop's key row shows it; null without a key. */
  readonly maskedSuffix: string | null;
  readonly baseUrlAtSave: string;
  readonly updatedAt?: string;
  readonly lastValidatedAt?: string;
  readonly validated?: boolean;
  readonly lastError?: string;
  /** No key for this URL, but one for another endpoint of the gateway. */
  readonly keyForOtherUrl: boolean;
}

export type ModelGatewayLease =
  | {
      readonly kind: 'available';
      /** The key: memory only, never logged (q-10 a). */
      readonly value: string;
      readonly credentialVersion: string;
      /** What a 401 for this key rejects; nothing else. */
      readonly rejection: ModelGatewayRejectionIdentity;
    }
  | { readonly kind: 'missing' };

export interface ModelGatewayCustody {
  /** False while either row is reserved: every operation is `notServed`. */
  readonly served: boolean;
  authorize(input: {
    readonly expectedAccountId?: string | null;
    readonly organizationId: string;
    readonly baseUrl: string;
    readonly gatewayId?: string;
  }): Promise<
    | ({
        readonly kind: 'authorized';
        /** The preset the gateway routed at `baseUrl` names, for its probe. */
        readonly gatewayKind?: AiGatewayKind;
      } & ModelGatewayAuthorization)
    | { readonly kind: 'outsideAccountPolicy' }
    | ModelGatewayCustodyFailure
  >;
  save(
    input: ModelGatewaySaveInput,
  ): Promise<
    | { readonly kind: 'saved' | 'cleared' }
    | { readonly kind: 'outsideAccountPolicy' }
    | { readonly kind: 'invalidEndpoint' }
    | ModelGatewayCustodyFailure
  >;
  clear(
    input: {
      readonly expectedAccountId?: string | null;
      readonly organizationId: string;
      readonly gatewayId?: string;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'cleared' | 'nothing-to-clear' | 'unauthorized' }
    | ModelGatewayCustodyFailure
  >;
  clearForEndpoint(
    input: {
      readonly accountId: string;
      readonly organizationId: string;
      readonly baseUrlFingerprint: string;
      readonly gatewayId?: string;
      readonly wasDefault?: boolean;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly deleted: boolean }
    | ModelGatewayCustodyFailure
  >;
  clearForRemovedGateway(
    input: {
      readonly accountId: string;
      readonly organizationId: string;
      readonly gatewayId: string;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly deleted: boolean }
    | ModelGatewayCustodyFailure
  >;
  listGatewayIds(input: {
    readonly accountId: string;
    readonly organizationId: string;
  }): Promise<
    | { readonly kind: 'ok'; readonly gatewayIds: readonly string[] }
    | ModelGatewayCustodyFailure
  >;
  claimLegacy(
    input: {
      readonly expectedAccountId?: string | null;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly changed: boolean }
    | ModelGatewayCustodyFailure
  >;
  status(input: {
    readonly expectedAccountId?: string | null;
    readonly organizationId: string;
    readonly gatewayId?: string;
    readonly baseUrl?: string;
  }): Promise<
    | ({ readonly kind: 'ok' } & ModelGatewayCredentialStatus)
    /** A `baseUrl` given that doesn't normalize, as main's status IPC throws. */
    | { readonly kind: 'invalidEndpoint' }
    | ModelGatewayCustodyFailure
  >;
  /**
   * The routed key of a gateway: its key for `baseUrl` when that is the URL
   * the account routes it at, unrejected. Usable as G-4a's
   * `CloudAccountGatewayCredential` (`{token: value, credentialVersion}`).
   */
  lease(input: {
    readonly expectedAccountId?: string | null;
    readonly organizationId: string;
    readonly gatewayId?: string;
    readonly baseUrl: string;
  }): Promise<ModelGatewayLease | ModelGatewayCustodyFailure>;
  /**
   * A gateway's answer to a leased key. Only a 401 records, and only against
   * the exact identity the lease named: a 403 is not a bad key, and a key
   * saved since is `stale`, never touched.
   */
  reject(
    input: {
      readonly rejection: ModelGatewayRejectionIdentity;
      readonly status: number;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'recorded' | 'ignored' | 'stale' }
    | ModelGatewayCustodyFailure
  >;
  /**
   * Fires after each committed write to either family, seeds included, and
   * after a put or seed whose outcome is unknown, since it may have committed.
   */
  onChange(listener: (change: ModelGatewayCustodyChange) => void): () => void;
  /**
   * The two families for `core.vault.family.seed`, each authority's
   * `importIfAbsent` queued here and accepting only a whole document (main's
   * ownerless v1 file never). Nothing else is served through them.
   */
  seedFamilies(): readonly IntegrationCredentialFamily[];
}

type Owner =
  | {
      readonly kind: 'ok';
      readonly record: CloudAccountRecord | null;
      readonly fields: ModelGatewayOwnerFields | null;
    }
  | ModelGatewayCustodyFailure;

type Read<T> =
  | { readonly kind: 'ok'; readonly document: T }
  | ModelGatewayCustodyFailure;

/** One operation's account document and the owner read after it. */
interface View {
  readonly kind: 'ok';
  readonly owner: Extract<Owner, { readonly kind: 'ok' }>;
  readonly accounts: Read<ModelGatewayDocument>;
}

const DENIED: GitHubCredentialMutation & GitHubCredentialResolution =
  Object.freeze({ kind: 'blocked', reason: 'denied' });

/**
 * Main's gateway id rule (its settings IPC): a gateway UUID in its lowercase
 * form, as Cloud names it, so every operation selects the slot the others
 * read. Any other id passes as sent. Organization ids stay as sent, as in
 * main: one Cloud doesn't name is refused, never stored under a new slot.
 */
function withCanonicalGatewayId<
  T extends { readonly gatewayId?: string | null },
>(input: T): T {
  const { gatewayId } = input;
  if (typeof gatewayId !== 'string') return input;
  const canonical = normalizeUuid(gatewayId);
  return canonical === null || canonical === gatewayId
    ? input
    : { ...input, gatewayId: canonical };
}

/**
 * Main's `deviceGatewayTarget` without the device record: while the account
 * names no Personal organization, an organization it names nowhere may be
 * the device gateway's, which G-1b serves. Any other organization is the
 * account owner check's, which refuses an id it doesn't know (the device's
 * included, as main refuses it once a Personal organization exists).
 */
function mayBeDeviceGateway(
  owner: ModelGatewayOwnerFields | null,
  organizationId: string,
): boolean {
  if (!accountUsesDeviceModelGateway(owner)) return false;
  return (
    !owner ||
    (!owner.organizations.some((org) => org.id === organizationId) &&
      !owner.enforcedSettings.some(
        (org) => org.organizationId === organizationId,
      ))
  );
}

function maskedSuffix(apiKey: string): string | null {
  const key = apiKey.trim();
  if (!key) return null;
  const prefix = /^[a-z]{2,4}-/i.exec(key)?.[0] ?? '';
  const rest = key.length - prefix.length;
  // A short key keeps at least as many characters hidden as the mask shows.
  if (rest >= 8) return `${prefix}…${key.slice(-4)}`;
  return rest >= 4 ? `${prefix}…` : '…';
}

export function createModelGatewayCustody(
  options: ModelGatewayCustodyOptions,
): ModelGatewayCustody {
  const { account, device, cloudAccount } = options;
  if (
    account.row.family !== 'model-gateway' ||
    device.row.family !== 'local-model-gateway'
  )
    throw new TypeError('The gateway custody composes its own two families.');
  const now = options.now ?? ((): Date => new Date());
  const served =
    account.row.state === 'active' && device.row.state === 'active';
  const listeners = new Set<(change: ModelGatewayCustodyChange) => void>();
  let tail: Promise<unknown> = Promise.resolve();

  function serial<T>(run: () => Promise<T>): Promise<T> {
    const operation = tail.then(run);
    tail = operation.catch(() => undefined);
    return operation;
  }
  /** The operation under the queue, `notServed` while a row is reserved. */
  function operation<T>(
    run: () => Promise<T | ModelGatewayCustodyFailure>,
  ): Promise<T | ModelGatewayCustodyFailure> {
    if (!served) return Promise.resolve(NOT_SERVED);
    // A throw is an unexpected storage failure: content-free, never retried here.
    return serial(run).catch(() => STORAGE_UNAVAILABLE);
  }
  function emit(family: ModelGatewayCustodyFamily): void {
    const change: ModelGatewayCustodyChange = {
      family:
        family.row.family === 'model-gateway'
          ? 'model-gateway'
          : 'local-model-gateway',
    };
    for (const listener of listeners)
      try {
        listener({ ...change });
      } catch {
        // A listener never affects the committed write.
      }
  }

  async function readAccountDocument(): Promise<Read<ModelGatewayDocument>> {
    const resolved = await account.authority.resolve(
      MODEL_GATEWAY_CUSTODY_PURPOSE,
    );
    if (resolved.kind === 'absent')
      return { kind: 'ok', document: emptyModelGatewayDocument() };
    if (resolved.kind === 'blocked') return STORAGE_UNAVAILABLE;
    let text: string;
    try {
      text = Buffer.from(resolved.material).toString('utf8');
    } finally {
      resolved.material.fill(0);
    }
    const document = parseModelGatewayDocument(text);
    // A document this build can't read is never replaced by a mutation.
    return document ? { kind: 'ok', document } : STORAGE_UNAVAILABLE;
  }
  async function writeAccount(
    document: ModelGatewayDocument,
    admit: () => boolean,
  ): Promise<ModelGatewayCustodyFailure | null> {
    const material = Buffer.from(encodeModelGatewayDocument(document), 'utf8');
    try {
      if (material.length > account.row.maxBytes) return WRITE_FAILED;
      if (!admit()) return CANCELLED;
      const put = await account.put.put(material);
      if (put.kind === 'unavailable') return STORAGE_UNAVAILABLE;
      // An uncertain put may have replaced the key: announced like a commit.
      if (put.kind !== 'committed' && put.kind !== 'outcomeUnknown')
        return WRITE_FAILED;
      emit(account);
      return put.kind === 'outcomeUnknown' ? OUTCOME_UNKNOWN : null;
    } finally {
      material.fill(0);
    }
  }
  /**
   * The one way to write: a mutation under the queue, fenced by its
   * request. Its writer exists only inside `run`, so no mutation can put
   * past its fence. Checked at the queue's front and again just before the
   * put, which the dispatch mark then follows synchronously. The writer
   * answers `null` once the put committed.
   */
  function mutation<T>(
    fence: ModelGatewayMutationFence | undefined,
    run: (
      write: (
        document: ModelGatewayDocument,
      ) => Promise<ModelGatewayCustodyFailure | null>,
    ) => Promise<T | ModelGatewayCustodyFailure>,
  ): Promise<T | ModelGatewayCustodyFailure> {
    return operation(() => {
      if (fence?.signal?.aborted) return Promise.resolve(CANCELLED);
      let dispatched = false;
      const admit = (): boolean => {
        if (dispatched) return true;
        if (fence?.signal?.aborted) return false;
        dispatched = true;
        fence?.markDispatched?.();
        return true;
      };
      return run((document) => writeAccount(document, admit));
    });
  }

  async function readOwner(
    expectedAccountId: string | null | undefined,
  ): Promise<Owner> {
    const read = await cloudAccount.read();
    if (read.kind === 'unavailable') return STORAGE_UNAVAILABLE;
    // Keeps the last stored policy while a refresh can't persist
    // (`policyUnavailable`), as main's `readCanopyCloudAccountWithStatus`
    // does; refusing would block what main serves.
    const record = read.kind === 'ok' ? read.record : null;
    if (
      expectedAccountId !== undefined &&
      expectedAccountId !== (record?.accountId ?? null)
    )
      return ACCOUNT_CHANGED;
    return {
      kind: 'ok',
      record,
      fields: record ? modelGatewayOwnerFields(record) : null,
    };
  }
  /**
   * The account document when the operation needs it, then the owner:
   * decided from this one owner read, nothing awaited between it and the
   * decision. A document not asked for reads as unavailable, so a decision
   * that uses one fails closed; its failure counts only where it is used.
   */
  async function view(
    expectedAccountId: string | null | undefined,
    readsAccount: boolean,
  ): Promise<View | ModelGatewayCustodyFailure> {
    const accounts = readsAccount
      ? await readAccountDocument()
      : STORAGE_UNAVAILABLE;
    const owner = await readOwner(expectedAccountId);
    if (owner.kind !== 'ok') return owner;
    return { kind: 'ok', owner, accounts };
  }

  /** Main's `loadModelGatewayCredential` over one document snapshot. */
  function loadAccountKey(
    documents: ModelGatewayDocument,
    owner: ModelGatewayOwnerFields | null,
    organizationId: string,
    expectedBaseUrl: string | undefined,
    gatewayId: string | undefined,
  ): {
    readonly key: string;
    readonly record: ModelGatewayDocument['records'][string];
  } | null {
    const slot = resolveModelGatewayCredentialOwner(
      owner,
      organizationId,
      expectedBaseUrl,
      gatewayId,
    );
    if (!slot) return null;
    const endpoint = normalizeModelGatewayBaseUrl(
      expectedBaseUrl ??
        configuredModelGatewayBaseUrl(owner, organizationId, gatewayId),
    );
    return (
      pickModelGatewayRecord(documents, organizationId, slot, endpoint) ?? null
    );
  }

  /**
   * Main's send-time selection (`ai-credits-routing.ts`, which loads with no
   * URL): the gateway's slot, and the endpoint it is routed at (null with no
   * configured route, which picks the active slot's key, as main does).
   */
  function accountSelection(
    owner: ModelGatewayOwnerFields | null,
    input: { readonly organizationId: string; readonly gatewayId?: string },
  ): {
    readonly endpoint: string | null;
    readonly slot: ModelGatewayCredentialSlot;
  } | null {
    const slot = resolveModelGatewayCredentialOwner(
      owner,
      input.organizationId,
      undefined,
      input.gatewayId,
    );
    if (!slot) return null;
    return {
      slot,
      endpoint: normalizeModelGatewayBaseUrl(
        configuredModelGatewayBaseUrl(
          owner,
          input.organizationId,
          input.gatewayId,
        ),
      ),
    };
  }

  function seedAuthority(
    family: ModelGatewayCustodyFamily,
    parses: (text: string) => boolean,
  ): VaultFamilyAuthority {
    return {
      resolve: () => Promise.resolve(DENIED),
      set: () => Promise.resolve(DENIED),
      clear: () => Promise.resolve(DENIED),
      importIfAbsent: (input) => {
        // The seed module zeroes its buffer once this returns: copy first.
        const material = Uint8Array.from(input.material);
        const seed = {
          source: { ...input.source },
          legacyGeneration: input.legacyGeneration,
          material,
        };
        return serial(async (): Promise<GitHubCredentialMutation> => {
          // Whole or nothing: a document this custody can't read is refused.
          if (!parses(Buffer.from(material).toString('utf8'))) return DENIED;
          const mutation = await family.authority.importIfAbsent(seed);
          // An unconfirmed seed may have committed: announced like a commit,
          // as an uncertain put is.
          if (
            mutation.kind === 'committed' ||
            (mutation.kind === 'blocked' && mutation.reason === 'unconfirmed')
          )
            emit(family);
          return mutation;
        })
          .catch(
            (): GitHubCredentialMutation => ({
              kind: 'blocked',
              reason: 'unavailable',
            }),
          )
          .finally(() => material.fill(0));
      },
    };
  }

  const custody: ModelGatewayCustody = {
    served,
    authorize: (input) =>
      operation(async () => {
        const seen = await view(input.expectedAccountId, false);
        if (seen.kind !== 'ok') return seen;
        const { owner } = seen;
        if (mayBeDeviceGateway(owner.fields, input.organizationId))
          return NOT_SERVED;
        const slot = resolveModelGatewayCredentialOwner(
          owner.fields,
          input.organizationId,
          input.baseUrl,
          input.gatewayId,
        );
        if (!slot) return { kind: 'outsideAccountPolicy' };
        const gatewayKind = configuredModelGatewayKind(
          owner.fields,
          input.organizationId,
          input.baseUrl,
          input.gatewayId,
        );
        return {
          kind: 'authorized',
          accountId: slot.accountId,
          slotKey: slot.key,
          gatewayId: slot.gatewayId ?? null,
          ...(gatewayKind && { gatewayKind }),
        };
      }),

    save: (input) =>
      mutation(input, async (write) => {
        const seen = await view(input.expectedAccountId, true);
        if (seen.kind !== 'ok') return seen;
        const { owner, accounts } = seen;
        // The grant the caller probed under, against this owner read. An
        // account grant that no longer holds is `accountChanged`, as before
        // the device split: the key was already probed, so never `notServed`.
        const { authorized } = input;
        if (
          (!authorized ||
            authorized.accountId === LOCAL_MODEL_GATEWAY_ACCOUNT_ID) &&
          mayBeDeviceGateway(owner.fields, input.organizationId)
        )
          return NOT_SERVED;
        const slot = resolveModelGatewayCredentialOwner(
          owner.fields,
          input.organizationId,
          input.baseUrlAtSave,
          input.gatewayId,
        );
        if (authorized) {
          if (
            !slot ||
            slot.accountId !== authorized.accountId ||
            slot.key !== authorized.slotKey ||
            (slot.gatewayId ?? null) !== authorized.gatewayId
          )
            return ACCOUNT_CHANGED;
        } else if (!slot) return { kind: 'outsideAccountPolicy' };
        if (accounts.kind !== 'ok') return accounts;
        let outcome: 'saved' | 'cleared';
        try {
          outcome = applyModelGatewaySave(
            accounts.document,
            slot,
            input,
            now(),
          );
        } catch (error) {
          if (error instanceof ModelGatewayEndpointError)
            return { kind: 'invalidEndpoint' };
          throw error;
        }
        return (await write(accounts.document)) ?? { kind: outcome };
      }),

    clear: (input) =>
      mutation(input, async (write) => {
        const seen = await view(input.expectedAccountId, true);
        if (seen.kind !== 'ok') return seen;
        const { owner, accounts } = seen;
        if (mayBeDeviceGateway(owner.fields, input.organizationId))
          return NOT_SERVED;
        const slot = resolveModelGatewayCredentialOwner(
          owner.fields,
          input.organizationId,
        );
        if (!slot) return { kind: 'unauthorized' };
        if (accounts.kind !== 'ok') return accounts;
        if (
          !applyModelGatewayClear(
            accounts.document,
            slot,
            input.organizationId,
            input.gatewayId,
          )
        )
          return { kind: 'nothing-to-clear' };
        return (await write(accounts.document)) ?? { kind: 'cleared' };
      }),

    clearForEndpoint: (input) =>
      mutation(input, async (write) => {
        const seen = await view(undefined, true);
        if (seen.kind !== 'ok') return seen;
        const { owner, accounts } = seen;
        if (accounts.kind !== 'ok') return accounts;
        if (
          !applyModelGatewayClearForEndpoint(
            accounts.document,
            owner.fields,
            input,
          )
        )
          return { kind: 'ok', deleted: false };
        return (
          (await write(accounts.document)) ?? { kind: 'ok', deleted: true }
        );
      }),

    clearForRemovedGateway: (input) =>
      mutation(input, async (write) => {
        const seen = await view(undefined, true);
        if (seen.kind !== 'ok') return seen;
        const { owner, accounts } = seen;
        if (accounts.kind !== 'ok') return accounts;
        if (
          !applyModelGatewayClearForRemovedGateway(
            accounts.document,
            owner.fields,
            input,
          )
        )
          return { kind: 'ok', deleted: false };
        return (
          (await write(accounts.document)) ?? { kind: 'ok', deleted: true }
        );
      }),

    listGatewayIds: (input) =>
      operation(async () => {
        const documents = await readAccountDocument();
        if (documents.kind !== 'ok') return documents;
        return {
          kind: 'ok',
          gatewayIds: listModelGatewayIds(
            documents.document,
            input.accountId,
            input.organizationId,
          ),
        };
      }),

    claimLegacy: (input) =>
      mutation(input, async (write) => {
        const seen = await view(input.expectedAccountId, true);
        if (seen.kind !== 'ok') return seen;
        const { owner, accounts } = seen;
        if (accounts.kind !== 'ok') return accounts;
        if (!applyModelGatewayClaimLegacy(accounts.document, owner.fields))
          return { kind: 'ok', changed: false };
        return (
          (await write(accounts.document)) ?? { kind: 'ok', changed: true }
        );
      }),

    status: (input) =>
      operation(async () => {
        // Refused before any read, as main's status IPC does: a malformed
        // URL normalizes to null, which would otherwise read the active slot.
        if (
          input.baseUrl !== undefined &&
          normalizeModelGatewayBaseUrl(input.baseUrl) === null
        )
          return { kind: 'invalidEndpoint' };
        const seen = await view(input.expectedAccountId, true);
        if (seen.kind !== 'ok') return seen;
        const { owner, accounts } = seen;
        if (mayBeDeviceGateway(owner.fields, input.organizationId))
          return NOT_SERVED;
        if (accounts.kind !== 'ok') return accounts;
        const record = loadAccountKey(
          accounts.document,
          owner.fields,
          input.organizationId,
          input.baseUrl,
          input.gatewayId,
        )?.record;
        const slot = resolveModelGatewayCredentialOwner(
          owner.fields,
          input.organizationId,
          undefined,
          input.gatewayId,
        );
        const anyKey = Boolean(
          slot &&
          pickModelGatewayRecord(
            accounts.document,
            input.organizationId,
            slot,
            null,
          )?.record.apiKey.trim(),
        );
        const apiKey = record?.apiKey ?? '';
        return {
          kind: 'ok',
          hasKey: apiKey.trim() !== '',
          maskedSuffix: maskedSuffix(apiKey),
          baseUrlAtSave: record?.baseUrlAtSave ?? '',
          ...(record?.updatedAt === undefined
            ? {}
            : { updatedAt: record.updatedAt }),
          ...(record?.lastValidatedAt === undefined
            ? {}
            : { lastValidatedAt: record.lastValidatedAt }),
          ...(record?.validated === undefined
            ? {}
            : { validated: record.validated }),
          ...(record?.lastError === undefined
            ? {}
            : { lastError: record.lastError }),
          keyForOtherUrl: !apiKey.trim() && anyKey,
        };
      }),

    lease: (input) =>
      operation(
        async (): Promise<ModelGatewayLease | ModelGatewayCustodyFailure> => {
          // The owner is read after the document: a sign-in, switch or
          // moved route during the read answers for the owner it moved to.
          const seen = await view(input.expectedAccountId, true);
          if (seen.kind !== 'ok') return seen;
          const { owner, accounts } = seen;
          if (mayBeDeviceGateway(owner.fields, input.organizationId))
            return NOT_SERVED;
          const endpoint = normalizeModelGatewayBaseUrl(input.baseUrl);
          if (endpoint === null) return { kind: 'missing' };
          if (!vaultFamilyExecutionReadServed(account.row)) return NOT_SERVED;
          // Main's send path: the key in the gateway's slot for its routed
          // endpoint, sent only when saved for the requested URL, so a key
          // staged for another endpoint is never sent while a route exists.
          const selected = accountSelection(owner.fields, input);
          if (!selected) return { kind: 'missing' };
          if (accounts.kind !== 'ok') return accounts;
          const found = pickModelGatewayRecord(
            accounts.document,
            input.organizationId,
            selected.slot,
            selected.endpoint,
          );
          if (
            !found ||
            normalizeModelGatewayBaseUrl(found.record.baseUrlAtSave) !==
              endpoint ||
            found.record.lastError ||
            !found.record.apiKey.trim()
          )
            return { kind: 'missing' };
          return {
            kind: 'available',
            value: found.record.apiKey,
            credentialVersion: found.record.updatedAt,
            rejection: {
              accountId: found.record.accountId,
              organizationId: found.record.organizationId,
              gatewayId: modelGatewayRecordGatewayId(found.key, found.record),
              endpoint,
              credentialVersion: found.record.updatedAt,
            },
          };
        },
      ),

    reject: (input) =>
      mutation(input, async (write) => {
        if (input.status !== 401) return { kind: 'ignored' };
        const { rejection } = input;
        // A device key's lease is G-1b's: this core never issued one.
        if (rejection.accountId === LOCAL_MODEL_GATEWAY_ACCOUNT_ID)
          return NOT_SERVED;
        const documents = await readAccountDocument();
        if (documents.kind !== 'ok') return documents;
        if (
          !applyModelGatewayRejection(
            documents.document.records,
            rejection,
            now(),
          )
        )
          return { kind: 'stale' };
        return (await write(documents.document)) ?? { kind: 'recorded' };
      }),

    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    seedFamilies: () => [
      {
        row: account.row,
        legacyGeneration: account.legacyGeneration,
        authority: seedAuthority(
          account,
          (text) => parseModelGatewayDocument(text) !== null,
        ),
      },
      {
        row: device.row,
        legacyGeneration: device.legacyGeneration,
        authority: seedAuthority(
          device,
          (text) => parseLocalModelGatewayDocument(text) !== null,
        ),
      },
    ],
  };
  // The one entry every caller reaches: each gateway id in its canonical form.
  return {
    ...custody,
    authorize: (input) => custody.authorize(withCanonicalGatewayId(input)),
    save: (input) => custody.save(withCanonicalGatewayId(input)),
    clear: (input) => custody.clear(withCanonicalGatewayId(input)),
    clearForEndpoint: (input) =>
      custody.clearForEndpoint(withCanonicalGatewayId(input)),
    clearForRemovedGateway: (input) =>
      custody.clearForRemovedGateway(withCanonicalGatewayId(input)),
    status: (input) => custody.status(withCanonicalGatewayId(input)),
    lease: (input) => custody.lease(withCanonicalGatewayId(input)),
    reject: (input) =>
      custody.reject({
        ...input,
        rejection: withCanonicalGatewayId(input.rejection),
      }),
  };
}
