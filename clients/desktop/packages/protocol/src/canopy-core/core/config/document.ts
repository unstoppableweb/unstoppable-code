import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import { CanopyJsonValueSchema, type CanopyErrorPayload } from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { CONFIG_GRANTS } from './operations';

/*
 * The whole preferences document (CAN-7926, slice P of CAN-5722). Contracts
 * only: no core registers a handler and no client calls them, and the
 * runtime profiles keep config writes out of their access modes. They stay
 * out of the composed registries, whose dispatchers need a handler for every
 * definition. The web core never serves them: the document is the desktop's
 * own `preferences.json` (desktop-only by decision, as the per-namespace
 * writes are). The per-namespace `core.config.get` and `.update` are
 * unchanged.
 *
 * Grants (Mike, 2026-11-25, q-3): whole-document writes are open to every
 * interface principal through `core.config.document.update`, and the core
 * runs the preference save rules before it writes. Those rules are the ones
 * Electron's preferences save applies today, extracted into a shared module
 * and reused, never reimplemented (slice K). The owner path,
 * `core.config.document.ownerUpdate`, runs none of the refuse, drop or shape
 * rules: only the owning connection holds its grant, and its host runs its own
 * preconditions first. Both paths merge `usageData` per key inside the commit.
 */

/**
 * The document's content revision: `sha256:` and the lowercase hex SHA-256 of
 * the UTF-8 `stableStringify` (`lib/stable-stringify`) of the persisted
 * preferences record alone, as loaded and normalized (the defaults before a
 * first save). Sorted keys keep it host-independent. The generation stamp and
 * the envelope around the record never enter it, so stamping a generation
 * never changes it and never conflicts with a save. Equal content, equal
 * revision; compare for equality only.
 */
export const ConfigDocumentRevisionSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/);
export type ConfigDocumentRevision = z.output<
  typeof ConfigDocumentRevisionSchema
>;

/** A top-level preference key: the stored record's own keys only. */
export const ConfigDocumentKeySchema = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9]{0,127}$/);

/** Bounds a patch, a key list or a value record. */
export const CONFIG_DOCUMENT_MAX_KEYS = 1024;

/**
 * Keys `core.config.document.update` refuses (rule 1): the whole patch fails
 * with `invalid_argument` and code `core.config.protectedKey`. Each has its
 * own typed owner, and `accountProxyConnection` matters most: a redirected
 * proxy URL reroutes provider credentials.
 */
export const CONFIG_DOCUMENT_REFUSED_KEYS = [
  'approvalDefaults',
  'claudeModAdmissions',
  'claudeModsDisabled',
  'accountProxyConnection',
  'copilotAccount',
  // core-daemon's Cursor connection is the key's one writer (CAN-9909).
  'cursorEnabled',
] as const;

/**
 * Keys only a core-daemon module writes, through its own preferences
 * document: rule 1 refuses them on the open path, and the owner path
 * (`core.config.document.ownerUpdate`, Electron main's internal writes)
 * refuses any change to them too. A patch that carries the stored value
 * unchanged is not a change.
 */
export const CONFIG_DOCUMENT_DAEMON_OWNED_KEYS = ['cursorEnabled'] as const;

/**
 * Keys `core.config.document.update` always drops (rule 2) and reports in
 * `dropped`: main-owned records a client snapshot may hold an old copy of.
 */
export const CONFIG_DOCUMENT_DROPPED_KEYS = [
  'suggestions',
  'copilotEnabled',
  'copilotVaultSelection',
  'disabledInstalledItems',
  'parkedCodexPlugins',
  'pendingInstalledItemUninstalls',
  'nativeProviderAccounts',
  'globalApprovalRules',
  'accountProxyLocalRoutingStrategy',
  'terminalSettingsRevision',
  // CAN-10427: written only by the Bot mode dialog's save in main.
  'appAdvisorBotMode',
] as const;

/**
 * Keys no caller can change through `core.config.document.update`; only the
 * owner path writes them. Rule 3's shape intents are not listed: those keys
 * change only through their exact one-key or two-key save, and a wider patch
 * drops them into `dropped`.
 */
export const CONFIG_DOCUMENT_PROTECTED_KEYS = [
  ...CONFIG_DOCUMENT_REFUSED_KEYS,
  ...CONFIG_DOCUMENT_DROPPED_KEYS,
] as const;
export type ConfigDocumentProtectedKey =
  (typeof CONFIG_DOCUMENT_PROTECTED_KEYS)[number];

/** Not every key fits a JSON Schema property pattern; the refinement checks them. */
const keysAreBounded = (value: object): boolean => {
  const keys = Object.keys(value);
  return (
    keys.length <= CONFIG_DOCUMENT_MAX_KEYS &&
    keys.every((key) => ConfigDocumentKeySchema.safeParse(key).success)
  );
};

/** A record of top-level preference keys and their JSON values. */
const PreferenceRecordSchema = z
  .object({})
  .catchall(CanopyJsonValueSchema)
  .refine(keysAreBounded, 'Preference keys are camelCase names.');

/**
 * Top-level keys and the values that replace them. `usageData` merges per
 * key with the stored copy, so a partial patch never turns an omitted flow
 * back on; every other key is replaced whole.
 */
export const ConfigDocumentPatchSchema = PreferenceRecordSchema.refine(
  (patch) => Object.keys(patch).length > 0,
  'A patch changes at least one setting.',
);

/** Path-free: a host projects its own file paths for the recovery notice. */
export const ConfigDocumentLoadErrorSchema = z
  .object({
    /** When the failed load happened; `loadError.acknowledge` names it. */
    timestamp: z.iso.datetime({ offset: true }),
    reason: z.enum(['read', 'parse', 'version']),
    /** The unreadable document was copied aside before anything replaced it. */
    backedUp: z.boolean(),
    /** The last-good copy was restored in its place. */
    restored: z.boolean(),
    /** The file system's error code, such as `EACCES`. */
    code: z.string().min(1).max(64).optional(),
    expectedVersion: z.number().int().min(0).optional(),
    actualVersion: CanopyJsonValueSchema.optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type ConfigDocumentLoadError = z.output<
  typeof ConfigDocumentLoadErrorSchema
>;

export const ConfigDocumentGetParamsSchema = z.strictObject({});

/** The document as every read and write answers it. */
const ConfigDocumentStateSchema = z
  .object({
    revision: ConfigDocumentRevisionSchema,
    /** The runtime projection of the stored record. Holds no secret. */
    value: PreferenceRecordSchema,
    /**
     * The stored record itself, the persisted view `revision` hashes
     * (CAN-8045). A client that saves what it read builds on this one: a
     * projection's fallback for a fact this core lacks, saved back, would
     * overwrite the stored choice. A core that omits it serves `value` only.
     */
    stored: PreferenceRecordSchema.optional(),
    /** Keys an organization enforces; a write to one keeps the enforced value. */
    enforcedPaths: z.array(z.string()).max(CONFIG_DOCUMENT_MAX_KEYS),
    /** The load failure whose notice nobody has acknowledged yet. */
    loadError: ConfigDocumentLoadErrorSchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);

/**
 * What one authority read proved about a stored usage-data choice (CAN-7991).
 * `allowed` and `denied` need the saved value to be a boolean, or absent (the
 * default), judged on the saved text before the revocation journal's overlay;
 * a well-formed value is then answered as overlaid, so a journaled revocation
 * reads `denied`. `denial-journal-unreadable`: the journal could not be read,
 * so every flow reads as denied without saying what the member chose.
 * `unconfirmed`: nothing was proven (a latched recovery, an unreadable
 * document, a malformed saved value).
 */
export const CONFIG_STORED_USAGE_DATA_CHOICES = [
  'allowed',
  'denied',
  'unconfirmed',
  'denial-journal-unreadable',
] as const;
export type ConfigStoredUsageDataChoice =
  (typeof CONFIG_STORED_USAGE_DATA_CHOICES)[number];

/** Each usage-data flow the core tracks, by its `usageData` key. */
export const ConfigStoredUsageDataSchema = z
  .object({})
  .catchall(z.enum(CONFIG_STORED_USAGE_DATA_CHOICES))
  .refine(keysAreBounded, 'Usage-data keys are camelCase names.');

/**
 * The client-local values the preferences document still holds a frozen copy
 * of (CAN-4472), by the document's own recovery verdict: `read` when its load
 * accepted the document, `missing` when there is none, and `pending` when
 * recovery is latched, the document is unreadable or of an unsupported
 * version, or a restore is held (`restoreHeld`). `pending` values serve this
 * session only and must not be persisted. Not a namespace.
 */
export const ConfigLegacyClientLocalGetResultSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ kind: z.literal('read'), values: PreferenceRecordSchema }),
    z.strictObject({ kind: z.literal('missing') }),
    z.strictObject({
      kind: z.literal('pending'),
      served: PreferenceRecordSchema,
    }),
  ],
);
export type ConfigLegacyClientLocalGetResult = z.output<
  typeof ConfigLegacyClientLocalGetResultSchema
>;

export const ConfigDocumentGetResultSchema = ConfigDocumentStateSchema.extend({
  /**
   * The stored usage-data choices, from an authority read of its own beside
   * the one `value` comes from. Only this read reports them; a core that does
   * not observe them omits the field, which a client reads as `unconfirmed`.
   */
  storedUsageData: ConfigStoredUsageDataSchema.optional(),
  /**
   * `value` and `stored` are a last-good copy served in memory: the restore
   * is due, but this core writes it only once saves open (CAN-8592). A save
   * meanwhile is held (`core.config.writesHeld`), never refused as
   * recovery-required; `core.config.invalidated` (`recovered`) follows once
   * it is written or a valid document replaces it. Absent otherwise. A
   * latched recovery, which no save clears, never sets it.
   */
  restoreHeld: z.literal(true).optional(),
  /**
   * `core.config.legacyClientLocal.get`'s answer, judged on the read that
   * `value` and `stored` come from (CAN-8592), so a client decides whether
   * they are proven from this answer alone: only `read` and `missing` prove
   * them. A core that omits it proves nothing, as `pending` would.
   */
  legacyClientLocal: ConfigLegacyClientLocalGetResultSchema.optional(),
});
export type ConfigDocumentGetResult = z.output<
  typeof ConfigDocumentGetResultSchema
>;

const KEYED_META = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});

const generationNumber = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * The workflow enablement chain a conditional save was decided on (CAN-8244
 * phase 01h3): the document's generation and the last generation an
 * enablement-aware build wrote, as the caller read them. Generation metadata
 * only, never preference content.
 */
export const ConfigDocumentExpectedEnablementSchema = z.strictObject({
  generation: generationNumber,
  lastEnablementAwareGeneration: generationNumber.nullable(),
  /** Whether a document existed when the caller read it. */
  existed: z.boolean(),
});
export type ConfigDocumentExpectedEnablement = z.output<
  typeof ConfigDocumentExpectedEnablementSchema
>;

const DOCUMENT_UPDATE_FIELDS = {
  patch: ConfigDocumentPatchSchema,
  /**
   * The revision the caller read. Omitted for a blind patch, which applies
   * to whatever is stored; a client's updater that read the document sends
   * it and retries a bounded number of times on conflict.
   */
  expectedRevision: ConfigDocumentRevisionSchema.optional(),
  /**
   * A precondition checked inside the serialized commit, against the
   * generation and enablement chain stored there (CAN-8422): the save
   * applies only while no `disabledPipelineIds` change and no save by a
   * build that does not track the chain landed since `expectedEnablement`.
   * Otherwise nothing is written: `conflict` with
   * `core.config.enablementChainBroken`, which no retry clears. The revision
   * cannot stand in for it, as it hashes content without the generation.
   */
  expectedEnablement: ConfigDocumentExpectedEnablementSchema.optional(),
  _meta: KEYED_META,
};

/**
 * The open write. The patch is sent as the caller built it; the core applies
 * the shared save rules inside the serialized commit, then checks
 * `expectedRevision` against what is stored.
 */
export const ConfigDocumentUpdateParamsSchema = z.strictObject(
  DOCUMENT_UPDATE_FIELDS,
);
export type ConfigDocumentUpdateParams = z.output<
  typeof ConfigDocumentUpdateParamsSchema
>;

export const ConfigDocumentUpdateResultSchema =
  ConfigDocumentStateSchema.extend({
    /** Patch keys the save rules dropped without writing; empty when none. */
    dropped: z.array(ConfigDocumentKeySchema).max(CONFIG_DOCUMENT_MAX_KEYS),
  });
export type ConfigDocumentUpdateResult = z.output<
  typeof ConfigDocumentUpdateResultSchema
>;

/**
 * The owner path: the same patch, written as sent, protected keys included.
 * Approval writes use this path only.
 */
export const ConfigDocumentOwnerUpdateParamsSchema = z.strictObject(
  DOCUMENT_UPDATE_FIELDS,
);
export type ConfigDocumentOwnerUpdateParams = z.output<
  typeof ConfigDocumentOwnerUpdateParamsSchema
>;

export const ConfigDocumentOwnerUpdateResultSchema = ConfigDocumentStateSchema;

export const ConfigLegacyClientLocalGetParamsSchema = z.strictObject({});

/** Clears the recovery notice the person saw, never a newer one. */
export const ConfigLoadErrorAcknowledgeParamsSchema = z.strictObject({
  timestamp: z.iso.datetime({ offset: true }),
});

export const ConfigLoadErrorAcknowledgeResultSchema = z
  .object({
    /** False when no load error is pending or it is not the one named. */
    acknowledged: z.boolean(),
    /** The load error still pending afterwards, if any. */
    loadError: ConfigDocumentLoadErrorSchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);

const document = {
  plane: 'core',
  domain: 'config',
  version: 1,
  placement: 'core-only',
} as const;

const DOCUMENT_ERROR_CODES = [
  'core.config.invalidState',
  'core.config.revisionConflict',
  'core.config.enablementChainBroken',
] as const;

export const ConfigNotificationOfferMigrateParamsSchema = z.strictObject({
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type ConfigNotificationOfferMigrateParams = z.output<
  typeof ConfigNotificationOfferMigrateParamsSchema
>;

export const ConfigNotificationOfferMigrateResultSchema = z.strictObject({
  migrated: z.boolean(),
  document: ConfigDocumentGetResultSchema,
});
export type ConfigNotificationOfferMigrateResult = z.output<
  typeof ConfigNotificationOfferMigrateResultSchema
>;

/**
 * The `details.reason` of the daemon write latch's refusal (CAN-8139): it
 * came before the handler ran, so nothing was written. The dispatcher sends
 * every keyed `unavailable` as `same_idempotency_key`, which a storage
 * outcome nobody knows also uses, so the reason is what tells them apart
 * (CAN-8592). Not a code: those are a closed list per operation.
 */
export const CONFIG_DOCUMENT_WRITES_HELD_REASON = 'core.config.writesHeld';

/** Whether `payload` is the write latch's refusal, under either retry. */
export function isConfigDocumentWritesHeld(
  payload: CanopyErrorPayload,
): boolean {
  const { details } = payload;
  return (
    payload.kind === 'unavailable' &&
    payload.code === undefined &&
    (payload.retry.kind === 'same_request' ||
      payload.retry.kind === 'same_idempotency_key') &&
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    Reflect.get(details, 'reason') === CONFIG_DOCUMENT_WRITES_HELD_REASON
  );
}

/** Document reads (CAN-7926); not served yet, outside the composed registries. */
export const CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.config.document.get': defineCanopyQuery({
      ...document,
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.read],
      params: ConfigDocumentGetParamsSchema,
      result: ConfigDocumentGetResultSchema,
      error: inherentOperationErrorSchema(['core.config.invalidState']),
    }),
    'core.config.legacyClientLocal.get': defineCanopyQuery({
      ...document,
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.read],
      params: ConfigLegacyClientLocalGetParamsSchema,
      result: ConfigLegacyClientLocalGetResultSchema,
      error: inherentOperationErrorSchema(['core.config.invalidState']),
    }),
  },
);

/** Document writes (CAN-7926); not served yet, outside the composed registries. */
export const CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.config.document.update': defineCanopyInstruction({
      ...document,
      idempotency: 'keyed',
      requiredGrants: [CONFIG_GRANTS.documentWrite],
      params: ConfigDocumentUpdateParamsSchema,
      result: ConfigDocumentUpdateResultSchema,
      error: keyedOperationErrorSchema([
        ...DOCUMENT_ERROR_CODES,
        'core.config.protectedKey',
      ]),
    }),
    'core.config.document.ownerUpdate': defineCanopyInstruction({
      ...document,
      idempotency: 'keyed',
      requiredGrants: [CONFIG_GRANTS.documentOwn],
      params: ConfigDocumentOwnerUpdateParamsSchema,
      result: ConfigDocumentOwnerUpdateResultSchema,
      // The owner path refuses a change to a daemon-owned key (CAN-9909).
      error: keyedOperationErrorSchema([
        ...DOCUMENT_ERROR_CODES,
        'core.config.protectedKey',
      ]),
    }),
    // The owner path (T29): the notice belongs to the app shell.
    'core.config.loadError.acknowledge': defineCanopyInstruction({
      ...document,
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.documentOwn],
      params: ConfigLoadErrorAcknowledgeParamsSchema,
      result: ConfigLoadErrorAcknowledgeResultSchema,
      error: inherentOperationErrorSchema(['core.config.invalidState']),
    }),
    // Cold-load OS notification offer suppression migration (CAN-9912):
    // decides and commits `osNotificationOfferAnsweredAt` inside the daemon's
    // single write queue using the daemon's own clock when notifications are
    // already enabled and no durable answer has been recorded yet.
    'core.config.document.migrateNotificationOffer': defineCanopyInstruction({
      ...document,
      idempotency: 'inherent',
      requiredGrants: [CONFIG_GRANTS.documentWrite],
      params: ConfigNotificationOfferMigrateParamsSchema,
      result: ConfigNotificationOfferMigrateResultSchema,
      error: inherentOperationErrorSchema(DOCUMENT_ERROR_CODES),
    }),
  });

/*
 * Preference commit events, served on `core.events.subscribe` in the
 * `core.config` family once a core writes the document; none emits them yet.
 * They follow the workspace commit events (`core/workspace/events.ts`).
 * Scope is always `{}`: the document is machine-wide. Payloads may gain
 * optional fields; subscribers ignore fields and names they do not know.
 */

export const CORE_CONFIG_EVENT_FAMILY = 'core.config';
/**
 * Exactly once per applied write that changed the content revision, in
 * commit order. Never for a refused write, a replay, an unchanged document or
 * a generation stamp alone.
 */
export const CORE_CONFIG_COMMITTED_EVENT = 'core.config.committed';
/** Never a success: an uncertain outcome or a recovery that may have replaced the document. */
export const CORE_CONFIG_INVALIDATED_EVENT = 'core.config.invalidated';

export const CORE_CONFIG_EVENT_NAMES = [
  CORE_CONFIG_COMMITTED_EVENT,
  CORE_CONFIG_INVALIDATED_EVENT,
] as const;

/** An opaque commit reference. */
const commit = z.string().min(1).max(128);

export const CoreConfigCommittedPayloadSchema = z
  .object({
    commit,
    /** The document's revision before and after the write. */
    previousRevision: ConfigDocumentRevisionSchema,
    revision: ConfigDocumentRevisionSchema,
    /** Top-level keys whose stored value changed; values are re-read, never sent. */
    keys: z.array(ConfigDocumentKeySchema).max(CONFIG_DOCUMENT_MAX_KEYS),
    /** The client instance whose attributed call made the commit. */
    publishedBy: z.string().min(1).max(512).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CoreConfigCommittedPayload = z.output<
  typeof CoreConfigCommittedPayloadSchema
>;

export const CORE_CONFIG_INVALIDATION_REASONS = [
  'uncertain',
  'recovered',
] as const;

export const CoreConfigInvalidatedPayloadSchema = z
  .object({
    reason: z.enum(CORE_CONFIG_INVALIDATION_REASONS),
    /** Commits known to be involved, when the core knows them. */
    commits: z.array(commit).max(1024).optional(),
    /**
     * With `recovered`: this core's write latch just opened (CAN-8592), so a
     * save it refused as held (`core.config.writesHeld`) can be sent again
     * now. Once per core run; the core's load writes may have changed the
     * document too.
     */
    writesOpened: z.literal(true).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CoreConfigInvalidatedPayload = z.output<
  typeof CoreConfigInvalidatedPayloadSchema
>;
