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

function defaultName(defaultRef: PipelinePluginDefault): string {
  return defaultRef.type === 'skill'
    ? defaultRef.skill_name
    : defaultRef.plugin_name;
}

interface CloudSelections {
  collectionIds: string[];
  skillRefs: { sourceId: string; skillName: string }[];
  pluginRefs: { marketplaceId: string; pluginName: string }[];
  mcpServerRefs: { serverId: string; configId: string }[];
}

export interface ProducedCloudRunBundle {
  readonly digest: string;
  readonly bundle: CapabilityBundleV1;
}

export interface CloudRunCapabilityDeps {
  readonly catalog: () => Promise<CloudRunCapabilityCatalog>;
  readonly produce: (
    selections: CloudSelections,
  ) => Promise<ProducedCloudRunBundle>;
  readonly proxyOrigin: string | null;
}

export const CloudRunCollectionCapabilitiesSchema = z.strictObject({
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

function pluginTreeRoots(match: {
  readonly marketplaceId: string;
  readonly pluginName: string;
}): readonly [claude: string, codex: string] {
  const key = match.marketplaceId.startsWith('marketplace:')
    ? `marketplaces/${match.marketplaceId.slice('marketplace:'.length)}/${match.pluginName}`
    : match.pluginName;
  return [`plugins/claude/${key}`, `plugins/codex/${key}`];
}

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

interface MatchedDefault {
  readonly defaultRef: PipelinePluginDefault;
  readonly match: Exclude<
    CloudPluginDefaultMatch,
    { kind: 'builtin_skill' } | null
  >;
}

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
  return (
    ref.via.kind === 'plugin' &&
    ref.via.marketplaceId === match.marketplaceId &&
    ref.via.pluginName === match.pluginName
  );
}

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
    let kept = matched;
    for (let pass = 0; kept.length > 0; pass += 1) {
      try {
        produced = await deps.produce(selectionsOf(kept));
      } catch (error) {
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

export interface CloudRunCapabilityStore {
  bundles(
    digests: readonly string[],
  ): Promise<ReadonlyMap<string, CapabilityBundleV1>>;
  blobs(sha256s: readonly string[]): Promise<ReadonlyMap<string, Uint8Array>>;
}

export interface CloudRunCapabilityRunner {
  importCapabilities(
    params: WorkerPipelineCapabilitiesImportParams,
    idempotencyKey: string,
  ): Promise<WorkerPipelineCapabilitiesImportResult>;
}

export class CloudRunCapabilitiesMissingError extends Error {
  public constructor() {
    super("This run's plugin collections are no longer stored.");
    this.name = 'CloudRunCapabilitiesMissingError';
  }
}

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

export interface CloudRunCapabilityCaller {
  readonly principalId: string;
  readonly brandId: string;
  readonly runOwner: WorkspaceContext;
}

const USER_PRINCIPAL_PREFIX = 'user:';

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

export const PRISMA_CLOUD_RUN_CAPABILITY_STORE: CloudRunCapabilityStore = {
  async bundles(digests) {
    const { getCapabilityBundleByDigest } =
      await import('@/lib/capabilities/capability-bundle-service');
    const found = new Map<string, CapabilityBundleV1>();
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
