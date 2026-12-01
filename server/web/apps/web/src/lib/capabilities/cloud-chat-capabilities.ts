import {
  isTryItCapabilityArray,
  normalizeTryItCapabilities,
} from '@canopy/protocol/try-it';
import type {
  McpHttpAuthHandler,
  McpHttpAuthPreference,
} from '@canopy/protocol/mcp-servers';
import {
  CAPABILITY_BUNDLE_API_VERSION,
  capabilityUnavailableDisposition,
  type CapabilityBundleProvenance,
  type CapabilityBundleRef,
  type CapabilityBundleSessionState,
  type CapabilityBundleV1,
  type CapabilityUnavailable,
} from '@canopy/protocol/capability-bundle';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  readSelectionRefOwner,
  selectionRefOwnerKey,
  withSelectionRefOwner,
  type SelectionRefOwner,
} from '@canopy/protocol/plugins';
import { MAX_SHARED_SKILL_BYTES } from '@canopy/protocol/skills';
import type { SessionCapabilityBundle } from '@/lib/agentic-core/types';

/**
 * Cloud-chat capability selections plumbing (REG-2782): the defensive
 * request-shape validation for `pluginSelections` bodies and the digest →
 * session-state projection the chat summaries expose.
 *
 * Deliberately pure (protocol imports only): `cloud-service` consumes the
 * projections, so this module must not drag brand/auth/producer machinery
 * into every cloud-service consumer. The request-scoped side — resolving the
 * producer context from a browser session and persisting resolved bundles —
 * lives in `cloud-chat-capability-request.ts`.
 */

/**
 * Upper bound on each selections array; a request beyond it is rejected. For
 * `collectionIds` the bound is enforced on the MERGED list (after the
 * deprecated `bundleIds` alias is folded in), so the parser's own output
 * always parses again — see the merge in `parsePluginSelectionsInput`.
 */
export const MAX_SELECTION_REFS = 200;

/**
 * Upper bound, in bytes, on the canonical serialization of a produced
 * capability bundle. The per-array ref caps and ref de-duplication bound
 * COUNTS, but a custom skill may carry up to {@link MAX_SHARED_SKILL_BYTES}
 * (1 MiB) of content each, so without a byte ceiling enough distinct near-cap
 * skills still amplify a small request into a bundle that is canonically
 * serialized for the digest, parsed back, written to the `capability_bundles`
 * JSON column, and stringified again into the agentic-core start body. Eight
 * shared-skill caps (8 MiB) is generous for a real toolset while keeping
 * every one of those copies bounded.
 */
export const MAX_CAPABILITY_BUNDLE_BYTES = 8 * MAX_SHARED_SKILL_BYTES;

/**
 * Upper bound on the file content referenced by a bundle's plugin-tree
 * manifests. The content itself is not embedded in the canonical bundle: it
 * rides the capability-blob channel, while only the compact manifests count
 * toward {@link MAX_CAPABILITY_BUNDLE_BYTES}.
 */
export const MAX_CAPABILITY_BUNDLE_MATERIALIZED_TREE_BYTES = 16 * 1024 * 1024;

/**
 * Thrown by the producer when a resolved bundle's canonical serialization
 * exceeds {@link MAX_CAPABILITY_BUNDLE_BYTES}. This is the one producer error
 * that means "request too big", not "producer bug": routes answer it with 413
 * instead of letting it surface as a 500.
 */
export class CapabilityBundleTooLargeError extends Error {
  constructor(totalBytes: number) {
    super(
      `capability bundle is ${totalBytes} bytes; the limit is ${MAX_CAPABILITY_BUNDLE_BYTES} bytes`,
    );
    this.name = 'CapabilityBundleTooLargeError';
  }
}

/**
 * Upper bound on a workspace's default agent instructions (REG-2847). The
 * block rides into every bundle built for the workspace as a
 * `CapabilityBundleV1.instructions` entry, so it is charged against
 * {@link MAX_CAPABILITY_BUNDLE_BYTES} (8 MiB) alongside the resolved skill
 * content — 16 KiB of prose is a generous system-prompt preamble and leaves
 * the ceiling effectively untouched for the capabilities the user actually
 * selected.
 */
export { MAX_DEFAULT_AGENT_INSTRUCTIONS_LENGTH } from '@canopy/protocol';

/**
 * Project a workspace's stored default instructions into the producer's
 * `instructions` blocks. Unset and whitespace-only both mean "no instructions"
 * — an empty array, which is byte-identical to the bundles produced before
 * workspace settings existed, so digests of instruction-less bundles do not
 * move.
 */
export function workspaceInstructionBlocks(
  defaultAgentInstructions: string | null | undefined,
): string[] {
  const trimmed = defaultAgentInstructions?.trim() ?? '';
  return trimmed.length === 0 ? [] : [trimmed];
}

/**
 * Project the durable bundle instruction blocks onto the session-start field
 * agentic-core currently consumes. The text deliberately travels through two
 * channels: `CapabilityBundleV1.instructions` remains the content-addressed
 * source of truth, while only `customInstructions` reaches the live prompt.
 * When agentic-core consumes `CapabilityBundleV1.instructions`, delete this
 * function and its single call site; do not stop populating the bundle field.
 */
export function sessionCustomInstructions(
  bundle: SessionCapabilityBundle | undefined,
): string | undefined {
  const instructions = bundle?.payload.instructions;
  return instructions === undefined || instructions.length === 0
    ? undefined
    : instructions.join('\n\n');
}

/**
 * Upper bound on each individual reference string (collection ids and every
 * ref field: sourceId/skillName/marketplaceId/pluginName/serverId/configId).
 * Real ids are short slugs; resolved bundles embed unmatched refs verbatim in
 * provenance and warning text before hashing, and every unique digest persists
 * an immutable `capability_bundles` row forever — so an unbounded ref string
 * is an unbounded-row-growth primitive, not a permissive convenience. A ref
 * beyond this is rejected with a 400 before any resolution work happens.
 */
export const MAX_SELECTION_REF_LENGTH = 256;

export type ParsedPluginSelections =
  | { ok: true; selections: RemoteControlChatTabPluginSelections }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStringArray(
  value: unknown,
  field: string,
): { ok: true; values: string[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, values: [] };
  if (!Array.isArray(value)) {
    return { ok: false, error: `${field} must be an array of strings` };
  }
  if (value.length > MAX_SELECTION_REFS) {
    return { ok: false, error: `${field} has too many entries` };
  }
  const values: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) {
      return { ok: false, error: `${field} must be an array of strings` };
    }
    if (entry.length > MAX_SELECTION_REF_LENGTH) {
      return {
        ok: false,
        error: `${field} entries must be at most ${String(MAX_SELECTION_REF_LENGTH)} characters`,
      };
    }
    values.push(entry);
  }
  return { ok: true, values };
}

type SkillRef = RemoteControlChatTabPluginSelections['skillRefs'][number];
type PluginRef = RemoteControlChatTabPluginSelections['pluginRefs'][number];
type McpRef = NonNullable<
  RemoteControlChatTabPluginSelections['mcpServerRefs']
>[number];

/**
 * Validate one ref object against its exact expected key set, returning the
 * validated string values in `keys` order. Unknown extra properties are
 * rejected too: a ref format this module does not recognize must fail the
 * request (400), never silently resolve to nothing.
 */
function readRefFields(
  entry: unknown,
  field: string,
  keys: readonly string[],
  options: { allowOwner?: boolean } = {},
): { ok: true; values: string[] } | { ok: false; error: string } {
  if (!isRecord(entry)) {
    return { ok: false, error: `${field} entries must be objects` };
  }
  for (const property of Object.keys(entry)) {
    if (options.allowOwner === true && property === 'owner') continue;
    if (!keys.includes(property)) {
      return {
        ok: false,
        error: `${field} entries have unknown field "${property}"`,
      };
    }
  }
  const values: string[] = [];
  for (const key of keys) {
    const raw = entry[key];
    if (typeof raw !== 'string' || raw.length === 0) {
      return {
        ok: false,
        error: `${field} entries must carry a non-empty "${key}"`,
      };
    }
    if (raw.length > MAX_SELECTION_REF_LENGTH) {
      return {
        ok: false,
        error: `${field} entries must keep "${key}" at most ${String(MAX_SELECTION_REF_LENGTH)} characters`,
      };
    }
    values.push(raw);
  }
  return { ok: true, values };
}

/**
 * Stable-order de-duplication key over one ref's full field tuple. The NUL
 * separator cannot appear in a validated field, so two DIFFERENT tuples can
 * never collide into one key. Duplicates matter beyond tidiness: the producer
 * resolves ref-by-ref and copies the full skill content per occurrence, so
 * repeated refs used to amplify a small request body into a bundle carrying
 * many copies of the same 1 MiB skill.
 */
function refKey(values: readonly string[]): string {
  return values.join('\u0000');
}

/**
 * A selection ref's owner (CAN-6235). Absent is the person's own; a present
 * but malformed owner fails the request rather than reading as personal.
 */
function readRefOwner(
  entry: unknown,
  field: string,
):
  | { ok: true; owner: SelectionRefOwner | undefined; key: string }
  | { ok: false; error: string } {
  if (!isRecord(entry)) {
    return { ok: false, error: `${field} entries must be objects` };
  }
  const owner = readSelectionRefOwner(entry);
  if (!owner.ok) {
    return { ok: false, error: `${field} entries have a malformed "owner"` };
  }
  return {
    ok: true,
    owner: owner.owner,
    key: selectionRefOwnerKey(owner.owner),
  };
}

function checkRefArrayShape(
  value: unknown,
  field: string,
): { ok: true; entries: unknown[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, entries: [] };
  if (!Array.isArray(value)) {
    return { ok: false, error: `${field} must be an array` };
  }
  if (value.length > MAX_SELECTION_REFS) {
    return { ok: false, error: `${field} has too many entries` };
  }
  return { ok: true, entries: value };
}

function parseSkillRefs(
  value: unknown,
): { ok: true; values: SkillRef[] } | { ok: false; error: string } {
  const field = 'pluginSelections.skillRefs';
  const shape = checkRefArrayShape(value, field);
  if (!shape.ok) return shape;
  const seen = new Set<string>();
  const values: SkillRef[] = [];
  for (const entry of shape.entries) {
    const fields = readRefFields(entry, field, ['sourceId', 'skillName'], {
      allowOwner: true,
    });
    if (!fields.ok) return fields;
    const owner = readRefOwner(entry, field);
    if (!owner.ok) return owner;
    const key = refKey([...fields.values, owner.key]);
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(
      withSelectionRefOwner(
        { sourceId: fields.values[0], skillName: fields.values[1] },
        owner.owner,
      ),
    );
  }
  return { ok: true, values };
}

function parsePluginRefs(
  value: unknown,
): { ok: true; values: PluginRef[] } | { ok: false; error: string } {
  const field = 'pluginSelections.pluginRefs';
  const shape = checkRefArrayShape(value, field);
  if (!shape.ok) return shape;
  const seen = new Set<string>();
  const values: PluginRef[] = [];
  for (const entry of shape.entries) {
    const fields = readRefFields(
      entry,
      field,
      ['marketplaceId', 'pluginName'],
      {
        allowOwner: true,
      },
    );
    if (!fields.ok) return fields;
    const owner = readRefOwner(entry, field);
    if (!owner.ok) return owner;
    const key = refKey([...fields.values, owner.key]);
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(
      withSelectionRefOwner(
        { marketplaceId: fields.values[0], pluginName: fields.values[1] },
        owner.owner,
      ),
    );
  }
  return { ok: true, values };
}

function parseMcpServerRefs(
  value: unknown,
): { ok: true; values: McpRef[] } | { ok: false; error: string } {
  const field = 'pluginSelections.mcpServerRefs';
  const shape = checkRefArrayShape(value, field);
  if (!shape.ok) return shape;
  const seen = new Set<string>();
  const values: McpRef[] = [];
  for (const entry of shape.entries) {
    const fields = readRefFields(entry, field, ['serverId', 'configId'], {
      allowOwner: true,
    });
    if (!fields.ok) return fields;
    const owner = readRefOwner(entry, field);
    if (!owner.ok) return owner;
    const key = refKey([...fields.values, owner.key]);
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(
      withSelectionRefOwner(
        { serverId: fields.values[0], configId: fields.values[1] },
        owner.owner,
      ),
    );
  }
  return { ok: true, values };
}

function isMcpHttpAuthHandler(value: unknown): value is McpHttpAuthHandler {
  return value === 'canopy' || value === 'provider' || value === 'account';
}

export function parseMcpHttpAuthPreferences(
  value: unknown,
):
  | { ok: true; values: McpHttpAuthPreference[] | undefined }
  | { ok: false; error: string } {
  const field = 'pluginSelections.mcpHttpAuthPreferences';
  if (value === undefined) return { ok: true, values: undefined };
  const shape = checkRefArrayShape(value, field);
  if (!shape.ok) return shape;
  const preferences: McpHttpAuthPreference[] = [];
  for (const entry of shape.entries) {
    if (
      !isRecord(entry) ||
      Object.keys(entry).some((key) => key !== 'target' && key !== 'handler')
    ) {
      return {
        ok: false,
        error: `${field} entries must contain only target and handler`,
      };
    }
    if (!isMcpHttpAuthHandler(entry.handler)) {
      return { ok: false, error: `${field} has an unknown auth handler` };
    }
    if (
      !isRecord(entry.target) ||
      (entry.target.kind !== 'standalone' && entry.target.kind !== 'plugin')
    ) {
      return { ok: false, error: `${field} has an unknown target kind` };
    }
    const fields = readRefFields(
      entry.target,
      `${field}.target`,
      entry.target.kind === 'standalone'
        ? ['kind', 'serverId', 'configId']
        : ['kind', 'marketplaceId', 'pluginName', 'serverName'],
    );
    if (!fields.ok) return fields;
    const target: McpHttpAuthPreference['target'] =
      entry.target.kind === 'standalone'
        ? {
            kind: 'standalone',
            serverId: fields.values[1],
            configId: fields.values[2],
          }
        : {
            kind: 'plugin',
            marketplaceId: fields.values[1],
            pluginName: fields.values[2],
            serverName: fields.values[3],
          };
    preferences.push({ target, handler: entry.handler });
  }
  return { ok: true, values: preferences };
}

/**
 * Defensively parse a request-supplied `pluginSelections` value into a
 * normalized {@link RemoteControlChatTabPluginSelections}. Every ref array is
 * de-duplicated on its full field tuple in first-seen order, so repeated refs
 * cannot multiply resolved content in the produced bundle. Deprecated
 * `bundleIds` are merged into `collectionIds` (the read-side migration the
 * protocol type documents). MCP HTTP auth preferences retain only validated
 * protocol handlers and bounded standalone/plugin targets.
 */
export function parsePluginSelectionsInput(
  value: unknown,
): ParsedPluginSelections {
  if (!isRecord(value)) {
    return { ok: false, error: 'pluginSelections must be an object' };
  }
  const knownFields = [
    'collectionIds',
    'bundleIds',
    'skillRefs',
    'pluginRefs',
    'mcpServerRefs',
    'mcpHttpAuthPreferences',
    'unresolvedCapabilities',
  ];
  for (const property of Object.keys(value)) {
    if (!knownFields.includes(property)) {
      return {
        ok: false,
        error: `pluginSelections has unknown field "${property}"`,
      };
    }
  }
  if (
    value.unresolvedCapabilities !== undefined &&
    !isTryItCapabilityArray(value.unresolvedCapabilities)
  ) {
    return {
      ok: false,
      error:
        'pluginSelections.unresolvedCapabilities must contain valid catalog identities',
    };
  }
  const unresolvedCapabilities =
    value.unresolvedCapabilities === undefined
      ? []
      : normalizeTryItCapabilities(value.unresolvedCapabilities);
  const collectionIds = parseStringArray(
    value.collectionIds,
    'pluginSelections.collectionIds',
  );
  if (!collectionIds.ok) return collectionIds;
  const bundleIds = parseStringArray(
    value.bundleIds,
    'pluginSelections.bundleIds',
  );
  if (!bundleIds.ok) return bundleIds;
  const skillRefs = parseSkillRefs(value.skillRefs);
  if (!skillRefs.ok) return skillRefs;
  const pluginRefs = parsePluginRefs(value.pluginRefs);
  if (!pluginRefs.ok) return pluginRefs;
  const mcpServerRefs = parseMcpServerRefs(value.mcpServerRefs);
  if (!mcpServerRefs.ok) return mcpServerRefs;
  const mcpHttpAuthPreferences = parseMcpHttpAuthPreferences(
    value.mcpHttpAuthPreferences,
  );
  if (!mcpHttpAuthPreferences.ok) return mcpHttpAuthPreferences;

  const mergedCollectionIds = [
    ...new Set([...collectionIds.values, ...bundleIds.values]),
  ];
  // The cap has to hold on the MERGED list, not on the two input arrays
  // separately. `collectionIds` is what this function RETURNS, and the
  // workspace-default path (REG-2847) persists that result and parses it back
  // on read — so a limit that only bounded the inputs let 200 + 200 distinct
  // entries through as 400, which then failed its own re-parse. That made a
  // default which saved successfully read back as "no defaults" at the next
  // chat create. Whatever this parser accepts must survive a round trip.
  if (mergedCollectionIds.length > MAX_SELECTION_REFS) {
    return {
      ok: false,
      error: 'pluginSelections.collectionIds has too many entries',
    };
  }
  return {
    ok: true,
    selections: {
      collectionIds: mergedCollectionIds,
      ...(unresolvedCapabilities.length === 0
        ? {}
        : { unresolvedCapabilities }),
      skillRefs: skillRefs.values,
      pluginRefs: pluginRefs.values,
      mcpServerRefs: mcpServerRefs.values,
      ...(mcpHttpAuthPreferences.values === undefined
        ? {}
        : { mcpHttpAuthPreferences: mcpHttpAuthPreferences.values }),
    },
  };
}

/** True when the parsed selections reference at least one capability. */
export function hasCapabilitySelections(
  selections: RemoteControlChatTabPluginSelections,
): boolean {
  return (
    selections.collectionIds.length > 0 ||
    selections.skillRefs.length > 0 ||
    selections.pluginRefs.length > 0 ||
    (selections.mcpServerRefs?.length ?? 0) > 0 ||
    (selections.unresolvedCapabilities?.length ?? 0) > 0
  );
}

const DIGEST_VERSION_PATTERN = /^cb:v(\d+):/;

/**
 * Project a stored digest into the `CapabilityBundleRef` wire shape. The
 * version rides inside the digest prefix (`cb:v1:`), so no bundle-table read
 * is needed to build the ref summaries expose.
 */
export function capabilityBundleRefForDigest(
  digest: string,
): CapabilityBundleRef {
  const match = DIGEST_VERSION_PATTERN.exec(digest);
  const version =
    match === null
      ? CAPABILITY_BUNDLE_API_VERSION
      : Number.parseInt(match[1], 10);
  return { version, digest };
}

/**
 * Project the chat row's digest columns into the wire-facing
 * `CapabilityBundleSessionState`. Undefined when the chat has no bundle at
 * all, so summaries for selection-less chats stay byte-identical to before
 * capability bundles existed.
 */
export function capabilityBundleSessionStateForDigests(digests: {
  activeDigest: string | null;
  pendingDigest?: string | null;
}): CapabilityBundleSessionState | undefined {
  const state: CapabilityBundleSessionState = {};
  if (digests.activeDigest !== null) {
    state.activeBundle = capabilityBundleRefForDigest(digests.activeDigest);
  }
  if (digests.pendingDigest !== null && digests.pendingDigest !== undefined) {
    state.pendingBundle = capabilityBundleRefForDigest(digests.pendingDigest);
  }
  if (state.activeBundle === undefined && state.pendingBundle === undefined) {
    return undefined;
  }
  return state;
}

/** Selections + warnings recovered from a stored bundle. */
export interface CloudChatCapabilityDetails {
  selections: RemoteControlChatTabPluginSelections;
  warnings: string[];
  /**
   * The bundle's records of selected capabilities it could not fully carry
   * (REG-3042), which clients render instead of the warnings. Absent when it
   * recorded none.
   */
  unavailable?: CapabilityUnavailable[];
  /** The brand the bundle was built against, when it recorded one. */
  catalogBrand?: string;
}

/**
 * Recover the selections snapshot (and producer warnings) from a bundle's
 * provenance, in the `RemoteControlChatTabPluginSelections` shape the composer picker
 * seeds from. The provenance fields structurally mirror the selections the
 * bundle was produced from, so no separate selections column is needed on the
 * chat row.
 *
 * Takes the two fields rather than the whole bundle so a caller that only
 * PROJECTED them out of storage — the listing enrichment reads
 * `payload->'provenance'`/`payload->'warnings'` instead of materializing the
 * skill contents — derives details through the same code as a caller holding
 * the produced bundle in memory.
 */
export function capabilityDetailsFromProvenance(
  provenance: CapabilityBundleProvenance,
  warnings: readonly string[],
): CloudChatCapabilityDetails {
  return {
    selections: {
      collectionIds: [...provenance.collectionIds],
      ...(provenance.unresolvedCapabilities?.length
        ? {
            unresolvedCapabilities: normalizeTryItCapabilities(
              provenance.unresolvedCapabilities,
            ),
          }
        : {}),
      skillRefs: provenance.skillRefs.map((ref) => ({ ...ref })),
      pluginRefs: provenance.pluginRefs.map((ref) => ({ ...ref })),
      mcpServerRefs: provenance.mcpServerRefs.map((ref) => ({ ...ref })),
    },
    warnings: [...warnings],
    ...(provenance.unavailable === undefined ||
    provenance.unavailable.length === 0
      ? {}
      : { unavailable: provenance.unavailable }),
    ...(provenance.catalogBrand === undefined
      ? {}
      : { catalogBrand: provenance.catalogBrand }),
  };
}

/**
 * Whether a bundle's `gone` records hold for a chat (REG-3042). A capability
 * is only known gone for the brand whose catalog the bundle was built
 * against, so only a bundle built against the chat's own catalog brand may
 * prune its selection or project defaults, or show a picker anything as gone.
 */
export function goneRecordsHoldForChat(
  bundleCatalogBrand: string | undefined,
  chatCatalogBrand: string | null | undefined,
): boolean {
  return (
    bundleCatalogBrand !== undefined &&
    bundleCatalogBrand === (chatCatalogBrand ?? null)
  );
}

/**
 * `details` as a chat's clients receive them (REG-3042): a `gone` record
 * that does not hold for the chat ({@link goneRecordsHoldForChat}) reads as
 * `unavailable`, which a picker keeps selected and never drops from a save.
 */
export function capabilityDetailsForChat(
  details: CloudChatCapabilityDetails,
  chatCatalogBrand: string | null | undefined,
): CloudChatCapabilityDetails {
  if (
    details.unavailable === undefined ||
    goneRecordsHoldForChat(details.catalogBrand, chatCatalogBrand)
  )
    return details;
  return {
    ...details,
    unavailable: details.unavailable.map((record) =>
      capabilityUnavailableDisposition(record) === 'gone'
        ? { ...record, disposition: 'unavailable' }
        : record,
    ),
  };
}

/** {@link capabilityDetailsFromProvenance} over a whole in-memory bundle. */
export function capabilityDetailsFromBundle(
  bundle: CapabilityBundleV1,
): CloudChatCapabilityDetails {
  return capabilityDetailsFromProvenance(bundle.provenance, bundle.warnings);
}
