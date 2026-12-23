import {
  createDaemonModelDefaultHandler,
  createDaemonModelPolicyHandler,
  UNAVAILABLE_MODEL_POLICY_FACTS,
  type AgentHostSelfCustodyHandlers,
  type DaemonNoModelCause,
  type ModelDefaultPreferences,
  type ModelPolicyFactsPort,
  type WorkOwnershipReader,
} from '@canopy/core-runtime/node/agent/host-requests';
import { isNativeClaudeModel } from './agent-host-worker';
import {
  custodyRefusalOf,
  type DaemonClaudeLoginChecks,
  type DaemonClaudeTurnCustodyDeps,
} from './agent-self-custody-claude';
import { governedModelIdOf } from './connector-read-helper-policy';
import { isOllamaModel } from './preference-model-facts';

/*
 * The daemon's own answers to `owner.model.default` and
 * `helper.policy.check` (CAN-10760), over its own records. Compose them only
 * for daemon custody: in desktop custody the owner answers both.
 */

export interface DaemonModelAnswersOptions {
  /** The turn credentials' own login checks, so both keep one set of rules. */
  readonly login: Pick<
    DaemonClaudeLoginChecks,
    'requireRoute' | 'requireLogin'
  >;
  readonly workOwnership: WorkOwnershipReader;
  /** The preference document; `undefined` when it can't be read. */
  readonly readPreferences: () => Promise<ModelDefaultPreferences | undefined>;
  /**
   * The Cloud account's facts; absent, organization work is refused.
   *
   * MUST NOT be wired yet (CAN-10760): the turn gate takes the owner from the
   * chat alone (`createDaemonHostedClaudeFacts`), so work in an organization's
   * workspace would be checked as the organization's here and then run as
   * Personal. Fix that first.
   */
  readonly modelPolicyFacts?: ModelPolicyFactsPort;
  /** The turn credentials' own reporter: a reason and fixed text only. */
  readonly onRefused?: DaemonClaudeTurnCustodyDeps['onRefused'];
}

/** Why a launch got no default model, in fixed text. */
function noModelRefusal(
  cause: DaemonNoModelCause,
  error: unknown,
): ReturnType<typeof custodyRefusalOf> {
  switch (cause) {
    case 'provider':
      return {
        reason: 'route_unsupported',
        message: "Only Claude's own login is supported here.",
      };
    case 'preferences':
      return {
        reason: 'route_unsupported',
        message: 'The saved preferences are unreadable.',
      };
    case 'model':
      return {
        reason: 'route_unsupported',
        message: "The saved default is not one of Claude's own models.",
      };
    case 'deadline':
      return {
        reason: 'native_auth',
        message: 'The Claude login could not be checked in time.',
      };
    case 'login':
      return custodyRefusalOf(error);
  }
}

/**
 * The id organization policies name the model by; `undefined` for a model that
 * runs on this computer. Policies use gateway ids (`anthropic/…`), so a model
 * the daemon can't map to one can't be judged, and this throws.
 */
function policyModelId(model: string): string | undefined {
  if (isOllamaModel(model)) return undefined;
  const governed = governedModelIdOf(model);
  if (!governed.includes('/'))
    throw new Error('This model has no organization policy id.');
  return governed;
}

export function createDaemonModelAnswers(
  options: DaemonModelAnswersOptions,
): Required<
  Pick<
    AgentHostSelfCustodyHandlers,
    'owner.model.default' | 'helper.policy.check'
  >
> {
  const { login } = options;
  return {
    'owner.model.default': createDaemonModelDefaultHandler({
      readPreferences: options.readPreferences,
      requireClaudeOwnLogin: async (workspaceId, signal) => {
        await login.requireRoute(workspaceId, signal);
        await login.requireLogin(signal);
      },
      isNativeClaudeModel,
      onNoModel: (cause, error) => {
        const { reason, message } = noModelRefusal(cause, error);
        options.onRefused?.(reason, `No default model: ${message}`);
      },
    }),
    'helper.policy.check': createDaemonModelPolicyHandler({
      facts: options.modelPolicyFacts ?? UNAVAILABLE_MODEL_POLICY_FACTS,
      ownership: options.workOwnership,
      governedModelId: policyModelId,
      // CAN-10760: else a launch it refuses says only model_policy_unavailable.
      onRefused: (message): void => {
        options.onRefused?.('route_unsupported', `Model policy: ${message}`);
      },
    }),
  };
}
