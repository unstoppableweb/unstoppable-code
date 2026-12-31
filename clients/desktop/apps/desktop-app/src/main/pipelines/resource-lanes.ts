import { classifyResourceOwner } from '@canopy/execution-engine/lib/resource-context';
import type { ResourceContextInput } from '@canopy/execution-engine/lib/resource-context-policy';
import {
  parseWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  LanePartitioned,
  composeLanePages,
  type LanePagePosition,
  type ResourceLanePage,
  laneKey,
  lanesForContext,
  type ResourceLane,
} from '@canopy/desktop-shared/lib/resource-lanes';
import type {
  ListSharedPipelinesRequest,
  SharedPipelineSummary,
} from '@canopy/execution-engine/types/pipeline';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { getResourceContextPolicyService } from '../services/resource-context-policy-service';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

export function pipelineResourceContextEnabled(): boolean {
  return organizationProjectsAvailable();
}

export async function pipelineContextSnapshot(): Promise<string> {
  const service = getWorkspaceContextService();
  await service.initialize();
  await service.whenIdle();
  const state = service.getState();
  return JSON.stringify([
    service.accountEpoch(),
    state.revision,
    state.context,
  ]);
}

export async function assertPipelineContextSnapshot(
  snapshot: string,
): Promise<void> {
  if (snapshot !== (await pipelineContextSnapshot()))
    throw new Error('Workflow unavailable (context-mismatch)');
}

export async function pipelineContextAllowed(
  resource: ResourceContextInput['resource'],
): Promise<boolean> {
  if (!pipelineResourceContextEnabled()) return true;
  if (classifyResourceOwner(resource.owner, { strict: true }) === 'unknown')
    return false;
  const decision = await getResourceContextPolicyService().decide({
    resource,
    invocation: {
      mode: 'foreground',
      context: getWorkspaceContextService().getState().context,
    },
  });
  return decision.allow;
}

/** A resource-context refusal, as `assertPipelineContext` and its callers raise them. */
export function isPipelineContextDenial(error: unknown): error is Error {
  return (
    error instanceof Error &&
    /^Workflow unavailable \([a-z-]+\)$/.test(error.message)
  );
}

type PipelineContextTarget = NonNullable<ResourceContextInput['target']>;

/**
 * Resolves the workspace target a pipeline context check reads. A check reads
 * one per call; a caller checking many workflows against one project shares
 * one resolver, so the target is read once for the batch.
 */
export type PipelineContextTargetResolver = (
  projectId: string,
  context: WorkspaceContext,
  executionContext: string | undefined,
) => Promise<PipelineContextTarget>;

async function resolvePipelineContextTarget(
  projectId: string,
  context: WorkspaceContext,
  executionContext: string | undefined,
): Promise<PipelineContextTarget> {
  // Defer the sidebar/catalog graph until target authorization.
  const { resolveWorkspaceTarget, WorkspaceTargetResolutionError } =
    await import('../services/workspace-target');
  try {
    let persistedTarget:
      | {
          workspaceOwner: WorkspaceContext;
          linkedPersonalCandidate: boolean;
        }
      | undefined;
    if (executionContext !== undefined) {
      const { resolveBackgroundWorkspaceTarget } =
        await import('../services/background-execution-context');
      persistedTarget = await resolveBackgroundWorkspaceTarget(projectId);
    }
    return await resolveWorkspaceTarget(projectId, {
      ...persistedTarget,
      ...(context.kind === 'organization'
        ? { organizationId: context.organizationId }
        : {}),
    });
  } catch (error) {
    if (error instanceof WorkspaceTargetResolutionError)
      throw new Error(`Workflow unavailable (${error.reason})`);
    if (executionContext !== undefined)
      throw new Error('Workflow unavailable (unknown-provenance)');
    throw error;
  }
}

/**
 * One resolver for a batch of checks: each distinct project, context and
 * execution context is resolved once, and every check in the batch shares
 * that result or its refusal. Listing a project's workflows used to resolve
 * the same target once per stored workflow, each a full workspace discovery
 * (2026-12-07). Keep a resolver to one batch: it never sees later changes.
 */
export function createPipelineContextTargetResolver(): PipelineContextTargetResolver {
  const targets = new Map<string, Promise<PipelineContextTarget>>();
  return (projectId, context, executionContext) => {
    const key = JSON.stringify([projectId, context, executionContext ?? null]);
    let target = targets.get(key);
    if (!target) {
      target = resolvePipelineContextTarget(
        projectId,
        context,
        executionContext,
      );
      targets.set(key, target);
    }
    return target;
  };
}

export async function assertPipelineContext(
  resource: ResourceContextInput['resource'],
  projectId?: string,
  executionContext?: string,
  resolveTarget: PipelineContextTargetResolver = resolvePipelineContextTarget,
): Promise<void> {
  if (!pipelineResourceContextEnabled()) return;
  if (classifyResourceOwner(resource.owner, { strict: true }) === 'unknown')
    throw new Error('Workflow unavailable (unknown-provenance)');
  const parsedExecutionContext =
    executionContext === undefined
      ? undefined
      : parseWorkspaceContext(executionContext);
  if (executionContext !== undefined && parsedExecutionContext === null)
    throw new Error('Workflow unavailable (unsupported-target)');
  const context =
    parsedExecutionContext ?? getWorkspaceContextService().getState().context;
  const target = projectId
    ? await resolveTarget(projectId, context, executionContext)
    : undefined;
  const decision = await getResourceContextPolicyService().decide({
    resource,
    ...(target ? { target } : {}),
    invocation:
      executionContext === undefined
        ? { mode: 'foreground', context }
        : {
            mode: 'background',
            context,
            executionContext,
          },
  });
  if (!decision.allow)
    throw new Error(`Workflow unavailable (${decision.reason})`);
}

interface Page {
  data: SharedPipelineSummary[];
  nextCursor: string | null;
}
interface Cursor {
  snapshot: string;
  query: string;
  lanes: Record<string, LanePagePosition>;
}
const inventories = new Map<string, LanePartitioned<Page>>();
let currentSnapshot: string | undefined;

function decodeCursor(value: string, snapshot: string, query: string): Cursor {
  const parsed: unknown = JSON.parse(
    Buffer.from(value, 'base64url').toString('utf8'),
  );
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('snapshot' in parsed) ||
    parsed.snapshot !== snapshot ||
    !('query' in parsed) ||
    parsed.query !== query ||
    !('lanes' in parsed) ||
    typeof parsed.lanes !== 'object' ||
    parsed.lanes === null ||
    Array.isArray(parsed.lanes)
  )
    throw new Error('Workflow unavailable (context-mismatch)');
  const lanes: Record<string, LanePagePosition> = {};
  const entries: [string, unknown][] = Object.entries(parsed.lanes);
  for (const [key, cursor] of entries) {
    if (
      typeof cursor !== 'object' ||
      cursor === null ||
      !('cursor' in cursor) ||
      (cursor.cursor !== null && typeof cursor.cursor !== 'string') ||
      !('offset' in cursor) ||
      typeof cursor.offset !== 'number' ||
      !Number.isSafeInteger(cursor.offset) ||
      cursor.offset < 0
    )
      throw new Error('Invalid pipeline cursor');
    lanes[key] = { cursor: cursor.cursor, offset: cursor.offset };
  }
  return { snapshot, query, lanes };
}

/** Each lane keeps its own conditional response, cursor and in-flight request. */
export async function listPipelineLanes(
  params: ListSharedPipelinesRequest,
  fetch: (
    lane: ResourceLane,
    cursor: string | undefined,
    etag: string | null,
  ) => Promise<
    | { status: 'not-modified' }
    | { status: 'fresh'; body: Page; etag: string | null }
  >,
): Promise<Page> {
  const snapshot = await pipelineContextSnapshot();
  if (snapshot !== currentSnapshot) {
    for (const inventory of Array.from(inventories.values())) inventory.clear();
    inventories.clear();
    currentSnapshot = snapshot;
  }
  const query = JSON.stringify([
    params.limit,
    params.q,
    params.triggerType,
    params.createdBy,
  ]);
  const cursor = params.cursor
    ? decodeCursor(params.cursor, snapshot, query)
    : undefined;
  const key = JSON.stringify([query, params.cursor]);
  let inventory = inventories.get(key);
  if (!inventory) {
    if (inventories.size >= 32) {
      for (const previous of Array.from(inventories.values())) previous.clear();
      inventories.clear();
    }
    inventory = new LanePartitioned<Page>();
    inventories.set(key, inventory);
  }
  const partition = inventory;
  const version = {
    account: String(getWorkspaceContextService().accountEpoch()),
    authorization: snapshot,
  };
  const lanes = lanesForContext(
    getWorkspaceContextService().getState().context,
    getWorkspaceContextService().personalOrganizationId?.() ?? null,
  );
  const next: Cursor = { snapshot, query, lanes: {} };
  const pages = await Promise.all(
    lanes.map(
      async (lane): Promise<ResourceLanePage<SharedPipelineSummary>> => {
        const position = cursor?.lanes[laneKey(lane)];
        const laneCursor = position?.cursor;
        if (cursor && position === undefined)
          throw new Error('Invalid pipeline cursor');
        if (cursor && laneCursor === null) {
          return {
            lane,
            position: { cursor: null, offset: 0 },
            data: [],
            nextCursor: null,
          };
        }
        const state = partition.get(lane, version);
        const page = await partition.run(
          lane,
          version,
          async (): Promise<Page> => {
            const result = await fetch(
              lane,
              laneCursor || undefined,
              state.etag ?? null,
            );
            await assertPipelineContextSnapshot(snapshot);
            if (result.status === 'not-modified') {
              if (!state.value)
                throw new Error('Pipeline inventory unavailable');
              return state.value;
            }
            state.etag = result.etag ?? undefined;
            state.cursor = result.body.nextCursor;
            return result.body;
          },
        );
        const allowed = await Promise.all(
          page.data.map(
            async (row): Promise<boolean> =>
              pipelineContextAllowed({ owner: row.owner }),
          ),
        );
        const data = page.data.filter((row, index) => {
          const owner = classifyResourceOwner(row.owner, { strict: false });
          const matchesLane =
            typeof owner === 'object'
              ? lane.kind === 'organization' &&
                owner.organizationId === lane.organizationId
              : lane.kind === 'personal';
          return matchesLane && allowed[index];
        });
        return {
          lane,
          position: position ?? { cursor: '', offset: 0 },
          data,
          nextCursor: page.nextCursor,
        };
      },
    ),
  );
  await assertPipelineContextSnapshot(snapshot);
  const composed = composeLanePages(pages, params.limit ?? 50);
  next.lanes = composed.lanes;
  return {
    data: composed.data,
    nextCursor: Object.values(next.lanes).some((value) => value.cursor !== null)
      ? Buffer.from(JSON.stringify(next)).toString('base64url')
      : null,
  };
}
