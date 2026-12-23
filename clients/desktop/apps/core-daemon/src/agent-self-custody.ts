import type { AgentHostSelfCustodyHandlers } from '@canopy/core-runtime/node/agent/host-requests';
import {
  createDaemonClaudeLoginChecks,
  createDaemonClaudeTurnCustody,
  type DaemonClaudeLoginGuard,
  type DaemonClaudeTurnCustodyDeps,
  type DaemonClaudeTurnGuard,
} from './agent-self-custody-claude';
import {
  createDaemonModelAnswers,
  type DaemonModelAnswersOptions,
} from './daemon-model-answers';

/*
 * The daemon's own answers to the agent worker's host requests, for a daemon
 * started in `daemon` custody (CAN-10760): one with no app to ask. The broker
 * refuses every kind the handlers leave out, at once. Each answer reads the
 * daemon's own state and fails closed; none falls back to another credential,
 * route or model.
 */

export interface DaemonSelfCustody {
  readonly handlers: AgentHostSelfCustodyHandlers;
  /** Holds each Claude run to what the daemon vouched for. */
  readonly turns: DaemonClaudeTurnGuard;
  /** Checks the login live before a Claude worker or a connector read. */
  readonly login: DaemonClaudeLoginGuard;
}

/** Add a kind by spreading its module's handlers into `handlers`. */
export function createDaemonSelfCustody(
  deps: DaemonClaudeTurnCustodyDeps,
  /**
   * Absent, both model kinds are refused. `modelPolicyFacts` is left out on
   * purpose: without it organization work stays refused, and the turn gate
   * takes the owner from the chat alone, so with it an organization's work
   * could run as Personal. See `DaemonModelAnswersOptions.modelPolicyFacts`.
   */
  models?: Pick<DaemonModelAnswersOptions, 'readPreferences'>,
): DaemonSelfCustody {
  const claude = createDaemonClaudeTurnCustody(deps);
  return {
    handlers: {
      ...claude.handlers,
      ...(models &&
        createDaemonModelAnswers({
          readPreferences: models.readPreferences,
          login: createDaemonClaudeLoginChecks(deps),
          workOwnership: deps.workOwnership,
          onRefused: deps.onRefused,
        })),
    },
    turns: claude.turns,
    login: claude.login,
  };
}
