import { isNoAppRefusal, type NoAppDecision } from './no-app-answers';
import { daemonModelPin } from './preference-model-facts';
import type { DaemonAgentAnswers } from './pipeline-agent-answers';
import {
  checkDaemonAgentSteps,
  findClaudeAccountVariable,
  hasAgentSteps,
  type DaemonAgentRunRequest,
  type DaemonAgentStepWork,
} from './pipeline-agent-checks';
import {
  openDaemonAgentRunLogin,
  type DaemonAgentAccount,
  type DaemonAgentLoginDeps,
  type DaemonAgentPayer,
} from './pipeline-agent-login';
import {
  DaemonAgentStepRefusedError,
  type DaemonAgentStepRefusal,
} from './pipeline-agent-refusals';
import {
  findDaemonAgentActions,
  supplyDaemonAgentSteps,
  type DaemonAgentStepSupply,
  type DaemonAgentSupplyOptions,
} from './pipeline-agent-supply';

export interface PreparedDaemonAgentRun {
  readonly kind: 'ready';
  readonly account: DaemonAgentAccount;
  readonly models: ReadonlySet<string>;
  readonly launch: DaemonAgentStepSupply;
  runStep<T>(
    model: string,
    signal: AbortSignal,
    step: (signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
}

export interface DaemonAgentRuns {
  readonly hasAgentSteps: (launch: DaemonAgentRunRequest['launch']) => boolean;
  prepare(
    request: DaemonAgentRunRequest & { readonly payer?: DaemonAgentPayer },
    signal: AbortSignal,
  ): Promise<PreparedDaemonAgentRun | DaemonAgentStepRefusal>;
}

export interface DaemonAgentRunsDeps {
  readonly login: DaemonAgentLoginDeps & {
    readonly noApp: Pick<DaemonAgentAnswers, 'answerer'>;
  };
  readonly supply: DaemonAgentSupplyOptions;
}

const modelIdOf = (model: string): string => daemonModelPin(model)?.id ?? model;

interface DecidedStep {
  readonly work: DaemonAgentStepWork;
  readonly decision: NoAppDecision;
}

export function createDaemonAgentRuns({
  login: loginDeps,
  supply,
}: DaemonAgentRunsDeps): DaemonAgentRuns {
  const { answerer } = loginDeps.noApp;
  return {
    hasAgentSteps: (launch) =>
      [launch.bundledActionsDir, supply.bundledActionsDir].some(
        (bundledActionsDir) => hasAgentSteps({ ...launch, bundledActionsDir }),
      ),
    async prepare(request, signal) {
      try {
        const steps = new Map<string, DecidedStep>();
        const bundledActionsDir = await findDaemonAgentActions(supply);
        const launch = { ...request.launch, bundledActionsDir };
        for (const work of checkDaemonAgentSteps(
          { ...request, launch },
          supply,
        )) {
          const outcome = await answerer.decide(work, signal);
          if (isNoAppRefusal(outcome))
            throw new DaemonAgentStepRefusedError(outcome.code);
          const { decision, answers } = outcome;
          steps.set(modelIdOf(work.model), { work, decision });
          const variable =
            answers.shell.kind === 'settings'
              ? findClaudeAccountVariable(answers.shell.settings.variables)
              : undefined;
          if (variable !== undefined)
            throw new DaemonAgentStepRefusedError(
              'account_variable_unsupported',
              { variable },
            );
        }
        const [first] = steps.values();
        if (!first) throw new DaemonAgentStepRefusedError('model_undecided');
        const login = await openDaemonAgentRunLogin(
          { work: first.work, payer: request.payer ?? first.decision.payer },
          loginDeps,
          signal,
        );
        return {
          kind: 'ready',
          account: login.account,
          models: new Set(steps.keys()),
          launch: await supplyDaemonAgentSteps(supply),
          async runStep(model, outer, step) {
            const decided = steps.get(modelIdOf(model));
            if (!decided) throw new DaemonAgentStepRefusedError('work_changed');
            return login.runStep(outer, step, async (bounded) => {
              const now = await answerer.confirm(
                decided.decision,
                decided.work,
                bounded,
              );
              if (isNoAppRefusal(now))
                throw new DaemonAgentStepRefusedError(now.code);
            });
          },
        };
      } catch (error) {
        if (error instanceof DaemonAgentStepRefusedError) return error.refusal;
        throw error;
      }
    },
  };
}
