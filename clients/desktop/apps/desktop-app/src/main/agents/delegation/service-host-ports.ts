import type * as AppAdvisorWatchersModule from '../../app-advisor/watchers';
import type * as BotEffectAdmissionModule from '../../bots/bot-effect-admission';
import type * as ChatServiceModule from '../../services/chat-service';
import type * as ResolveWorktreeModule from '../../lib/resolve-worktree';
import type * as PreferencesStoreModule from '../../lib/preferences-store';

export { getOpenCodeConnectionGeneration } from '../../opencode/connection';
export { getCopilotAccountGeneration } from '../../copilot/connection';
export { getAntigravityConnectionGeneration } from '@canopy/core-runtime/node/agent/providers/antigravity';
export { getCursorAccountGeneration } from '../../cursor/connection';
export {
  loadCanopyCloudAccount,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from '../../lib/canopy-cloud-account-store';
export type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
export { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
export { resolveSessionWorkOwner } from '../work-owner';
export { clampToLiveApprovalMode } from '../../approvals/live-approval-modes';
export { resolveAgentModelRuntime } from '../agent-model-runtime';
export { getAuthoritativeConfiguredModel } from '../../lib/model-config';
export { isModelBlockedByStoredPolicy } from '../../lib/model-policy-state';
export { getWorktreeDataDir } from '../../lib/paths';
export { guardBotEntry } from '../../bots/bot-entry-guard';
export { validateId } from '../../lib/validation';
export { logMainProcessWarn } from '../../lib/main-process-logging';
export { type AgentInterfacePort } from '../agent-interface-port';
export { windowAgentInterfacePort } from '../../agent-host-adapters/window-agent-interface-port';
export { installRunsEnteringInterestListener } from '../../ipc/chat-interest-registry';
export { buildManagedDelegationToolPrompt } from '../../canopy-tools/prompting';
export { getObservabilityService } from '../../observability';
export { WatcherRecipientNotReadyError } from '../../app-advisor/local-watcher-scheduler';
export {
  registerLedgerDelegateSource,
  registerLedgerDelegateLineageSource,
  registerLedgerNewDelegateSource,
  type LedgerDelegateLineageOwner,
  type LedgerLiveDelegate,
} from '../../ledger/delegate-owners';
export {
  notifyLedgerSessionEnded,
  registerLedgerDelegateGenerationSource,
  registerLedgerDelegateSweepAdmission,
  type LedgerSessionEndTransition,
} from '../../ledger/session-end-sweep-ports';
export type { LedgerToolsRuntime } from '../../canopy-tools/ledger-tools-runtime';

export const loadAppAdvisorWatchers = (): Promise<
  typeof AppAdvisorWatchersModule
> => import('../../app-advisor/watchers');
export const loadBotEffectAdmission = (): Promise<
  typeof BotEffectAdmissionModule
> => import('../../bots/bot-effect-admission');
export const loadChatService = (): Promise<typeof ChatServiceModule> =>
  import('../../services/chat-service');
export const loadResolveWorktree = (): Promise<typeof ResolveWorktreeModule> =>
  import('../../lib/resolve-worktree');
export const loadPreferencesStore = (): Promise<
  typeof PreferencesStoreModule
> => import('../../lib/preferences-store');
