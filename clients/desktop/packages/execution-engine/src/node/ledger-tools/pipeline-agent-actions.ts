import { BRAND } from '@canopy/brand/current';
import {
  createPullRequestReviewActionFamily,
  pullRequestReviewDispatchJsonSchema,
  type AgentReviewPublishRequest,
} from '@canopy/agent-actions/families/pull-request-review/index';
import { sharedArtifactDispatchJsonSchema } from '@canopy/agent-actions/families/shared-artifacts/catalog';
import { AgentPortError } from '@canopy/agent-actions/port/environment-port';
import { createAgentActionSurface } from '@canopy/agent-actions/surface/engine';
import type { ApprovalCheck } from '@canopy/protocol/approval-policy';
import type { ReviewPublishResult } from '@canopy/protocol/canopy-core';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  PIPELINE_AGENT_ACTION_INJECTED_TOOL_KEYS,
} from '../../lib/canopy-injected-tools';
import type { JsonValue } from '../codex-runtime/generated/serde_json/JsonValue';
import type { PipelineAgentActionResult } from './agent-action-tools';

export type { AgentReviewPublishRequest };

const REVIEW = 'pull_request.review.publish';
const REPUBLISH = 'shared_artifact.republish';

export const PIPELINE_AGENT_ACTION_TYPES = [REVIEW, REPUBLISH] as const;

export type PipelineAgentActionType =
  (typeof PIPELINE_AGENT_ACTION_TYPES)[number];

export type PipelineAgentActionToolKey =
  (typeof PIPELINE_AGENT_ACTION_INJECTED_TOOL_KEYS)[number];

export type PipelineAgentActionProvider = 'claude' | 'codex';

const CODEX_ARGUMENT_LIMIT_NOTE =
  ' Keep the whole call under 32 KiB of arguments: a larger call is denied before anything is posted, so posting another way is then safe.';

function searchDescription(republish: boolean): string {
  const find = `Find the ${BRAND.displayName} actions this workflow step may run.`;
  const review = `posting a code review to a GitHub pull request as the GitHub App (${REVIEW})`;
  return republish
    ? `${find} Only two are available here: ${review}, and publishing new content to the shared artifact this workflow's schedule keeps updated (${REPUBLISH}), which works only in a run of a schedule set up to keep an artifact updated.`
    : `${find} Only one is available here: ${review}.`;
}

function dispatchDescription(
  provider: PipelineAgentActionProvider,
  republish: boolean,
): string {
  const review =
    "Post a code review to a GitHub pull request as the GitHub App, for this workflow step's project";
  const offered = republish
    ? `${review}, or publish new content to the shared artifact this workflow's schedule keeps updated. Only ${REVIEW} and ${REPUBLISH} are available here;`
    : `${review}. Only ${REVIEW} is available here;`;
  return `${offered} every other action is refused. Call ${CANOPY_INJECTED_TOOL_REGISTRY.search_actions.displayName} first for the payload's rules. A failed review whose reason is outcome_unknown may already have posted: never post the same review again another way.${provider === 'codex' ? CODEX_ARGUMENT_LIMIT_NOTE : ''}`;
}

function searchSchema(types: readonly PipelineAgentActionType[]): JsonValue {
  return {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Search terms such as "publish review".',
      },
      actionType: { type: 'string', enum: [...types] },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
    },
    additionalProperties: false,
  };
}

const ACTION_SCHEMAS: Readonly<Record<PipelineAgentActionType, JsonValue>> = {
  [REVIEW]: {
    type: 'object',
    required: [
      'type',
      'pullRequest',
      'body',
      'reviewedHead',
      'reviewedUncommitted',
      'verdict',
      'score',
      'complete',
    ],
    properties: {
      type: { type: 'string', const: REVIEW },
      ...pullRequestReviewDispatchJsonSchema.properties,
    },
    additionalProperties: false,
  },
  [REPUBLISH]: {
    type: 'object',
    required: ['type', 'source'],
    properties: {
      type: { type: 'string', const: REPUBLISH },
      ...sharedArtifactDispatchJsonSchema.properties,
    },
    additionalProperties: false,
  },
};

function dispatchSchema(types: readonly PipelineAgentActionType[]): JsonValue {
  return {
    type: 'object',
    required: ['action'],
    properties: {
      action: { anyOf: types.map((type) => ACTION_SCHEMAS[type]) },
    },
    additionalProperties: false,
  };
}

export interface PipelineAgentActionToolDefinition {
  readonly key: PipelineAgentActionToolKey;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonValue;
}

export function pipelineAgentActionToolDefinitions(
  provider: PipelineAgentActionProvider,
  types: readonly PipelineAgentActionType[] = PIPELINE_AGENT_ACTION_TYPES,
): readonly PipelineAgentActionToolDefinition[] {
  const republish = types.includes(REPUBLISH);
  return PIPELINE_AGENT_ACTION_INJECTED_TOOL_KEYS.map((key) => ({
    key,
    name:
      provider === 'codex'
        ? CANOPY_INJECTED_TOOL_REGISTRY[key].codexToolName
        : CANOPY_INJECTED_TOOL_REGISTRY[key].displayName,
    description:
      key === 'search_actions'
        ? searchDescription(republish)
        : dispatchDescription(provider, republish),
    inputSchema:
      key === 'search_actions' ? searchSchema(types) : dispatchSchema(types),
  }));
}

export function pipelineAgentActionApprovalTarget(
  provider: PipelineAgentActionProvider,
  key: PipelineAgentActionToolKey,
): Extract<ApprovalCheck, { kind: 'tool' | 'mcp' }> {
  const tool = CANOPY_INJECTED_TOOL_REGISTRY[key];
  return provider === 'codex'
    ? { kind: 'tool', toolName: tool.codexToolName }
    : { kind: 'mcp', server: BRAND.tools.namespace, tool: tool.displayName };
}

export interface PipelineReviewActions {
  readonly definitions: readonly PipelineAgentActionToolDefinition[];
  call(
    key: PipelineAgentActionToolKey,
    args: unknown,
    invocationId: string,
  ): Promise<PipelineAgentActionResult>;
}

export function createPipelineReviewActions(
  provider: PipelineAgentActionProvider,
  publish: (
    request: AgentReviewPublishRequest,
  ) => Promise<ReviewPublishResult | { readonly refusal: string }>,
): PipelineReviewActions {
  const surface = createAgentActionSurface<null>({
    brand: {
      displayName: BRAND.displayName,
      toolNamespace: BRAND.tools.namespace,
    },
    capabilities: {
      executionScope: 'worktree',
      actionTypes: [REVIEW],
      chatCreatePlacements: [],
      watcherTriggers: [],
      watcherTargetScope: 'current_workspace',
      split: { forked: false, branched: false },
      hiddenInstructions: false,
      limits: false,
    },
    families: [
      createPullRequestReviewActionFamily<null>({
        port: {
          publish: async (request) => {
            const result = await publish(request);
            if ('refusal' in result)
              throw new AgentPortError('surface_unavailable', result.refusal);
            return result;
          },
        },
      }),
    ],
  });
  return {
    definitions: pipelineAgentActionToolDefinitions(provider, [REVIEW]),
    call: async (key, args, invocationId) => {
      const { text, isError } = await surface.execute(key, args, {
        toolUseId: invocationId,
        host: null,
      });
      return { text, ...(isError === true && { isError }) };
    },
  };
}
