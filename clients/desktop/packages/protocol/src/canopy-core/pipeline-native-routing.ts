import { z } from 'zod';
import { PipelineRunOwnerSchema } from './pipeline-values';

const id = z.string().min(1).max(512);
const dependency = z.enum(['absent', 'required', 'unknown']);
const route = z.strictObject({
  harness: z.enum(['claude', 'codex']),
  selection: id.nullable(),
  requestModel: id,
  runtimeModel: id,
  source: z.enum([
    'claude-managed',
    'codex-managed',
    'ai-gateway',
    'ollama',
    'unknown',
  ]),
  effectiveRoute: z.enum([
    'native',
    'ai-credits',
    'gateway',
    'account-proxy',
    'ollama',
    'unknown',
  ]),
  authentication: z.enum(['vendor-profile', 'explicit-environment', 'unknown']),
});

const routeGateway = z.strictObject({
  variant: z.enum(['account', 'device']),
  organizationId: id,
  gatewayId: id.optional(),
});
const evidenceRoute = route.extend({
  gateway: routeGateway.optional(),
});

export const WORKER_PIPELINE_PACKAGE_START_REVISION = 3;
export const WORKER_PIPELINE_PROJECT_FOLDER_START_REVISION = 4;
export const WORKER_PIPELINE_EXTENDED_PROJECT_FOLDER_START_REVISION = 11;
export const WORKER_PIPELINE_STRICT_MCP_START_REVISION = 12;
export const WORKER_PIPELINE_PLAN_FILE_START_REVISION = 13;
export const WORKER_PIPELINE_CODEX_PLUGINS_START_REVISION = 14;
export const WORKER_PIPELINE_CHILD_WORKFLOWS_START_REVISION = 15;
export const WORKER_PIPELINE_RUNTIME_ACTIONS_START_REVISION = 16;
export const WORKER_PIPELINE_MESSAGE_INPUTS_START_REVISION = 17;
export const WORKER_PIPELINE_RUNTIME_MODELS_START_REVISION = 18;
export const WORKER_PIPELINE_MODEL_PROVIDERS_START_REVISION = 19;
export const WORKER_PIPELINE_MODEL_TURNS_START_REVISION = 20;
export const WORKER_PIPELINE_CHILD_FOLDERS_START_REVISION = 21;
export const WORKER_PIPELINE_CHILD_SOURCE_START_REVISION = 23;
export const WORKER_PIPELINE_PLAN_EVENT_START_REVISION = 24;
export const WORKER_PIPELINE_EVENT_FILES_START_REVISION = 25;
export const WORKER_PIPELINE_START_WITHOUT_APP_SCHEMA_REVISION = 26;
export const WORKER_PIPELINE_BROWSER_ACTIONS_START_REVISION = 27;
export const WORKER_PIPELINE_EXECUTION_START_SCHEMA_REVISIONS = {
  'worker.pipeline.execution.start':
    WORKER_PIPELINE_BROWSER_ACTIONS_START_REVISION,
} as const;

const WORKER_PIPELINE_WITHOUT_APP_REFUSAL_REASONS = [
  'custody',
  'app_connected',
  'owner',
  'membership_pending',
  'tracked_plan',
  'steps',
] as const;
export const WorkerPipelineWithoutAppRefusalDetailsSchema = z.object({
  reason: z.enum(WORKER_PIPELINE_WITHOUT_APP_REFUSAL_REASONS),
  detail: z.string().optional(),
});
export type WorkerPipelineWithoutAppRefusalDetails = z.infer<
  typeof WorkerPipelineWithoutAppRefusalDetailsSchema
>;
export type WorkerPipelineWithoutAppRefusalReason =
  (typeof WORKER_PIPELINE_WITHOUT_APP_REFUSAL_REASONS)[number];

export const WorkerPipelineNativeRouteEvidenceSchema = z.strictObject({
  version: z.literal(1),
  identity: z.strictObject({
    executionId: id,
    owner: PipelineRunOwnerSchema,
    runScope: z.enum(['global', 'directory', 'worktree']),
    workspaceId: id.nullable(),
    worktreeId: id.nullable(),
  }),
  configurationEpoch: id,
  catalogFingerprint: id,
  policy: z.enum(['account-independent-personal', 'required', 'unknown']),
  policyScope: z.enum(['owner', 'union']).optional(),
  expectedAccountIdentity: id.optional(),
  aiCreditsAttribution: z
    .strictObject({
      workspaceName: id.optional(),
      worktreeName: id.optional(),
      organizationProjectId: id.optional(),
      providerName: id.optional(),
    })
    .optional(),
  gateway: dependency,
  accountProxy: dependency,
  aiCredits: dependency,
  futureSelections: z.enum(['closed', 'dynamic', 'unknown']),
  routes: z.array(evidenceRoute).min(1).max(256),
});

export type WorkerPipelineNativeRouteEvidence = z.infer<
  typeof WorkerPipelineNativeRouteEvidenceSchema
>;

const nativeCatalog = z.object({
  version: z.literal(1),
  claudeModels: z.array(id),
  codexModels: z.array(id),
  modelAliases: z.record(z.string(), id),
});
const harnessAssignments = z.object({
  revision: z.number(),
  assignments: z.array(z.object({ modelId: id, harness: id, source: id })),
});

const governedCatalog = nativeCatalog.extend({
  gatewayRoutes: z.array(z.object({ modelId: id, gatewayId: id })),
  policyModelIds: z.record(z.string(), id).optional(),
});

export function resolvePipelineGovernedModelId(
  requestModel: string,
  snapshot: Readonly<Record<string, string | undefined>> | undefined,
): string | undefined {
  try {
    const catalog = governedCatalog.parse(
      JSON.parse(snapshot?.MODEL_CATALOG ?? ''),
    );
    if (
      !catalog.claudeModels.includes(requestModel) &&
      !catalog.codexModels.includes(requestModel)
    )
      return undefined;
    const routes = catalog.gatewayRoutes.filter(
      (candidate) => candidate.modelId === requestModel,
    );
    if (routes.length > 1) return undefined;
    return (
      routes[0]?.gatewayId ??
      catalog.policyModelIds?.[requestModel] ??
      requestModel
    );
  } catch {
    return undefined;
  }
}

const ORGANIZATION_GATEWAY_MODEL =
  /^(.+)@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function resolveGatewayPipelineModel(
  selection: string,
  snapshot: Readonly<Record<string, string | undefined>> | undefined,
):
  | {
      readonly requestModel: string;
      readonly runtimeModel: string;
      readonly organizationId: string;
    }
  | undefined {
  try {
    const catalog = governedCatalog.parse(
      JSON.parse(snapshot?.MODEL_CATALOG ?? ''),
    );
    const requestModel = catalog.modelAliases[selection] ?? selection;
    if ((catalog.modelAliases[requestModel] ?? requestModel) !== requestModel)
      return undefined;
    const match = ORGANIZATION_GATEWAY_MODEL.exec(requestModel);
    const organizationId = match?.[2]?.toLowerCase();
    if (
      organizationId === undefined ||
      catalog.claudeModels.includes(requestModel) ||
      catalog.codexModels.includes(requestModel)
    )
      return undefined;
    const routes = catalog.gatewayRoutes.filter(
      (candidate) => candidate.modelId === requestModel,
    );
    const [only] = routes;
    if (routes.length !== 1 || only === undefined) return undefined;
    return { requestModel, runtimeModel: only.gatewayId, organizationId };
  } catch {
    return undefined;
  }
}

export function pipelineModelCatalogIdentity(
  snapshot: Readonly<Record<string, string | undefined>>,
): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(snapshot)
        .filter((entry) => entry[1] !== undefined)
        .sort(([left], [right]) => left.localeCompare(right)),
    ),
  );
}

export function resolveNativePipelineModel(
  selection: string,
  snapshot: Readonly<Record<string, string | undefined>> | undefined,
):
  | Pick<
      WorkerPipelineNativeRouteEvidence['routes'][number],
      'selection' | 'requestModel' | 'runtimeModel' | 'harness' | 'source'
    >
  | undefined {
  try {
    const catalog = nativeCatalog.parse(
      JSON.parse(snapshot?.MODEL_CATALOG ?? ''),
    );
    const assignments = harnessAssignments.parse(
      JSON.parse(snapshot?.MODEL_HARNESS_ASSIGNMENTS ?? ''),
    );
    const requestModel = catalog.modelAliases[selection] ?? selection;
    if ((catalog.modelAliases[requestModel] ?? requestModel) !== requestModel)
      return undefined;
    const claude = catalog.claudeModels.includes(requestModel);
    const codex = catalog.codexModels.includes(requestModel);
    if (claude === codex) return undefined;
    const harness = claude ? 'claude' : 'codex';
    const source = claude ? 'claude-managed' : 'codex-managed';
    if (
      assignments.assignments.some(
        (assignment) =>
          assignment.modelId === requestModel &&
          (assignment.harness !== harness || assignment.source !== source),
      )
    )
      return undefined;
    return {
      selection,
      requestModel,
      runtimeModel: requestModel,
      harness,
      source,
    };
  } catch {
    return undefined;
  }
}

export const PIPELINE_SURVIVAL_BLOCKER_CODES = [
  'policy',
  'gateway',
  'account-proxy',
  'ai-credits',
  'environment-route',
  'native-auth-unknown',
  'dynamic-selection',
  'unsupported-route',
  'ollama',
  'network-proxy',
  'host-step',
  'owner-mcp',
  'managed-configuration',
  'setup-lease',
  'configuration-unverified',
  'unknown',
] as const;

export const WorkerPipelineSurvivalAssessmentSchema = z
  .strictObject({
    version: z.literal(1),
    identity: WorkerPipelineNativeRouteEvidenceSchema.shape.identity,
    assessedAt: z.string().datetime({ offset: true }),
    disposition: z.enum(['continues', 'pauses']),
    routes: z.array(route).max(256),
    credentialFamilies: z
      .array(z.enum(['vendor-profile', 'explicit-environment']))
      .max(2),
    coveredOwnerKinds: z.array(id).max(32),
    startLeaseRefs: z.array(id).max(256),
    blockers: z
      .array(
        z.strictObject({
          code: z.enum(PIPELINE_SURVIVAL_BLOCKER_CODES),
          explanation: z.string().min(1).max(512),
        }),
      )
      .max(32),
    ledgerAfterQuit: z.literal('unavailable'),
    assumptions: z.array(z.string().min(1).max(512)).max(8).optional(),
    epochs: z.array(z.strictObject({ authority: id, version: id })).max(256),
  })
  .refine(
    (value) =>
      value.disposition === 'continues'
        ? value.blockers.length === 0
        : value.blockers.length > 0,
    'Continuing runs have no blockers; paused runs must explain their blocker.',
  );

export type WorkerPipelineSurvivalAssessment = z.infer<
  typeof WorkerPipelineSurvivalAssessmentSchema
>;
