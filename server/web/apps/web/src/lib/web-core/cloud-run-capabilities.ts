// A cloud run's plugin collections and model aliases, resolved on the web
// core before the run starts (CAN-6439, cloud pipelines CP-25).
//
// - Each collection's defaults are matched against the run owner's cloud
//   capability catalog, read-only: a built-in `app` skill stays
//   `builtin:app`, which the runner stages with its bundle; a built-in
//   marketplace plugin is the curated catalog's; a GitHub-hosted skill or
//   plugin is the one a cloud marketplace synced from that repository serves.
//   A Codex-native plugin has no cloud catalog. A required default that
//   doesn't match refuses the start (parity R10); an optional one is left
//   out, as desktop leaves out one that isn't installed.
// - Each collection's matched selections become one capability bundle,
//   built with the producer cloud chats use and stored by digest. A required
//   default the bundle could not carry refuses the start too: R6 for an MCP
//   server only a computer can reach, R10 otherwise.
// - The run's start records, per collection, the bundle digest and the
//   snapshot its steps resolve: the bundle's refs (`cloudRunCapabilityPlan`)
//   and the `builtin:app` skills. An inline model alias records its base
//   model and whether it adds a collection; preflight already refused the
//   rest.
// - Before the run's start on each runner incarnation, the run supervisor
//   (CP-19) delivers the bundles with their plugin trees' blobs
//   (`deliverCloudRunCapabilities`, `worker.pipeline.capabilities.import`)
//   and sends the recorded snapshots in the portable start
//   (`cloudRunCapabilityLaunch`).
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Pipeline, PipelinePluginDefault } from '@canopy/pipeline-interop';
import {
  cloudModelAliasOf,
  type CloudRunRefusal,
} from '@canopy/pipeline-interop/cloud-preflight';
import { builtinAppSkillNames } from '@canopy/pipeline-interop/builtin-skills';
import { getPipelinePluginDefaultKey } from '@canopy/pipeline-interop/plugin-defaults';
import {
  capabilityUnavailableDisposition,
  type CapabilityBundleV1,
  type CapabilityUnavailable,
} from '@canopy/protocol/capability-bundle';
import {
  WORKER_PIPELINE_CAPABILITIES_MAX_BYTES,
  WORKER_PIPELINE_CAPABILITY_BLOBS_MAX,
  WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
  type WorkerPipelineCapabilitiesImportParams,
  type WorkerPipelineCapabilitiesImportResult,
  type WorkerPipelineCapabilityDelivery,
  type WorkerPipelinePortableLaunch,
} from '@canopy/protocol/canopy-core';
import {
  cloudRunCapabilityPlan,
  type CloudRunCapabilitySelections,
} from '@canopy/protocol/pipeline-relay';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { CapabilityBundleTooLargeError } from '@/lib/capabilities/cloud-chat-capabilities';

/** The skill source the runner stages with its bundle (`resources/skills`). */
const BUILTIN_APP_SKILL_SOURCE = 'builtin:app';
import {
  matchCloudPluginDefault,
  type CloudPluginDefaultMatch,
  type CloudRunCapabilityCatalog,
} from './cloud-plugin-default-match';

export {
  matchCloudPluginDefault,
  type CloudPluginDefaultMatch,
  type CloudRunCapabilityCatalog,
};

/** A collection default's display name, for its refusal or warning. */
function defaultName(defaultRef: PipelinePluginDefault): string {
  return defaultRef.type === 'skill'
    ? defaultRef.skill_name
    : defaultRef.plugin_name;
}

/** The selections a producer resolves: cloud refs only. */
interface CloudSelections {
  collectionIds: string[];
  skillRefs: { sourceId: string; skillName: string }[];
  pluginRefs: { marketplaceId: string; pluginName: string }[];
  mcpServerRefs: { serverId: string; configId: string }[];
}

/** A bundle the producer built and stored, by digest. */
export interface ProducedCloudRunBundle {
  readonly digest: string;
  readonly bundle: CapabilityBundleV1;
}

/** What the resolution reads and writes, injected so it runs without a database. */
export interface CloudRunCapabilityDeps {
  /** The run owner's capability catalog. */
  readonly catalog: () => Promise<CloudRunCapabilityCatalog>;
  /**
   * Builds the bundle for one collection's selections with the producer
   * cloud chats use, its MCP servers signed for the run's proxy origin, and
   * stores it by digest.
   */
  readonly produce: (
    selections: CloudSelections,
  ) => Promise<ProducedCloudRunBundle>;
  /**
   * The run's AI Credits proxy origin, the only origin the runner lets an
   * MCP server name; null when the run can't have a session.
   */
  readonly proxyOrigin: string | null;
}

/**
 * One collection as the start records it. `snapshot` is what the portable
 * start's `pluginCollectionSnapshots` carries for it.
 */
export const CloudRunCollectionCapabilitiesSchema = z.strictObject({
  /** The bundle the runner installs, or null when the collection has none. */
  digest: z
    .string()
    .regex(/^cb:v1:[A-Za-z0-9_-]{43}$/)
    .nullable(),
  snapshot: z.strictObject({
    selections: z.strictObject({
      collectionIds: z.array(z.string()).max(0),
      skillRefs: z
        .array(z.strictObject({ sourceId: z.string(), skillName: z.string() }))
        .max(512),
      pluginRefs: z
        .array(
          z.strictObject({ marketplaceId: z.string(), pluginName: z.string() }),
        )
        .max(512),
      mcpServerRefs: z.array(z.never()).max(0),
    }),
    missingOptionalDefaults: z
      .array(z.strictObject({ defaultKey: z.string(), warning: z.string() }))
      .max(256),
    unresolvedRequiredDefaults: z.array(z.never()).max(0),
  }),
});

/** What a cloud run's start records of its collections and aliases. */
export const CloudRunCapabilitiesSchema = z.strictObject({
  collections: z
    .record(z.string().min(1).max(256), CloudRunCollectionCapabilitiesSchema)
    .refine((collections) => Object.keys(collections).length <= 32),
  modelAliases: z
    .record(
      z.string().min(1).max(256),
      z.strictObject({
        base: z.string().min(1).max(512),
        plugins: z.boolean(),
      }),
    )
    .refine((aliases) => Object.keys(aliases).length <= 256),
});
export type CloudRunCapabilities = z.output<typeof CloudRunCapabilitiesSchema>;

/** The resolution: what to record, or why the start is refused. */
export type CloudRunCapabilityResolution =
  | { readonly ok: true; readonly capabilities: CloudRunCapabilities | null }
  | { readonly ok: false; readonly refusals: readonly CloudRunRefusal[] };

const R10_ALTERNATIVE =
  'Install it from a marketplace or share it so it has a shareable reference, or run the workflow on This computer.';
const R6_ALTERNATIVE =
  'Connect it as an account MCP connection, or use a plugin that ships the server, or run the workflow on This computer.';

function r10(name: string): CloudRunRefusal {
  return {
    reason: 'plugin_collections',
    parityId: 'R10',
    message: `${name} is installed only on this computer. ${R10_ALTERNATIVE}`,
  };
}

function r6(name: string): CloudRunRefusal {
  return {
    reason: 'plugin_collections',
    parityId: 'R6',
    message: `${name} is set up only on this computer. ${R6_ALTERNATIVE}`,
  };
}

/** Where the producer roots a matched plugin's Claude and Codex trees. */
function pluginTreeRoots(match: {
  readonly marketplaceId: string;
  readonly pluginName: string;
}): readonly [claude: string, codex: string] {
  const key = match.marketplaceId.startsWith('marketplace:')
    ? `marketplaces/${match.marketplaceId.slice('marketplace:'.length)}/${match.pluginName}`
    : match.pluginName;
  return [`plugins/claude/${key}`, `plugins/codex/${key}`];
}

/**
 * Whether a matched plugin, or a skill a marketplace plugin's trees carry,
 * reaches a Claude step: its Claude tree is in the bundle, or it has no tree
 * at all and nothing of it is degraded (a plugin that ships none). One left
 * with only its Codex tree does not, since the host loads plugins in Claude
 * steps only, and neither does a degraded one with no tree: the curated
 * catalog's skills-only fallback may carry none of its content, and the
 * bundle can't tell which inlined skills or servers are the plugin's.
 */
function claudeUsable(
  bundle: CapabilityBundleV1,
  match: Exclude<CloudPluginDefaultMatch, { kind: 'builtin_skill' } | null>,
  degraded: boolean,
): boolean {
  let owner: { marketplaceId: string; pluginName: string };
  if (match.kind === 'plugin') owner = match;
  else if (match.pluginName === undefined) return true;
  else owner = { marketplaceId: match.sourceId, pluginName: match.pluginName };
  const [claude, codex] = pluginTreeRoots(owner);
  const roots = new Set((bundle.fileTrees ?? []).map((tree) => tree.root));
  return roots.has(claude) || (!roots.has(codex) && !degraded);
}

function sameOrigin(url: string, origin: string | null): boolean {
  if (origin === null) return false;
  try {
    return new URL(url).origin === new URL(origin).origin;
  } catch {
    return false;
  }
}

/** The producer selections for a collection's matched defaults. */
function selectionsOf(matched: readonly MatchedDefault[]): CloudSelections {
  const selections: CloudSelections = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  for (const { match } of matched) {
    if (match.kind === 'skill') {
      if (
        !selections.skillRefs.some(
          (ref) =>
            ref.sourceId === match.sourceId &&
            ref.skillName === match.skillName,
        )
      )
        selections.skillRefs.push({
          sourceId: match.sourceId,
          skillName: match.skillName,
        });
    } else if (
      !selections.pluginRefs.some(
        (ref) =>
          ref.marketplaceId === match.marketplaceId &&
          ref.pluginName === match.pluginName,
      )
    )
      selections.pluginRefs.push({
        marketplaceId: match.marketplaceId,
        pluginName: match.pluginName,
      });
  }
  return selections;
}

/** What the produced bundle means for one matched default. */
type DefaultVerdict =
  | { readonly kind: 'kept'; readonly entry: MatchedDefault }
  | {
      readonly kind: 'refused';
      readonly entry: MatchedDefault;
      readonly refusal: CloudRunRefusal;
    }
  | {
      readonly kind: 'missing';
      readonly entry: MatchedDefault;
      readonly missing: { defaultKey: string; warning: string };
    };

/**
 * Judges each matched default against the bundle the producer built: a
 * required one the cloud can't provide is refused (R6 for a server only a
 * computer reaches, R10 otherwise), an optional one is missing.
 */
function judgeDefaults(
  bundle: CapabilityBundleV1,
  matched: readonly MatchedDefault[],
  collectionName: string,
): DefaultVerdict[] {
  return matched.map((entry): DefaultVerdict => {
    const { defaultRef, match } = entry;
    const records = (bundle.provenance.unavailable ?? []).filter((record) =>
      concerns(record, match),
    );
    // desktop_only marks a server the plugin brings that only a computer
    // reaches; the producer leaves that server out and keeps the plugin.
    const desktopOnly = records.find(
      (record) => record.reason === 'desktop_only',
    );
    const missing =
      records.find(
        (record) => capabilityUnavailableDisposition(record) !== 'degraded',
      ) ?? records[0];
    if (desktopOnly !== undefined) {
      const name = desktopOnly.displayName ?? defaultName(defaultRef);
      return defaultRef.required
        ? { kind: 'refused', entry, refusal: r6(name) }
        : {
            kind: 'missing',
            entry,
            missing: {
              defaultKey: getPipelinePluginDefaultKey(defaultRef),
              warning: `${name} is set up only on this computer, so cloud runs leave it out.`,
            },
          };
    }
    if (
      (missing !== undefined &&
        capabilityUnavailableDisposition(missing) !== 'degraded') ||
      !claudeUsable(bundle, match, missing !== undefined)
    ) {
      const name = missing?.displayName ?? defaultName(defaultRef);
      return defaultRef.required
        ? { kind: 'refused', entry, refusal: r10(name) }
        : {
            kind: 'missing',
            entry,
            missing: {
              defaultKey: getPipelinePluginDefaultKey(defaultRef),
              warning: `${name} is optional for "${collectionName}" but is not available in the cloud.`,
            },
          };
    }
    return { kind: 'kept', entry };
  });
}

/** A collection default and the cloud selection it made. */
interface MatchedDefault {
  readonly defaultRef: PipelinePluginDefault;
  readonly match: Exclude<
    CloudPluginDefaultMatch,
    { kind: 'builtin_skill' } | null
  >;
}

/**
 * The bundle carries one tree per marketplace plugin, rooted at the plugin,
 * whichever skills select it, and two selections rooted at one plugin would
 * collide there. So a skill whose plugin the collection also selects, or one
 * of several skills it names from one plugin, selects that plugin instead:
 * the step gets the whole plugin, as on a computer that installs it.
 */
function withSharedPluginTrees(
  matched: readonly MatchedDefault[],
): MatchedDefault[] {
  const keyOf = (marketplaceId: string, pluginName: string) =>
    JSON.stringify([marketplaceId, pluginName]);
  const selected = new Set<string>();
  const skillCount = new Map<string, number>();
  for (const { match } of matched) {
    if (match.kind === 'plugin')
      selected.add(keyOf(match.marketplaceId, match.pluginName));
    else if (match.pluginName !== undefined) {
      const key = keyOf(match.sourceId, match.pluginName);
      skillCount.set(key, (skillCount.get(key) ?? 0) + 1);
    }
  }
  return matched.map((entry) => {
    const { match } = entry;
    if (match.kind !== 'skill' || match.pluginName === undefined) return entry;
    const key = keyOf(match.sourceId, match.pluginName);
    if (!selected.has(key) && (skillCount.get(key) ?? 0) < 2) return entry;
    return {
      ...entry,
      match: {
        kind: 'plugin',
        marketplaceId: match.sourceId,
        pluginName: match.pluginName,
      },
    };
  });
}

/** Whether a bundle's unavailability record is about `match`, the selection a default made. */
function concerns(
  record: CapabilityUnavailable,
  match: Exclude<CloudPluginDefaultMatch, { kind: 'builtin_skill' } | null>,
): boolean {
  const { ref } = record;
  if (match.kind === 'skill')
    return (
      ref.kind === 'skill' &&
      ref.via.kind === 'direct' &&
      ref.sourceId === match.sourceId &&
      ref.skillName === match.skillName
    );
  if (ref.kind === 'plugin' && ref.via.kind === 'direct')
    return (
      ref.marketplaceId === match.marketplaceId &&
      ref.pluginName === match.pluginName
    );
  // A server the plugin brings: the plugin degrades, unless only a computer
  // can reach it, which the run must not pretend to have.
  return (
    ref.via.kind === 'plugin' &&
    ref.via.marketplaceId === match.marketplaceId &&
    ref.via.pluginName === match.pluginName
  );
}

/**
 * Resolves a cloud run's plugin collections and model aliases before its
 * start. Every declared collection resolves, used or not, as the pipeline
 * host requires of a launch (`classifyDaemonPipeline`). Nothing is recorded
 * when a refusal comes back.
 */
export async function resolveCloudRunCapabilities(
  pipeline: Pick<Pipeline, 'plugin_collections' | 'model_aliases'>,
  deps: CloudRunCapabilityDeps,
): Promise<CloudRunCapabilityResolution> {
  const modelAliases: CloudRunCapabilities['modelAliases'] = {};
  for (const alias of pipeline.model_aliases ?? []) {
    const resolved = cloudModelAliasOf(pipeline, alias.id);
    if (resolved)
      modelAliases[alias.id.trim()] = {
        base: resolved.base,
        plugins: resolved.pluginCollectionId !== undefined,
      };
  }
  const collections = pipeline.plugin_collections ?? [];
  if (collections.length === 0)
    return {
      ok: true,
      capabilities:
        Object.keys(modelAliases).length === 0
          ? null
          : { collections: {}, modelAliases },
    };
  const catalog = await deps.catalog();
  const refusals: CloudRunRefusal[] = [];
  const recorded: CloudRunCapabilities['collections'] = {};
  // What the run's one delivery carries, which the runner bounds.
  const delivered = { blobs: new Map<string, number>(), bundleBytes: 0 };
  for (const collection of collections) {
    const id = collection.id.trim();
    const builtinSkills: { sourceId: string; skillName: string }[] = [];
    let matched: MatchedDefault[] = [];
    const missingOptionalDefaults: { defaultKey: string; warning: string }[] =
      [];
    for (const defaultRef of collection.defaults) {
      const match = matchCloudPluginDefault(defaultRef, catalog);
      const name = defaultName(defaultRef);
      if (match === null) {
        if (defaultRef.required) refusals.push(r10(name));
        else
          missingOptionalDefaults.push({
            defaultKey: getPipelinePluginDefaultKey(defaultRef),
            warning: `${name} is optional for "${collection.name}" but is not available in the cloud.`,
          });
        continue;
      }
      if (match.kind === 'builtin_skill') {
        if (!builtinSkills.some((skill) => skill.skillName === match.skillName))
          builtinSkills.push({
            sourceId: BUILTIN_APP_SKILL_SOURCE,
            skillName: match.skillName,
          });
        continue;
      }
      matched.push({ defaultRef, match });
    }
    matched = withSharedPluginTrees(matched);
    let produced: ProducedCloudRunBundle | null = null;
    // An optional default the cloud leaves out is left out of the bundle
    // too, so the snapshot steps resolve matches what the record says: the
    // collection is produced again without it, once.
    let kept = matched;
    for (let pass = 0; kept.length > 0; pass += 1) {
      try {
        produced = await deps.produce(selectionsOf(kept));
      } catch (error) {
        // Too much content is the workflow's to change, not a failed read.
        if (!(error instanceof CapabilityBundleTooLargeError)) throw error;
        refusals.push({
          reason: 'plugin_collections',
          parityId: 'R10',
          message: `"${collection.name}" carries more plugin and skill content than a cloud run takes. Remove some of its defaults, or run the workflow on This computer.`,
        });
        produced = null;
        break;
      }
      const verdicts = judgeDefaults(produced.bundle, kept, collection.name);
      const leftOut = verdicts.filter((verdict) => verdict.kind === 'missing');
      if (leftOut.length > 0 && pass === 0) {
        for (const verdict of leftOut)
          missingOptionalDefaults.push(verdict.missing);
        kept = kept.filter(
          (entry) => !leftOut.some((verdict) => verdict.entry === entry),
        );
        produced = null;
        continue;
      }
      for (const verdict of verdicts)
        if (verdict.kind === 'refused') refusals.push(verdict.refusal);
        else if (verdict.kind === 'missing')
          missingOptionalDefaults.push(verdict.missing);
      // The runner installs a bundle only when every MCP server sits behind
      // the run's proxy (P9); one elsewhere, such as a curated server
      // resolved without account connections, can't reach a cloud run.
      for (const server of produced.bundle.mcpServers)
        if (!sameOrigin(server.url, deps.proxyOrigin))
          refusals.push(r6(server.displayName ?? server.name));
      delivered.bundleBytes += Buffer.byteLength(
        JSON.stringify(produced.bundle),
        'utf8',
      );
      for (const [sha256, size] of deliveredBlobsOf(
        produced.digest,
        produced.bundle,
      ))
        delivered.blobs.set(sha256, size);
      break;
    }
    const planned: CloudRunCapabilitySelections | null = produced
      ? cloudRunCapabilityPlan(produced.digest, produced.bundle).selections
      : null;
    recorded[id] = {
      digest: produced?.digest ?? null,
      snapshot: {
        selections: {
          collectionIds: [],
          skillRefs: [...builtinSkills, ...(planned?.skillRefs ?? [])],
          pluginRefs: planned?.pluginRefs ?? [],
          mcpServerRefs: [],
        },
        missingOptionalDefaults,
        unresolvedRequiredDefaults: [],
      },
    };
  }
  // Collections that each fit can still add up to a delivery the runner
  // refuses; base64 makes each blob a third larger.
  let deliveryBytes = delivered.bundleBytes;
  for (const size of delivered.blobs.values())
    deliveryBytes += Math.ceil(size / 3) * 4 + 128;
  if (
    delivered.blobs.size > WORKER_PIPELINE_CAPABILITY_BLOBS_MAX ||
    deliveryBytes > WORKER_PIPELINE_CAPABILITIES_MAX_BYTES
  )
    refusals.push({
      reason: 'plugin_collections',
      parityId: 'R10',
      message:
        "This workflow's plugin collections carry more files than a cloud run takes. Remove some of their defaults, or run the workflow on This computer.",
    });
  if (refusals.length > 0) return { ok: false, refusals };
  return { ok: true, capabilities: { collections: recorded, modelAliases } };
}

/** What the portable start carries of a run's recorded capabilities. */
export function cloudRunCapabilityLaunch(
  capabilities: CloudRunCapabilities | undefined,
): Pick<
  WorkerPipelinePortableLaunch,
  'pluginCollectionSnapshots' | 'modelAliasResolutions'
> {
  if (capabilities === undefined) return {};
  const snapshots = Object.fromEntries(
    Object.entries(capabilities.collections).map(([id, { snapshot }]) => [
      id,
      snapshot,
    ]),
  );
  return {
    ...(Object.keys(snapshots).length > 0 && {
      pluginCollectionSnapshots: snapshots,
    }),
    ...(Object.keys(capabilities.modelAliases).length > 0 && {
      modelAliasResolutions: capabilities.modelAliases,
    }),
  };
}

/** The bundles a run's start recorded, each once. */
export function cloudRunCapabilityDigests(
  capabilities: CloudRunCapabilities | undefined,
): string[] {
  return [
    ...new Set(
      Object.values(capabilities?.collections ?? {}).flatMap(({ digest }) =>
        digest === null ? [] : [digest],
      ),
    ),
  ];
}

/** Where a delivery reads stored bundles and blobs. */
export interface CloudRunCapabilityStore {
  /** The stored bundle for each digest; a missing one is absent. */
  bundles(
    digests: readonly string[],
  ): Promise<ReadonlyMap<string, CapabilityBundleV1>>;
  /** Each blob's content by SHA-256; a missing one is absent. */
  blobs(sha256s: readonly string[]): Promise<ReadonlyMap<string, Uint8Array>>;
}

/** The calls a delivery makes on the run's runner. */
export interface CloudRunCapabilityRunner {
  importCapabilities(
    params: WorkerPipelineCapabilitiesImportParams,
    idempotencyKey: string,
  ): Promise<WorkerPipelineCapabilitiesImportResult>;
}

/** A recorded bundle or blob is gone from storage: the run can't start as recorded. */
export class CloudRunCapabilitiesMissingError extends Error {
  public constructor() {
    super("This run's plugin collections are no longer stored.");
    this.name = 'CloudRunCapabilitiesMissingError';
  }
}

/** The blobs a bundle's delivery carries, by SHA-256 with their sizes: those its planned plugin trees name. */
function deliveredBlobsOf(
  digest: string,
  bundle: CapabilityBundleV1,
): Map<string, number> {
  const plan = cloudRunCapabilityPlan(digest, bundle);
  const roots = new Set(
    plan.plugins.flatMap((plugin) =>
      [plugin.claudeRoot, plugin.codexRoot].filter(
        (root): root is string => root !== undefined,
      ),
    ),
  );
  const blobs = new Map<string, number>();
  for (const tree of bundle.fileTrees ?? [])
    if (roots.has(tree.root))
      for (const entry of tree.entries) blobs.set(entry.sha256, entry.size);
  return blobs;
}

/** The delivery document's bytes for `digests`: every bundle and the blobs its plugin trees name. */
export async function cloudRunCapabilityDelivery(
  digests: readonly string[],
  store: CloudRunCapabilityStore,
): Promise<Uint8Array> {
  const bundles = await store.bundles(digests);
  const document: WorkerPipelineCapabilityDelivery = {
    version: 1,
    bundles: [],
    blobs: [],
  };
  const wanted = new Set<string>();
  for (const digest of digests) {
    const bundle = bundles.get(digest);
    if (bundle === undefined) throw new CloudRunCapabilitiesMissingError();
    document.bundles.push({ digest, bundle });
    for (const sha256 of deliveredBlobsOf(digest, bundle).keys())
      wanted.add(sha256);
  }
  if (wanted.size > WORKER_PIPELINE_CAPABILITY_BLOBS_MAX)
    throw new RangeError("This run's plugin collections carry too many files.");
  const blobs = await store.blobs([...wanted]);
  for (const sha256 of wanted) {
    const content = blobs.get(sha256);
    if (content === undefined) throw new CloudRunCapabilitiesMissingError();
    document.blobs.push({
      sha256,
      content: Buffer.from(content).toString('base64'),
    });
  }
  const bytes = Buffer.from(JSON.stringify(document), 'utf8');
  if (bytes.byteLength > WORKER_PIPELINE_CAPABILITIES_MAX_BYTES)
    throw new RangeError("This run's plugin collections are too large.");
  return bytes;
}

/**
 * Delivers a run's recorded bundles to its runner before the run's start on
 * this incarnation (CP-19 calls it on each one). Answers once the runner
 * installed them; a run with none sends nothing.
 */
export async function deliverCloudRunCapabilities(
  runner: CloudRunCapabilityRunner,
  capabilities: CloudRunCapabilities | undefined,
  store: CloudRunCapabilityStore,
): Promise<{ readonly delivered: number }> {
  const digests = cloudRunCapabilityDigests(capabilities);
  if (digests.length === 0) return { delivered: 0 };
  const bytes = await cloudRunCapabilityDelivery(digests, store);
  const delivery = {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    byteSize: bytes.byteLength,
  };
  const requestId = randomUUID();
  let offset = 0;
  // A document is never empty, so at least one chunk is sent.
  for (;;) {
    const end = Math.min(
      offset + WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
      bytes.byteLength,
    );
    const result = await runner.importCapabilities(
      {
        requestId,
        delivery,
        offset,
        chunk: Buffer.from(bytes.subarray(offset, end)).toString('base64'),
      },
      `${requestId}:${String(offset)}`,
    );
    if (result.complete) return { delivered: digests.length };
    if (end >= bytes.byteLength)
      throw new RangeError(
        "The runner did not finish installing this run's plugin collections.",
      );
    offset = end;
  }
}

// ---------------------------------------------------------------------------
// The database-backed sources, loaded on first use: the catalog and the
// producer load the capability stack, which the run service's other callers
// never need.
// ---------------------------------------------------------------------------

/** Who a run's capabilities are resolved as: the starter, for the run owner. */
export interface CloudRunCapabilityCaller {
  /** `user:<externalId>`. */
  readonly principalId: string;
  readonly brandId: string;
  readonly runOwner: WorkspaceContext;
}

const USER_PRINCIPAL_PREFIX = 'user:';

/** A caller the producer can't build as: the start can't resolve its collections. */
export class CloudRunCapabilityCallerError extends Error {
  public constructor() {
    super('The run owner could not be resolved.');
    this.name = 'CloudRunCapabilityCallerError';
  }
}

async function capabilityStack() {
  const [producer, store, catalog, session, routes, { prisma }] =
    await Promise.all([
      import('@/lib/capabilities/capability-bundle-producer'),
      import('@/lib/capabilities/capability-bundle-service'),
      import('@/lib/capabilities/capability-catalog-service'),
      import('@/lib/plans/plan-web-session'),
      import('./cloud-run-model-routes'),
      import('@/lib/prisma'),
    ]);
  return { producer, store, catalog, session, routes, prisma };
}

/** `owner/repo` of a marketplace's stored GitHub source, or undefined. */
function githubRepoOf(sourceSpec: unknown): string | undefined {
  if (typeof sourceSpec !== 'object' || sourceSpec === null) return undefined;
  const type: unknown = Reflect.get(sourceSpec, 'type');
  const owner: unknown = Reflect.get(sourceSpec, 'owner');
  const repo: unknown = Reflect.get(sourceSpec, 'repo');
  return type === 'github' &&
    typeof owner === 'string' &&
    typeof repo === 'string'
    ? `${owner}/${repo}`
    : undefined;
}

const MARKETPLACE_SOURCE_PREFIX = 'marketplace:';

/** The run owner's catalog, as the matching reads it. */
async function catalogOf(
  stack: Awaited<ReturnType<typeof capabilityStack>>,
  brandId: string,
  response: Awaited<
    ReturnType<
      Awaited<
        ReturnType<typeof capabilityStack>
      >['catalog']['buildCapabilityCatalog']
    >
  >,
): Promise<CloudRunCapabilityCatalog> {
  const members = new Map<string, string[]>();
  for (const entry of response.catalog.entries ?? []) {
    const ref = entry.selectionRef;
    if (ref?.type !== 'marketplace-plugin' || entry.state !== 'available')
      continue;
    members.set(
      `${ref.marketplaceId}/${ref.pluginName}`,
      (entry.memberInventory?.skills ?? []).map((skill) => skill.name),
    );
  }
  const externalIds = [
    ...new Set(
      response.catalog.plugins.flatMap(({ marketplaceId }) =>
        marketplaceId.startsWith(MARKETPLACE_SOURCE_PREFIX)
          ? [marketplaceId.slice(MARKETPLACE_SOURCE_PREFIX.length)]
          : [],
      ),
    ),
  ];
  const repos = new Map<string, string>();
  if (externalIds.length > 0)
    for (const row of await stack.prisma.pluginMarketplace.findMany({
      where: { externalId: { in: externalIds } },
      select: { externalId: true, sourceSpec: true },
    })) {
      const repo = githubRepoOf(row.sourceSpec);
      if (repo !== undefined)
        repos.set(`${MARKETPLACE_SOURCE_PREFIX}${row.externalId}`, repo);
    }
  return {
    builtinSkills: builtinAppSkillNames(brandId),
    skills: response.catalog.skills.map(({ sourceId, skillName }) => ({
      sourceId,
      skillName,
    })),
    plugins: response.catalog.plugins.map((plugin) => {
      const marketplaceRepo = repos.get(plugin.marketplaceId);
      return {
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.pluginName,
        ...(marketplaceRepo !== undefined && { marketplaceRepo }),
        skills:
          members.get(`${plugin.marketplaceId}/${plugin.pluginName}`) ?? [],
      };
    }),
  };
}

/**
 * Resolves a cloud run's collections and aliases as `caller` for its run
 * owner: the owner's catalog, bundles built against the owner's lanes and
 * signed for the run's proxy origin, each stored by digest.
 */
export async function resolveCloudRunCapabilitiesFor(
  caller: CloudRunCapabilityCaller,
  pipeline: Pick<Pipeline, 'plugin_collections' | 'model_aliases'>,
): Promise<CloudRunCapabilityResolution> {
  if (!(pipeline.plugin_collections?.length ?? 0))
    return resolveCloudRunCapabilities(pipeline, {
      catalog: () => Promise.reject(new Error('No collections to match.')),
      produce: () => Promise.reject(new Error('No collections to build.')),
      proxyOrigin: null,
    });
  if (!caller.principalId.startsWith(USER_PRINCIPAL_PREFIX))
    throw new CloudRunCapabilityCallerError();
  const stack = await capabilityStack();
  const row = await stack.prisma.user.findUnique({
    where: {
      externalId: caller.principalId.slice(USER_PRINCIPAL_PREFIX.length),
    },
    select: { id: true },
  });
  const user =
    row === null ? null : await stack.session.getCanopyApiUserById(row.id);
  if (user === null) throw new CloudRunCapabilityCallerError();
  let ownerOrganizationId: number | null = null;
  if (caller.runOwner.kind === 'organization') {
    const organization = await stack.prisma.organization.findUnique({
      where: { externalId: caller.runOwner.organizationId },
      select: { id: true },
    });
    if (organization === null) throw new CloudRunCapabilityCallerError();
    ownerOrganizationId = organization.id;
  }
  const proxyOrigin = stack.routes.cloudRunProxyOrigin();
  return resolveCloudRunCapabilities(pipeline, {
    // The owner's lanes only, as the producer reads them: a catalog row of
    // another organization the starter belongs to never matches.
    catalog: async () =>
      catalogOf(
        stack,
        caller.brandId,
        await stack.catalog.buildCapabilityCatalog(user, caller.brandId, {
          ownerOrganizationId,
          ...(ownerOrganizationId === null && { ownerUserId: user.id }),
        }),
      ),
    produce: async (selections) => {
      const { bundle, digest } = await stack.producer.resolveCapabilityBundle(
        selections,
        {
          user,
          brandExternalId: caller.brandId,
          ownerOrganizationId,
          ...(ownerOrganizationId === null && { ownerUserId: user.id }),
          ...(proxyOrigin !== null && { proxyOrigin }),
        },
      );
      await stack.store.getOrCreateCapabilityBundle({
        bundle,
        digest,
        userId: user.id,
      });
      return { bundle, digest };
    },
    proxyOrigin,
  });
}

/** Stored bundles and blobs, as a delivery reads them. */
export const PRISMA_CLOUD_RUN_CAPABILITY_STORE: CloudRunCapabilityStore = {
  async bundles(digests) {
    const { getCapabilityBundleByDigest } =
      await import('@/lib/capabilities/capability-bundle-service');
    const found = new Map<string, CapabilityBundleV1>();
    // Pipelines have no admitted memory chat identity; sealed reads refuse.
    for (const digest of new Set(digests)) {
      const stored = await getCapabilityBundleByDigest(digest);
      if (stored !== null) found.set(digest, stored.bundle);
    }
    return found;
  },
  async blobs(sha256s) {
    const { prisma } = await import('@/lib/prisma');
    const rows = await prisma.capabilityBlob.findMany({
      where: { sha256: { in: [...sha256s] } },
      select: { sha256: true, content: true },
    });
    return new Map(rows.map((row) => [row.sha256, row.content]));
  },
};
