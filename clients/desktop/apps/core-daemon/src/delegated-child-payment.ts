import {
  delegateAttemptRef,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { AgentDelegationError } from '@canopy/protocol/delegation';
import type {
  DaemonTurnCredentialGrant,
  DaemonTurnCredentials,
} from './chat-turn-credentials';
import type { DaemonDelegatePayerNow } from './chat-turn-facts';
import type { DaemonClaudeFolders } from './claude-folder';
import {
  DAEMON_CHILD_CLAUDE_FOLDER,
  DAEMON_CHILD_OTHER_ACCOUNT,
  DAEMON_CHILD_PAYER_CHANGED,
  DAEMON_CHILD_PAYER_LIMIT,
  DAEMON_CHILD_PAYER_UNCONFIRMED,
  daemonChildIsLeased,
  daemonWorkContext,
  type DaemonChildHarness,
} from './delegated-child-policy';

export type DaemonParentGrant = Pick<
  DaemonTurnCredentialGrant,
  | 'binding'
  | 'model'
  | 'env'
  | 'sdkModel'
  | 'executionContext'
  | 'signInToken'
  | 'claudeFolder'
  | 'delegateClaudeFolder'
>;

export interface MainHostedParentGrant extends Pick<
  DaemonTurnCredentialGrant,
  'binding' | 'model'
> {
  readonly defaultProfile: boolean;
}

export interface DaemonPaidChild {
  readonly harness: DaemonChildHarness;
  readonly runtimeModelId: string;
  readonly billedModelId: string;
}

export interface DaemonChildPayment {
  readonly env?: Readonly<Record<string, string>>;
  readonly codexConfig?: Readonly<Record<string, unknown>>;
  readonly sdkModel?: string;
  readonly claudeFolder?: string;
  release(): void;
  onLost(listener: () => void): void;
}

export type DaemonChildPaymentOutcome =
  | { readonly ok: true; readonly payment: DaemonChildPayment }
  | { readonly ok: false; readonly error: AgentDelegationError };

export interface DaemonChildPayments {
  check(
    turnRunId: string,
    child: DaemonPaidChild,
  ): Promise<AgentDelegationError | undefined>;
  open(
    turnRunId: string,
    child: DaemonPaidChild,
    run: { readonly delegationId: string; readonly runGeneration: number },
    signal: AbortSignal,
  ): Promise<DaemonChildPaymentOutcome>;
}

export interface DaemonChildPaymentsOptions {
  readonly credentials: () =>
    | Pick<DaemonTurnCredentials, 'forRun' | 'attestDelegate'>
    | undefined;
  readonly hosted: (turnRunId: string) => MainHostedParentGrant | undefined;
  readonly payerNow: (
    scope: WorkerAgentTurnScope,
    provider: DaemonChildHarness,
    model: string,
  ) => Promise<DaemonDelegatePayerNow | undefined>;
  readonly runtimeModel: (modelId: string) => string | undefined;
  readonly claudeFolders?: Pick<DaemonClaudeFolders, 'open'>;
}

const refused = (message: string, retryable = false): AgentDelegationError => ({
  code: 'auth_required',
  message,
  retryable,
});

const NOT_LEASED = {
  release: (): void => undefined,
  onLost: (): void => undefined,
};

export function createDaemonChildPayments({
  credentials,
  hosted,
  payerNow,
  runtimeModel,
  claudeFolders,
}: DaemonChildPaymentsOptions): DaemonChildPayments {
  type Standing =
    | {
        readonly grant: DaemonParentGrant;
        readonly now: DaemonDelegatePayerNow;
        readonly vouched: boolean;
      }
    | { readonly error: AgentDelegationError };

  const standing = async (
    turnRunId: string,
    child: DaemonPaidChild,
  ): Promise<Standing> => {
    const leased = credentials()?.forRun(turnRunId);
    const inApp = leased ? undefined : hosted(turnRunId);
    const grant: DaemonParentGrant | undefined = leased ?? inApp;
    if (!grant || grant.binding.provider === 'opencode')
      return { error: refused(DAEMON_CHILD_PAYER_UNCONFIRMED) };
    if (
      inApp?.defaultProfile === false &&
      child.harness === inApp.binding.provider
    )
      return { error: refused(DAEMON_CHILD_OTHER_ACCOUNT) };
    const { route, scope } = grant.binding;
    const now = await payerNow(scope, child.harness, child.billedModelId).catch(
      () => undefined,
    );
    if (!now) return { error: refused(DAEMON_CHILD_PAYER_UNCONFIRMED, true) };
    const context = daemonWorkContext(grant.executionContext);
    const vouched = context !== null || daemonChildIsLeased(route);
    if (
      daemonWorkContext(now.executionContext) !== context ||
      (vouched &&
        now.route !== route &&
        !(grant.signInToken && now.route === 'native'))
    )
      return { error: refused(DAEMON_CHILD_PAYER_CHANGED) };
    return { grant, now, vouched };
  };

  const folderFor = async (
    grant: DaemonParentGrant,
    { harness }: DaemonPaidChild,
    signal: AbortSignal,
  ): Promise<{ readonly path?: string } | undefined> => {
    const own = grant.claudeFolder;
    const named = own?.path ?? grant.delegateClaudeFolder;
    if (harness !== 'claude' || named === undefined) return {};
    const opened = await claudeFolders?.open(
      named,
      !daemonChildIsLeased(grant.binding.route),
      signal,
    );
    if (typeof opened !== 'object') return undefined;
    const sameLogin =
      !own?.status ||
      !opened.status ||
      own.status.accountEmail === opened.status.accountEmail;
    return sameLogin && (!own || own.identity === opened.identity)
      ? { path: opened.path }
      : undefined;
  };

  return {
    check: async (turnRunId, child) => {
      const found = await standing(turnRunId, child);
      return 'error' in found ? found.error : undefined;
    },
    open: async (turnRunId, child, run, signal) => {
      const found = await standing(turnRunId, child);
      if ('error' in found) return { ok: false, error: found.error };
      const { grant, now, vouched } = found;
      const { binding } = grant;
      const folder = await folderFor(grant, child, signal);
      if (!folder)
        return { ok: false, error: refused(DAEMON_CHILD_CLAUDE_FOLDER) };
      const placed = folder.path !== undefined && {
        claudeFolder: folder.path,
      };
      if (!vouched) {
        const own = binding.provider === child.harness;
        const sameModel =
          grant.model !== undefined &&
          runtimeModel(grant.model) === child.runtimeModelId;
        return {
          ok: true,
          payment: {
            ...NOT_LEASED,
            ...placed,
            ...(own && grant.env && { env: grant.env }),
            ...(own &&
              sameModel &&
              grant.sdkModel !== undefined && { sdkModel: grant.sdkModel }),
          },
        };
      }
      const answer = await credentials()?.attestDelegate?.(
        {
          attemptRef: delegateAttemptRef(run.delegationId, run.runGeneration),
          admissionGeneration: run.runGeneration,
          scope: binding.scope,
          provider: child.harness,
          route: binding.route,
        },
        { ...now.attest, signal },
      );
      if (!answer?.ok)
        return {
          ok: false,
          error:
            answer?.reason === 'usage_limit'
              ? refused(DAEMON_CHILD_PAYER_LIMIT)
              : refused(DAEMON_CHILD_PAYER_UNCONFIRMED, true),
        };
      const { hold } = answer;
      const { env, codexConfig, sdkModel } = answer.grant;
      const leased =
        !daemonChildIsLeased(binding.route) ||
        (child.harness === 'claude' ? env : codexConfig) !== undefined;
      if (
        !leased ||
        (child.harness === 'claude' &&
          answer.grant.claudeFolder?.path !== folder.path) ||
        signal.aborted ||
        credentials()?.forRun(turnRunId)?.binding.attemptRef !==
          binding.attemptRef
      ) {
        hold.release();
        return { ok: false, error: refused(DAEMON_CHILD_PAYER_UNCONFIRMED) };
      }
      return {
        ok: true,
        payment: {
          ...placed,
          ...(env && { env }),
          ...(codexConfig && { codexConfig }),
          ...(sdkModel !== undefined && { sdkModel }),
          release: () => hold.release(),
          onLost: (listener) => hold.onLost(listener),
        },
      };
    },
  };
}
