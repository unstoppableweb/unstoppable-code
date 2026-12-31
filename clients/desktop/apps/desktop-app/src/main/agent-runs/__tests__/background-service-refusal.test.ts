/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import type * as CancelRouteModule from '../../lib/daemon-operation-cancel-route';
import type * as StartedServiceModule from '../../canopy-runtime/__tests__/message-login-started-service';
import { registerDaemonClaudeTerminalBotScopeGolden } from '../../terminal/__tests__/daemon-claude-terminal-bot-scope-suite';
import { registerDaemonClaudeTerminalHookRouteGolden } from '../../terminal/__tests__/daemon-claude-terminal-hook-route-suite';
import { registerDaemonWorkflowChatRouteSuite } from '../../canopy-runtime/__tests__/daemon-workflow-chat-route-suite';
import { registerDaemonDelegationSessionSuite } from './daemon-delegation-session-suite';
import { registerDaemonSubagentRoute } from './daemon-subagent-run-suite';
import { registerPullRequestReviewRefusalSuite } from '../../lib/__tests__/pull-request-review-refusal-suite';
import {
  describeDaemonModelDefault,
  describeDaemonOwnModelDefault,
} from '../../canopy-runtime/__tests__/daemon-model-default-suite';
import {
  describeDaemonOwnTurnCredentialAnswers,
  describeDaemonTurnCredentialIssuer,
} from '../../canopy-runtime/__tests__/daemon-turn-credentials-suite';
import {
  describeDaemonCustodyVouch,
  describeTurnCredentialVouch,
} from '../../canopy-runtime/__tests__/turn-credential-vouch-suite';
import {
  OperationLedgerError,
  RemoteOperationService,
  type OperationLedgerTransport,
  type OwnerLiveness,
} from '@canopy/core-runtime/node/operations';
import {
  BACKGROUND_SERVICE_NOT_RUNNING_MESSAGE,
  BACKGROUND_SERVICE_SECURITY_POLICY_LIKELY_MESSAGE,
  BACKGROUND_SERVICE_SECURITY_POLICY_MESSAGE,
  BackgroundServiceRefusedBeforeSaveError,
  assertBackgroundServiceReachable,
  backgroundServiceReady,
  isBackgroundServiceNotRunning,
  isRefusedBeforeSave,
} from '../background-service-refusal';
import type { currentSecurityPolicy } from '../background-service-refusal';
import { TurnWorkerUnavailableError } from '../turn-runs';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { DEFAULT_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';
import { registerManagedDelegationUnavailableSuite } from '../../app-advisor/__tests__/managed-delegation-unavailable-suite';
import { registerSkillShareNudgeClientSuite } from '../../agents/__tests__/skill-share-nudge-client-suite';
import { registerSkillSuggestionClientSuite } from '../../skill-suggestions/__tests__/skill-suggestion-client-suite';
import { registerSkillSuggestionScanSuite } from '../../skill-suggestions/__tests__/skill-suggestion-scan-suite';
import { registerComposerPayerSuite } from '@/stores/chat/web-core/__tests__/composer-payer-suite';
import { registerAutomationChatSendSuite } from '../../automations/__tests__/automation-chat-send-suite';
import { registerPairedScheduleLimitSuite } from '../../automations/__tests__/paired-schedule-limit-suite';
import { registerAgentMessageBotRecordSuite } from '../../canopy-runtime/__tests__/agent-message-bot-record-suite';
import { registerClaudeLoginRecordSuite } from '../../canopy-runtime/__tests__/claude-login-record-suite';
import { registerSpeechModelProxyRouteSuite } from '../../canopy-runtime/__tests__/speech-model-proxy-route-suite';
import { registerDaemonHostSendPayerSuite } from '../../canopy-runtime/__tests__/daemon-host-send-payer-suite';
import { registerCodexOwnKeySuite } from '../../canopy-runtime/__tests__/codex-own-key-suite';
import { registerShellOwnKeySuite } from '../../canopy-runtime/__tests__/shell-own-key-suite';
import { registerHookSendConnectionSuite } from '../../canopy-runtime/__tests__/hook-send-connection-suite';
import { registerHookTurnToolsSuite } from '../../canopy-runtime/__tests__/hook-turn-tools-suite';
import { registerTrustedHostSendConnectionSuite } from '../../canopy-runtime/__tests__/trusted-host-send-connection-suite';
import { registerDaemonSendPayerRouteSuite } from '../../canopy-runtime/__tests__/daemon-send-payer-route-suite';
import { registerDaemonTurnAccountChoiceSuite } from '../../canopy-runtime/__tests__/daemon-turn-account-choice-suite';
import { registerRemoteQueueChangesSuite } from '../../canopy-runtime/__tests__/remote-queue-changes-suite';

jest.mock('../../canopy-runtime/daemon-message-login', () =>
  jest
    .requireActual<typeof StartedServiceModule>(
      '../../canopy-runtime/__tests__/message-login-started-service',
    )
    .messageLoginWithStartedService(
      jest.requireActual('../../canopy-runtime/daemon-message-login'),
    ),
);

async function lateAdmission(): Promise<unknown> {
  const remote = new RemoteOperationService({
    transport: (): Promise<OperationLedgerTransport> =>
      new Promise<OperationLedgerTransport>(() => undefined),
    admitWithinMs: 1,
    liveness: {
      read: (): Promise<OwnerLiveness> => Promise.resolve('not-running'),
    },
  });
  try {
    return await remote
      .admit({
        kind: 'core.chat.turn.run',
        status: 'running',
        origin: { kind: 'client', sourceId: 'desktop-window-1' },
        owner: { kind: 'system', id: 'local-desktop' },
        scope: { workspaceId: 'alpha', worktreeId: 'main', chatId: 'chat-1' },
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
  } finally {
    remote.close();
  }
}

registerRemoteQueueChangesSuite();
registerDaemonSendPayerRouteSuite();
registerTrustedHostSendConnectionSuite();
registerHookSendConnectionSuite();
registerHookTurnToolsSuite();

describe('a send no background service could admit (CAN-6986)', () => {
  it('reads the late owner connection through the turn start failure', async () => {
    const late = await lateAdmission();
    expect(isBackgroundServiceNotRunning(late)).toBe(true);
    expect(
      isBackgroundServiceNotRunning(
        new TurnWorkerUnavailableError({ cause: late }),
      ),
    ).toBe(true);
    expect(
      isBackgroundServiceNotRunning(
        new Error('Dispatch failed.', {
          cause: new TurnWorkerUnavailableError({ cause: late }),
        }),
      ),
    ).toBe(true);
  });

  it('never reads another ledger failure or a plain error that way', () => {
    expect(
      isBackgroundServiceNotRunning(
        new TurnWorkerUnavailableError({
          cause: new OperationLedgerError('WRITER_UNAVAILABLE', 'Held.'),
        }),
      ),
    ).toBe(false);
    expect(
      isBackgroundServiceNotRunning(new TurnWorkerUnavailableError()),
    ).toBe(false);
    expect(isBackgroundServiceNotRunning(new Error('Nope.'))).toBe(false);
    expect(isBackgroundServiceNotRunning(undefined)).toBe(false);
  });

  it('tells a refusal before the prompt was saved from one after it', async () => {
    const late = await lateAdmission();
    const afterSave = new TurnWorkerUnavailableError({ cause: late });
    expect(isRefusedBeforeSave(afterSave)).toBe(false);
    expect(isBackgroundServiceNotRunning(afterSave)).toBe(true);
    const beforeSave = new BackgroundServiceRefusedBeforeSaveError(late);
    expect(isRefusedBeforeSave(beforeSave)).toBe(true);
    expect(
      isRefusedBeforeSave(new Error('Dispatch failed.', { cause: beforeSave })),
    ).toBe(true);
    expect(isBackgroundServiceNotRunning(beforeSave)).toBe(true);
  });

  it('says what SWAN ruled', () => {
    expect(BACKGROUND_SERVICE_NOT_RUNNING_MESSAGE).toBe(
      "The background service isn't running. Try again.",
    );
  });
});

describe('a send checks the background service before saving (CAN-6986)', () => {
  afterEach(() => {
    jest.dontMock('../../canopy-runtime/core-operation-adapter');
    jest.dontMock('../../canopy-runtime/electron-daemon-health');
    jest.resetModules();
  });

  it('refuses within the admission deadline when the owner connection never comes while the service may not run, sending nothing', async () => {
    const transport = jest.fn(
      (): Promise<OperationLedgerTransport> =>
        new Promise<OperationLedgerTransport>(() => undefined),
    );
    const remote = new RemoteOperationService({
      transport,
      admitWithinMs: 50,
      liveness: {
        read: (): Promise<OwnerLiveness> => Promise.resolve('unconfirmed'),
      },
    });
    try {
      const started = Date.now();
      const refused: unknown = await assertBackgroundServiceReachable({
        admitting: () => remote.admitting(),
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(BackgroundServiceRefusedBeforeSaveError);
      expect(isRefusedBeforeSave(refused)).toBe(true);
      expect(isBackgroundServiceNotRunning(refused)).toBe(true);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      remote.close();
    }
  });

  it('makes the session answer while health reports the service degraded, refusing one cached past its daemon', async () => {
    const late = await lateAdmission();
    const admitting = jest.fn(({ live }: { live: boolean }) =>
      live ? Promise.reject(late as Error) : Promise.resolve(),
    );
    const refused: unknown = await assertBackgroundServiceReachable({
      degraded: () => Promise.resolve(true),
      admitting,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(admitting).toHaveBeenCalledWith({ live: true });
    expect(isRefusedBeforeSave(refused)).toBe(true);
    expect(isBackgroundServiceNotRunning(refused)).toBe(true);
  });

  it.each([
    ['degraded', 'unavailable', true],
    ['degraded', 'reconnecting', true],
    ['healthy', 'ok', false],
  ] as const)(
    "asks the daemon-held ledger's session to answer by default only while %s (health %s)",
    async (_label, state, live) => {
      const admitting = jest.fn(() => Promise.resolve());
      jest.resetModules();
      jest.doMock('../../canopy-runtime/core-operation-adapter', () => ({
        daemonOperationServiceAdmitting: admitting,
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): { getStatus: () => unknown } => ({
          getStatus: (): unknown => ({ state, retry: 'idle', sequence: 1 }),
        }),
      }));
      const assertReachable = jest.requireActual<{
        assertBackgroundServiceReachable: typeof assertBackgroundServiceReachable;
      }>('../background-service-refusal').assertBackgroundServiceReachable;
      await expect(assertReachable()).resolves.toBeUndefined();
      expect(admitting).toHaveBeenCalledWith({ live });
    },
  );

  it.each([
    ['blocked', BACKGROUND_SERVICE_SECURITY_POLICY_MESSAGE],
    ['likely', BACKGROUND_SERVICE_SECURITY_POLICY_LIKELY_MESSAGE],
  ] as const)(
    'says why when health reports a security policy block (%s), still before save',
    async (securityPolicy, message) => {
      const late = await lateAdmission();
      const refused: unknown = await assertBackgroundServiceReachable({
        securityPolicy: () => Promise.resolve(securityPolicy),
        admitting: () => Promise.reject(late as Error),
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(isRefusedBeforeSave(refused)).toBe(true);
      expect(refused).toHaveProperty('message', message);
    },
  );

  it('still refuses before save when the security policy read fails', async () => {
    const late = await lateAdmission();
    const refused: unknown = await assertBackgroundServiceReachable({
      securityPolicy: () => Promise.reject(new Error('health unreadable')),
      admitting: () => Promise.reject(late as Error),
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(isRefusedBeforeSave(refused)).toBe(true);
    expect(refused).toHaveProperty(
      'message',
      BACKGROUND_SERVICE_NOT_RUNNING_MESSAGE,
    );
  });

  it.each([
    [{ reason: 'security_policy_blocked' }, 'blocked'],
    [
      { reason: 'security_policy_blocked', securityPolicyLikely: true },
      'likely',
    ],
    [
      {
        reason: 'security_policy_blocked',
        securityPolicyLikely: true,
        securityTools: ['crowdstrike_falcon'],
      },
      'blocked',
    ],
    [{ reason: 'start_failed' }, 'none'],
  ] as const)(
    "reads a security policy block from main's health (%j)",
    async (fields, expected) => {
      jest.resetModules();
      jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): { getStatus: () => unknown } => ({
          getStatus: (): unknown => ({
            state: 'unavailable',
            retry: 'idle',
            sequence: 1,
            ...fields,
          }),
        }),
      }));
      const { currentSecurityPolicy: read } = jest.requireActual<{
        currentSecurityPolicy: typeof currentSecurityPolicy;
      }>('../background-service-refusal');
      await expect(read()).resolves.toBe(expected);
    },
  );

  it('passes when the admission would get its session', async () => {
    await expect(
      assertBackgroundServiceReachable({ admitting: () => Promise.resolve() }),
    ).resolves.toBeUndefined();
  });

  it('leaves any other failure to the send', async () => {
    await expect(
      assertBackgroundServiceReachable({
        admitting: () => Promise.reject(new Error('Not the owner.')),
      }),
    ).resolves.toBeUndefined();
  });
});

describe('a cancel sent to the background service (CAN-10760)', () => {
  const MOCKED = [
    '../../canopy-runtime/electron-daemon-access',
    '../../canopy-runtime/electron-daemon-health',
    '../../pipelines/daemon-pipeline-owner',
  ];

  afterEach(() => {
    for (const path of MOCKED) jest.dontMock(path);
    jest.resetModules();
  });

  it('is refused while the app cannot claim the service, and goes out on a new connection once it can', async () => {
    const manifest = { has: (): boolean => false };
    const unproven = { name: 'before the claim', manifest };
    const proven = { name: 'after the claim', manifest };
    const get = jest.fn(
      (_caller: unknown, _signal: unknown, options?: object) =>
        Promise.resolve({ client: options ? proven : unproven }),
    );
    const claim = jest
      .fn(() => Promise.resolve())
      .mockRejectedValueOnce(new Error('The claim was refused.'));
    jest.resetModules();
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonConnections: (): object => ({ get }),
      getElectronDaemonFilesContext: (): Promise<object> =>
        Promise.resolve({ authorityId: 'authority' }),
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): object => ({
        setConsumerEnabled: (): void => undefined,
      }),
    }));
    jest.doMock('../../pipelines/daemon-pipeline-owner', () => ({
      ensureDaemonPipelineOwnerSettlement: claim,
      setDaemonPipelineOwnerScopeHandler: (): void => undefined,
    }));
    const { daemonOperationCancelClient } = jest.requireActual<
      typeof CancelRouteModule
    >('../../lib/daemon-operation-cancel-route');

    await expect(daemonOperationCancelClient()).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        message: 'Operations cannot be cancelled right now. Try again.',
      },
    });
    await expect(daemonOperationCancelClient()).resolves.toBe(proven);
    expect(claim).toHaveBeenCalledTimes(2);
  });
});

describe('a scheduled run waits for the background service to take admissions (CAN-10252)', () => {
  it('is ready only while health is ok and a live ledger read answers', async () => {
    const live: boolean[] = [];
    const admitting = (options: { readonly live: boolean }): Promise<void> => {
      live.push(options.live);
      return Promise.resolve();
    };
    expect(
      await backgroundServiceReady({
        degraded: () => Promise.resolve(true),
        admitting,
      }),
    ).toBe(false);
    expect(live).toEqual([]);
    expect(
      await backgroundServiceReady({
        degraded: () => Promise.resolve(false),
        admitting,
      }),
    ).toBe(true);
    expect(live).toEqual([true]);
    const refusal = await lateAdmission();
    if (!(refusal instanceof Error)) throw new Error('The ledger admitted.');
    expect(
      await backgroundServiceReady({
        degraded: () => Promise.resolve(false),
        admitting: () => Promise.reject(refusal),
      }),
    ).toBe(false);
    expect(
      await backgroundServiceReady({
        degraded: () => Promise.reject(new Error('Health is unreadable.')),
        admitting,
      }),
    ).toBe(false);
  });
});

let preferences: PreferencesData = DEFAULT_PREFERENCES;
registerDaemonDelegationSessionSuite();

registerManagedDelegationUnavailableSuite({
  read: () => Promise.resolve(preferences),
  save: (patch) => {
    preferences = { ...preferences, ...patch };
    return Promise.resolve();
  },
});
registerSkillShareNudgeClientSuite();
registerSkillSuggestionClientSuite();
registerSkillSuggestionScanSuite();
registerDaemonSubagentRoute();
registerPullRequestReviewRefusalSuite();

registerDaemonClaudeTerminalHookRouteGolden();
registerDaemonClaudeTerminalBotScopeGolden();
registerDaemonWorkflowChatRouteSuite();

registerDaemonHostSendPayerSuite();
registerShellOwnKeySuite();
registerCodexOwnKeySuite();
registerAgentMessageBotRecordSuite();
registerAutomationChatSendSuite();
registerPairedScheduleLimitSuite();
describeDaemonTurnCredentialIssuer();
describeTurnCredentialVouch();
registerDaemonTurnAccountChoiceSuite();
registerClaudeLoginRecordSuite();
registerSpeechModelProxyRouteSuite();
registerComposerPayerSuite();
describeDaemonModelDefault();
describeDaemonOwnModelDefault();
describeDaemonOwnTurnCredentialAnswers();
describeDaemonCustodyVouch();
