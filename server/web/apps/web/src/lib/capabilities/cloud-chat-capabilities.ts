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

export const MAX_SELECTION_REFS = 200;

export const MAX_CAPABILITY_BUNDLE_BYTES = 8 * MAX_SHARED_SKILL_BYTES;

export const MAX_CAPABILITY_BUNDLE_MATERIALIZED_TREE_BYTES = 16 * 1024 * 1024;

export class CapabilityBundleTooLargeError extends Error {
  constructor(totalBytes: number) {
    super(
      `capability bundle is ${totalBytes} bytes; the limit is ${MAX_CAPABILITY_BUNDLE_BYTES} bytes`,
    );
    this.name = 'CapabilityBundleTooLargeError';
  }
}

export { MAX_DEFAULT_AGENT_INSTRUCTIONS_LENGTH } from '@canopy/protocol';

export function workspaceInstructionBlocks(
  defaultAgentInstructions: string | null | undefined,
): string[] {
  const trimmed = defaultAgentInstructions?.trim() ?? '';
  return trimmed.length === 0 ? [] : [trimmed];
}

export function sessionCustomInstructions(
  bundle: SessionCapabilityBundle | undefined,
): string | undefined {
  const instructions = bundle?.payload.instructions;
  return instructions === undefined || instructions.length === 0
    ? undefined
    : instructions.join('\n\n');
}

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

function refKey(values: readonly string[]): string {
  return values.join('\u0000');
}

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

export interface CloudChatCapabilityDetails {
  selections: RemoteControlChatTabPluginSelections;
  warnings: string[];
  unavailable?: CapabilityUnavailable[];
  catalogBrand?: string;
}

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

export function goneRecordsHoldForChat(
  bundleCatalogBrand: string | undefined,
  chatCatalogBrand: string | null | undefined,
): boolean {
  return (
    bundleCatalogBrand !== undefined &&
    bundleCatalogBrand === (chatCatalogBrand ?? null)
  );
}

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

export function capabilityDetailsFromBundle(
  bundle: CapabilityBundleV1,
): CloudChatCapabilityDetails {
  return capabilityDetailsFromProvenance(bundle.provenance, bundle.warnings);
}
