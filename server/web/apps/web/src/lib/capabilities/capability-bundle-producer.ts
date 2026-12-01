import { isMcpAccountConnectionsEnabled } from '@/lib/feature-flags/mcp-account-connections';
import { isDesktopServerKey } from '@/lib/mcp-connections/desktop-server-key';
import {
  RESERVED_BUILT_IN_MCP_SERVER_NAMES,
  resolveAgentActionsBundleServer,
} from '@/lib/agent-actions/bundle-server';
import {
  listConnectionStatuses,
  listConnections,
  type McpConnectionStatusRow,
} from '@/lib/mcp-connections/service';
import { curatedMcpServerTurnedOff } from './mcp-turned-off';
import { mcpProxyUrlForRoute } from '@/lib/mcp-connections/proxy-url';
import {
  currentRecheckMarkers,
  isRecheckableRecord,
  recheckKey,
} from '@/lib/capabilities/capability-recheck-markers';
import {
  MCP_PROXY_BRAND_CLAIM_HEADER,
  mcpProxyBrandClaim,
} from '@/lib/mcp-connections/proxy-brand-claim';
import { getRequestOrigin } from '@/lib/request-origin';
import { createHash } from 'node:crypto';
import {
  CAPABILITY_BUNDLE_MAX_FILE_TREE_ENTRIES,
  createDestinationCollisionTracker,
  formatCapabilityBundleDigest,
  resolveCapabilitySkillNames,
  sanitizeCapabilitySkillName,
  serializeCanonicalCapabilityBundle,
  CAPABILITY_BUNDLE_MAX_MCP_SERVERS,
  validateCapabilityBundle,
  isCapabilityBundleFileTree,
  isPortableCapabilityBundlePathSegment,
  type CapabilityBundleFileTree,
  type CapabilityBundleMcpServer,
  type CapabilityBundleResolvedEntry,
  type CapabilityBundleSkill,
  type CapabilityBundleSkippedMcpServer,
  type CapabilityBundleSkillFile,
  type CapabilityBundleV1,
  type CapabilityUnavailable,
  type CapabilityUnavailableDisposition,
  type CapabilityUnavailableReason,
  type CapabilityUnavailableRef,
  type CapabilityUnavailableVia,
} from '@canopy/protocol/capability-bundle';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  withSelectionRefOwner,
  type SelectionRefOwner,
} from '@canopy/protocol/plugins';
import { accountMcpServerNaming } from './account-mcp-server-naming';
import {
  resolveAccountMcpRef,
  resolvePluginAccountMcpServer,
} from '@canopy/protocol/mcp-servers';
import {
  isCapabilityPackageManifest,
  type PipelinePackageFileEntry,
} from '@canopy/protocol/pipelines';
import {
  curatedMcpDesktopOnly,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import {
  CANOPY_COMPATIBILITY_VERSION,
  isPluginMemberInventory,
} from '@canopy/plugin-interop';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import {
  isCuratedPluginProjectionCatalogGenerationCurrent,
  loadCuratedPluginProjectionCatalogSnapshot,
  type CuratedPluginProjectionCatalogSnapshot,
} from '@/lib/curated-plugins/admin/plugin-tree-materialization';
import {
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { buildCloudWorkspaceCustomSkillVisibilityWhere } from '@/lib/shared-resources/shared-resource-auth';
import {
  curatedPluginCatalogWhere,
  curatedSkillCatalogWhere,
} from '@/lib/curated-plugins/catalog-visibility';
import {
  listActiveCuratedServers,
  missingCloudUsableCuratedMcpKeys,
} from '@/lib/curated-mcp/catalog-service';
import { isCuratedPluginCatalogEnabled } from '@/lib/feature-flags/curated-plugins';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import { cloudWorkspaceMarketplaceVisibilityWhere } from '@/lib/plugin-marketplaces/marketplace-service';
import { parseSharedSkill, SkillParseError } from '@/lib/skills/skill-parser';
import { extractSkillDependencies } from '@/lib/skills/skill-dependency-extractor';
import {
  CLOUD_CURATED_MCP_CONFIG_ID,
  CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
  CLOUD_CURATED_SKILL_SOURCE_ID,
  CLOUD_CUSTOM_SKILL_SOURCE_ID,
  curatedMcpServerRequiresConnection,
} from '@/lib/capabilities/capability-catalog-service';
import {
  CapabilityBundleTooLargeError,
  MAX_CAPABILITY_BUNDLE_BYTES,
  MAX_CAPABILITY_BUNDLE_MATERIALIZED_TREE_BYTES,
  MAX_SELECTION_REFS,
} from '@/lib/capabilities/cloud-chat-capabilities';
import { Prisma } from '../../../generated/client';
import { getCapabilityBundleValidationPolicy } from '@/lib/capabilities/capability-bundle-config';
import {
  createCapabilityAbsenceLookup,
  type CapabilityAbsence,
  type CapabilityAbsenceLookup,
  type CapabilityAbsenceRefs,
  type MarketplaceCapabilityRef,
} from '@/lib/capabilities/capability-absence-lookup';

const logger = loggerFor('capability-bundle-producer');

/**
 * Debug text for an account MCP server left out of a bundle, after
 * `mcp server "<key>" ` (or `plugin "<key>" mcp server "<key>" `). Readers
 * never parse these: the same skip is recorded in `provenance.unavailable`
 * (REG-3042).
 */
const MCP_SKIP_NEEDS_RECONNECT = 'needs to be reconnected';
const MCP_SKIP_NOT_CONNECTED =
  'is not connected; connect it from the MCP Servers panel';
const MCP_SKIP_NOT_FOUND = 'not found or not accessible; skipped';
const MCP_SKIP_TURNED_OFF = 'is turned off; turn it on in MCP servers';
const MCP_SKIP_DESKTOP_ONLY = 'is available on desktop only; skipped';
const MCP_SKIP_RESERVED_NAME =
  'uses a name reserved for built-in tools; skipped';
const MCP_SKIP_CONNECTION_BRAND =
  "isn't listed by the brand its connection was made under; reconnect it to use it here";

/**
 * Cloud capability bundle producer (REG-2782): resolves a
 * `RemoteControlChatTabPluginSelections` snapshot against the cloud catalog (custom
 * skills, curated skills/plugins, curated MCP servers) into an immutable,
 * digested `CapabilityBundleV1`.
 *
 * Mirrors the desktop resolver's degrade-gracefully contract: unknown or
 * currently-unusable refs become WARNINGS recorded on the bundle, never
 * errors — an error from this module means a producer bug, not bad user
 * input. Each skipped or degraded ref is also recorded as data in
 * `provenance.unavailable` (REG-3042); the warnings are debug text only. A
 * record says `gone` only after a read that ignores visibility confirms the
 * row is deleted, hidden, or out of the brand's catalog; a failed read
 * throws rather than guess.
 *
 * Curated skill and plugin refs additionally sit behind the catalog-wide
 * {@link isCuratedPluginCatalogEnabled} kill switch — the same gate
 * `buildCapabilityCatalog` applies to its curated skill/plugin lists — so a
 * caller replaying a known curated key cannot materialize curated content the
 * catalog is intentionally not serving. Curated MCP servers are NOT behind
 * that flag in the catalog, and are not gated here either.
 */

/** Caller identity + brand scope of a browser-session capability request. */
export interface CapabilityCallerContext {
  user: CurrentCanopyApiUser;
  /** Resolved brand key (`WebBrandRuntime.id`), as passed to catalog reads. */
  brandExternalId: string;
}

/**
 * Who a cloud chat's capabilities are checked and built as (REG-3042). The
 * bundle is built against the chat's own catalog brand; `brandExternalId` is
 * only the fallback the owner's request offers while the chat has none, and
 * null when the caller may not choose one (a shared chat's recipient).
 */
export interface ChatCapabilityCaller {
  user: CurrentCanopyApiUser;
  brandExternalId: string | null;
}

/**
 * Caller identity, brand scope, and owning workspace the selections are
 * resolved against.
 */
export interface CapabilityBundleProducerContext extends CapabilityCallerContext {
  /**
   * Internal id of the owning cloud workspace's organization (CAN-3458); null
   * = Personal. Required so no caller can fall back to the all-organizations
   * union: custom skills and marketplaces resolve only through the owner's
   * lanes (plus personal and global).
   */
  ownerOrganizationId: number | null;
  ownerUserId?: number | null;
  /**
   * The origin whose MCP proxy the bundle's account servers name. A cloud
   * pipeline run's runner sends its AI Credits session key only to that
   * session's origin (CAN-6439), so a run passes it and its servers name it
   * exactly, not the canonical broker origin; the run's bundle also leaves
   * out the built-in agent-actions server, whose credential the runner
   * doesn't attach. Omitted, the request's origin through the broker
   * origin, as a cloud chat's bundle uses.
   */
  proxyOrigin?: string;
}

/**
 * Bundle inputs that come from the owning workspace rather than the request's
 * selections (REG-2847).
 */
export interface CapabilityBundleWorkspaceContext {
  /**
   * Extra system-prompt instruction blocks, in producer order — the workspace's
   * default agent instructions, already normalized by
   * `workspaceInstructionBlocks`. Omitted or empty reproduces the pre-REG-2847
   * bundle byte-for-byte, so instruction-less digests do not move.
   */
  readonly instructions?: readonly string[];
}

/** Result of {@link resolveCapabilityBundle}. */
export interface ResolvedCapabilityBundle {
  bundle: CapabilityBundleV1;
  /** `cb:v1:` + base64url sha256 over the canonical serialization. */
  digest: string;
  /** Convenience copy of `bundle.warnings`. */
  warnings: string[];
  /** Convenience copy of `bundle.provenance.unavailable`, empty when absent. */
  unavailable: CapabilityUnavailable[];
}

/**
 * One resolved-but-not-yet-named skill. `preferredName` is sanitized and
 * deduped once ALL skills are collected so collision suffixes are assigned in
 * stable input order.
 */
interface SkillDraft {
  preferredName: string;
  description: string;
  content: string;
  files?: CapabilityBundleSkillFile[];
  resolved: CapabilityBundleResolvedEntry;
}

type AccountConnection = Awaited<ReturnType<typeof listConnections>>[number];
interface ProducerState {
  accountConnections: () => Promise<AccountConnection[] | null>;
  /**
   * The selection's own MCP refs. A connector it picks one account of sends
   * the servers its plugins bring to that account too (CAN-6232).
   */
  directMcpRefs: readonly { serverId: string; configId: string }[];
  /**
   * The owner's stored connections whatever the rollout flag says, with the
   * brand each was made under, read only when a server would be reached at
   * its own URL or through a curated connection; empty for a guest.
   */
  storedConnections: () => Promise<readonly McpConnectionStatusRow[]>;
  proxyOrigin: () => Promise<string>;
  /** Whether servers name {@link proxyOrigin} itself rather than the broker origin. */
  exactProxyOrigin: boolean;
  /** The brand whose catalog the proxy checks this bundle's servers against. */
  brandExternalId: string;
  skillDrafts: SkillDraft[];
  mcpServers: CapabilityBundleMcpServer[];
  accountMcpServerKeys: Set<string>;
  fileTrees: CapabilityBundleFileTree[];
  resolved: CapabilityBundleResolvedEntry[];
  warnings: string[];
  /** Account servers left out for their connection, recorded beside the warning. */
  skippedMcpServers: CapabilityBundleSkippedMcpServer[];
  /** Every skipped or degraded selected ref, in producer order (REG-3042). */
  unavailable: CapabilityUnavailable[];
  /** The selected ref and display name behind each bundled MCP server name. */
  mcpServerOrigins: Map<string, McpServerOrigin>;
  /**
   * Running STRICT lower bound on the bundle's canonical serialized size,
   * charged as each entry is ADDED: raw UTF-8 byte lengths of the content
   * strings only, with ZERO charge for JSON structure. Serialization can only
   * add bytes on top of that (quotes, keys, separators, escapes — every JSON
   * escape is at least as long as the raw bytes it replaces), so crossing
   * {@link MAX_CAPABILITY_BUNDLE_BYTES} here only ever aborts bundles the
   * exact post-serialization check would reject too.
   */
  approxBytes: number;
  /** Manifest-declared bytes that the runtime would materialize. */
  materializedTreeBytes: number;
  /** Custom skills whose package files {@link addSupportingFiles} fills last. */
  pendingSkillFiles: PendingSkillFiles[];
  /** Number of manifest entries that the runtime would materialize. */
  materializedTreeEntries: number;
}

export { MAX_CAPABILITY_BUNDLE_MATERIALIZED_TREE_BYTES };

/**
 * Charges `bytes` against the running lower bound, aborting the resolve the
 * moment the bundle can no longer fit under
 * {@link MAX_CAPABILITY_BUNDLE_BYTES}. Called as each entry is added, BEFORE
 * further refs are loaded, so an over-ceiling selection set (up to 200 refs,
 * each skill up to 1 MiB) stops costing memory and catalog reads at the entry
 * that crossed the cap instead of materializing the whole working set first.
 * Callers must charge only raw content-string bytes (never an estimate of
 * JSON structure), keeping the counter a provable lower bound: a flat
 * per-entry syntax charge here once overshot the true canonical size and
 * falsely rejected valid bundles. The exact check over the canonical
 * serialization in {@link resolveCapabilityBundle} stays the authoritative
 * gate.
 */
function chargeApproxBundleBytes(state: ProducerState, bytes: number): void {
  state.approxBytes += bytes;
  if (state.approxBytes > MAX_CAPABILITY_BUNDLE_BYTES) {
    throw new CapabilityBundleTooLargeError(state.approxBytes);
  }
}

/**
 * Lower-bound serialized cost of one skill draft: raw UTF-8 bytes of the
 * strings that reach the bundle verbatim — the SANITIZED name (sanitization
 * maps multi-byte characters to `-`, so the preferred name could overcount),
 * description, content, and each file's path and body. No structural charge:
 * everything JSON adds around these strings only grows the true size.
 */
function approximateSkillDraftBytes(draft: SkillDraft): number {
  let bytes =
    Buffer.byteLength(
      sanitizeCapabilitySkillName(draft.preferredName),
      'utf8',
    ) +
    Buffer.byteLength(draft.description, 'utf8') +
    Buffer.byteLength(draft.content, 'utf8');
  for (const file of draft.files ?? []) {
    bytes +=
      Buffer.byteLength(file.path, 'utf8') +
      Buffer.byteLength(file.content, 'utf8');
  }
  return bytes;
}

/** The only way drafts enter the state: every added skill is charged. */
function addSkillDraft(state: ProducerState, draft: SkillDraft): void {
  chargeApproxBundleBytes(state, approximateSkillDraftBytes(draft));
  state.skillDrafts.push(draft);
}

interface McpServerOrigin {
  readonly ref: CapabilityUnavailableRef;
  readonly displayName?: string;
}

const DIRECT: CapabilityUnavailableVia = { kind: 'direct' };

function identityOf(ref: CapabilityUnavailableRef): string {
  return JSON.stringify(ref);
}

/**
 * Record one skipped or degraded ref with its debug warning. A ref is
 * recorded once, by the first reason found; every warning is kept.
 */
function recordUnavailable(
  state: ProducerState,
  warning: string,
  ref: CapabilityUnavailableRef,
  reason: CapabilityUnavailableReason,
  disposition: CapabilityUnavailableDisposition,
  displayName?: string,
): void {
  state.warnings.push(warning);
  noteUnavailable(state, ref, reason, disposition, displayName);
}

/** {@link recordUnavailable} for a ref whose warnings are already pushed. */
function noteUnavailable(
  state: ProducerState,
  ref: CapabilityUnavailableRef,
  reason: CapabilityUnavailableReason,
  disposition: CapabilityUnavailableDisposition,
  displayName?: string,
): void {
  const identity = identityOf(ref);
  if (state.unavailable.some((record) => identityOf(record.ref) === identity))
    return;
  state.unavailable.push({
    ref,
    ...(displayName === undefined || displayName.length === 0
      ? {}
      : { displayName: displayName.slice(0, 120) }),
    reason,
    disposition,
  });
}

/** Record a ref the visibility-scoped read missed, by the lookup's answer. */
function recordAbsence(
  state: ProducerState,
  warning: string,
  ref: CapabilityUnavailableRef,
  absence: CapabilityAbsence,
  fallbackName?: string,
): void {
  recordUnavailable(
    state,
    warning,
    ref,
    absence.reason,
    absence.disposition,
    absence.displayName ?? fallbackName,
  );
}

/**
 * A selection its catalog switch keeps out: gone when its source no longer
 * exists for this owner, so it is pruned instead of waiting on a switch that
 * would not bring it back (REG-3042); otherwise kept until the switch turns.
 */
function recordCatalogDisabled(
  state: ProducerState,
  label: string,
  ref: CapabilityUnavailableRef,
  absence: CapabilityAbsence,
  disabled: string,
): void {
  if (absence.disposition === 'gone') {
    recordAbsence(
      state,
      `${label} not found or not accessible; skipped`,
      ref,
      absence,
    );
    return;
  }
  recordUnavailable(
    state,
    `${label} is unavailable while ${disabled}; skipped`,
    ref,
    'catalog_disabled',
    'unavailable',
  );
}

/**
 * A selected skill's record ref. It keeps the selection ref's owner
 * (CAN-6237), so pruning an organization's item leaves the person's own ref
 * of the same item.
 */
function skillRef(
  sourceId: string,
  skillName: string,
  owner?: SelectionRefOwner,
): CapabilityUnavailableRef {
  return {
    kind: 'skill',
    sourceId,
    skillName,
    ...(owner === undefined ? {} : { owner }),
    via: DIRECT,
  };
}

/** A selected plugin's record ref, with its owner as {@link skillRef}. */
function pluginRef(
  marketplaceId: string,
  pluginName: string,
  owner?: SelectionRefOwner,
): CapabilityUnavailableRef {
  return {
    kind: 'plugin',
    marketplaceId,
    pluginName,
    ...(owner === undefined ? {} : { owner }),
    via: DIRECT,
  };
}

function mcpServerRef(
  serverId: string,
  configId: string,
  via: SkippedMcpServerVia,
): CapabilityUnavailableRef {
  return { kind: 'mcpServer', serverId, configId, via };
}

const CUSTOM_SKILL_BUNDLE_SELECT = {
  externalId: true,
  name: true,
  rawSkill: true,
  contentHash: true,
  packageLink: { select: { package: { select: { manifest: true } } } },
} satisfies Prisma.CustomSkillSelect;

/**
 * Same file projection the curated plugin content endpoint uses
 * (`CONTENT_SKILL_FILE_SELECT` in `@/lib/curated-plugins/catalog-service`):
 * inline body or shared reference-file body, coalesced per row.
 */
const CURATED_SKILL_FILE_SELECT = {
  path: true,
  content: true,
  referenceFile: { select: { content: true } },
} satisfies Prisma.CuratedSkillFileSelect;

const CURATED_SKILL_BUNDLE_SELECT = {
  key: true,
  name: true,
  shortDescription: true,
  contentHash: true,
  files: {
    select: CURATED_SKILL_FILE_SELECT,
    orderBy: { path: 'asc' },
  },
} satisfies Prisma.CuratedSkillSelect;

type CuratedSkillBundleRow = Prisma.CuratedSkillGetPayload<{
  select: typeof CURATED_SKILL_BUNDLE_SELECT;
}>;
type CuratedSkillFileRow = CuratedSkillBundleRow['files'][number];

const CURATED_SKILL_METADATA_SELECT = {
  ...CURATED_SKILL_BUNDLE_SELECT,
  files: {
    select: {
      path: true,
      size: true,
      referenceFile: { select: { size: true } },
    },
    orderBy: { path: 'asc' },
  },
} satisfies Prisma.CuratedSkillSelect;

type CuratedSkillMetadataRow = Prisma.CuratedSkillGetPayload<{
  select: typeof CURATED_SKILL_METADATA_SELECT;
}>;

function createCustomSkillBodyLoader(
  keys: Array<string | undefined>,
  sizes: Map<string, number>,
  ctx: CapabilityBundleProducerContext,
): SelectionRows['custom'] {
  let batch = new Map<
    string,
    Prisma.CustomSkillGetPayload<{
      select: typeof CUSTOM_SKILL_BUNDLE_SELECT;
    }>
  >();
  return async (key, state) => {
    if (!sizes.has(key)) return undefined;
    if (!batch.has(key)) {
      const batchKeys: string[] = [];
      let bytes = 0;
      const budget = Math.min(
        1024 * 1024,
        MAX_CAPABILITY_BUNDLE_BYTES - state.approxBytes,
      );
      for (const candidate of keys.slice(keys.indexOf(key))) {
        if (candidate === undefined) break;
        const size = sizes.get(candidate);
        if (size === undefined || batchKeys.includes(candidate)) continue;
        if (
          batchKeys.length > 0 &&
          (bytes + size > budget || batchKeys.length >= 16)
        )
          break;
        batchKeys.push(candidate);
        bytes += size;
        // The current skill still needs parsing: invalid skills are skipped,
        // even when their raw size would exceed the remaining bundle budget.
        if (bytes >= budget) break;
      }
      const loaded = await prisma.customSkill.findMany({
        where: {
          externalId: { in: batchKeys },
          AND: [
            buildCloudWorkspaceCustomSkillVisibilityWhere(
              ctx.user,
              ctx.ownerOrganizationId,
              ctx.ownerUserId ?? null,
            ),
          ],
        },
        select: CUSTOM_SKILL_BUNDLE_SELECT,
      });
      batch = new Map(loaded.map((row) => [row.externalId, row]));
    }
    return batch.get(key);
  };
}

async function loadCuratedSkillBody(
  row: CuratedSkillMetadataRow,
  preferredName: string,
  state: ProducerState,
): Promise<CuratedSkillBundleRow | undefined> {
  let bytes =
    Buffer.byteLength(sanitizeCapabilitySkillName(preferredName), 'utf8') +
    Buffer.byteLength(row.shortDescription, 'utf8');
  for (const file of row.files) {
    const size =
      file.referenceFile === null ? file.size : file.referenceFile.size;
    if (size === null) continue;
    bytes +=
      size +
      (file.path === SKILL_DOCUMENT_PATH
        ? 0
        : Buffer.byteLength(file.path, 'utf8'));
  }
  if (state.approxBytes + bytes > MAX_CAPABILITY_BUNDLE_BYTES) {
    throw new CapabilityBundleTooLargeError(state.approxBytes + bytes);
  }
  const [loaded] = await prisma.curatedSkill.findMany({
    where: { key: { in: [row.key] } },
    select: CURATED_SKILL_BUNDLE_SELECT,
  });
  return loaded;
}

const CURATED_PLUGIN_BUNDLE_SELECT = {
  key: true,
  name: true,
  contentHash: true,
  capabilityRevisionHash: true,
  capabilityMaterializerVersion: true,
  capabilityProjectionCatalogHash: true,
  claudeTreeManifest: true,
  codexTreeManifest: true,
  skills: {
    where: { curatedSkill: { active: true } },
    select: {
      sortOrder: true,
      curatedSkill: { select: CURATED_SKILL_METADATA_SELECT },
    },
    orderBy: [{ sortOrder: 'asc' }, { curatedSkill: { key: 'asc' } }],
  },
  mcpServers: {
    select: {
      sortOrder: true,
      curatedMcpServer: { select: { key: true } },
    },
    orderBy: { sortOrder: 'asc' },
  },
} satisfies Prisma.CuratedPluginSelect;

const MARKETPLACE_PLUGIN_BUNDLE_SELECT = {
  pluginKey: true,
  name: true,
  marketplace: { select: { externalId: true } },
  contentHash: true,
  capabilityMaterializerVersion: true,
  claudeTreeManifest: true,
  codexProjectionManifest: true,
  memberInventory: true,
  syncError: true,
} satisfies Prisma.MarketplacePluginSelect;

async function loadSelectionRows(
  selections: RemoteControlChatTabPluginSelections,
  ctx: CapabilityBundleProducerContext,
  curatedEnabled: boolean,
  marketplaceEnabled: boolean,
): Promise<SelectionRows> {
  const customKeys = selections.skillRefs
    .filter(
      (ref) =>
        ref.sourceId === CLOUD_CUSTOM_SKILL_SOURCE_ID && isUuid(ref.skillName),
    )
    .map((ref) => ref.skillName);
  const skillKeys = selections.skillRefs
    .filter((ref) => ref.sourceId === CLOUD_CURATED_SKILL_SOURCE_ID)
    .map((ref) => ref.skillName);
  const pluginKeys = selections.pluginRefs
    .filter((ref) => ref.marketplaceId === CLOUD_CURATED_PLUGIN_MARKETPLACE_ID)
    .map((ref) => ref.pluginName);
  const marketplaceRefs: Prisma.MarketplacePluginWhereInput[] = [];
  const marketplacePluginKeys = new Map<string, string[]>();
  for (const ref of selections.pluginRefs) {
    const externalId = ref.marketplaceId.slice('marketplace:'.length);
    if (
      ref.marketplaceId.startsWith('marketplace:') &&
      isUuid(externalId) &&
      ref.pluginName.length <= 128 &&
      isPortableCapabilityBundlePathSegment(ref.pluginName)
    ) {
      const keys = marketplacePluginKeys.get(externalId) ?? [];
      keys.push(ref.pluginName);
      marketplacePluginKeys.set(externalId, keys);
    }
  }
  for (const [externalId, keys] of marketplacePluginKeys) {
    marketplaceRefs.push({
      marketplace: { externalId },
      pluginKey: { in: keys },
    });
  }
  for (const ref of selections.skillRefs) {
    const externalId = ref.sourceId.slice('marketplace:'.length);
    if (ref.sourceId.startsWith('marketplace:') && isUuid(externalId)) {
      marketplaceRefs.push({
        marketplace: { externalId },
        memberInventory: {
          path: ['skills'],
          array_contains: [{ name: ref.skillName }],
        },
      });
    }
  }
  const [custom, skills, plugins, marketplace] = await Promise.all([
    customKeys.length === 0
      ? []
      : prisma.customSkill.findMany({
          where: {
            externalId: { in: customKeys },
            AND: [
              buildCloudWorkspaceCustomSkillVisibilityWhere(
                ctx.user,
                ctx.ownerOrganizationId,
                ctx.ownerUserId ?? null,
              ),
            ],
          },
          select: { externalId: true },
        }),
    !curatedEnabled || skillKeys.length === 0
      ? []
      : prisma.curatedSkill.findMany({
          where: {
            ...curatedSkillCatalogWhere(ctx.brandExternalId),
            key: { in: skillKeys },
          },
          select: CURATED_SKILL_METADATA_SELECT,
        }),
    !curatedEnabled || pluginKeys.length === 0
      ? []
      : prisma.curatedPlugin.findMany({
          where: {
            ...curatedPluginCatalogWhere(ctx.brandExternalId),
            key: { in: pluginKeys },
          },
          select: CURATED_PLUGIN_BUNDLE_SELECT,
        }),
    !marketplaceEnabled || marketplaceRefs.length === 0
      ? []
      : prisma.marketplacePlugin.findMany({
          where: {
            OR: marketplaceRefs,
            marketplace: {
              pinnedRevision: { not: null },
              AND: [
                cloudWorkspaceMarketplaceVisibilityWhere(
                  ctx.user,
                  ctx.brandExternalId,
                  ctx.ownerOrganizationId,
                  ctx.ownerUserId ?? null,
                ),
              ],
            },
          },
          select: MARKETPLACE_PLUGIN_BUNDLE_SELECT,
        }),
  ]);
  const customSizes =
    custom.length === 0
      ? []
      : await prisma.$queryRaw<Array<{ externalId: string; size: number }>>(
          Prisma.sql`
          SELECT external_id AS "externalId", OCTET_LENGTH(raw_skill) AS size
          FROM custom_skills
          WHERE external_id IN (${Prisma.join(custom.map((row) => Prisma.sql`${row.externalId}::uuid`))})
        `,
        );
  const hashes = new Set<string>();
  for (const row of [...plugins, ...marketplace]) {
    for (const manifest of [
      row.claudeTreeManifest,
      'codexTreeManifest' in row
        ? row.codexTreeManifest
        : row.codexProjectionManifest,
    ]) {
      for (const entry of treeFromManifest('plugin', manifest)?.entries ?? [])
        hashes.add(entry.sha256);
    }
  }
  let blobs: Promise<Set<string>> | undefined;
  return {
    custom: createCustomSkillBodyLoader(
      selections.skillRefs.map((ref) =>
        ref.sourceId === CLOUD_CUSTOM_SKILL_SOURCE_ID
          ? ref.skillName
          : undefined,
      ),
      new Map(customSizes.map((row) => [row.externalId, row.size])),
      ctx,
    ),
    skills: new Map(skills.map((row) => [row.key, row])),
    plugins: new Map(plugins.map((row) => [row.key, row])),
    marketplace,
    storedBlobs: (): Promise<Set<string>> => {
      blobs ??= prisma.capabilityBlob
        .findMany({
          where: { sha256: { in: [...hashes] } },
          select: { sha256: true },
        })
        .then((rows) => new Set(rows.map((row) => row.sha256)));
      return blobs;
    },
  };
}

interface SelectionRows {
  custom: (
    key: string,
    state: ProducerState,
  ) => Promise<
    | Prisma.CustomSkillGetPayload<{
        select: typeof CUSTOM_SKILL_BUNDLE_SELECT;
      }>
    | undefined
  >;
  skills: Map<string, CuratedSkillMetadataRow>;
  plugins: Map<
    string,
    Prisma.CuratedPluginGetPayload<{
      select: typeof CURATED_PLUGIN_BUNDLE_SELECT;
    }>
  >;
  marketplace: Prisma.MarketplacePluginGetPayload<{
    select: typeof MARKETPLACE_PLUGIN_BUNDLE_SELECT;
  }>[];
  storedBlobs: () => Promise<Set<string>>;
}

function treeFromManifest(
  root: string,
  manifest: Prisma.JsonValue | null,
): CapabilityBundleFileTree | null {
  const candidate = { root, entries: manifest };
  return isCapabilityBundleFileTree(candidate) ? candidate : null;
}

function approximateFileTreeBytes(tree: CapabilityBundleFileTree): number {
  let bytes = Buffer.byteLength(tree.root, 'utf8');
  for (const entry of tree.entries) {
    bytes +=
      Buffer.byteLength(entry.path, 'utf8') +
      Buffer.byteLength(entry.sha256, 'utf8');
  }
  return bytes;
}

/** What {@link addTreeBackedPluginTrees} could bundle of a plugin's trees. */
interface TreeOutcome {
  readonly retained: number;
  /** The first reason a tree stayed out, when one did. */
  readonly failure?: Extract<
    CapabilityUnavailableReason,
    'awaiting_rematerialization' | 'limit_exceeded' | 'files_unavailable'
  >;
}

/**
 * Record a tree-backed ref whose trees did not all make it: unavailable when
 * none did, degraded when only some did. The tree warnings are already in.
 */
function noteTreeOutcome(
  state: ProducerState,
  ref: CapabilityUnavailableRef,
  outcome: TreeOutcome,
  displayName?: string,
): void {
  if (outcome.failure === undefined) return;
  if (outcome.retained === 0)
    noteUnavailable(state, ref, outcome.failure, 'unavailable', displayName);
  else noteUnavailable(state, ref, 'partial', 'degraded', displayName);
}

interface TreeBackedPluginRow {
  key: string;
  claudeTreeManifest: Prisma.JsonValue | null;
  codexTreeManifest: Prisma.JsonValue | null;
}

function filterTreeManifestForSkill(
  manifest: Prisma.JsonValue | null,
  skillPath: string,
  pluginManifestPath: string,
): Prisma.JsonValue | null {
  const tree = treeFromManifest('selected-skill', manifest);
  if (tree === null) return null;
  const prefix = `${skillPath}/`;
  const includesSkill = tree.entries.some(
    (entry) => entry.path === `${skillPath}/${SKILL_DOCUMENT_PATH}`,
  );
  if (!includesSkill) return null;
  return JSON.parse(
    JSON.stringify(
      tree.entries.filter(
        (entry) =>
          entry.path === pluginManifestPath ||
          entry.path.startsWith(prefix) ||
          entry.path.startsWith('references/') ||
          entry.path.startsWith('assets/') ||
          entry.path.startsWith('scripts/'),
      ),
    ),
  ) as Prisma.JsonValue;
}

async function addTreeBackedPluginTrees(
  row: TreeBackedPluginRow,
  roots: { claude: string; codex: string },
  state: ProducerState,
  rows: SelectionRows,
): Promise<TreeOutcome> {
  const candidates = [
    {
      label: 'Claude',
      tree: treeFromManifest(roots.claude, row.claudeTreeManifest),
    },
    {
      label: 'Codex',
      tree: treeFromManifest(roots.codex, row.codexTreeManifest),
    },
  ];
  let failure: TreeOutcome['failure'];
  for (const candidate of candidates) {
    if (candidate.tree === null) {
      failure ??= 'awaiting_rematerialization';
      state.warnings.push(
        `plugin "${row.key}" ${candidate.label} tree manifest is missing or invalid; skipped`,
      );
    }
  }
  const trees = candidates.flatMap((candidate) =>
    candidate.tree === null ? [] : [candidate.tree],
  );
  const pairMaterializedBytes = trees.reduce(
    (total, tree) =>
      total + tree.entries.reduce((sum, entry) => sum + entry.size, 0),
    0,
  );
  const pairMaterializedEntries = trees.reduce(
    (total, tree) => total + tree.entries.length,
    0,
  );
  if (
    state.materializedTreeEntries + pairMaterializedEntries >
    CAPABILITY_BUNDLE_MAX_FILE_TREE_ENTRIES
  ) {
    state.warnings.push(
      `plugin "${row.key}" trees exceed the aggregate file-entry limit; skipped`,
    );
    return { retained: 0, failure: 'limit_exceeded' };
  }
  if (
    state.materializedTreeBytes + pairMaterializedBytes >
    MAX_CAPABILITY_BUNDLE_MATERIALIZED_TREE_BYTES
  ) {
    state.warnings.push(
      `plugin "${row.key}" trees exceed the aggregate materialized byte limit; skipped`,
    );
    return { retained: 0, failure: 'limit_exceeded' };
  }
  let stored = new Set<string>();
  try {
    stored = await rows.storedBlobs();
  } catch (error) {
    logger.warn(
      'capability blob availability check failed; plugin trees skipped',
      {
        pluginKey: row.key,
        error,
      },
    );
    for (const candidate of candidates) {
      if (candidate.tree !== null) {
        state.warnings.push(
          `plugin "${row.key}" ${candidate.label} tree capability blobs could not be checked; skipped`,
        );
      }
    }
    return { retained: 0, failure: failure ?? 'files_unavailable' };
  }
  const retainedTrees: CapabilityBundleFileTree[] = [];
  for (const candidate of candidates) {
    if (candidate.tree === null) continue;
    const missing = candidate.tree.entries
      .map((entry) => entry.sha256)
      .filter((sha256) => !stored.has(sha256));
    if (missing.length > 0) {
      failure ??= 'files_unavailable';
      state.warnings.push(
        `plugin "${row.key}" ${candidate.label} tree references missing capability blobs (${missing.join(', ')}); skipped`,
      );
      continue;
    }
    retainedTrees.push(candidate.tree);
  }
  state.materializedTreeBytes += retainedTrees.reduce(
    (total, tree) =>
      total + tree.entries.reduce((sum, entry) => sum + entry.size, 0),
    0,
  );
  state.materializedTreeEntries += retainedTrees.reduce(
    (total, tree) => total + tree.entries.length,
    0,
  );
  chargeApproxBundleBytes(
    state,
    retainedTrees.reduce(
      (total, tree) => total + approximateFileTreeBytes(tree),
      0,
    ),
  );
  state.fileTrees.push(...retainedTrees);
  return {
    retained: retainedTrees.length,
    ...(failure === undefined ? {} : { failure }),
  };
}

async function addCuratedPluginTrees(
  row: Prisma.CuratedPluginGetPayload<{
    select: typeof CURATED_PLUGIN_BUNDLE_SELECT;
  }>,
  state: ProducerState,
  rows: SelectionRows,
): Promise<TreeOutcome> {
  return addTreeBackedPluginTrees(
    row,
    {
      claude: `plugins/claude/${row.key}`,
      codex: `plugins/codex/${row.key}`,
    },
    state,
    rows,
  );
}

/**
 * The primary skill document, by the same convention the desktop skill
 * scanner and curated plugin materializer use: `SKILL.md` at the skill root.
 */
const SKILL_DOCUMENT_PATH = 'SKILL.md';

/**
 * Coalesces a curated skill file to its effective body — reference-file rows
 * report the shared body, inline rows their own (same rule as
 * `resolveContentFile` in `@/lib/curated-plugins/catalog-service`). `null`
 * only when the SQL CHECK invariant was bypassed.
 */
function curatedFileBody(file: CuratedSkillFileRow): string | null {
  if (file.referenceFile !== null) {
    return file.referenceFile.content;
  }
  return file.content;
}

/** agentic-core's `CAPABILITY_BUNDLE_MAX_FILES_PER_SKILL`. */
const MAX_BUNDLE_SKILL_FILES = 512;

/** Headroom the supporting files leave for the rest of the bundle. */
const BUNDLE_ENVELOPE_RESERVE_BYTES = 64 * 1024;

/** How many skipped files a warning names; it and each name are clipped. */
const SKIPPED_FILES_NAMED = 3;
const SKIPPED_TEXT_MAX = 100;

/**
 * The most one skipped-files warning adds: its clipped label and names, the
 * fixed text and count, at six bytes a character (`\u001f`, the costliest
 * JSON escape), plus quotes and a comma.
 */
const SKIPPED_FILES_WARNING_RESERVE_BYTES =
  6 * ((SKIPPED_FILES_NAMED + 1) * (SKIPPED_TEXT_MAX + 1) + 120) + 3;

/** The most a record's display name (120 characters) and recheck marker add. */
const SKIPPED_FILES_RECORD_EXTRA_BYTES = 6 * 120 + 512 + 96;

/** `"unavailable":[]`, when the first record arrives. */
const UNAVAILABLE_KEY_BYTES = 32;

/** The one warning for skills whose files and diagnostics get no room. */
const CROWDED_OUT_WARNING_BYTES = 128;

/** Package entries whose blobs one read loads. */
const SKILL_FILE_BATCH = 64;

/** `,"files":[]` around a skill's files. */
const SKILL_FILES_KEY_BYTES = 11;

interface PendingSkillFiles {
  readonly draftIndex: number;
  readonly manifest: Prisma.JsonValue;
  readonly contentHash: string;
  readonly label: string;
  readonly owner: {
    readonly ref: CapabilityUnavailableRef;
    readonly name?: string;
  };
}

/**
 * The files a skill's package holds beside its SKILL.md, in path order. The
 * skill's own resources are the `standalone_skill` trees whose SKILL.md has
 * the skill's content hash (one per provider); other ones are skills it
 * invokes. Their files are merged by path, Claude's first, as the desktop
 * import does (`findPrimaryResourceIds` in `skill-package-install.ts`), and
 * a path the bundle validator would reject beside the others or SKILL.md is
 * skipped. Null when the package has no tree for the skill.
 */
function skillPackageEntries(
  pending: PendingSkillFiles,
  skipped: string[],
): PipelinePackageFileEntry[] | null {
  const { manifest, contentHash } = pending;
  const trees = isCapabilityPackageManifest(manifest)
    ? manifest.resources
        .filter((resource) => resource.kind === 'standalone_skill')
        .flatMap((resource) => resource.trees)
        .filter((tree) =>
          tree.entries.some(
            (entry) =>
              entry.path === SKILL_DOCUMENT_PATH &&
              entry.sha256 === contentHash,
          ),
        )
        .sort(
          (a, b) =>
            Number(b.provider === 'claude') - Number(a.provider === 'claude'),
        )
    : [];
  if (trees.length === 0) return null;
  const byEntryPath = (
    a: PipelinePackageFileEntry,
    b: PipelinePackageFileEntry,
  ): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const destinations = createDestinationCollisionTracker();
  destinations.add(SKILL_DOCUMENT_PATH);
  const byPath = new Map<string, PipelinePackageFileEntry>();
  for (const tree of trees) {
    for (const entry of [...tree.entries].sort(byEntryPath)) {
      if (entry.path === SKILL_DOCUMENT_PATH || byPath.has(entry.path))
        continue;
      const conflict = destinations.add(entry.path);
      if (conflict !== null) {
        skipped.push(`${entry.path} (collides with ${conflict.existing})`);
        continue;
      }
      byPath.set(entry.path, entry);
    }
  }
  return [...byPath.values()].sort(byEntryPath);
}

/** The text of an entry's blob, or why it is left out. */
function decodeSkillFile(
  entry: PipelinePackageFileEntry,
  bytes: Uint8Array | undefined,
): { content: string } | { skip: string } {
  if (
    bytes === undefined ||
    createHash('sha256').update(bytes).digest('hex') !== entry.sha256
  )
    return { skip: 'file unavailable' };
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { skip: 'not a text file' };
  }
  // Valid UTF-8, but jsonb cannot store U+0000.
  return content.includes('\u0000') ? { skip: 'not a text file' } : { content };
}

const clipSkipped = (text: string): string =>
  text.length > SKIPPED_TEXT_MAX ? `${text.slice(0, SKIPPED_TEXT_MAX)}…` : text;

function skippedFilesWarning(label: string, skipped: string[]): string {
  const named = skipped.slice(0, SKIPPED_FILES_NAMED).map(clipSkipped);
  const more = skipped.length - named.length;
  return `${clipSkipped(label)} supporting files left out: ${named.join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}`;
}

/** The most a skill's skipped-files warning and partial record can add. */
function skippedFilesReserve(pending: PendingSkillFiles): number {
  return (
    SKIPPED_FILES_WARNING_RESERVE_BYTES +
    Buffer.byteLength(JSON.stringify(pending.owner.ref), 'utf8') +
    SKIPPED_FILES_RECORD_EXTRA_BYTES
  );
}

/**
 * Fills the custom skills' supporting files once everything the selection
 * requires is in the bundle, so these optional files only ever use what is
 * left: `budget` is the room under the bundle limit after the bundle without
 * them was measured, and each file is charged its serialized size. Files are
 * text, so a binary file, a blob that is missing or fails its hash, and one
 * that does not fit or passes the runner's per-skill cap are left out, and
 * the skill is recorded as partial.
 */
async function addSupportingFiles(
  skills: CapabilityBundleSkill[],
  state: ProducerState,
  budget: number,
): Promise<void> {
  // Nothing here may grow the bundle past `budget`, diagnostics included.
  // One bounded warning for the skills that get no room is set aside first;
  // then each skill, in selection order, sets aside the most its own warning,
  // record and files key can add, while that fits. Only after that is any
  // file kept, and a skill hands back what it turns out not to use.
  let remaining = budget - UNAVAILABLE_KEY_BYTES - CROWDED_OUT_WARNING_BYTES;
  if (remaining < 0) return;
  const served: PendingSkillFiles[] = [];
  let crowdedOut = 0;
  for (const pending of state.pendingSkillFiles) {
    const reserve = skippedFilesReserve(pending) + SKILL_FILES_KEY_BYTES;
    if (crowdedOut > 0 || reserve > remaining) {
      crowdedOut += 1;
      continue;
    }
    remaining -= reserve;
    served.push(pending);
  }
  if (crowdedOut > 0)
    state.warnings.push(
      `supporting files of ${String(crowdedOut)} more skills left out: the bundle has no room for them`,
    );
  for (const pending of served) {
    const skill = skills[pending.draftIndex];
    if (skill === undefined) continue;
    const skipped: string[] = [];
    const entries = skillPackageEntries(pending, skipped);
    if (entries === null) {
      recordUnavailable(
        state,
        `${clipSkipped(pending.label)} package has no tree for this skill; supporting files skipped`,
        pending.owner.ref,
        'partial',
        'degraded',
        pending.owner.name,
      );
      remaining += SKILL_FILES_KEY_BYTES;
      continue;
    }
    const files: CapabilityBundleSkillFile[] = [];
    let next = 0;
    while (next < entries.length) {
      // Blobs load a batch at a time, at most what could still fit (a file's
      // raw size bounds its serialized size from below); only kept files are
      // charged, so a rejected blob costs no room or slot.
      const batch: PipelinePackageFileEntry[] = [];
      let batchBytes = 0;
      while (next < entries.length && batch.length < SKILL_FILE_BATCH) {
        const entry = entries[next];
        const bytes = entry.size + Buffer.byteLength(entry.path, 'utf8');
        if (bytes > remaining) {
          skipped.push(`${entry.path} (over the bundle limit)`);
          next += 1;
          continue;
        }
        if (batchBytes + bytes > remaining) break;
        batch.push(entry);
        batchBytes += bytes;
        next += 1;
      }
      if (batch.length === 0) continue;
      const blobs = await prisma.capabilityBlob.findMany({
        where: {
          sha256: { in: [...new Set(batch.map((entry) => entry.sha256))] },
        },
        select: { sha256: true, content: true },
      });
      const contents = new Map(
        blobs.map((blob) => [blob.sha256, blob.content]),
      );
      for (const entry of batch) {
        if (files.length >= MAX_BUNDLE_SKILL_FILES) {
          skipped.push(`${entry.path} (over the bundle limit)`);
          continue;
        }
        const decoded = decodeSkillFile(entry, contents.get(entry.sha256));
        if ('skip' in decoded) {
          skipped.push(`${entry.path} (${decoded.skip})`);
          continue;
        }
        const file = { path: entry.path, content: decoded.content };
        const serialized = Buffer.byteLength(JSON.stringify(file), 'utf8') + 1;
        if (serialized > remaining) {
          skipped.push(`${entry.path} (over the bundle limit)`);
          continue;
        }
        remaining -= serialized;
        files.push(file);
      }
    }
    if (files.length > 0) skills[pending.draftIndex] = { ...skill, files };
    if (skipped.length > 0)
      recordUnavailable(
        state,
        skippedFilesWarning(pending.label, skipped),
        pending.owner.ref,
        'partial',
        'degraded',
        pending.owner.name,
      );
    else remaining += skippedFilesReserve(pending);
    if (files.length === 0) remaining += SKILL_FILES_KEY_BYTES;
  }
}

function curatedSkillToDraft(
  row: CuratedSkillBundleRow,
  preferredName: string,
  state: ProducerState,
  owner: { readonly ref: CapabilityUnavailableRef; readonly name?: string },
): SkillDraft {
  let content = '';
  let sawDocument = false;
  const files: CapabilityBundleSkillFile[] = [];
  for (const file of row.files) {
    const body = curatedFileBody(file);
    if (body === null) {
      recordUnavailable(
        state,
        `curated skill "${row.key}" file "${file.path}" has no content; file skipped`,
        owner.ref,
        'partial',
        'degraded',
        owner.name,
      );
      continue;
    }
    if (file.path === SKILL_DOCUMENT_PATH && !sawDocument) {
      sawDocument = true;
      content = body;
      continue;
    }
    files.push({ path: file.path, content: body });
  }
  if (!sawDocument) {
    recordUnavailable(
      state,
      `curated skill "${row.key}" has no ${SKILL_DOCUMENT_PATH}; bundled with empty content`,
      owner.ref,
      'partial',
      'degraded',
      owner.name,
    );
  }
  return {
    preferredName,
    description: row.shortDescription,
    content,
    ...(files.length > 0 ? { files } : {}),
    resolved: {
      kind: 'skill',
      ref: `${CLOUD_CURATED_SKILL_SOURCE_ID}/${row.key}`,
      contentHash: row.contentHash,
    },
  };
}

/** The UUID a `marketplace:<uuid>` source or marketplace id names, if any. */
function marketplaceExternalIdOf(id: string): string | null {
  const prefix = 'marketplace:';
  const externalId = id.startsWith(prefix) ? id.slice(prefix.length) : '';
  return isUuid(externalId) ? externalId : null;
}

/**
 * Every ref the selection names that the resolution could ask an absence
 * for, by category, so each category's absences are read in one batch.
 */
function absenceRefsOf(
  selections: RemoteControlChatTabPluginSelections,
  rows: SelectionRows,
): CapabilityAbsenceRefs {
  const marketplaceRefs = (
    refs: ReadonlyArray<{ id: string; name: string }>,
  ): MarketplaceCapabilityRef[] =>
    refs.flatMap((ref) => {
      const marketplaceExternalId = marketplaceExternalIdOf(ref.id);
      return marketplaceExternalId === null
        ? []
        : [{ marketplaceExternalId, name: ref.name }];
    });
  return {
    customSkills: selections.skillRefs
      .filter(
        (ref) =>
          ref.sourceId === CLOUD_CUSTOM_SKILL_SOURCE_ID &&
          isUuid(ref.skillName),
      )
      .map((ref) => ref.skillName),
    curatedSkills: selections.skillRefs
      .filter((ref) => ref.sourceId === CLOUD_CURATED_SKILL_SOURCE_ID)
      .map((ref) => ref.skillName),
    curatedPlugins: selections.pluginRefs
      .filter(
        (ref) => ref.marketplaceId === CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
      )
      .map((ref) => ref.pluginName),
    curatedMcpServers: [
      ...(selections.mcpServerRefs ?? [])
        .filter((ref) => !ref.serverId.startsWith('custom:'))
        .map((ref) => ref.serverId),
      ...[...rows.plugins.values()].flatMap((row) =>
        row.mcpServers.map((link) => link.curatedMcpServer.key),
      ),
    ],
    marketplacePlugins: marketplaceRefs(
      selections.pluginRefs.map((ref) => ({
        id: ref.marketplaceId,
        name: ref.pluginName,
      })),
    ),
    marketplaceSkills: marketplaceRefs(
      selections.skillRefs.map((ref) => ({
        id: ref.sourceId,
        name: ref.skillName,
      })),
    ),
  };
}

async function resolveSkillRefs(
  selections: RemoteControlChatTabPluginSelections,
  absences: CapabilityAbsenceLookup,
  state: ProducerState,
  rows: SelectionRows,
  curatedCatalogEnabled: () => Promise<boolean>,
  marketplaceCatalogEnabled: () => Promise<boolean>,
): Promise<void> {
  for (const ref of selections.skillRefs) {
    const label = `skill "${ref.sourceId}/${ref.skillName}"`;
    const selected = skillRef(ref.sourceId, ref.skillName, ref.owner);
    if (ref.sourceId === CLOUD_CUSTOM_SKILL_SOURCE_ID) {
      if (!isUuid(ref.skillName)) {
        recordUnavailable(
          state,
          `${label} not found or not accessible; skipped`,
          selected,
          'invalid_ref',
          'unsupported',
        );
        continue;
      }
      const row = await rows.custom(ref.skillName, state);
      if (!row) {
        recordAbsence(
          state,
          `${label} not found or not accessible; skipped`,
          selected,
          await absences.customSkill(ref.skillName),
        );
        continue;
      }
      try {
        // Name/description come from the stored frontmatter; `content` stays
        // the raw stored SKILL.md VERBATIM (no frontmatter re-emission or
        // stripping), so any extra frontmatter of the source skill is
        // preserved for the harness.
        const parsed = parseSharedSkill(row.rawSkill);
        const manifest = row.packageLink?.package.manifest;
        if (manifest !== undefined)
          state.pendingSkillFiles.push({
            draftIndex: state.skillDrafts.length,
            manifest,
            contentHash: row.contentHash,
            label,
            owner: { ref: selected, name: row.name },
          });
        addSkillDraft(state, {
          preferredName: parsed.name,
          description: parsed.description,
          content: row.rawSkill,
          resolved: {
            kind: 'skill',
            ref: `${CLOUD_CUSTOM_SKILL_SOURCE_ID}/${row.externalId}`,
            contentHash: row.contentHash,
          },
        });
      } catch (error) {
        if (!(error instanceof SkillParseError)) throw error;
        recordUnavailable(
          state,
          `${label} is not a valid skill (${error.message}); skipped`,
          selected,
          'invalid_skill',
          'unavailable',
          row.name,
        );
      }
      continue;
    }

    if (ref.sourceId === CLOUD_CURATED_SKILL_SOURCE_ID) {
      if (!(await curatedCatalogEnabled())) {
        recordCatalogDisabled(
          state,
          label,
          selected,
          await absences.curatedSkill(ref.skillName),
          'the curated catalog is disabled',
        );
        continue;
      }
      const row = rows.skills.get(ref.skillName);
      const loaded =
        row === undefined
          ? undefined
          : await loadCuratedSkillBody(row, row.key, state);
      if (!row || !loaded) {
        recordAbsence(
          state,
          `${label} not found or not accessible; skipped`,
          selected,
          await absences.curatedSkill(ref.skillName),
          row?.name,
        );
        continue;
      }
      addSkillDraft(
        state,
        curatedSkillToDraft(loaded, row.key, state, {
          ref: selected,
          name: row.name,
        }),
      );
      continue;
    }

    const marketplacePrefix = 'marketplace:';
    const marketplaceExternalId = ref.sourceId.startsWith(marketplacePrefix)
      ? ref.sourceId.slice(marketplacePrefix.length)
      : '';
    if (isUuid(marketplaceExternalId)) {
      if (!(await marketplaceCatalogEnabled())) {
        recordCatalogDisabled(
          state,
          label,
          selected,
          await absences.marketplaceSkill(marketplaceExternalId, ref.skillName),
          'cloud marketplaces are disabled',
        );
        continue;
      }
      const row =
        rows.marketplace.find(
          (candidate) =>
            candidate.marketplace.externalId === marketplaceExternalId &&
            isPluginMemberInventory(candidate.memberInventory) &&
            candidate.memberInventory.skills.some(
              (skill) => skill.name === ref.skillName,
            ),
        ) ?? null;
      if (row === null) {
        recordAbsence(
          state,
          `${label} not found or not accessible; skipped`,
          selected,
          await absences.marketplaceSkill(marketplaceExternalId, ref.skillName),
        );
        continue;
      }
      if (typeof row.syncError === 'string') {
        recordUnavailable(
          state,
          `${label} belongs to a marketplace plugin whose ingest failed; skipped`,
          selected,
          'marketplace_sync_failed',
          'unavailable',
          ref.skillName,
        );
        continue;
      }
      const skill = isPluginMemberInventory(row.memberInventory)
        ? row.memberInventory.skills.find(
            (candidate) => candidate.name === ref.skillName,
          )
        : undefined;
      if (
        row.contentHash === null ||
        row.capabilityMaterializerVersion !== CANOPY_COMPATIBILITY_VERSION ||
        skill === undefined
      ) {
        // The plugin is there; its content is still being rebuilt for this
        // runtime, so the selection waits for it.
        recordUnavailable(
          state,
          `${label} is waiting for its marketplace plugin to be rebuilt; skipped`,
          selected,
          'awaiting_rematerialization',
          'unavailable',
          ref.skillName,
        );
        continue;
      }
      const codexSkillPath = `skills/${skill.path.split('/').at(-1)}`;
      const outcome = await addTreeBackedPluginTrees(
        {
          key: row.pluginKey,
          claudeTreeManifest: filterTreeManifestForSkill(
            row.claudeTreeManifest,
            skill.path,
            '.claude-plugin/plugin.json',
          ),
          codexTreeManifest: filterTreeManifestForSkill(
            row.codexProjectionManifest,
            codexSkillPath,
            '.codex-plugin/plugin.json',
          ),
        },
        {
          claude: `plugins/claude/marketplaces/${marketplaceExternalId}/${row.pluginKey}`,
          codex: `plugins/codex/marketplaces/${marketplaceExternalId}/${row.pluginKey}`,
        },
        state,
        rows,
      );
      noteTreeOutcome(state, selected, outcome, ref.skillName);
      if (outcome.retained > 0) {
        state.resolved.push({
          kind: 'skill',
          ref: `${ref.sourceId}/${ref.skillName}`,
          contentHash: row.contentHash,
        });
      }
      continue;
    }

    recordUnavailable(
      state,
      `${label} has an unknown source; skipped`,
      selected,
      'invalid_ref',
      'unsupported',
    );
  }
}

async function resolvePluginRefs(
  selections: RemoteControlChatTabPluginSelections,
  absences: CapabilityAbsenceLookup,
  state: ProducerState,
  rows: SelectionRows,
  curatedServers: () => Promise<CuratedMcpServerEntry[]>,
  curatedCatalogEnabled: () => Promise<boolean>,
  marketplaceCatalogEnabled: () => Promise<boolean>,
  projectionSnapshotOverride?: CuratedPluginProjectionCatalogSnapshot,
): Promise<void> {
  const checkpoint = {
    skillDrafts: state.skillDrafts.length,
    mcpServers: state.mcpServers.length,
    accountMcpServerKeys: new Set(state.accountMcpServerKeys),
    fileTrees: state.fileTrees.length,
    resolved: state.resolved.length,
    warnings: state.warnings.length,
    skippedMcpServers: state.skippedMcpServers.length,
    unavailable: state.unavailable.length,
    mcpServerOrigins: new Map(state.mcpServerOrigins),
    approxBytes: state.approxBytes,
    materializedTreeBytes: state.materializedTreeBytes,
    materializedTreeEntries: state.materializedTreeEntries,
  };
  let projectionSnapshot = projectionSnapshotOverride;
  let emittedCatalogProjection = false;
  for (const ref of selections.pluginRefs) {
    const label = `plugin "${ref.marketplaceId}/${ref.pluginName}"`;
    const selected = pluginRef(ref.marketplaceId, ref.pluginName, ref.owner);
    if (ref.marketplaceId !== CLOUD_CURATED_PLUGIN_MARKETPLACE_ID) {
      const prefix = 'marketplace:';
      const marketplaceExternalId = ref.marketplaceId.startsWith(prefix)
        ? ref.marketplaceId.slice(prefix.length)
        : '';
      if (!isUuid(marketplaceExternalId)) {
        recordUnavailable(
          state,
          `${label} has an unknown marketplace; skipped`,
          selected,
          'invalid_ref',
          'unsupported',
        );
        continue;
      }
      if (!(await marketplaceCatalogEnabled())) {
        recordCatalogDisabled(
          state,
          label,
          selected,
          await absences.marketplacePlugin(
            marketplaceExternalId,
            ref.pluginName,
          ),
          'cloud marketplaces are disabled',
        );
        continue;
      }
      if (
        ref.pluginName.length > 128 ||
        !isPortableCapabilityBundlePathSegment(ref.pluginName)
      ) {
        recordUnavailable(
          state,
          `${label} has an invalid portable plugin key; skipped`,
          selected,
          'invalid_ref',
          'unsupported',
        );
        continue;
      }
      const row =
        rows.marketplace.find(
          (candidate) =>
            candidate.marketplace.externalId === marketplaceExternalId &&
            candidate.pluginKey === ref.pluginName,
        ) ?? null;
      if (row === null) {
        recordAbsence(
          state,
          `${label} not found or not accessible; skipped`,
          selected,
          await absences.marketplacePlugin(
            marketplaceExternalId,
            ref.pluginName,
          ),
        );
        continue;
      }
      if (typeof row.syncError === 'string') {
        recordUnavailable(
          state,
          `${label} failed marketplace ingest; skipped`,
          selected,
          'marketplace_sync_failed',
          'unavailable',
          row.name,
        );
        continue;
      }
      if (
        row.contentHash === null ||
        row.capabilityMaterializerVersion !== CANOPY_COMPATIBILITY_VERSION
      ) {
        recordUnavailable(
          state,
          `${label} is waiting to be rebuilt; skipped`,
          selected,
          'awaiting_rematerialization',
          'unavailable',
          row.name,
        );
        continue;
      }
      state.resolved.push({
        kind: 'plugin',
        ref: `${ref.marketplaceId}/${row.pluginKey}`,
        contentHash: row.contentHash,
      });
      noteTreeOutcome(
        state,
        selected,
        await addTreeBackedPluginTrees(
          {
            key: row.pluginKey,
            claudeTreeManifest: row.claudeTreeManifest,
            codexTreeManifest: row.codexProjectionManifest,
          },
          {
            claude: `plugins/claude/marketplaces/${marketplaceExternalId}/${row.pluginKey}`,
            codex: `plugins/codex/marketplaces/${marketplaceExternalId}/${row.pluginKey}`,
          },
          state,
          rows,
        ),
        row.name,
      );
      continue;
    }
    if (!(await curatedCatalogEnabled())) {
      recordCatalogDisabled(
        state,
        label,
        selected,
        await absences.curatedPlugin(ref.pluginName),
        'the curated catalog is disabled',
      );
      continue;
    }
    projectionSnapshot ??=
      await loadCuratedPluginProjectionCatalogSnapshot(prisma);
    const row = rows.plugins.get(ref.pluginName);
    if (!row) {
      recordAbsence(
        state,
        `${label} not found or not accessible; skipped`,
        selected,
        await absences.curatedPlugin(ref.pluginName),
      );
      continue;
    }
    const hasCurrentCapabilityArtifacts =
      row.claudeTreeManifest !== null &&
      row.codexTreeManifest !== null &&
      row.capabilityRevisionHash !== null &&
      row.capabilityMaterializerVersion === CANOPY_COMPATIBILITY_VERSION &&
      projectionSnapshot.catalogHash !== null &&
      row.capabilityProjectionCatalogHash === projectionSnapshot.catalogHash;
    const currentCapabilityRevisionHash = hasCurrentCapabilityArtifacts
      ? row.capabilityRevisionHash
      : null;
    state.resolved.push({
      kind: 'plugin',
      ref: `${CLOUD_CURATED_PLUGIN_MARKETPLACE_ID}/${row.key}`,
      contentHash: currentCapabilityRevisionHash ?? row.contentHash,
    });
    if (!hasCurrentCapabilityArtifacts) {
      // Rollout compatibility: missing artifacts and complete artifacts from
      // an older projector both use the previous skills-only behavior until
      // the operator backfill writes the current materializer version.
      recordUnavailable(
        state,
        `plugin "${row.key}" capability artifacts are missing or stale; using inline skills with degraded plugin fidelity`,
        selected,
        'partial',
        'degraded',
        row.name,
      );
      for (const link of row.skills) {
        const preferredName = `${row.key}:${link.curatedSkill.key}`;
        const loaded = await loadCuratedSkillBody(
          link.curatedSkill,
          preferredName,
          state,
        );
        if (loaded)
          addSkillDraft(
            state,
            curatedSkillToDraft(loaded, preferredName, state, {
              ref: selected,
              name: row.name,
            }),
          );
      }
    } else {
      noteTreeOutcome(
        state,
        selected,
        await addCuratedPluginTrees(row, state, rows),
        row.name,
      );
      emittedCatalogProjection = true;
    }
    if (row.mcpServers.length > 0) {
      const servers = await curatedServers();
      const via: SkippedMcpServerVia = {
        kind: 'plugin',
        marketplaceId: CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
        pluginName: row.key,
      };
      for (const link of row.mcpServers) {
        const key = link.curatedMcpServer.key;
        const entry = servers.find((server) => server.key === key);
        if (!entry) {
          // The plugin stays selected; only the server it brings is missing,
          // so the plugin is degraded rather than anything being gone.
          const absence = await absences.curatedMcpServer(key);
          recordUnavailable(
            state,
            `plugin "${row.key}" mcp server "${key}" is not in the curated catalog; skipped`,
            mcpServerRef(key, CLOUD_CURATED_MCP_CONFIG_ID, via),
            absence.reason,
            absence.disposition === 'gone' ? 'degraded' : absence.disposition,
            absence.displayName,
          );
          continue;
        }
        await addCuratedMcpServer(entry, state, via);
      }
    }
  }
  if (
    emittedCatalogProjection &&
    projectionSnapshot !== undefined &&
    !(await isCuratedPluginProjectionCatalogGenerationCurrent(
      prisma,
      projectionSnapshot.catalogGeneration,
    ))
  ) {
    state.skillDrafts.length = checkpoint.skillDrafts;
    state.mcpServers.length = checkpoint.mcpServers;
    state.accountMcpServerKeys = new Set(checkpoint.accountMcpServerKeys);
    state.fileTrees.length = checkpoint.fileTrees;
    state.resolved.length = checkpoint.resolved;
    state.warnings.length = checkpoint.warnings;
    state.skippedMcpServers.length = checkpoint.skippedMcpServers;
    state.unavailable.length = checkpoint.unavailable;
    state.mcpServerOrigins = new Map(checkpoint.mcpServerOrigins);
    state.approxBytes = checkpoint.approxBytes;
    state.materializedTreeBytes = checkpoint.materializedTreeBytes;
    state.materializedTreeEntries = checkpoint.materializedTreeEntries;
    await resolvePluginRefs(
      selections,
      absences,
      state,
      rows,
      curatedServers,
      curatedCatalogEnabled,
      marketplaceCatalogEnabled,
      {
        catalogHash: null,
        catalogGeneration: projectionSnapshot.catalogGeneration,
      },
    );
  }
}

/**
 * Account-enabled resolutions use connected proxy routes only (REG-3037: the
 * bundle names each connected server's web proxy URL, through which a cloud
 * turn's MCP calls reach the vault token). Flag-off resolutions retain the
 * legacy no-auth path and skip a server that needs an account connection,
 * since that account has none to route through. A
 * desktop-only server (REG-3035) is never bundled on either path, not even
 * through a connection made before it was marked: a cloud session cannot use
 * it, and signing in never changes that, so it is not recorded as skipped.
 */
async function addCuratedMcpServer(
  entry: CuratedMcpServerEntry,
  state: ProducerState,
  via: SkippedMcpServerVia,
  configId = CLOUD_CURATED_MCP_CONFIG_ID,
): Promise<void> {
  const warningPrefix = skipWarningPrefix(via);
  const ref = mcpServerRef(entry.key, configId, via);
  if (curatedMcpDesktopOnly(entry)) {
    recordUnavailable(
      state,
      `${warningPrefix}mcp server "${entry.key}" ${MCP_SKIP_DESKTOP_ONLY}`,
      ref,
      'desktop_only',
      'unsupported',
      entry.name,
    );
    return;
  }
  if (RESERVED_BUILT_IN_MCP_SERVER_NAMES.has(entry.key)) {
    recordUnavailable(
      state,
      `${warningPrefix}mcp server "${entry.key}" ${MCP_SKIP_RESERVED_NAME}`,
      ref,
      'invalid_ref',
      'unsupported',
      entry.name,
    );
    return;
  }
  const connections = await state.accountConnections();
  if (connections !== null) {
    // Several accounts of one server (CAN-6226): a server a plugin brings
    // reaches the account the selection picks for it, else the person's
    // default account (CAN-6232); a direct ref its own account, or the
    // default when it names none of them (never for an `acct-*` ref).
    const curated = connections.filter((row) => row.kind === 'CURATED');
    const connection =
      via.kind === 'plugin'
        ? resolvePluginAccountMcpServer(curated, entry.key, state.directMcpRefs)
        : resolveAccountMcpRef(curated, { serverId: entry.key, configId });
    if (
      connection?.status === 'CONNECTED' &&
      connection.enabled &&
      !(await connectionBrandLists(state, connection.id, entry.key))
    ) {
      recordAccountMcpSkip(
        { key: entry.key, configId, via },
        {
          reason: 'needs_reconnect',
          unavailableReason: 'needs_reconnect',
          warning: MCP_SKIP_CONNECTION_BRAND,
        },
        state,
        entry.name,
      );
      return;
    }
    await addAccountMcpServer(
      { key: entry.key, configId, via },
      connection,
      state,
      entry.name,
    );
    return;
  }
  if (curatedMcpServerRequiresConnection(entry)) {
    recordUnavailable(
      state,
      `${warningPrefix}mcp server "${entry.key}" needs an account connection, which isn't available for this account; skipped`,
      ref,
      'connections_unavailable',
      'unavailable',
      entry.name,
    );
    return;
  }
  if (state.mcpServers.some((server) => server.name === entry.key)) {
    return;
  }
  // A server the account turned off stays out even while account
  // connections are off for it, where the URL would bypass the proxy.
  if (curatedMcpServerTurnedOff(await state.storedConnections(), entry.key)) {
    recordAccountMcpSkip(
      { key: entry.key, configId, via },
      {
        reason: 'not_connected',
        unavailableReason: 'turned_off',
        warning: MCP_SKIP_TURNED_OFF,
      },
      state,
      entry.name,
    );
    return;
  }
  chargeApproxBundleBytes(
    state,
    Buffer.byteLength(entry.key, 'utf8') + Buffer.byteLength(entry.url, 'utf8'),
  );
  state.mcpServers.push({ name: entry.key, url: entry.url });
  state.mcpServerOrigins.set(entry.key, { ref, displayName: entry.name });
  state.resolved.push({ kind: 'mcp', ref: entry.key });
}

/**
 * Whether the brand a curated connection was made under lists `serverKey`
 * too: the proxy refuses the connection otherwise, and once that brand is
 * gone (REG-3042). The chat's own brand already listed it to get here. The
 * brands come from the owner's stored connections, read once per build; the
 * answer from the same cached, miss-confirmed catalog the proxy refuses by.
 */
async function connectionBrandLists(
  state: ProducerState,
  connectionId: string,
  serverKey: string,
): Promise<boolean> {
  const brand =
    (await state.storedConnections()).find((row) => row.id === connectionId)
      ?.brandExternalId ?? null;
  if (brand === null) return false;
  if (brand === state.brandExternalId) return true;
  return !(await missingCloudUsableCuratedMcpKeys(brand, [serverKey])).has(
    serverKey,
  );
}

type SkippedMcpServerVia = CapabilityBundleSkippedMcpServer['via'];

/** `plugin "<key>" ` for a server a plugin brings; nothing for a direct one. */
function skipWarningPrefix(via: SkippedMcpServerVia): string {
  return via.kind === 'plugin' ? `plugin "${via.pluginName}" ` : '';
}

/** The account server a selection asks for, and how it asked. */
interface AccountMcpServerRequest {
  readonly key: string;
  readonly configId: string;
  readonly via: SkippedMcpServerVia;
}

interface AccountMcpSkip {
  readonly reason: CapabilityBundleSkippedMcpServer['reason'];
  readonly unavailableReason: Extract<
    CapabilityUnavailableReason,
    'not_connected' | 'needs_reconnect' | 'turned_off'
  >;
  readonly warning: string;
}

/**
 * Why an unusable account server stays out of the bundle. A connection the
 * user turned off is recorded as `not_connected` among the skipped servers,
 * the reason every reader already accepts, and as `turned_off` among the
 * unavailable ones.
 */
function accountMcpSkip(
  connection: AccountConnection | undefined,
): AccountMcpSkip {
  if (connection?.enabled === false)
    return {
      reason: 'not_connected',
      unavailableReason: 'turned_off',
      warning: MCP_SKIP_TURNED_OFF,
    };
  return connection?.status === 'REAUTH_REQUIRED'
    ? {
        reason: 'needs_reconnect',
        unavailableReason: 'needs_reconnect',
        warning: MCP_SKIP_NEEDS_RECONNECT,
      }
    : {
        reason: 'not_connected',
        unavailableReason: 'not_connected',
        warning: MCP_SKIP_NOT_CONNECTED,
      };
}

/**
 * An account server left out of the bundle: the text warning, the skipped
 * server the pre-turn reconcile has always matched connections against
 * (REG-3030), and the unavailability record (REG-3042).
 */
function recordAccountMcpSkip(
  request: AccountMcpServerRequest,
  { reason, unavailableReason, warning }: AccountMcpSkip,
  state: ProducerState,
  displayName?: string,
): void {
  const { key } = request;
  recordUnavailable(
    state,
    `${skipWarningPrefix(request.via)}mcp server "${key}" ${warning}`,
    mcpServerRef(key, request.configId, request.via),
    unavailableReason,
    'unavailable',
    displayName,
  );
  if (
    !state.skippedMcpServers.some(
      (entry) =>
        entry.serverId === key &&
        entry.configId === request.configId &&
        JSON.stringify(entry.via) === JSON.stringify(request.via),
    )
  )
    state.skippedMcpServers.push({
      serverId: key,
      configId: request.configId,
      via: request.via,
      reason,
    });
}

async function addAccountMcpServer(
  request: AccountMcpServerRequest,
  connection: AccountConnection | undefined,
  state: ProducerState,
  displayName?: string,
): Promise<void> {
  const { key } = request;
  if (connection?.status !== 'CONNECTED' || !connection.enabled) {
    recordAccountMcpSkip(
      request,
      accountMcpSkip(connection),
      state,
      displayName ?? connection?.displayName,
    );
    return;
  }
  const routeKey = JSON.stringify([key, connection.configId]);
  if (state.accountMcpServerKeys.has(routeKey)) return;
  // One of several accounts of a connector (CAN-6228): its tools and its
  // approvals name the account (see accountMcpServerNaming).
  const { baseName, account } = accountMcpServerNaming(
    key,
    connection,
    (await state.accountConnections()) ?? [],
  );
  let name = baseName;
  let suffix = 2;
  while (state.mcpServers.some((server) => server.name === name)) {
    name = `${baseName}-${suffix}`;
    suffix += 1;
  }
  const enabledTools = Array.isArray(connection.enabledTools)
    ? [
        ...new Set(
          connection.enabledTools.filter(
            (tool): tool is string => typeof tool === 'string',
          ),
        ),
      ]
    : undefined;
  // The proxy sees the shared broker host, not this brand, so the brand
  // travels signed with the server (REG-3042).
  const brandClaim = mcpProxyBrandClaim(
    connection.routeId,
    state.brandExternalId,
  );
  const server = {
    name,
    url: mcpProxyUrlForRoute(connection.routeId, await state.proxyOrigin(), {
      exactOrigin: state.exactProxyOrigin,
    }),
    headers: { [MCP_PROXY_BRAND_CLAIM_HEADER]: brandClaim },
    displayName:
      account !== undefined
        ? `${displayName ?? connection.displayName} (${account})`
        : (displayName ?? connection.displayName),
    ...(enabledTools ? { enabledTools } : {}),
  };
  chargeApproxBundleBytes(
    state,
    [
      server.name,
      server.url,
      server.displayName,
      MCP_PROXY_BRAND_CLAIM_HEADER,
      brandClaim,
      ...(enabledTools ?? []),
    ].reduce((bytes, value) => bytes + Buffer.byteLength(value, 'utf8'), 0),
  );
  state.accountMcpServerKeys.add(routeKey);
  state.mcpServers.push(server);
  state.mcpServerOrigins.set(name, {
    ref: mcpServerRef(key, request.configId, request.via),
    displayName: server.displayName,
  });
  state.resolved.push({ kind: 'mcp', ref: name, contentHash: connection.id });
}

async function resolveMcpServerRefs(
  selections: RemoteControlChatTabPluginSelections,
  absences: CapabilityAbsenceLookup,
  state: ProducerState,
  curatedServers: () => Promise<CuratedMcpServerEntry[]>,
): Promise<void> {
  const refs = selections.mcpServerRefs ?? [];
  if (refs.length === 0) return;
  const servers = await curatedServers();
  for (const ref of refs) {
    const selected = mcpServerRef(ref.serverId, ref.configId, DIRECT);
    const warning = `mcp server "${ref.serverId}" ${MCP_SKIP_NOT_FOUND}`;
    // Custom servers, and a desktop's own (CAN-6176 reach-back), exist only
    // as account connections; the proxy answers for a desktop that is offline.
    const accountKind = ref.serverId.startsWith('custom:')
      ? 'CUSTOM'
      : isDesktopServerKey(ref.serverId)
        ? 'DESKTOP'
        : null;
    if (accountKind !== null) {
      const connections = await state.accountConnections();
      const connection = connections?.find(
        (row) =>
          row.kind === accountKind &&
          row.serverKey === ref.serverId &&
          row.configId === ref.configId,
      );
      if (connection)
        await addAccountMcpServer(
          {
            key: ref.serverId,
            configId: ref.configId,
            via: DIRECT,
          },
          connection,
          state,
        );
      else if (connections === null)
        // Custom servers exist only as account connections; while those are
        // off for the account, the server is out of reach, not gone.
        recordUnavailable(
          state,
          warning,
          selected,
          'connections_unavailable',
          'unavailable',
        );
      else recordUnavailable(state, warning, selected, 'deleted', 'gone');
      continue;
    }
    const entry = servers.find((server) => server.key === ref.serverId);
    if (!entry) {
      const connectionName = (await state.accountConnections())?.find(
        (row) => row.kind === 'CURATED' && row.serverKey === ref.serverId,
      )?.displayName;
      recordAbsence(
        state,
        warning,
        selected,
        await absences.curatedMcpServer(ref.serverId),
        connectionName,
      );
      continue;
    }
    await addCuratedMcpServer(entry, state, DIRECT, ref.configId);
  }
}

/**
 * Assigns final skill names: sanitize each draft's preferred name, then
 * dedupe collisions deterministically by suffixing `-2`, `-3`, … in stable
 * input order (draft order is selection order, so the same selections always
 * produce the same names).
 */
function nameSkillDrafts(state: ProducerState): CapabilityBundleSkill[] {
  const names = resolveCapabilitySkillNames(state.skillDrafts);
  const skills: CapabilityBundleSkill[] = [];
  for (const [index, draft] of state.skillDrafts.entries()) {
    const name =
      names[index] ?? sanitizeCapabilitySkillName(draft.preferredName);
    skills.push({
      name,
      description: draft.description,
      content: draft.content,
      ...(draft.files === undefined ? {} : { files: draft.files }),
    });
    state.resolved.push(draft.resolved);
  }
  return skills;
}

/** `reservedSlots` keeps room under the server limit for built-in servers. */
function enforceMcpValidationPolicy(
  state: ProducerState,
  reservedSlots: number,
): void {
  const policy = getCapabilityBundleValidationPolicy();
  const retained: CapabilityBundleMcpServer[] = [];
  for (const server of state.mcpServers) {
    const errors = validateCapabilityBundle(
      {
        version: 1,
        instructions: [],
        skills: [],
        mcpServers: [server],
        provenance: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
          mcpServerRefs: [],
          resolved: [],
        },
        warnings: [],
      },
      policy,
    );
    if (errors.length === 0) {
      retained.push(server);
      continue;
    }
    const origin = state.mcpServerOrigins.get(server.name);
    for (const error of errors) {
      if (origin === undefined) state.warnings.push(`${error}; skipped`);
      else
        recordUnavailable(
          state,
          `${error}; skipped`,
          origin.ref,
          'invalid_ref',
          'unsupported',
          origin.displayName,
        );
    }
  }
  // Request parsing admits far more refs than a bundle may carry; drop the
  // overflow deterministically here instead of failing final validation.
  for (const server of retained.splice(
    CAPABILITY_BUNDLE_MAX_MCP_SERVERS - reservedSlots,
  )) {
    const warning = `mcp server "${server.name}" exceeds the ${String(CAPABILITY_BUNDLE_MAX_MCP_SERVERS)}-server bundle limit; skipped`;
    const origin = state.mcpServerOrigins.get(server.name);
    if (origin === undefined) state.warnings.push(warning);
    else
      recordUnavailable(
        state,
        warning,
        origin.ref,
        'limit_exceeded',
        'unavailable',
        origin.displayName,
      );
  }
  const retainedNames = new Set(retained.map((server) => server.name));
  state.mcpServers = retained;
  state.resolved = state.resolved.filter(
    (entry) => entry.kind !== 'mcp' || retainedNames.has(entry.ref),
  );
}

/** Loose name normalization for dependency matching (display vs key names). */
function normalizeDependencyName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Warns when a skill's extracted MCP/plugin dependencies are not satisfied by
 * the bundle. Matching is best-effort by normalized name: extracted names are
 * humanized display names while bundle entries carry catalog keys, so both
 * sides are folded to a lowercase-hyphen form before comparison.
 */
function collectDependencyWarnings(
  skills: CapabilityBundleSkill[],
  state: ProducerState,
): void {
  const mcpNames = new Set(
    state.mcpServers.map((server) => normalizeDependencyName(server.name)),
  );
  const skillAndPluginNames = new Set<string>();
  for (const skill of skills) {
    skillAndPluginNames.add(normalizeDependencyName(skill.name));
  }
  for (const entry of state.resolved) {
    if (entry.kind === 'plugin') {
      const key = entry.ref.split('/').pop() ?? entry.ref;
      skillAndPluginNames.add(normalizeDependencyName(key));
    }
  }

  for (const skill of skills) {
    for (const dependency of extractSkillDependencies(skill.content)) {
      const normalized = normalizeDependencyName(dependency.name);
      if (normalized.length === 0) continue;
      const satisfied =
        dependency.kind === 'mcp'
          ? mcpNames.has(normalized)
          : skillAndPluginNames.has(normalized);
      if (!satisfied) {
        state.warnings.push(
          `skill "${skill.name}" references ${dependency.kind === 'mcp' ? 'MCP server' : 'plugin'} "${dependency.name}" which is not included in the bundle`,
        );
      }
    }
  }
}

/**
 * `refs` with no more than {@link MAX_SELECTION_REFS} distinct refs kept, in
 * order; each later distinct ref is left out once.
 */
function splitAtSelectionLimit<Ref>(
  refs: readonly Ref[],
  identity: (ref: Ref) => string,
): { kept: Ref[]; leftOut: Ref[] } {
  const keptIds = new Set<string>();
  const leftOutIds = new Set<string>();
  const kept: Ref[] = [];
  const leftOut: Ref[] = [];
  for (const ref of refs) {
    const id = identity(ref);
    // One item is resolved once: a person's own ref and an organization's ref
    // of the same item (CAN-6237) share an identity here, and the first one
    // selected is the one its records name.
    if (keptIds.has(id)) continue;
    if (keptIds.size < MAX_SELECTION_REFS) {
      keptIds.add(id);
      kept.push(ref);
    } else if (!leftOutIds.has(id)) {
      leftOutIds.add(id);
      leftOut.push(ref);
    }
  }
  return { kept, leftOut };
}

interface LeftOutRef {
  readonly warning: string;
  readonly ref: CapabilityUnavailableRef;
}

/**
 * The part of a selection the producer resolves: the request parser's
 * per-category limit, applied again. Rebuilt selections (the project defaults
 * plus a chat's own additions) are never parsed as a whole and can exceed
 * it, which would cost catalog reads no parsed request can. The refs past the
 * limit stay in the selection and its provenance, recorded as left out.
 */
function withinSelectionLimit(
  selections: RemoteControlChatTabPluginSelections,
): {
  resolvable: RemoteControlChatTabPluginSelections;
  leftOut: LeftOutRef[];
} {
  const limit = `exceeds the ${String(MAX_SELECTION_REFS)}-ref selection limit; skipped`;
  const skills = splitAtSelectionLimit(
    selections.skillRefs,
    (ref) => `${ref.sourceId}\u0000${ref.skillName}`,
  );
  const plugins = splitAtSelectionLimit(
    selections.pluginRefs,
    (ref) => `${ref.marketplaceId}\u0000${ref.pluginName}`,
  );
  const servers = splitAtSelectionLimit(
    selections.mcpServerRefs ?? [],
    (ref) => `${ref.serverId}\u0000${ref.configId}`,
  );
  return {
    resolvable: {
      ...selections,
      skillRefs: skills.kept,
      pluginRefs: plugins.kept,
      mcpServerRefs: servers.kept,
    },
    leftOut: [
      ...skills.leftOut.map((ref) => ({
        warning: `skill "${ref.sourceId}/${ref.skillName}" ${limit}`,
        ref: skillRef(ref.sourceId, ref.skillName, ref.owner),
      })),
      ...plugins.leftOut.map((ref) => ({
        warning: `plugin "${ref.marketplaceId}/${ref.pluginName}" ${limit}`,
        ref: pluginRef(ref.marketplaceId, ref.pluginName, ref.owner),
      })),
      ...servers.leftOut.map((ref) => ({
        warning: `mcp server "${ref.serverId}" ${limit}`,
        ref: mcpServerRef(ref.serverId, ref.configId, DIRECT),
      })),
    ],
  };
}

/** Computes the formatted digest over the canonical serialization. */
export function computeCapabilityBundleDigest(
  bundle: CapabilityBundleV1,
): string {
  return formatCapabilityBundleDigest(
    createHash('sha256')
      .update(serializeCanonicalCapabilityBundle(bundle), 'utf8')
      .digest('base64url'),
  );
}

/**
 * Resolves one selections snapshot into an immutable, digested capability
 * bundle. Unknown/unusable refs degrade to warnings; a thrown error means the
 * producer built an invalid bundle (a bug), not bad user input — with one
 * deliberate exception: {@link CapabilityBundleTooLargeError}. Per-skill
 * content is capped at 1 MiB elsewhere, but nothing else bounds the SUM
 * across refs, so the {@link MAX_CAPABILITY_BUNDLE_BYTES} ceiling is enforced
 * twice: approximately WHILE the bundle is built (each added entry charges the
 * running total, aborting before further resolved refs are processed), and
 * exactly over the canonical serialization BEFORE the digest is computed —
 * the authoritative backstop that guarantees an over-ceiling bundle is never
 * digested, persisted, or handed to agentic-core.
 */
export async function resolveCapabilityBundle(
  selections: RemoteControlChatTabPluginSelections,
  ctx: CapabilityBundleProducerContext,
  workspace?: CapabilityBundleWorkspaceContext,
): Promise<ResolvedCapabilityBundle> {
  let connectionsPromise: Promise<AccountConnection[] | null> | undefined;
  let storedPromise: Promise<readonly McpConnectionStatusRow[]> | undefined;
  let originPromise: Promise<string> | undefined;
  const state: ProducerState = {
    directMcpRefs: selections.mcpServerRefs ?? [],
    accountConnections: () =>
      (connectionsPromise ??= isGuestPrincipal(ctx.user)
        ? Promise.resolve(null)
        : isMcpAccountConnectionsEnabled(ctx.user).then((enabled) =>
            enabled ? listConnections(ctx.user) : null,
          )),
    storedConnections: () =>
      (storedPromise ??= isGuestPrincipal(ctx.user)
        ? Promise.resolve([])
        : listConnectionStatuses(ctx.user.id)),
    proxyOrigin: () =>
      (originPromise ??=
        ctx.proxyOrigin === undefined
          ? getRequestOrigin().then((url) => url.origin)
          : Promise.resolve(new URL(ctx.proxyOrigin).origin)),
    exactProxyOrigin: ctx.proxyOrigin !== undefined,
    brandExternalId: ctx.brandExternalId,
    skillDrafts: [],
    mcpServers: [],
    accountMcpServerKeys: new Set(),
    fileTrees: [],
    resolved: [],
    warnings: [],
    skippedMcpServers: [],
    unavailable: [],
    mcpServerOrigins: new Map(),
    approxBytes: 0,
    materializedTreeBytes: 0,
    materializedTreeEntries: 0,
    pendingSkillFiles: [],
  };

  // One lazy curated-server catalog read shared by plugin-declared servers
  // and direct mcpServerRefs.
  let curatedServersPromise: Promise<CuratedMcpServerEntry[]> | null = null;
  const curatedServers = (): Promise<CuratedMcpServerEntry[]> => {
    curatedServersPromise ??= listActiveCuratedServers(ctx.brandExternalId);
    return curatedServersPromise;
  };

  // One lazy kill-switch read shared by every curated skill/plugin ref, so
  // selections without curated refs never touch the flag provider.
  let curatedCatalogEnabledPromise: Promise<boolean> | null = null;
  const curatedCatalogEnabled = (): Promise<boolean> => {
    curatedCatalogEnabledPromise ??= isCuratedPluginCatalogEnabled();
    return curatedCatalogEnabledPromise;
  };
  let marketplaceCatalogEnabledPromise: Promise<boolean> | null = null;
  const marketplaceCatalogEnabled = (): Promise<boolean> => {
    marketplaceCatalogEnabledPromise ??= isCloudPluginMarketplacesEnabled();
    return marketplaceCatalogEnabledPromise;
  };

  // `bundleIds` is the deprecated protocol alias for `collectionIds`, which
  // receivers must merge. The live ingress path already normalizes it away
  // (`parsePluginSelectionsInput`), so this only covers callers that hand the
  // producer a raw/replayed selections payload.
  const collectionIds = Array.from(
    new Set([
      ...(selections.collectionIds ?? []),
      ...(selections.bundleIds ?? []),
    ]),
  );
  for (const collectionId of collectionIds) {
    // Cloud collections are not resolvable yet (the catalog serves
    // `collections: []`); recorded in provenance, surfaced as a warning.
    state.warnings.push(
      `collection "${collectionId}" cannot be resolved to cloud capabilities yet; skipped`,
    );
  }

  const { resolvable, leftOut } = withinSelectionLimit(selections);
  const curatedEnabled =
    resolvable.skillRefs.some(
      (ref) => ref.sourceId === CLOUD_CURATED_SKILL_SOURCE_ID,
    ) ||
    resolvable.pluginRefs.some(
      (ref) => ref.marketplaceId === CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
    )
      ? await curatedCatalogEnabled()
      : false;
  const marketplaceEnabled =
    resolvable.skillRefs.some((ref) =>
      ref.sourceId.startsWith('marketplace:'),
    ) ||
    resolvable.pluginRefs.some((ref) =>
      ref.marketplaceId.startsWith('marketplace:'),
    )
      ? await marketplaceCatalogEnabled()
      : false;
  const projectionSnapshot =
    curatedEnabled &&
    resolvable.pluginRefs.some(
      (ref) => ref.marketplaceId === CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
    )
      ? await loadCuratedPluginProjectionCatalogSnapshot(prisma)
      : undefined;
  const rows = await loadSelectionRows(
    resolvable,
    ctx,
    curatedEnabled,
    marketplaceEnabled,
  );

  const absences = createCapabilityAbsenceLookup(
    ctx,
    absenceRefsOf(resolvable, rows),
  );
  await resolveSkillRefs(
    resolvable,
    absences,
    state,
    rows,
    curatedCatalogEnabled,
    marketplaceCatalogEnabled,
  );
  await resolvePluginRefs(
    resolvable,
    absences,
    state,
    rows,
    curatedServers,
    curatedCatalogEnabled,
    marketplaceCatalogEnabled,
    projectionSnapshot,
  );
  await resolveMcpServerRefs(resolvable, absences, state, curatedServers);
  for (const { warning, ref } of leftOut)
    recordUnavailable(state, warning, ref, 'limit_exceeded', 'unavailable');

  const skills = nameSkillDrafts(state);
  // Canopy's own server is never one of the selections: it stays out of the
  // provenance, warnings and records every capability view reads.
  const builtInServer = state.exactProxyOrigin
    ? null
    : await resolveAgentActionsBundleServer(ctx, state.proxyOrigin);
  enforceMcpValidationPolicy(state, builtInServer === null ? 0 : 1);
  collectDependencyWarnings(skills, state);
  const assemble = (): CapabilityBundleV1 => ({
    version: 1,
    // Workspace default agent instructions (REG-2847). They ride the canonical
    // serialization, so changing a workspace's instructions changes the digest
    // — which is exactly what makes the next bundle a distinct, shareable
    // content-addressed row rather than a silent mutation of an existing one.
    // Live delivery is projected from this bundle onto `customInstructions`
    // when the Core session starts.
    instructions: [
      ...(workspace?.instructions ?? []),
      ...(builtInServer === null ? [] : [builtInServer.instructions]),
    ],
    skills,
    mcpServers:
      builtInServer === null
        ? state.mcpServers
        : [builtInServer.server, ...state.mcpServers],
    ...(state.fileTrees.length === 0 ? {} : { fileTrees: state.fileTrees }),
    provenance: {
      collectionIds,
      ...(selections.unresolvedCapabilities?.length
        ? {
            unresolvedCapabilities: selections.unresolvedCapabilities.map(
              (entry) => ({ ...entry }),
            ),
          }
        : {}),
      // Each ref keeps its owner (CAN-6237); a person's own ref has none, so
      // a bundle without organization refs keeps its bytes and digest.
      skillRefs: selections.skillRefs.map((ref) =>
        withSelectionRefOwner(
          { sourceId: ref.sourceId, skillName: ref.skillName },
          ref.owner,
        ),
      ),
      pluginRefs: selections.pluginRefs.map((ref) =>
        withSelectionRefOwner(
          { marketplaceId: ref.marketplaceId, pluginName: ref.pluginName },
          ref.owner,
        ),
      ),
      mcpServerRefs: (selections.mcpServerRefs ?? []).map((ref) => ({
        serverId: ref.serverId,
        configId: ref.configId,
      })),
      resolved: state.resolved,
      ...(state.skippedMcpServers.length === 0
        ? {}
        : { skippedMcpServers: state.skippedMcpServers }),
      // Present whenever there are warnings, even empty: that is what tells
      // this bundle from one built before records existed.
      ...(state.warnings.length === 0
        ? {}
        : { unavailable: state.unavailable }),
      // A gone record holds only for this brand's catalog (REG-3042).
      catalogBrand: ctx.brandExternalId,
    },
    warnings: state.warnings,
  });
  if (state.pendingSkillFiles.length > 0) {
    const measured = Buffer.byteLength(
      serializeCanonicalCapabilityBundle(assemble()),
      'utf8',
    );
    await addSupportingFiles(
      skills,
      state,
      MAX_CAPABILITY_BUNDLE_BYTES - BUNDLE_ENVELOPE_RESERVE_BYTES - measured,
    );
  }

  // Records that may recover carry what their cause depended on, so the
  // pre-turn check rebuilds once it moves and never while it holds.
  if (state.unavailable.some(isRecheckableRecord)) {
    const markers = await currentRecheckMarkers(state.unavailable, {
      brandExternalId: ctx.brandExternalId,
      owner: { user: ctx.user, ownerOrganizationId: ctx.ownerOrganizationId },
    });
    for (const [index, record] of state.unavailable.entries()) {
      const recheck = markers.get(recheckKey(record));
      if (recheck !== undefined)
        state.unavailable[index] = { ...record, recheck };
    }
  }
  const bundle = assemble();

  const errors = validateCapabilityBundle(
    bundle,
    getCapabilityBundleValidationPolicy(),
  );
  if (errors.length > 0) {
    throw new Error(
      `capability bundle producer built an invalid bundle: ${errors.join('; ')}`,
    );
  }

  // The authoritative ceiling check. The construction-time counter above is
  // a strict under-approximation (it skips warnings, provenance, and ALL
  // JSON syntax), so a bundle can pass it and still serialize over the
  // cap — this exact measurement is what decides. The
  // digest is computed over this same serialization, so measuring it here
  // costs nothing extra — and rejecting first guarantees an over-ceiling
  // bundle never even gets a digest a caller could persist.
  const serialized = serializeCanonicalCapabilityBundle(bundle);
  const totalBytes = Buffer.byteLength(serialized, 'utf8');
  if (totalBytes > MAX_CAPABILITY_BUNDLE_BYTES) {
    throw new CapabilityBundleTooLargeError(totalBytes);
  }

  return {
    bundle,
    digest: formatCapabilityBundleDigest(
      createHash('sha256').update(serialized, 'utf8').digest('base64url'),
    ),
    warnings: bundle.warnings,
    unavailable: bundle.provenance.unavailable ?? [],
  };
}
