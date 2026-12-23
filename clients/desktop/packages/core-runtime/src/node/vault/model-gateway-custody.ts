import { createHash, randomUUID } from 'node:crypto';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';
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
  applyLocalModelGatewayAdoptionClear,
  applyLocalModelGatewayClear,
  applyLocalModelGatewayRejection,
  applyLocalModelGatewaySave,
  applyLocalModelGatewayUpdate,
  decodeLocalModelGatewaySeed,
  emptyLocalModelGatewayDocument,
  encodeLocalModelGatewayDocument,
  isStoredLocalModelGatewayEndpoint,
  LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
  LocalModelGatewayError,
  localModelGatewayBinding,
  localModelGatewayBindingHolds,
  localModelGatewayCredentialFor,
  localModelGatewayEndpoint,
  localModelGatewayHosts,
  localModelGatewayKind,
  localModelGatewayRevision,
  parseLocalModelGatewayDocument,
  projectLocalModelGatewayConfig,
  type LocalModelGatewayBinding,
  type LocalModelGatewayDocument,
  type LocalModelGatewayErrorCode,
} from './local-model-gateway-document';
import {
  accountModelGatewayBaseUrls,
  accountUsesDeviceModelGateway,
  applyModelGatewayAdopt,
  applyModelGatewayClaimLegacy,
  applyModelGatewayClear,
  applyModelGatewayClearForEndpoint,
  applyModelGatewayClearForRemovedGateway,
  applyModelGatewayRejection,
  applyModelGatewaySave,
  configuredModelGatewayBaseUrl,
  configuredModelGatewayKind,
  emptyModelGatewayDocument,
  heldModelGatewayKey,
  encodeModelGatewayDocument,
  listModelGatewayIds,
  ModelGatewayEndpointError,
  modelGatewayOwnerFields,
  modelGatewayRecordGatewayId,
  parseModelGatewayDocument,
  pickModelGatewayRecord,
  resolveModelGatewayCredentialOwner,
  type ModelGatewayClaimDefault,
  type ModelGatewayCredentialSlot,
  type ModelGatewayDocument,
  type ModelGatewayOwnerFields,
  type ModelGatewayRejectionIdentity,
} from './model-gateway-document';

/*
 * CAN-10597 (G-1) and CAN-10670 (G-1b, the device gateway's custody): the
 * daemon's gateway key custody over two owned vault families,
 * `model-gateway` (every account's slots) and `local-model-gateway` (the
 * device gateway, account `device`). One mutation queue serves both, and
 * the seed path's `importIfAbsent` joins it, so a seed can never land between
 * a mutation's read and its write (and be overwritten by it). Every mutation
 * resolves the document, applies the ported pure model, then puts the whole
 * document through the family's own custody put (`model-gateway-family.ts`),
 * never the owned family set. A last-key clear writes an empty document;
 * nothing here calls the family clear. Every mutation runs through one fenced
 * entry (`mutation`), the only holder of the writers: a request aborted
 * before its first put writes nothing.
 *
 * The owner checks read the daemon's Cloud account authority, read-only;
 * this custody never writes the `cloud-account` family. An operation carrying
 * `expectedAccountId` answers `accountChanged` whenever the daemon's account
 * differs from it, a null account included; the caller awaits provisioning
 * and retries once (decision 2a). The daemon never waits itself.
 *
 * Inside one queued operation only the Cloud account can change: no vault
 * document can, since only this custody writes them and the seed joins its
 * queue. So every operation reads the documents it always needs, then the
 * owner, and decides synchronously from that one owner read; it reads the
 * owner again only after a write it must follow with another (adoption's
 * device clear). The account can still change between that read and the
 * vault commit inside the put; main has the same window around its store
 * write, and it is accepted.
 *
 * Inert: while either row is reserved every operation answers `notServed`.
 * No result, event or failure carries a key except the lease's `value` (and
 * the probe key handed to the daemon's own probe, never to a caller). The
 * status's `connectionFingerprint` is main's one-way analytics hash of one
 * (CAN-10598, option A).
 *
 * CAN-10598 (G-2a) seed guard: every document read first asks its family
 * whether it is unseeded (`ModelGatewayCustodyFamily.unseeded`), and answers
 * `notSeeded` instead of an empty document while main's legacy file still
 * holds what the vault never took. The guard runs under the queue, so no
 * seed lands between it and the read. Its answer, like an unreadable legacy
 * file's `storageUnavailable`, is that family's read result: it refuses only
 * a decision that needs that family.
 */

export type ModelGatewayCustodyFailure =
  /** A row is reserved, or the lease's family isn't admitted. */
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
  /** The mutation's request aborted before its first put: nothing written. */
  | { readonly kind: 'cancelled' }
  /** A family was never seeded while main's legacy file exists. */
  | { readonly kind: 'notSeeded' };

/**
 * Every mutation's request fence, checked by the one mutation queue entry
 * all writes go through: a request aborted while it waits in the queue, or
 * before its first put is dispatched, answers `cancelled` and writes nothing,
 * so a call its caller saw time out never lands late. An abort after the
 * first put leaves the mutation to finish (adoption's device clear included).
 */
export interface ModelGatewayMutationFence {
  readonly signal?: AbortSignal;
  /**
   * Called just before the first put, after the last abort check: an abort
   * past it is outcome-unknown, never `cancelled`.
   */
  readonly markDispatched?: () => void;
}

const NOT_SERVED = Object.freeze({ kind: 'notServed' } as const);
const NOT_SEEDED = Object.freeze({ kind: 'notSeeded' } as const);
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
  /** The `local-model-gateway` family. */
  readonly device: ModelGatewayCustodyFamily;
  /** The daemon's Cloud account authority, read-only. */
  readonly cloudAccount: Pick<CloudAccountAuthority, 'read'>;
  /** Tests only. */
  readonly now?: () => Date;
  /** Tests only: the device gateway id minted before its first write. */
  readonly mintDeviceOrganizationId?: () => string;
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
   * The gateway the slot resolved to (null for the device or an unnamed
   * gateway): both defaults share one slot key, so a moved default is caught
   * here.
   */
  readonly gatewayId: string | null;
  /**
   * A device grant's binding (CAN-10670): what its probe relied on, which the
   * commit requires still to hold.
   */
  readonly device?: LocalModelGatewayBinding;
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
  /**
   * Main's connection observation hash (`ipc/settings.ts`): SHA-256 hex of
   * `JSON.stringify([baseUrlAtSave, apiKey])`, for a non-empty key with
   * `validated !== false` and no `lastError`; absent otherwise.
   */
  readonly connectionFingerprint?: string;
}

/**
 * The hosts and origins this custody lets a guarded build's probe reach,
 * from the read its key or grant was decided on.
 */
export interface ModelGatewayEgressAllowance {
  /**
   * The device gateway's configured and keyed hosts, as main's host source;
   * the device document's failure when it couldn't be read, which refuses
   * only a target the account's origins don't allow.
   */
  readonly deviceHosts: readonly string[] | ModelGatewayCustodyFailure;
  /** The base URLs the daemon's account record names (self-host origins). */
  readonly accountBaseUrls: readonly string[];
}

/** The key a probe sends, and the preset to probe it with. */
export type ModelGatewayProbeKey =
  | {
      readonly kind: 'key';
      /**
       * Memory only: handed to the daemon's own probe, never to a caller.
       * A blank candidate stays blank; a saved key is never blank.
       */
      readonly apiKey: string;
      readonly gatewayKind?: AiGatewayKind;
      /**
       * The caller's URL names a stored device endpoint: probe it as stored,
       * never normalized again, as the save does (CAN-10670).
       */
      readonly asStored?: true;
      /** What egress allows, from the read the key was decided on. */
      readonly egress: ModelGatewayEgressAllowance;
    }
  /**
   * No saved key for this gateway, or none saved for this URL: the probe's
   * `key_required`.
   */
  | { readonly kind: 'noKey' }
  | { readonly kind: 'outsideAccountPolicy' };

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

export interface ModelGatewayDeviceSnapshot {
  /** The device gateway's id, minted in memory until its first write. */
  readonly organizationId: string;
  readonly gateway: PersonalAiGatewayConfig | null;
  readonly gatewayKind: AiGatewayKind | null;
  /** `absent` before the first config save. */
  readonly revision: string;
  /** Hosts of the configured URL and every keyed endpoint (egress cache). */
  readonly endpointHosts: readonly string[];
}

export interface ModelGatewayCustody {
  /** False while either row is reserved: every operation is `notServed`. */
  readonly served: boolean;
  authorize(input: {
    readonly expectedAccountId?: string | null;
    readonly organizationId: string;
    /** As the caller sent it. */
    readonly baseUrl: string;
    readonly gatewayId?: string;
    /**
     * CAN-10598 (G-2a): a save's authorization, which also answers
     * `notSeeded` for an unseeded target family, so its probe never sends a
     * key the save can't keep. The save's own guard still runs.
     */
    readonly forSave?: boolean;
  }): Promise<
    | ({
        readonly kind: 'authorized';
        /**
         * The URL the save probes and stores at: the caller's normalized
         * once (also when absent), or a stored device endpoint it names, as
         * stored (CAN-10670).
         */
        readonly baseUrl?: string;
        /**
         * A device save's endpoint: where the store files the key saved at
         * `baseUrl`, so the probe tests it as stored.
         */
        readonly endpoint?: string;
        /** The preset the gateway routed at `baseUrl` names, for its probe. */
        readonly gatewayKind?: AiGatewayKind;
        /** CAN-10598 (G-2a): what egress allows, from this decision's read. */
        readonly egress: ModelGatewayEgressAllowance;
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
      /** Each owner's default as the caller names it; omitted, the record's. */
      readonly defaults?: readonly ModelGatewayClaimDefault[];
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly changed: boolean }
    | ModelGatewayCustodyFailure
  >;
  /**
   * Adopt the device key into the account's Personal default slot, then
   * clear the device record fenced by `deviceRevision`, under one queue.
   * `unauthorized` (another account, or a destination other than its
   * Personal organization) writes neither.
   */
  adoptDevice(
    input: {
      readonly expectedAccountId?: string | null;
      readonly accountId: string;
      readonly organizationId: string;
      readonly baseUrl: string;
      readonly deviceRevision: string;
    } & ModelGatewayMutationFence,
  ): Promise<
    | {
        readonly kind: 'ok';
        readonly key: 'adopted' | 'exists' | 'no-key' | 'unauthorized';
        readonly deviceCleared: boolean;
      }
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
   * CAN-10598 (G-2a): the key the Settings re-probe sends, decided once from
   * one read of both documents, then the owner, with what egress allows from
   * that same read. A candidate (`apiKey`) skips the saved-slot check, since
   * a gateway being added has no slot yet (main runs none either), but not
   * the device gateway's refusal once the account names a Personal
   * organization. A candidate is handed back as sent, blank included (the
   * probe answers that `key_required`). Without one, the saved key under
   * main's `loadModelGatewayCredential` rules, after the slot check, and only
   * when saved for this URL (the lease's rule; otherwise `noKey`). The device
   * preset is compared at the endpoint the URL names, and a URL that names a
   * stored endpoint comes back `asStored` (CAN-10670). With the device
   * document unreadable, a candidate's organization the account does not
   * name may be the device gateway's: that read's failure, not a key.
   */
  probeKey(input: {
    readonly expectedAccountId?: string | null;
    readonly organizationId: string;
    readonly gatewayId?: string;
    readonly baseUrl: string;
    readonly apiKey?: string;
  }): Promise<ModelGatewayProbeKey | ModelGatewayCustodyFailure>;
  /**
   * The device record, and with `accountId` that account's kept-account
   * revision, read under one queued operation.
   */
  readDevice(input?: { readonly accountId?: string }): Promise<
    | ({
        readonly kind: 'ok';
        /** With `accountId`: the device revision whose gateway it kept. */
        readonly keptAccountRevision?: string | null;
      } & ModelGatewayDeviceSnapshot)
    | ModelGatewayCustodyFailure
  >;
  /** The fence rides beside the patch, which is validated as sent. */
  updateDevice(
    patch: unknown,
    fence?: ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly gateway: PersonalAiGatewayConfig }
    | { readonly kind: LocalModelGatewayErrorCode }
    | ModelGatewayCustodyFailure
  >;
  /** Main's `clearLocalModelGateway`, fenced by the config revision. */
  clearDevice(
    input: {
      readonly expectedRevision: string;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly cleared: boolean }
    | ModelGatewayCustodyFailure
  >;
  recordConflictNotice(
    input: {
      readonly accountId: string;
      readonly revision: string;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly recorded: boolean }
    | ModelGatewayCustodyFailure
  >;
  readKeptAccountChoice(input: {
    readonly accountId: string;
  }): Promise<
    | { readonly kind: 'ok'; readonly revision: string | null }
    | ModelGatewayCustodyFailure
  >;
  recordKeptAccountChoice(
    input: {
      readonly accountId: string;
      readonly revision: string;
    } & ModelGatewayMutationFence,
  ): Promise<{ readonly kind: 'ok' } | ModelGatewayCustodyFailure>;
  /**
   * Fires after each committed write to either family, seeds included, and
   * after a put or seed whose outcome is unknown, since it may have committed.
   */
  onChange(listener: (change: ModelGatewayCustodyChange) => void): () => void;
  /**
   * The two families for `core.vault.family.seed`, each authority's
   * `importIfAbsent` queued here and accepting only a whole document (main's
   * ownerless v1 file never); the device's with each URL normalized once, as
   * main reads it. Nothing else is served through them.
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

type Target = 'account' | 'device' | 'refused';

/** A mutation's writers: `null` once the put committed. */
interface Writes {
  account(
    document: ModelGatewayDocument,
  ): Promise<ModelGatewayCustodyFailure | null>;
  device(
    document: LocalModelGatewayDocument,
  ): Promise<ModelGatewayCustodyFailure | null>;
}

/** One operation's documents and the owner read after them. */
interface View {
  readonly kind: 'ok';
  readonly owner: Extract<Owner, { readonly kind: 'ok' }>;
  readonly devices: Read<LocalModelGatewayDocument>;
  readonly accounts: Read<ModelGatewayDocument>;
}

const DEVICE_ONLY = Object.freeze({ device: true, account: false });
const ACCOUNT_ONLY = Object.freeze({ device: false, account: true });
const BOTH = Object.freeze({ device: true, account: true });

const accountIdOf = (
  owner: Extract<Owner, { readonly kind: 'ok' }>,
): string | null => owner.record?.accountId ?? null;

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
 * Whether `organizationId` is the account's own (Personal, a membership or
 * a policy's), so never the device gateway's minted one; or no UUID at all,
 * which the device gateway's never is.
 */
function namesOrganization(
  owner: ModelGatewayOwnerFields | null,
  organizationId: string,
): boolean {
  const id = normalizeUuid(organizationId);
  if (id === null) return true;
  if (owner === null) return false;
  return (
    normalizeUuid(owner.personalOrganizationId) === id ||
    owner.organizations.some(
      (organization) => normalizeUuid(organization.id) === id,
    ) ||
    owner.enforcedSettings.some(
      (settings) => normalizeUuid(settings.organizationId) === id,
    )
  );
}

/**
 * Main routes the device gateway's preset only while it is switched on, at
 * its configured URL: `endpoint` is the device endpoint the caller's URL
 * names, compared as stored (CAN-10670).
 */
function deviceGatewayKind(
  document: LocalModelGatewayDocument,
  endpoint: string | null,
): AiGatewayKind | undefined {
  const { config } = document;
  return config?.enabled &&
    config.kind &&
    config.baseUrl !== null &&
    config.baseUrl === endpoint
    ? config.kind
    : undefined;
}

/**
 * The one rule for sending a saved key: it goes only to the URL it was saved
 * for, as stored. A seeded record whose index and saved URL disagree is kept,
 * never sent.
 *
 * Every writer stores the URL normalized once, and normalizing strips one
 * `/v1` per pass: normalized again, a key stored as `/prefix/v1` would match
 * `/prefix`. So `endpoint`, the one a caller's URL names, is that URL as
 * stored, else the URL normalized once: the device's from
 * `localModelGatewayEndpoint` (CAN-10670), the account lease's from
 * {@link savedForAccountEndpoint}. The account re-probe passes the endpoint
 * it probes, the caller's URL normalized once: as stored, `/prefix/v1` would
 * be probed at `/prefix`.
 */
function savedForEndpoint(
  record: { readonly baseUrlAtSave: string },
  endpoint: string | null,
): boolean {
  return endpoint !== null && record.baseUrlAtSave === endpoint;
}

/**
 * The lease's account twin of `localModelGatewayEndpoint`: `url` names the
 * record's stored URL as stored, else normalized once. The slot's record is
 * already picked, so it is the only stored URL to compare.
 *
 * Looser than main (which normalizes the stored URL again) only for a key
 * stored at `X/v1` and a `url` of `X/v1/v1`, which names `X/v1`: it is the URL
 * a save is handed to store `X/v1`. A lease at the gateway's routed URL never
 * reaches that case, since the pick needs the route to normalize to `X`.
 */
function savedForAccountEndpoint(
  record: { readonly baseUrlAtSave: string },
  url: string,
): boolean {
  return (
    savedForEndpoint(record, url) ||
    savedForEndpoint(record, normalizeModelGatewayBaseUrl(url))
  );
}

/** Main's `observeGatewayConnection` fingerprint, gated as main gates it. */
function connectionFingerprint(
  record:
    | {
        readonly apiKey: string;
        readonly baseUrlAtSave: string;
        readonly validated?: boolean;
        readonly lastError?: string;
      }
    | undefined,
): string | undefined {
  if (!record || record.validated === false || record.lastError) return;
  if (!record.apiKey) return;
  return createHash('sha256')
    .update(JSON.stringify([record.baseUrlAtSave, record.apiKey]))
    .digest('hex');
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
  const mint = options.mintDeviceOrganizationId ?? randomUUID;
  const served =
    account.row.state === 'active' && device.row.state === 'active';
  const listeners = new Set<(change: ModelGatewayCustodyChange) => void>();
  /** Minted on the first read without a document; persisted by its first write. */
  let pendingDeviceOrganizationId: string | undefined;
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
  function emit(family: ModelGatewayCustodyChange['family']): void {
    for (const listener of listeners)
      try {
        listener({ family });
      } catch {
        // A listener never affects the committed write.
      }
  }

  /**
   * One family's seed guard, as that family's own result: a throw (an
   * unreadable legacy file) is its `storageUnavailable`, never the
   * operation's, so it refuses only a decision that needs this family.
   */
  async function seedFailure(
    family: ModelGatewayCustodyFamily,
  ): Promise<ModelGatewayCustodyFailure | null> {
    try {
      return (await family.unseeded()) ? NOT_SEEDED : null;
    } catch {
      return STORAGE_UNAVAILABLE;
    }
  }
  async function readText(
    family: ModelGatewayCustodyFamily,
  ): Promise<
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'none' }
    | ModelGatewayCustodyFailure
  > {
    // Before the read: an empty answer must never stand in for main's file.
    const unseeded = await seedFailure(family);
    if (unseeded) return unseeded;
    const resolved = await family.authority.resolve(
      MODEL_GATEWAY_CUSTODY_PURPOSE,
    );
    if (resolved.kind === 'absent') return { kind: 'none' };
    if (resolved.kind === 'blocked') return STORAGE_UNAVAILABLE;
    try {
      return {
        kind: 'text',
        text: Buffer.from(resolved.material).toString('utf8'),
      };
    } finally {
      resolved.material.fill(0);
    }
  }
  async function readAccountDocument(): Promise<Read<ModelGatewayDocument>> {
    const read = await readText(account);
    if (read.kind === 'none')
      return { kind: 'ok', document: emptyModelGatewayDocument() };
    if (read.kind !== 'text') return read;
    const document = parseModelGatewayDocument(read.text);
    // A document this build can't read is never replaced by a mutation.
    return document ? { kind: 'ok', document } : STORAGE_UNAVAILABLE;
  }
  async function readDeviceDocument(): Promise<
    Read<LocalModelGatewayDocument>
  > {
    const read = await readText(device);
    if (read.kind === 'none') {
      pendingDeviceOrganizationId ??= mint();
      return {
        kind: 'ok',
        document: emptyLocalModelGatewayDocument(pendingDeviceOrganizationId),
      };
    }
    if (read.kind !== 'text') return read;
    const document = parseLocalModelGatewayDocument(read.text);
    return document ? { kind: 'ok', document } : STORAGE_UNAVAILABLE;
  }
  async function write(
    family: ModelGatewayCustodyFamily,
    text: string,
    admit: () => boolean,
  ): Promise<ModelGatewayCustodyFailure | null> {
    const material = Buffer.from(text, 'utf8');
    try {
      if (material.length > family.row.maxBytes) return WRITE_FAILED;
      if (!admit()) return CANCELLED;
      const put = await family.put.put(material);
      if (put.kind === 'unavailable') return STORAGE_UNAVAILABLE;
      // An uncertain put may have replaced the key: announced like a commit.
      if (put.kind !== 'committed' && put.kind !== 'outcomeUnknown')
        return WRITE_FAILED;
      emit(
        family.row.family === 'model-gateway'
          ? 'model-gateway'
          : 'local-model-gateway',
      );
      return put.kind === 'outcomeUnknown' ? OUTCOME_UNKNOWN : null;
    } finally {
      material.fill(0);
    }
  }
  /**
   * The one way to write: a mutation under the queue, fenced by its
   * request. Its writers exist only inside `run`, so no mutation can put
   * past its fence. Checked at the queue's front and again just before the
   * first put, which the dispatch mark then follows synchronously.
   */
  function mutation<T>(
    fence: ModelGatewayMutationFence | undefined,
    run: (writes: Writes) => Promise<T | ModelGatewayCustodyFailure>,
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
      return run({
        account: (document) =>
          write(account, encodeModelGatewayDocument(document), admit),
        device: (document) =>
          write(device, encodeLocalModelGatewayDocument(document), admit),
      });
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
   * The documents an operation always needs, then the owner: decided from
   * this one owner read, nothing awaited between it and the decision. A
   * document not asked for reads as unavailable, so a decision that uses one
   * fails closed; a document's failure counts only where it is used.
   */
  async function view(
    expectedAccountId: string | null | undefined,
    needs: { readonly device: boolean; readonly account: boolean },
  ): Promise<View | ModelGatewayCustodyFailure> {
    const devices = needs.device
      ? await readDeviceDocument()
      : STORAGE_UNAVAILABLE;
    const accounts = needs.account
      ? await readAccountDocument()
      : STORAGE_UNAVAILABLE;
    const owner = await readOwner(expectedAccountId);
    if (owner.kind !== 'ok') return owner;
    return { kind: 'ok', owner, devices, accounts };
  }
  /** CAN-10598 (G-2a): egress sources, from the decision's own read. */
  function egressOf(
    owner: Extract<Owner, { readonly kind: 'ok' }>,
    devices: Read<LocalModelGatewayDocument>,
  ): ModelGatewayEgressAllowance {
    return {
      deviceHosts:
        devices.kind === 'ok'
          ? localModelGatewayHosts(devices.document)
          : devices,
      accountBaseUrls: accountModelGatewayBaseUrls(owner.fields),
    };
  }
  /**
   * Main's `deviceGatewayTarget`: the device gateway's keys are readable and
   * writable only while the account names no Personal organization.
   */
  function targetOf(
    organizationId: string,
    owner: ModelGatewayOwnerFields | null,
    devices: Read<LocalModelGatewayDocument>,
  ): Target | ModelGatewayCustodyFailure {
    // An unreadable device record refuses only what may be the device's:
    // its id is minted, never an organization the account names nor a
    // non-UUID (the pre-device-custody base served these; main refuses them).
    if (devices.kind !== 'ok')
      return (owner && !accountUsesDeviceModelGateway(owner)) ||
        namesOrganization(owner, organizationId)
        ? 'account'
        : devices;
    const normalized = normalizeUuid(organizationId);
    if (normalized === null || normalized !== devices.document.organizationId)
      return 'account';
    return accountUsesDeviceModelGateway(owner) ? 'device' : 'refused';
  }

  /** Main's `loadModelGatewayCredential` over one snapshot of both documents. */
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

  /** `decode`: the document to import, or null to refuse the seed. */
  function seedAuthority(
    family: ModelGatewayCustodyFamily,
    decode: (text: string) => string | null,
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
          const decoded = decode(Buffer.from(material).toString('utf8'));
          if (decoded === null) return DENIED;
          const imported = Buffer.from(decoded, 'utf8');
          let mutation: GitHubCredentialMutation;
          try {
            mutation = await family.authority.importIfAbsent({
              ...seed,
              material: imported,
            });
          } finally {
            imported.fill(0);
          }
          // An unconfirmed seed may have committed: announced like a commit,
          // as an uncertain put is.
          if (
            mutation.kind === 'committed' ||
            (mutation.kind === 'blocked' && mutation.reason === 'unconfirmed')
          )
            emit(
              family.row.family === 'model-gateway'
                ? 'model-gateway'
                : 'local-model-gateway',
            );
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
        // Before the owner read, like the documents: only a seed changes it,
        // and the seed joins this queue. Held, and answered only for an
        // account target: a device target reads its own document.
        const accountSeed =
          input.forSave === true ? await seedFailure(account) : null;
        const seen = await view(input.expectedAccountId, DEVICE_ONLY);
        if (seen.kind !== 'ok') return seen;
        const { owner, devices } = seen;
        const target = targetOf(input.organizationId, owner.fields, devices);
        if (typeof target !== 'string') return target;
        const normalized =
          normalizeModelGatewayBaseUrl(input.baseUrl) ?? input.baseUrl;
        const egress = egressOf(owner, devices);
        if (target === 'device') {
          const document = devices.kind === 'ok' ? devices.document : null;
          // A stored endpoint as stored; the store files any other URL once
          // more, where the preset is compared too.
          const baseUrl =
            document &&
            isStoredLocalModelGatewayEndpoint(document, input.baseUrl)
              ? input.baseUrl
              : normalized;
          const endpoint = document
            ? localModelGatewayEndpoint(document, baseUrl)
            : null;
          const gatewayKind = document
            ? deviceGatewayKind(document, endpoint)
            : undefined;
          return {
            kind: 'authorized',
            baseUrl,
            ...(document &&
              endpoint !== null && {
                endpoint,
                device: localModelGatewayBinding(document, endpoint),
              }),
            accountId: LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
            slotKey: LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
            gatewayId: null,
            ...(gatewayKind && { gatewayKind }),
            egress,
          };
        }
        const slot =
          target === 'account'
            ? resolveModelGatewayCredentialOwner(
                owner.fields,
                input.organizationId,
                normalized,
                input.gatewayId,
              )
            : null;
        if (!slot) return { kind: 'outsideAccountPolicy' };
        if (accountSeed) return accountSeed;
        const gatewayKind = configuredModelGatewayKind(
          owner.fields,
          input.organizationId,
          normalized,
          input.gatewayId,
        );
        return {
          kind: 'authorized',
          baseUrl: normalized,
          accountId: slot.accountId,
          slotKey: slot.key,
          gatewayId: slot.gatewayId ?? null,
          ...(gatewayKind && { gatewayKind }),
          egress,
        };
      }),

    save: (input) =>
      mutation(input, async (writes) => {
        const seen = await view(input.expectedAccountId, BOTH);
        if (seen.kind !== 'ok') return seen;
        const { owner, devices, accounts } = seen;
        // The grant the caller probed under, against this owner read. An
        // account grant goes straight to its slot check, which answers
        // `accountChanged` once it lapsed (the key was already probed); only
        // an ungranted or device-granted save may route to the device.
        const { authorized } = input;
        const target =
          authorized && authorized.accountId !== LOCAL_MODEL_GATEWAY_ACCOUNT_ID
            ? 'account'
            : targetOf(input.organizationId, owner.fields, devices);
        if (typeof target !== 'string') return target;
        if (target === 'refused')
          return authorized
            ? ACCOUNT_CHANGED
            : { kind: 'outsideAccountPolicy' };
        if (target === 'device') {
          if (devices.kind !== 'ok') return devices;
          // A probed key is filed only under the binding it was probed under:
          // a clear, adoption, or URL, preset or key change that committed
          // during the probe wins, and the caller re-reads (main's store would
          // revive a cleared key or file it at an unprobed endpoint). A blank
          // key ran no probe and clears as main's does.
          const binding = authorized?.device;
          if (
            binding &&
            input.apiKey.trim() &&
            !localModelGatewayBindingHolds(
              devices.document,
              binding,
              input.baseUrlAtSave,
            )
          )
            return ACCOUNT_CHANGED;
          let outcome: 'saved' | 'cleared';
          try {
            outcome = applyLocalModelGatewaySave(
              devices.document,
              input,
              now(),
            );
          } catch {
            return { kind: 'invalidEndpoint' };
          }
          return (
            (await writes.device(devices.document)) ?? {
              kind: outcome,
            }
          );
        }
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
        return (
          (await writes.account(accounts.document)) ?? {
            kind: outcome,
          }
        );
      }),

    clear: (input) =>
      mutation(input, async (writes) => {
        const seen = await view(input.expectedAccountId, BOTH);
        if (seen.kind !== 'ok') return seen;
        const { owner, devices, accounts } = seen;
        const target = targetOf(input.organizationId, owner.fields, devices);
        if (typeof target !== 'string') return target;
        if (target === 'refused') return { kind: 'unauthorized' };
        if (target === 'device') {
          if (devices.kind !== 'ok') return devices;
          if (Object.keys(devices.document.credentials).length === 0)
            return { kind: 'nothing-to-clear' };
          devices.document.credentials = {};
          return (await writes.device(devices.document)) ?? { kind: 'cleared' };
        }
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
        return (await writes.account(accounts.document)) ?? { kind: 'cleared' };
      }),

    clearForEndpoint: (input) =>
      mutation(input, async (writes) => {
        const seen = await view(undefined, ACCOUNT_ONLY);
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
          (await writes.account(accounts.document)) ?? {
            kind: 'ok',
            deleted: true,
          }
        );
      }),

    clearForRemovedGateway: (input) =>
      mutation(input, async (writes) => {
        const seen = await view(undefined, ACCOUNT_ONLY);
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
          (await writes.account(accounts.document)) ?? {
            kind: 'ok',
            deleted: true,
          }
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
      mutation(input, async (writes) => {
        const seen = await view(input.expectedAccountId, ACCOUNT_ONLY);
        if (seen.kind !== 'ok') return seen;
        const { owner, accounts } = seen;
        if (accounts.kind !== 'ok') return accounts;
        if (
          !applyModelGatewayClaimLegacy(
            accounts.document,
            owner.fields,
            input.defaults,
          )
        )
          return { kind: 'ok', changed: false };
        return (
          (await writes.account(accounts.document)) ?? {
            kind: 'ok',
            changed: true,
          }
        );
      }),

    adoptDevice: (input) =>
      mutation(input, async (writes) => {
        // Main's migration pass checks the signed-in account and its Personal
        // organization before either write; so does this, key or no key.
        const adopting = (owner: Extract<Owner, { kind: 'ok' }>): boolean => {
          const personal = normalizeUuid(owner.fields?.personalOrganizationId);
          return (
            accountIdOf(owner) === input.accountId &&
            personal !== null &&
            personal === normalizeUuid(input.organizationId)
          );
        };
        const unauthorized = {
          kind: 'ok',
          key: 'unauthorized',
          deviceCleared: false,
        } as const;
        const seen = await view(input.expectedAccountId, BOTH);
        if (seen.kind !== 'ok') return seen;
        const { owner, devices, accounts } = seen;
        if (!adopting(owner)) return unauthorized;
        if (devices.kind !== 'ok') return devices;
        // The account side's URL is main's adopt URL, normalized once, where
        // the account lease routes it (CAN-10670, orchestrator decision B2):
        // the copy is saved at it, and only a key saved at exactly it
        // covers the device key. The device key is the one at the device
        // endpoint the caller's URL names, as stored.
        const baseUrl = normalizeModelGatewayBaseUrl(input.baseUrl);
        // Main's adopt answers `no-key` for a URL it can't normalize and
        // writes nothing; so does this, the device record included.
        if (baseUrl === null)
          return { kind: 'ok', key: 'no-key', deviceCleared: false };
        const endpoint = localModelGatewayEndpoint(
          devices.document,
          input.baseUrl,
        );
        const local = localModelGatewayCredentialFor(
          devices.document,
          endpoint,
        )?.record;
        let key: 'adopted' | 'exists' | 'no-key' = 'no-key';
        if (local) {
          const slot = resolveModelGatewayCredentialOwner(
            owner.fields,
            input.organizationId,
            baseUrl,
          );
          if (!slot || slot.accountId !== input.accountId) return unauthorized;
          if (accounts.kind !== 'ok') return accounts;
          const adoption = applyModelGatewayAdopt(
            accounts.document,
            slot,
            { organizationId: input.organizationId, baseUrl, local },
            now(),
          );
          key = adoption === 'copied' ? 'exists' : adoption;
          if (key === 'adopted') {
            // The account write lands first: a crash before the device clear
            // is retried, and answers `exists`.
            const failed = await writes.account(accounts.document);
            if (failed) return failed;
            // The owner may move during that write: the device key is
            // cleared only while the slot the owner resolves now holds it.
            const again = await readOwner(input.expectedAccountId);
            const current =
              again.kind === 'ok' && adopting(again)
                ? resolveModelGatewayCredentialOwner(
                    again.fields,
                    input.organizationId,
                    baseUrl,
                  )
                : null;
            const held =
              current?.accountId === input.accountId
                ? heldModelGatewayKey(
                    accounts.document,
                    current,
                    input.organizationId,
                    baseUrl,
                  )
                : undefined;
            // The key alone, never its save time: a device key whose time
            // doesn't parse still clears once moved, as main clears it.
            if (!held || held.record.apiKey !== local.apiKey)
              return { kind: 'ok', key, deviceCleared: false };
          }
        }
        // Main's pass adopts only the device gateway's own URL, so only that
        // adoption clears it: another URL never erases the device's own key.
        // The clear keeps every device key saved after the one adopted (main
        // drops them all): the config revision misses staged keys, and an
        // earlier copy may predate them. With nothing copied, main's clear.
        if (
          endpoint !== devices.document.config?.baseUrl ||
          localModelGatewayCredentialFor(devices.document, endpoint)?.record !==
            local ||
          !(local
            ? applyLocalModelGatewayAdoptionClear(
                devices.document,
                input.deviceRevision,
                local,
              )
            : applyLocalModelGatewayClear(
                devices.document,
                input.deviceRevision,
              ))
        )
          return { kind: 'ok', key, deviceCleared: false };
        const failed = await writes.device(devices.document);
        if (!failed) return { kind: 'ok', key, deviceCleared: true };
        // The account copy committed: a clear that definitely failed reports
        // it, the device record kept for the next pass (which reads
        // `exists`). One that may have committed stays outcome-unknown.
        if (key === 'adopted' && failed.kind !== 'outcomeUnknown')
          return { kind: 'ok', key, deviceCleared: false };
        return failed;
      }),

    status: (input) =>
      operation(async () => {
        // Refused before any read or routing, as main's status IPC does: a
        // malformed URL normalizes to null, which would otherwise read the
        // active slot (or the device's key).
        if (
          input.baseUrl !== undefined &&
          normalizeModelGatewayBaseUrl(input.baseUrl) === null
        )
          return { kind: 'invalidEndpoint' };
        const seen = await view(input.expectedAccountId, BOTH);
        if (seen.kind !== 'ok') return seen;
        const { owner, devices, accounts } = seen;
        const target = targetOf(input.organizationId, owner.fields, devices);
        if (typeof target !== 'string') return target;
        let record:
          | {
              readonly apiKey: string;
              readonly baseUrlAtSave: string;
              readonly updatedAt: string;
              readonly lastValidatedAt?: string;
              readonly validated?: boolean;
              readonly lastError?: string;
            }
          | undefined;
        let anyKey = false;
        if (target === 'device') {
          if (devices.kind !== 'ok') return devices;
          record = localModelGatewayCredentialFor(
            devices.document,
            input.baseUrl === undefined
              ? undefined
              : localModelGatewayEndpoint(devices.document, input.baseUrl),
          )?.record;
          anyKey = Boolean(
            localModelGatewayCredentialFor(
              devices.document,
            )?.record.apiKey.trim(),
          );
        } else if (target === 'account') {
          if (accounts.kind !== 'ok') return accounts;
          record = loadAccountKey(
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
          anyKey = Boolean(
            slot &&
            pickModelGatewayRecord(
              accounts.document,
              input.organizationId,
              slot,
              null,
            )?.record.apiKey.trim(),
          );
        }
        const apiKey = record?.apiKey ?? '';
        const fingerprint = connectionFingerprint(record);
        return {
          kind: 'ok',
          ...(fingerprint === undefined
            ? {}
            : { connectionFingerprint: fingerprint }),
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
          // The owner is read after both documents: a sign-in, switch or
          // moved route during a read answers for the owner it moved to.
          const seen = await view(input.expectedAccountId, BOTH);
          if (seen.kind !== 'ok') return seen;
          const { owner, devices, accounts } = seen;
          const endpoint = normalizeModelGatewayBaseUrl(input.baseUrl);
          const target = targetOf(input.organizationId, owner.fields, devices);
          if (typeof target !== 'string') return target;
          if (target === 'refused' || endpoint === null)
            return { kind: 'missing' };
          if (target === 'device') {
            if (!vaultFamilyExecutionReadServed(device.row)) return NOT_SERVED;
            if (devices.kind !== 'ok') return devices;
            const found = localModelGatewayCredentialFor(devices.document);
            if (
              !found ||
              found.endpoint !==
                localModelGatewayEndpoint(devices.document, input.baseUrl) ||
              !savedForEndpoint(found.record, found.endpoint) ||
              found.record.lastError ||
              !found.record.apiKey.trim()
            )
              return { kind: 'missing' };
            return {
              kind: 'available',
              value: found.record.apiKey,
              credentialVersion: found.record.updatedAt,
              rejection: {
                accountId: LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
                organizationId: devices.document.organizationId,
                gatewayId: null,
                endpoint: found.endpoint,
                credentialVersion: found.record.updatedAt,
              },
            };
          }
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
          // The endpoint a 401 marks: the stored URL as the rejection
          // compares it, which a caller's URL can name either way.
          const rejected =
            found && normalizeModelGatewayBaseUrl(found.record.baseUrlAtSave);
          if (
            !found ||
            !rejected ||
            !savedForAccountEndpoint(found.record, input.baseUrl) ||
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
              endpoint: rejected,
              credentialVersion: found.record.updatedAt,
            },
          };
        },
      ),

    reject: (input) =>
      mutation(input, async (writes) => {
        if (input.status !== 401) return { kind: 'ignored' };
        const { rejection } = input;
        if (rejection.accountId === LOCAL_MODEL_GATEWAY_ACCOUNT_ID) {
          const devices = await readDeviceDocument();
          if (devices.kind !== 'ok') return devices;
          if (
            devices.document.organizationId !== rejection.organizationId ||
            rejection.gatewayId !== null ||
            !applyLocalModelGatewayRejection(devices.document, rejection, now())
          )
            return { kind: 'stale' };
          return (
            (await writes.device(devices.document)) ?? { kind: 'recorded' }
          );
        }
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
        return (
          (await writes.account(documents.document)) ?? { kind: 'recorded' }
        );
      }),

    probeKey: (input) =>
      operation(
        async (): Promise<
          ModelGatewayProbeKey | ModelGatewayCustodyFailure
        > => {
          const candidate = input.apiKey !== undefined;
          // One decision: the key and its egress sources both come from this
          // read, and the device scope is checked against the owner read
          // after the device document, candidate or saved.
          const seen = await view(
            input.expectedAccountId,
            candidate ? DEVICE_ONLY : BOTH,
          );
          if (seen.kind !== 'ok') return seen;
          const { owner, devices, accounts } = seen;
          const target = targetOf(input.organizationId, owner.fields, devices);
          if (typeof target !== 'string') return target;
          // The device gateway refuses once the account names a Personal
          // organization, candidate or not (main's `requireDeviceGatewayScope`).
          if (target === 'refused') return { kind: 'outsideAccountPolicy' };
          // A candidate as sent, blank included: the probe answers a blank
          // key `key_required` after its URL check, as validate does.
          const found = (
            apiKey: string,
            gatewayKind: AiGatewayKind | undefined,
            asStored = false,
          ): ModelGatewayProbeKey => ({
            kind: 'key',
            apiKey,
            ...(gatewayKind && { gatewayKind }),
            ...(asStored && { asStored }),
            egress: egressOf(owner, devices),
          });
          // `apiKey`: a saved key, already held to its family's lease rule.
          const saved = (
            apiKey: string | undefined,
            gatewayKind: AiGatewayKind | undefined,
            asStored = false,
          ): ModelGatewayProbeKey =>
            apiKey ? found(apiKey, gatewayKind, asStored) : { kind: 'noKey' };
          if (target === 'device') {
            if (devices.kind !== 'ok') return devices;
            // The endpoint as stored, as the lease and status name it; the
            // probe sends there, and the preset is compared there.
            const endpoint = localModelGatewayEndpoint(
              devices.document,
              input.baseUrl,
            );
            const asStored = isStoredLocalModelGatewayEndpoint(
              devices.document,
              input.baseUrl,
            );
            const gatewayKind = deviceGatewayKind(devices.document, endpoint);
            if (input.apiKey !== undefined)
              return found(input.apiKey, gatewayKind, asStored);
            const record = localModelGatewayCredentialFor(
              devices.document,
              endpoint,
            )?.record;
            return saved(
              record && savedForEndpoint(record, endpoint)
                ? record.apiKey
                : undefined,
              gatewayKind,
              asStored,
            );
          }
          const gatewayKind = configuredModelGatewayKind(
            owner.fields,
            input.organizationId,
            input.baseUrl,
            input.gatewayId,
          );
          if (input.apiKey !== undefined) {
            // `targetOf` reads an unreadable device document as `account`
            // once a Personal organization exists, and a candidate has no
            // slot check: only an organization the account names can't be
            // the device gateway's. (A saved key's slot check refuses the
            // rest as main does.)
            if (
              devices.kind !== 'ok' &&
              !namesOrganization(owner.fields, input.organizationId)
            )
              return devices;
            return found(input.apiKey, gatewayKind);
          }
          const slot = resolveModelGatewayCredentialOwner(
            owner.fields,
            input.organizationId,
            input.baseUrl,
            input.gatewayId,
          );
          if (!slot) return { kind: 'outsideAccountPolicy' };
          if (accounts.kind !== 'ok') return accounts;
          const record = loadAccountKey(
            accounts.document,
            owner.fields,
            input.organizationId,
            input.baseUrl,
            input.gatewayId,
          )?.record;
          // The probe sends to `baseUrl` normalized once: a key only when that
          // is the URL it was saved for.
          return saved(
            record &&
              savedForEndpoint(
                record,
                normalizeModelGatewayBaseUrl(input.baseUrl),
              )
              ? record.apiKey
              : undefined,
            gatewayKind,
          );
        },
      ),

    readDevice: (input) =>
      operation(async () => {
        const devices = await readDeviceDocument();
        if (devices.kind !== 'ok') return devices;
        const { document } = devices;
        const accountId = input?.accountId;
        return {
          kind: 'ok',
          organizationId: document.organizationId,
          gateway: projectLocalModelGatewayConfig(document),
          gatewayKind: localModelGatewayKind(document),
          revision: localModelGatewayRevision(document),
          endpointHosts: localModelGatewayHosts(document),
          ...(accountId !== undefined && {
            keptAccountRevision: document.keptAccountGateway[accountId] ?? null,
          }),
        };
      }),

    updateDevice: (patch, fence) =>
      mutation(fence, async (writes) => {
        const devices = await readDeviceDocument();
        if (devices.kind !== 'ok') return devices;
        let gateway: PersonalAiGatewayConfig;
        try {
          gateway = applyLocalModelGatewayUpdate(devices.document, patch);
        } catch (error) {
          if (error instanceof LocalModelGatewayError)
            return { kind: error.code };
          throw error;
        }
        return (
          (await writes.device(devices.document)) ?? { kind: 'ok', gateway }
        );
      }),

    clearDevice: (input) =>
      mutation(input, async (writes) => {
        const devices = await readDeviceDocument();
        if (devices.kind !== 'ok') return devices;
        if (
          !applyLocalModelGatewayClear(devices.document, input.expectedRevision)
        )
          return { kind: 'ok', cleared: false };
        return (
          (await writes.device(devices.document)) ?? {
            kind: 'ok',
            cleared: true,
          }
        );
      }),

    recordConflictNotice: (input) =>
      mutation(input, async (writes) => {
        const devices = await readDeviceDocument();
        if (devices.kind !== 'ok') return devices;
        const notices = devices.document.conflictNotices;
        if (notices[input.accountId] === input.revision)
          return { kind: 'ok', recorded: false };
        notices[input.accountId] = input.revision;
        return (
          (await writes.device(devices.document)) ?? {
            kind: 'ok',
            recorded: true,
          }
        );
      }),

    readKeptAccountChoice: (input) =>
      operation(async () => {
        const devices = await readDeviceDocument();
        if (devices.kind !== 'ok') return devices;
        return {
          kind: 'ok',
          revision:
            devices.document.keptAccountGateway[input.accountId] ?? null,
        };
      }),

    recordKeptAccountChoice: (input) =>
      mutation(input, async (writes) => {
        const devices = await readDeviceDocument();
        if (devices.kind !== 'ok') return devices;
        devices.document.keptAccountGateway[input.accountId] = input.revision;
        return (await writes.device(devices.document)) ?? { kind: 'ok' };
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
        authority: seedAuthority(account, (text) =>
          parseModelGatewayDocument(text) === null ? null : text,
        ),
      },
      {
        row: device.row,
        legacyGeneration: device.legacyGeneration,
        authority: seedAuthority(device, decodeLocalModelGatewaySeed),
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
    probeKey: (input) => custody.probeKey(withCanonicalGatewayId(input)),
    reject: (input) =>
      custody.reject({
        ...input,
        rejection: withCanonicalGatewayId(input.rejection),
      }),
  };
}
