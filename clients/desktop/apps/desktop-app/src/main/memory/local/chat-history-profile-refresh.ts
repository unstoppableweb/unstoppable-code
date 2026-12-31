import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  BACKGROUND_HELPER_PRIORITIES,
  enqueueBackgroundHelperTask,
} from '../../lib/background-helper-queue';
import { replicaAwareLocalMemoryScopeDir } from './scope-resolver';
import { canopyMemoryEnabled } from '../../lib/canopy-memory-setting';
import { readPreferencesFile } from '../../lib/preferences-store';
import { broadcastLocalMemoryChanged } from './change-events';
import {
  prepareChatHistoryProfileInput,
  readChatHistoryProfileState,
  renderChatHistoryProfileIndexLine,
  renderChatHistoryProfileTopic,
  saveChatHistoryProfile,
  validateChatHistoryProfile,
  type ChatHistoryProfileGeneration,
  type ChatHistoryProfileGenerator,
  type ChatHistoryProfileInput,
  type PreparedChatHistoryProfile,
} from './chat-history-profile';
import { isLocalMemoryConsolidationRunning } from './consolidation-run-tracker';
import { recordConsolidationRun } from './consolidation-state';
import { resolveLocalMemoryRunModel } from './helper-model';
import { isHelperNoBillingSourceError } from '@canopy/desktop-shared/node/agent/helper-no-billing-source';

export type ChatHistoryProfileRefreshResult =
  | { status: 'updated' | 'unchanged' | 'no-titles' | 'disabled' | 'no-facts' }
  | {
      status: 'invalid-output' | 'failed' | 'model-unavailable';
      reason: string;
    };

const INVALID_OUTPUT_REASON =
  'The chat history profile did not match the expected format';

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readEnabledPreferences(): Promise<PreferencesData | null> {
  const preferences = await readPreferencesFile().catch(() => null);
  return preferences !== null && (await canopyMemoryEnabled(preferences))
    ? preferences
    : null;
}

const generateWithLocalMemoryModel: ChatHistoryProfileGenerator = async (
  prepared,
  helperModel,
) => {
  const { generateChatHistoryProfile } =
    await import('./chat-history-profile-generator');
  return generateChatHistoryProfile(prepared, helperModel);
};

async function skipForUnavailableModel(
  scopeDir: string,
  reason: string,
): Promise<ChatHistoryProfileRefreshResult> {
  if (!isLocalMemoryConsolidationRunning(scopeDir)) {
    await recordConsolidationRun(scopeDir, { result: 'skipped', reason })
      .then(() => broadcastLocalMemoryChanged({ scope: 'user' }))
      .catch(() => undefined);
  }
  return { status: 'model-unavailable', reason };
}

async function summarizeAndSave(
  prepared: PreparedChatHistoryProfile,
  scopeDir: string,
): Promise<ChatHistoryProfileRefreshResult> {
  const preferences = await readEnabledPreferences();
  if (!preferences) return { status: 'disabled' };

  const run = await resolveLocalMemoryRunModel(preferences);
  if ('refusal' in run) {
    const reason = run.refusal.reason ?? run.refusal.result;
    if (run.refusal.result === 'skipped') {
      return skipForUnavailableModel(scopeDir, reason);
    }
    process.emitWarning(reason, { code: 'LOCAL_MEMORY_CHAT_PROFILE_FAILED' });
    return { status: 'failed', reason };
  }
  const { helperModel } = run;

  let generation: ChatHistoryProfileGeneration;
  try {
    generation = await generateWithLocalMemoryModel(prepared, helperModel);
  } catch (error) {
    if (isHelperNoBillingSourceError(error)) {
      return skipForUnavailableModel(scopeDir, error.message);
    }
    const reason = failureReason(error);
    process.emitWarning(reason, { code: 'LOCAL_MEMORY_CHAT_PROFILE_FAILED' });
    return { status: 'failed', reason };
  }

  const facts = validateChatHistoryProfile(generation.output, prepared);
  if (facts === null) {
    generation.finalize('failure', INVALID_OUTPUT_REASON);
    process.emitWarning(INVALID_OUTPUT_REASON, {
      code: 'LOCAL_MEMORY_CHAT_PROFILE_INVALID_OUTPUT',
    });
    return { status: 'invalid-output', reason: INVALID_OUTPUT_REASON };
  }

  const refreshedAt = new Date();
  try {
    await saveChatHistoryProfile(scopeDir, {
      ...(facts.length > 0
        ? {
            profile: {
              topic: renderChatHistoryProfileTopic(
                facts,
                prepared,
                refreshedAt,
              ),
              indexLine: renderChatHistoryProfileIndexLine(facts),
            },
          }
        : {}),
      state: {
        version: 1,
        inputHash: prepared.inputHash,
        refreshedAt: refreshedAt.toISOString(),
        result: facts.length > 0 ? 'updated' : 'no-facts',
      },
    });
  } catch (error) {
    const reason = failureReason(error);
    generation.finalize('failure', reason);
    process.emitWarning(reason, { code: 'LOCAL_MEMORY_CHAT_PROFILE_FAILED' });
    return { status: 'failed', reason };
  }
  generation.finalize('success');
  if (facts.length === 0) return { status: 'no-facts' };
  broadcastLocalMemoryChanged({ scope: 'user' });
  return { status: 'updated' };
}

export type ChatHistoryProfileSource =
  | ChatHistoryProfileInput
  | (() => ChatHistoryProfileInput | Promise<ChatHistoryProfileInput>);

export async function refreshChatHistoryProfile(
  source: ChatHistoryProfileSource,
): Promise<ChatHistoryProfileRefreshResult> {
  if (!(await readEnabledPreferences())) return { status: 'disabled' };
  const input = typeof source === 'function' ? await source() : source;
  const prepared = prepareChatHistoryProfileInput(input);
  if (!prepared) return { status: 'no-titles' };
  const scopeDir = replicaAwareLocalMemoryScopeDir({ scope: 'user' });
  const state = await readChatHistoryProfileState(scopeDir);
  if (state?.inputHash === prepared.inputHash) return { status: 'unchanged' };
  return enqueueBackgroundHelperTask({
    priority: BACKGROUND_HELPER_PRIORITIES.memoryImport,
    task: () => summarizeAndSave(prepared, scopeDir),
  });
}

interface RefreshRequest {
  input: ChatHistoryProfileSource;
}

let activeRefresh: Promise<void> | null = null;
let queuedRefresh: { request: RefreshRequest; done: Promise<void> } | null =
  null;

async function runRefresh(request: RefreshRequest): Promise<void> {
  try {
    await refreshChatHistoryProfile(request.input);
  } catch (error) {
    process.emitWarning(failureReason(error), {
      code: 'LOCAL_MEMORY_CHAT_PROFILE_FAILED',
    });
  }
}

function startRefresh(request: RefreshRequest): Promise<void> {
  const run = runRefresh(request).finally(() => {
    if (activeRefresh === run) activeRefresh = null;
  });
  activeRefresh = run;
  return run;
}

export function requestChatHistoryProfileRefresh(
  input: ChatHistoryProfileSource,
): Promise<void> {
  if (queuedRefresh) {
    queuedRefresh.request.input = input;
    return queuedRefresh.done;
  }
  if (activeRefresh) {
    const request: RefreshRequest = { input };
    const done = activeRefresh.then(() => {
      queuedRefresh = null;
      return startRefresh(request);
    });
    queuedRefresh = { request, done };
    return done;
  }
  return startRefresh({ input });
}
