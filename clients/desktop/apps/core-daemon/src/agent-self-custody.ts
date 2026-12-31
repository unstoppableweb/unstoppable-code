import type { AgentHostSelfCustodyHandlers } from '@canopy/core-runtime/node/agent/host-requests';
import type { DaemonClaudeWorkerApprover } from './agent-claude-worker-approvals';
import {
  createDaemonClaudeLoginChecks,
  createDaemonClaudeTurnCustody,
  type DaemonClaudeLoginGuard,
  type DaemonClaudeTurnCustodyDeps,
  type DaemonClaudeTurnGuard,
} from './agent-self-custody-claude';
import {
  createDaemonHostAnswers,
  type DaemonHostAnswers,
  type DaemonHostAnswersOptions,
} from './agent-self-custody-host';
import {
  createSavedTurnDefault,
  type DaemonAppTurnDefaultSource,
  type SavedTurnDefaultOptions,
} from './chat-turn-model-default';
import {
  createDaemonHelperRoutes,
  type DaemonHelperRoutes,
} from './daemon-helper-routes';
import {
  createDaemonModelAnswers,
  type DaemonModelAnswersOptions,
} from './daemon-model-answers';

import type { NoAppAnswerer } from './no-app-answers';
import {
  createDaemonNoAppAnswerer,
  type DaemonNoAppDeps,
} from './no-app-daemon';

export interface DaemonSelfCustodyModels
  extends
    Pick<DaemonModelAnswersOptions, 'forRun'>,
    Pick<SavedTurnDefaultOptions, 'readPreferences'>,
    Partial<Pick<SavedTurnDefaultOptions, 'isCoworkProject'>> {}

export interface DaemonSelfCustody {
  readonly handlers: AgentHostSelfCustodyHandlers;
  readonly turns: DaemonClaudeTurnGuard;
  readonly login: DaemonClaudeLoginGuard;
  readonly helperRoutes?: DaemonHelperRoutes;
  readonly appTurnDefault?: DaemonAppTurnDefaultSource;
  readonly claudeWorkers?: DaemonClaudeWorkerApprover;
  readonly noApp?: NoAppAnswerer;
  readonly host?: Pick<DaemonHostAnswers, 'close' | 'wakeLock'>;
}

export function createDaemonSelfCustody(
  deps: DaemonClaudeTurnCustodyDeps & Pick<DaemonNoAppDeps, 'claudeStatus'>,
  models?: DaemonSelfCustodyModels,
  host?: DaemonHostAnswersOptions,
  claudeWorkers?: DaemonClaudeWorkerApprover,
): DaemonSelfCustody {
  const claude = createDaemonClaudeTurnCustody(deps);
  const login = createDaemonClaudeLoginChecks(deps);
  const helperRoutes =
    models && createDaemonHelperRoutes(deps, login, claude.turns.reviewer);
  const hostAnswers = host && createDaemonHostAnswers(host);
  const noApp = createDaemonNoAppAnswerer(deps, login);
  return {
    handlers: {
      ...claude.handlers,
      ...helperRoutes?.handlers,
      ...hostAnswers?.handlers,
      ...claudeWorkers?.handlers,
      ...(models &&
        createDaemonModelAnswers({
          readPreferences: models.readPreferences,
          ...(models.forRun && { forRun: models.forRun }),
          login,
          workOwnership: deps.workOwnership,
          onRefused: deps.onRefused,
        })),
    },
    ...(helperRoutes && { helperRoutes }),
    ...(models?.isCoworkProject && {
      appTurnDefault: createSavedTurnDefault({
        readPreferences: models.readPreferences,
        isCoworkProject: models.isCoworkProject,
      }),
    }),
    ...(claudeWorkers && { claudeWorkers }),
    ...(noApp && { noApp }),
    turns: claude.turns,
    login: claude.login,
    ...(hostAnswers && { host: hostAnswers }),
  };
}
