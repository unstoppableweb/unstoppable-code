import type { CopilotVaultGrantAuthority } from '@canopy/core-runtime/node/vault';
import { COPILOT_SIGN_IN_IN_APP_REFUSAL } from '@canopy/protocol/remote-control/harness-setup';
import {
  copilotPolicyProjection,
  createCopilotConsumerHandle,
  type CopilotConsumerPort,
} from '@canopy/desktop-shared/node/copilot/consumer-transport';
import type { CopilotRecipientHandle } from '@canopy/desktop-shared/node/copilot/recipient-handle';
import type { CopilotModelEntry } from '@canopy/execution-engine/types/copilot-models';
import type { CoreChatCopilotTurnReason } from '@canopy/protocol/canopy-core';
import type { DaemonCopilotPilotHandle } from './copilot-pilot';
import type { DaemonCopilotPolicyStore } from './copilot-vault-connection';

export type CopilotSignInReason = Extract<
  CoreChatCopilotTurnReason,
  | 'sign_in_expired'
  | 'sign_in_in_app'
  | 'sign_in_pending'
  | 'sign_in_unread'
  | 'signed_out'
>;

export const DAEMON_COPILOT_SIGN_IN_MESSAGES: Readonly<
  Record<CopilotSignInReason, string>
> = {
  sign_in_expired: 'Copilot login expired. Reconnect Copilot in Settings.',
  sign_in_in_app: COPILOT_SIGN_IN_IN_APP_REFUSAL,
  sign_in_pending:
    'Copilot account setup is in progress. Try again when it finishes.',
  sign_in_unread: 'Copilot runtime is unavailable.',
  signed_out: 'Connect GitHub Copilot in Settings.',
};

export const DAEMON_COPILOT_MODEL_GONE =
  'This Copilot model is unavailable. Choose another Copilot model and try again.';
export const DAEMON_COPILOT_REVOKED = 'Copilot connection was revoked.';

const MODELS_KEPT_MS = 300_000;

type VaultState = Awaited<ReturnType<CopilotVaultGrantAuthority['status']>>;

const renews = (state: VaultState): boolean =>
  state.kind === 'pending' &&
  (state.operation.kind === 'refresh' || state.operation.kind === 'replace');

function vaultReason(state: VaultState): CopilotSignInReason | undefined {
  switch (state.kind) {
    case 'ready':
      return undefined;
    case 'pending':
      return renews(state) ? undefined : 'sign_in_pending';
    case 'removed':
      return 'signed_out';
    case 'blocked':
      return state.reason === 'absent' || state.reason === 'expired'
        ? 'sign_in_expired'
        : 'sign_in_unread';
    default:
      return 'sign_in_unread';
  }
}

export interface DaemonCopilotOpenOptions {
  readonly runId: string;
  readonly cwd: string;
  readonly workspaceId: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export interface DaemonCopilotConnection {
  open(options: DaemonCopilotOpenOptions): Promise<CopilotRecipientHandle>;
  assertCurrent(): void;
  model(
    model: string | undefined,
    options: DaemonCopilotOpenOptions,
  ): Promise<CopilotModelEntry>;
  close(): void;
}

export interface DaemonCopilotHeldAccount {
  readonly epoch: string;
  readonly account: { readonly host: string; readonly login: string };
  readonly current: () => boolean;
}

export type DaemonCopilotTurnFailureReport = (failure: {
  readonly stage: string;
  readonly name: string;
  readonly code?: string;
}) => void;

export interface DaemonCopilotKeptModels {
  readonly find: (
    epoch: string,
    model: string | undefined,
  ) => CopilotModelEntry | undefined;
  readonly keep: (epoch: string, models: readonly CopilotModelEntry[]) => void;
}

const modelIn = (
  models: readonly CopilotModelEntry[],
  model: string | undefined,
): CopilotModelEntry | undefined => models.find(({ id }) => id === model);

export function createDaemonCopilotKeptModels(): DaemonCopilotKeptModels {
  let kept:
    | {
        readonly epoch: string;
        readonly at: number;
        readonly models: readonly CopilotModelEntry[];
      }
    | undefined;
  return {
    find: (epoch, model) =>
      kept?.epoch === epoch && performance.now() - kept.at < MODELS_KEPT_MS
        ? modelIn(kept.models, model)
        : undefined,
    keep: (epoch, models) => {
      kept = { epoch, at: performance.now(), models };
    },
  };
}

export type DaemonCopilotOpen = CopilotConsumerPort['open'];

export function createDaemonCopilotConnection(options: {
  readonly policies: DaemonCopilotPolicyStore;
  readonly admit: () => void;
  readonly open: DaemonCopilotOpen;
  readonly connect: (signal: AbortSignal) => Promise<DaemonCopilotHeldAccount>;
  readonly held: () => DaemonCopilotHeldAccount | undefined;
  readonly models: DaemonCopilotKeptModels;
  readonly close?: () => void;
  readonly onTurnFailure?: DaemonCopilotTurnFailureReport;
}): DaemonCopilotConnection {
  const { admit, policies } = options;
  const port: CopilotConsumerPort = {
    projectPolicy: (request, launch) =>
      Promise.resolve().then(() => {
        admit();
        if (!launch) throw new Error('Copilot launch policy is unsupported.');
        return policies.project(copilotPolicyProjection(request, launch));
      }),
    releasePolicy: (key) => policies.release(key),
    open: options.open,
  };
  const handleFor = async (
    { runId, cwd, workspaceId, environment, signal }: DaemonCopilotOpenOptions,
    purpose: 'models' | 'session',
  ): Promise<CopilotRecipientHandle> => {
    const { account, current } = await options.connect(signal);
    return createCopilotConsumerHandle({
      port,
      account,
      generation: 0,
      purpose,
      signal,
      launch: {
        owner: { kind: 'turn', id: runId.slice(0, 200) },
        cwd,
        workspaceId,
        environment: { ...environment },
      },
      current: () => !signal.aborted && current(),
      reportTurnFailure: (failure) => options.onTurnFailure?.(failure),
    });
  };
  return {
    open: (given) => handleFor(given, 'session'),
    assertCurrent: () => {
      if (!options.held()?.current()) throw new Error(DAEMON_COPILOT_REVOKED);
    },
    model: async (model, given) => {
      const { epoch } = await options.connect(given.signal);
      const known = options.models.find(epoch, model);
      if (known) return known;
      const handle = await handleFor(given, 'models');
      try {
        const models = await handle.listModels(given.signal);
        options.models.keep(epoch, models);
        const found = modelIn(models, model);
        if (!found) throw new Error(DAEMON_COPILOT_MODEL_GONE);
        return found;
      } finally {
        await handle.close();
      }
    },
    close: () => options.close?.(),
  };
}

export interface DaemonCopilotTurnSource {
  vaultReason(): Promise<CopilotSignInReason | undefined>;
  connection(): DaemonCopilotConnection;
}

export function createDaemonCopilotTurnSource(options: {
  readonly pilot: () => Promise<Pick<DaemonCopilotPilotHandle, 'pilot'>>;
  readonly reopen: () => Promise<void>;
  readonly policies: DaemonCopilotPolicyStore;
  readonly signIn: () => Promise<CopilotSignInReason | undefined>;
  readonly stopped: () => boolean;
  readonly onTurnFailure?: DaemonCopilotTurnFailureReport;
}): DaemonCopilotTurnSource {
  const models = createDaemonCopilotKeptModels();
  const admit = (): void => {
    if (options.stopped())
      throw new Error(DAEMON_COPILOT_SIGN_IN_MESSAGES.sign_in_unread);
  };
  const open: DaemonCopilotOpen = async (
    purpose,
    audience,
    policyKey,
    write,
    signal,
  ) => {
    admit();
    const { pilot } = await options.pilot();
    return pilot.open(purpose, audience, policyKey, write, signal);
  };

  const connection = (): DaemonCopilotConnection => {
    let held: DaemonCopilotHeldAccount | undefined;
    const connect = async (
      signal: AbortSignal,
    ): Promise<DaemonCopilotHeldAccount> => {
      admit();
      const elsewhere = await options.signIn();
      if (elsewhere)
        throw new Error(DAEMON_COPILOT_SIGN_IN_MESSAGES[elsewhere]);
      const { pilot } = await options.pilot();
      const { authority } = pilot;
      let state = await authority.status();
      if (renews(state)) state = await authority.demand();
      signal.throwIfAborted();
      const reason = vaultReason(state);
      if (reason || state.kind !== 'ready')
        throw new Error(
          DAEMON_COPILOT_SIGN_IN_MESSAGES[reason ?? 'sign_in_unread'],
        );
      await options.reopen();
      const changed = await options.signIn();
      if (changed) {
        pilot.revoke();
        throw new Error(DAEMON_COPILOT_SIGN_IN_MESSAGES[changed]);
      }
      signal.throwIfAborted();
      const { epoch, account } = state.head;
      const generation = authority.recipientGeneration();
      if (generation === undefined)
        throw new Error(DAEMON_COPILOT_SIGN_IN_MESSAGES.sign_in_unread);
      const now = {
        epoch,
        account: { host: account.host, login: account.login },
        current: (): boolean =>
          !options.stopped() && authority.recipientGeneration() === generation,
      };
      if (held && (held.epoch !== epoch || !held.current()))
        throw new Error(DAEMON_COPILOT_REVOKED);
      held ??= now;
      return held;
    };
    return createDaemonCopilotConnection({
      policies: options.policies,
      admit,
      open,
      connect,
      held: () => held,
      models,
      ...(options.onTurnFailure && { onTurnFailure: options.onTurnFailure }),
    });
  };

  return {
    vaultReason: async () => {
      if (options.stopped()) return 'sign_in_unread';
      try {
        return vaultReason(
          await (await options.pilot()).pilot.authority.status(),
        );
      } catch {
        return 'sign_in_unread';
      }
    },
    connection,
  };
}
