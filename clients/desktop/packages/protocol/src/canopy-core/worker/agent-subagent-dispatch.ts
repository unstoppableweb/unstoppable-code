import { z } from 'zod';
import { AGENT_DELEGATION_LINEAGE_DEPTH_LIMIT } from '../../delegation/limits';
import type {
  WorkerAgentTurnScopeSchema,
  WorkerAgentSubagentLaunchSchema,
} from './agent-turns';

const id = z.string().min(1).max(512);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = count.min(1);

export const WorkerAgentDelegationRefSchema = z
  .strictObject({
    runtimeGeneration: positive,
    launchKey: id,
    toolCallId: id,
    depth: count.max(AGENT_DELEGATION_LINEAGE_DEPTH_LIMIT - 1),
    parentTurnId: id.nullable(),
    parentDelegationId: id.nullable(),
    parentRunGeneration: positive.nullable(),
  })
  .refine(
    ({ depth, parentTurnId, parentDelegationId, parentRunGeneration }) =>
      depth === 0
        ? parentTurnId !== null &&
          parentDelegationId === null &&
          parentRunGeneration === null
        : parentTurnId === null &&
          parentDelegationId !== null &&
          parentRunGeneration !== null,
    { message: 'A dispatch must identify exactly one direct parent.' },
  );

export type WorkerAgentDelegationRef = z.output<
  typeof WorkerAgentDelegationRefSchema
>;

const runIdentity = {
  subagentRunId: id,
  delegationId: id,
  runGeneration: positive,
  harnessId: z.string().min(1).max(64),
};
const materialization = {
  materializationId: id.nullable().optional(),
};
const dispatch = {
  delegationRef: WorkerAgentDelegationRefSchema.optional(),
  cancel: z.literal(true).optional(),
};

export function subagentRunParamsSchema(
  scopeSchema: typeof WorkerAgentTurnScopeSchema,
  launchSchema: typeof WorkerAgentSubagentLaunchSchema,
): z.ZodObject<
  typeof runIdentity &
    typeof materialization &
    typeof dispatch & {
      scope: typeof scopeSchema;
      launch: z.ZodOptional<typeof launchSchema>;
    },
  z.core.$strict
> {
  return z
    .strictObject({
      ...runIdentity,
      scope: scopeSchema,
      ...materialization,
      launch: launchSchema.optional(),
      ...dispatch,
    })
    .refine(({ cancel, delegationRef }) => !cancel || !!delegationRef)
    .refine(
      ({ delegationRef, launch, materializationId }) =>
        !delegationRef || (!launch && materializationId == null),
      {
        message:
          'A broker reference cannot override its launch or capabilities.',
      },
    )
    .refine(
      ({ delegationId, runGeneration, launch }) =>
        !launch ||
        (launch.delegation.delegationId === delegationId &&
          launch.delegation.runGeneration === runGeneration),
      {
        message:
          "A launch must name the run's own delegation id and run generation.",
      },
    );
}

export const DAEMON_SUBAGENT_RUNNER = {
  harnessId: 'codex',
  providerType: 'codex',
  runnerRegistrationId: 'local-delegation-codex-v1',
  runtimeKind: 'codex-app-server',
  adapterVersion: '1',
} as const;

export interface DaemonSubagentCandidate {
  readonly resumeSessionId?: string;
  readonly parent: {
    readonly depth: number;
    readonly parentDelegationId?: string;
  };
  readonly route: {
    readonly harnessId: string;
    readonly providerType: string;
    readonly runnerRegistrationId: string;
    readonly runtimeKind: string;
    readonly adapterVersion: string;
    readonly billingAuthority: string;
    readonly selectedModelId: string;
    readonly aiCreditsRouted: boolean;
    readonly authAccountKey?: string;
    readonly agentOverlay?: unknown;
    readonly capabilityOverlay?: unknown;
  };
  readonly task: {
    readonly isolation: string;
    readonly capabilities?: readonly string[];
    readonly allowCapabilityDiscovery?: boolean;
    readonly allowNestedDelegation?: boolean;
    readonly permissions?: { readonly writePaths: readonly string[] };
  };
}

export function daemonServesSubagent(
  candidate: DaemonSubagentCandidate,
  parentModelId: string | null,
): boolean {
  const { route, task, parent } = candidate;
  return (
    parent.depth === 0 &&
    parent.parentDelegationId === undefined &&
    !candidate.resumeSessionId &&
    route.harnessId === DAEMON_SUBAGENT_RUNNER.harnessId &&
    route.providerType === DAEMON_SUBAGENT_RUNNER.providerType &&
    route.runnerRegistrationId ===
      DAEMON_SUBAGENT_RUNNER.runnerRegistrationId &&
    route.runtimeKind === DAEMON_SUBAGENT_RUNNER.runtimeKind &&
    route.adapterVersion === DAEMON_SUBAGENT_RUNNER.adapterVersion &&
    route.billingAuthority === 'native' &&
    !route.aiCreditsRouted &&
    !route.authAccountKey &&
    !route.agentOverlay &&
    !route.capabilityOverlay &&
    parentModelId !== null &&
    route.selectedModelId === parentModelId &&
    task.isolation === 'shared_worktree' &&
    !task.capabilities?.length &&
    !task.allowCapabilityDiscovery &&
    !task.allowNestedDelegation &&
    !task.permissions?.writePaths.length
  );
}

export const WORKER_AGENT_SUBAGENT_OUTPUT_LIMITS = {
  items: 64,
  itemChars: 4_096,
  finalTextChars: 32_768,
} as const;

export const WorkerAgentSubagentOutputSchema = z.strictObject({
  finalText: z.string().max(WORKER_AGENT_SUBAGENT_OUTPUT_LIMITS.finalTextChars),
  items: z
    .array(
      z.strictObject({
        type: z.enum(['text', 'thinking']),
        text: z
          .string()
          .min(1)
          .max(WORKER_AGENT_SUBAGENT_OUTPUT_LIMITS.itemChars),
      }),
    )
    .max(WORKER_AGENT_SUBAGENT_OUTPUT_LIMITS.items),
  truncated: z.boolean(),
});
export type WorkerAgentSubagentOutput = z.output<
  typeof WorkerAgentSubagentOutputSchema
>;
