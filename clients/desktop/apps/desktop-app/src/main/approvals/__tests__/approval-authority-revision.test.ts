/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import type * as StartedServiceModule from '../../canopy-runtime/__tests__/message-login-started-service';
import { registerAgreeAtComputerSuite } from '../../canopy-runtime/__tests__/agree-at-computer-suite';
import { registerDaemonBotSendRouteSuite } from '../../canopy-runtime/__tests__/daemon-bot-send-route-suite';
import { registerDaemonBotTabEgressSuite } from '../../canopy-runtime/__tests__/daemon-bot-tab-egress-suite';
import { registerDaemonChatLaunchReasonSuite } from '../../canopy-runtime/__tests__/daemon-chat-launch-reason-suite';
import { registerDaemonChatTurnAuditRouteSuite } from '../../canopy-runtime/__tests__/daemon-chat-turn-audit-route-suite';
import { registerAsyncQuestionAnswerRouteSuite } from '../../canopy-runtime/__tests__/async-question-answer-route-suite';
import { registerBotQuestionAnswerRouteSuite } from '../../canopy-runtime/__tests__/bot-question-answer-route-suite';
import { registerDaemonPairedDismissSuite } from '../../canopy-runtime/__tests__/daemon-paired-dismiss-suite';
import { registerOutsideAgentSendRouteSuite } from '../../canopy-runtime/__tests__/outside-agent-send-route-suite';
import { registerPairedDirectSendRouteSuite } from '../../canopy-runtime/__tests__/paired-direct-send-route-suite';
import { registerPairedQuestionAnswerRouteSuite } from '../../canopy-runtime/__tests__/paired-question-answer-route-suite';
import { registerPlanApprovalRouteSuite } from '../../canopy-runtime/__tests__/plan-approval-route-suite';
import { registerTerminalPlanApprovalSuite } from '../../canopy-runtime/__tests__/terminal-plan-approval-suite';
import { registerSplitAgentDaemonSendSuite } from '../../canopy-tools/__tests__/split-agent-daemon-send-suite';
import { registerClaudeTerminalTurnRecoveryGolden } from '../../terminal/__tests__/claude-terminal-turn-recovery-suite';
import { registerDaemonClaudeTerminalChatRouteGolden } from '../../terminal/__tests__/daemon-claude-terminal-chat-route-suite';
import { registerMainHostedStoppingAgentsSuite } from '../../canopy-runtime/__tests__/main-hosted-stopping-agents-suite';
import { registerReopenedTerminalRecoveryGolden } from '../../terminal/__tests__/reopened-terminal-recovery-suite';
import {
  beginApprovalModeTransition,
  clearLiveApprovalMode,
  endApprovalModeTransition,
  setLiveApprovalMode,
} from '../live-approval-modes';
import {
  getApprovalAuthorityRevision,
  markApprovalDefaultsChanged,
  markChatApprovalStateChanged,
  markGlobalApprovalRulesChanged,
  markWorkspaceApprovalRulesChanged,
  onApprovalAuthorityRevision,
  trackPreferencesAuthoritySave,
  trackWorkspaceApprovalRulesSave,
} from '../rule-revisions';
import { registerPairedPlanApprovalSuite } from './paired-plan-approval-suite';

jest.mock('../../canopy-runtime/daemon-message-login', () =>
  jest
    .requireActual<typeof StartedServiceModule>(
      '../../canopy-runtime/__tests__/message-login-started-service',
    )
    .messageLoginWithStartedService(
      jest.requireActual('../../canopy-runtime/daemon-message-login'),
    ),
);

jest.mock('../../services/files-service', () => ({
  listFileTreeRoots: jest.fn(),
}));

jest.setTimeout(120_000);

function nextMicrotask(): Promise<void> {
  return new Promise((resolve) => {
    queueMicrotask(resolve);
  });
}

async function advancesRevision(mark: () => unknown): Promise<void> {
  const before = getApprovalAuthorityRevision();
  await mark();
  expect(getApprovalAuthorityRevision()).toBeGreaterThan(before);
}

registerMainHostedStoppingAgentsSuite();

describe('approval authority revision', () => {
  it('every authority mark advances the revision', async () => {
    await advancesRevision(() => markWorkspaceApprovalRulesChanged('w'));
    await advancesRevision(() => markGlobalApprovalRulesChanged());
    await advancesRevision(() => markApprovalDefaultsChanged());
    await advancesRevision(() =>
      markChatApprovalStateChanged({
        projectId: 'p',
        worktreeId: 't',
        chatId: 'c',
      }),
    );

    let settleWorkspaceSave: () => void = () => undefined;
    const workspaceSave = new Promise<void>((resolve) => {
      settleWorkspaceSave = resolve;
    });
    await advancesRevision(() => {
      void trackWorkspaceApprovalRulesSave('w', workspaceSave);
    });
    await advancesRevision(async () => {
      settleWorkspaceSave();
      await workspaceSave;
      await Promise.resolve();
    });

    let settlePreferencesSave: () => void = () => undefined;
    const preferencesSave = new Promise<void>((resolve) => {
      settlePreferencesSave = resolve;
    });
    await advancesRevision(() => {
      void trackPreferencesAuthoritySave(preferencesSave, {
        narrowsFileWrites: false,
      });
    });
    await advancesRevision(async () => {
      settlePreferencesSave();
      await preferencesSave;
      await Promise.resolve();
    });

    await advancesRevision(() => setLiveApprovalMode('p', 't', 'c', 'ask'));
    await advancesRevision(() => clearLiveApprovalMode('p', 't', 'c'));
    let generation = 0;
    await advancesRevision(() => {
      generation = beginApprovalModeTransition('p', 't', 'c', 'auto');
    });
    await advancesRevision(() =>
      endApprovalModeTransition('p', 't', 'c', generation),
    );
  });

  it('listeners run once per microtask with the newest revision', async () => {
    const seen: number[] = [];
    const unsubscribe = onApprovalAuthorityRevision((revision) => {
      seen.push(revision);
    });

    markGlobalApprovalRulesChanged();
    markApprovalDefaultsChanged();
    markWorkspaceApprovalRulesChanged('w');
    expect(seen).toEqual([]);

    await nextMicrotask();
    expect(seen).toEqual([getApprovalAuthorityRevision()]);

    unsubscribe();
    markApprovalDefaultsChanged();
    await nextMicrotask();
    expect(seen).toHaveLength(1);
  });

  it('a throwing listener does not stop the others', async () => {
    const seen: number[] = [];
    const unsubscribeThrowing = onApprovalAuthorityRevision(() => {
      throw new Error('listener failed');
    });
    const unsubscribe = onApprovalAuthorityRevision((revision) => {
      seen.push(revision);
    });

    markApprovalDefaultsChanged();
    await nextMicrotask();

    expect(seen).toEqual([getApprovalAuthorityRevision()]);
    unsubscribeThrowing();
    unsubscribe();
  });

  it('overlapping uncertain saves keep the most restrictive authority snapshot', async () => {
    const { createApprovalRuleRevisions } =
      await import('@canopy/core-runtime/node/agent/approvals');
    const revisions = createApprovalRuleRevisions();
    const base = {
      createdAt: '2026-12-10T00:00:00.000Z',
      origin: 'settings' as const,
    };
    const allowA = {
      ...base,
      id: 'allow-a',
      behavior: 'allow' as const,
      target: { kind: 'file-write' as const, path: 'a/**' },
    };
    const allowB = {
      ...base,
      id: 'allow-b',
      behavior: 'allow' as const,
      target: { kind: 'file-write' as const, path: 'b/**' },
    };
    const denyC = {
      ...base,
      id: 'deny-c',
      behavior: 'deny' as const,
      target: { kind: 'command' as const, pattern: 'rm *' },
    };
    const defaults = {
      worktree: 'full-access' as const,
      cowork: 'auto' as const,
      appAdvisor: 'auto' as const,
    };
    revisions.markPreferencesAuthorityUnconfirmed({
      globalApprovalRules: [allowA, allowB],
      approvalDefaults: defaults,
    });
    revisions.markPreferencesAuthorityUnconfirmed({
      globalApprovalRules: [allowA, denyC],
      approvalDefaults: { ...defaults, worktree: 'ask' },
    });
    const { confirmed } = await revisions.readPreferencesApprovalAuthority(() =>
      Promise.resolve(null),
    );
    expect(confirmed?.globalApprovalRules).toEqual([allowA, denyC]);
    expect(confirmed?.approvalDefaults.worktree).toBe('ask');
  });
});

registerDaemonBotTabEgressSuite();
registerSplitAgentDaemonSendSuite();
registerDaemonBotSendRouteSuite();
registerDaemonChatTurnAuditRouteSuite();
registerDaemonChatLaunchReasonSuite();
registerTerminalPlanApprovalSuite();
registerPlanApprovalRouteSuite();
registerPairedDirectSendRouteSuite();
registerOutsideAgentSendRouteSuite();
registerPairedQuestionAnswerRouteSuite();
registerAgreeAtComputerSuite();
registerAsyncQuestionAnswerRouteSuite();
registerBotQuestionAnswerRouteSuite();
registerDaemonPairedDismissSuite();
registerPairedPlanApprovalSuite();
registerDaemonClaudeTerminalChatRouteGolden();
registerClaudeTerminalTurnRecoveryGolden();
registerReopenedTerminalRecoveryGolden();
