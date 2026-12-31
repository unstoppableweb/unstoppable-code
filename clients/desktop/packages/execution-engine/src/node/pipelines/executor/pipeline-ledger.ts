import { parseLedgerGlobalOwner } from '@canopy/protocol/canopy-core';
import { getModelSource } from '@canopy/execution-engine/model-catalog';
import type { AgentProviderType } from '@canopy/agent-transcript';
import type { ModelHarness } from '@canopy/execution-engine/types/model-harnesses';
import type {
  AgentRecoveryCheckpoint,
  PipelineStatusReason,
  StepResult,
} from '@canopy/execution-engine/types/pipeline';
import {
  parsePermissionPreset,
  type PermissionPreset,
} from '../../../builtin-actions/agent-prompt/logic';
import type {
  PipelineLedgerAttempt,
  PipelineLedgerAttemptOutcome,
  PipelineLedgerAttemptRequest,
  PipelineLedgerPort,
  PipelineLedgerTarget,
} from './types';

export const PIPELINE_LEDGER_AGENT_ACTIONS: ReadonlySet<string> = new Set([
  'builtin/agent-prompt',
  'builtin/agent-resume',
  'builtin/agent-loop',
  'builtin/parallel-agents',
  'builtin/plan-with-review',
]);

const PIPELINE_LEDGER_HELPER_ACTIONS: ReadonlySet<string> = new Set([
  'builtin/router',
  'builtin/condenser',
  'builtin/quality-gate',
]);

const UUID_TEXT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface PipelineLedgerStepFacts {
  readonly uses: string | undefined;
  readonly harness: ModelHarness | undefined;
  readonly provider: AgentProviderType | undefined;
  readonly model: string | undefined;
  readonly permissionPresetInput: string | undefined;
  readonly hostRoute: boolean;
  readonly target: PipelineLedgerTarget | undefined;
}

export type PipelineLedgerExclusionReason =
  | 'not_an_agent_step'
  | 'helper_step'
  | 'no_tool_support'
  | 'cursor_harness'
  | 'plan_permission'
  | 'invalid_preset'
  | 'no_host_route'
  | 'malformed_owner';

export type PipelineLedgerAgentResolution =
  | {
      readonly kind: 'agent';
      readonly harness: 'claude' | 'codex' | 'opencode';
      readonly permissionPreset: PermissionPreset;
    }
  | {
      readonly kind: 'excluded';
      readonly reason: PipelineLedgerExclusionReason;
    };

function excluded(
  reason: PipelineLedgerExclusionReason,
): PipelineLedgerAgentResolution {
  return { kind: 'excluded', reason };
}

export function resolvePipelineLedgerAgent(
  facts: PipelineLedgerStepFacts,
): PipelineLedgerAgentResolution {
  if (
    facts.uses !== undefined &&
    PIPELINE_LEDGER_HELPER_ACTIONS.has(facts.uses)
  )
    return excluded('helper_step');
  if (
    facts.uses === undefined ||
    !PIPELINE_LEDGER_AGENT_ACTIONS.has(facts.uses)
  )
    return excluded('not_an_agent_step');
  if (!facts.hostRoute) return excluded('no_host_route');
  if (facts.target === undefined) return excluded('malformed_owner');
  if (
    facts.provider === 'ollama' ||
    (facts.model !== undefined && getModelSource(facts.model) === 'ollama')
  ) {
    return excluded('no_tool_support');
  }
  let permissionPreset: PermissionPreset;
  try {
    permissionPreset = parsePermissionPreset(facts.permissionPresetInput);
  } catch {
    return excluded('invalid_preset');
  }
  const harness = facts.harness ?? 'claude';
  if (harness === 'codex' || harness === 'opencode')
    return { kind: 'agent', harness, permissionPreset };
  if (harness !== 'claude') return excluded('cursor_harness');
  if (permissionPreset === 'plan') return excluded('plan_permission');
  return { kind: 'agent', harness, permissionPreset };
}

export interface PipelineLedgerTargetInput {
  readonly projectId: string | undefined;
  readonly worktreeId: string | undefined;
  readonly executionContext: string | undefined;
}

export function resolvePipelineLedgerTarget(
  input: PipelineLedgerTargetInput,
): PipelineLedgerTarget | undefined {
  if (input.projectId && input.worktreeId) {
    return {
      kind: 'task',
      projectId: input.projectId,
      worktreeId: input.worktreeId,
    };
  }
  const owner = parseLedgerGlobalOwner(input.executionContext);
  return owner.ok ? { kind: 'global', owner: owner.owner } : undefined;
}

export interface PipelineLedgerIdentityInput {
  readonly resumedAgentSessionId: string | undefined;
  readonly checkpoint: AgentRecoveryCheckpoint | undefined;
  readonly predecessorAgentSessionId: string | undefined;
}

export function pipelineLedgerAttemptIdentity(
  identity: PipelineLedgerIdentityInput,
): Pick<
  PipelineLedgerAttemptRequest,
  'resumedAgentSessionId' | 'predecessorAgentSessionId' | 'checkpointId'
> {
  const checkpointId = identity.checkpoint?.reason_id;
  const resumed = identity.resumedAgentSessionId;
  if (
    checkpointId !== undefined &&
    resumed !== undefined &&
    UUID_TEXT.test(resumed)
  ) {
    return { resumedAgentSessionId: resumed, checkpointId };
  }
  const predecessor = identity.predecessorAgentSessionId;
  return {
    ...(checkpointId === undefined ? {} : { checkpointId }),
    ...(predecessor !== undefined && UUID_TEXT.test(predecessor)
      ? { predecessorAgentSessionId: predecessor }
      : {}),
  };
}

export function recordedLedgerAgentSession(
  step: Pick<StepResult, 'ledger_agent_session_id'> | undefined,
): string | undefined {
  const id = step?.ledger_agent_session_id;
  return id !== undefined && UUID_TEXT.test(id) ? id : undefined;
}

export function pipelineLedgerAttemptOutcome(
  result: StepResult | undefined,
): PipelineLedgerAttemptOutcome {
  const checkpoint = result?.agent_recovery;
  return result?.status === 'paused' && checkpoint !== undefined
    ? {
        kind: 'paused',
        checkpointId: checkpoint.reason_id,
        pausedAt: checkpoint.paused_at,
      }
    : { kind: 'settled' };
}

export async function openPipelineLedgerAttempt(
  port: PipelineLedgerPort | undefined,
  request: PipelineLedgerAttemptRequest,
  onFailure?: (error: unknown) => Promise<void>,
): Promise<PipelineLedgerAttempt | null> {
  if (port === undefined) return null;
  try {
    return await port.openAttempt(request);
  } catch (error) {
    try {
      await onFailure?.(error);
    } catch {}
    return null;
  }
}

export function consumedStatusReasonIds(
  before: readonly Pick<PipelineStatusReason, 'id'>[],
  after: readonly Pick<PipelineStatusReason, 'id'>[],
): string[] {
  const remaining = new Set(after.map((reason) => reason.id));
  return before.map((reason) => reason.id).filter((id) => !remaining.has(id));
}

export async function notePipelineLedgerResuming(
  port: PipelineLedgerPort | undefined,
  executionId: string,
  checkpointIds: readonly string[],
): Promise<void> {
  if (port === undefined || checkpointIds.length === 0) return;
  try {
    await port.noteResuming(executionId, checkpointIds);
  } catch {}
}

export function appendPipelineLedgerInstructions(
  systemPrompt: string | undefined,
  attempt: Pick<PipelineLedgerAttempt, 'instructions'> | null | undefined,
): string | undefined {
  if (!attempt?.instructions) return systemPrompt;
  return systemPrompt?.trim()
    ? `${systemPrompt}\n\n${attempt.instructions}`
    : attempt.instructions;
}
