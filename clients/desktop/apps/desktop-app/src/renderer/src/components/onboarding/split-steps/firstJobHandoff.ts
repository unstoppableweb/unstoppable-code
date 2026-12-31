import {
  reportClientAppError,
  startClientOperation,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';
import type { BotsSnapshot } from '@canopy/app-core';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { postChatDraftText } from '@/lib/chatDraftInbox';
import { readOrchestratorPrimaryChatId } from '@/lib/bots/orchestrator-primary';
import type { FirstJobId, FirstJobSet } from '@/lib/onboarding/firstJobs';
import {
  resolveSendIdentity,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { BOT_FIRST_ONBOARDING_MARKER } from '../first-run-marker';
import {
  finishOnboarding,
  useOnboardingImportsStore,
  type OnboardingFinish,
  type OnboardingImportOutcome,
} from './onboardingImports';

const SEND = 'canopy.onboarding_first_job_send';
const FAIL = 'canopy.onboarding_first_job_fail';

type FirstJobFailure = 'import_failed' | 'send_failed';

export interface FirstJobHandoff {
  readonly jobId: FirstJobId | null;
  readonly jobSet: FirstJobSet;
  readonly message: string;
  readonly finish: OnboardingFinish;
}

function recordFailure(
  jobId: FirstJobId,
  jobSet: FirstJobSet,
  reason: FirstJobFailure,
): void {
  const context = { job_id: jobId, job_set: jobSet, failure_reason: reason };
  startClientOperation(FAIL, { context });
  succeedClientOperation(FAIL, { context });
}

function postDraft(chatId: string, message: string): boolean {
  try {
    postChatDraftText(chatId, message);
    return true;
  } catch (error: unknown) {
    reportClientAppError(error);
    return false;
  }
}

async function leaveUnsent(message: string, owner: number): Promise<void> {
  try {
    await openUnsent(message, owner);
  } catch (error: unknown) {
    reportClientAppError(error);
    if (useWorkspaceContextStore.getState().accountEpoch !== owner) return;
    useNavigationStore.getState().requestHomeComposerText(message);
  }
}

async function openUnsent(message: string, owner: number): Promise<void> {
  const chatId = await readOrchestratorPrimaryChatId({
    listBots: (): Promise<BotsSnapshot> =>
      ipcCanopyClient.bots?.list() ??
      Promise.resolve({ status: 'unavailable' }),
    readChatTabIds: async (scope): Promise<readonly string[]> =>
      (await window.api.chat.getState(scope)).tabsFile.tabs.map(
        (tab) => tab.id,
      ),
  });
  if (useWorkspaceContextStore.getState().accountEpoch !== owner) return;
  if (chatId === null || !postDraft(chatId, message)) {
    useNavigationStore.getState().requestHomeComposerText(message);
    return;
  }
  const state = await window.api.appAdvisor.openWindow({
    chatId,
    layout: 'docked',
    focus: true,
    focusComposer: true,
  });
  useAppAdvisorStore.getState().syncWindowState(state);
}

function keepFirstJob(
  id: string,
  owner: number,
  open: () => Promise<boolean>,
): void {
  const store = useOnboardingImportsStore;
  let active = true;
  let busy = false;
  const remove = (): void => {
    active = false;
    unsubscribe();
    store.setState(({ rows }) => ({
      rows: rows.filter((row) => row.id !== id),
    }));
  };
  const unsubscribe = useWorkspaceContextStore.subscribe((state) => {
    if (state.accountEpoch !== owner) remove();
  });
  const retry = async (): Promise<void> => {
    if (!active || busy) return;
    busy = true;
    try {
      if (await open()) remove();
    } catch (error) {
      reportClientAppError(error);
    } finally {
      busy = false;
    }
  };
  store.setState(({ rows }) => ({
    rows: [
      ...rows,
      {
        id,
        name: 'First job',
        status: 'failed',
        message: "Couldn't send your first job.",
        onRetry: (): void => {
          void retry();
        },
        onDismiss: remove,
      },
    ],
  }));
}

export async function handOffFirstJob({
  jobId,
  jobSet,
  message,
  finish,
}: FirstJobHandoff): Promise<void> {
  const promptOwner = useWorkspaceContextStore.getState().accountEpoch;
  const finishing = finishOnboarding(finish, {
    openImported: false,
    markers: [BOT_FIRST_ONBOARDING_MARKER],
  }).catch((error: unknown): OnboardingImportOutcome => {
    reportClientAppError(error);
    return 'failed';
  });
  if (jobId === null) {
    await finishing;
    return;
  }
  const outcome = finish.picked.length > 0 ? await finishing : 'none';
  if (useWorkspaceContextStore.getState().accountEpoch !== promptOwner) return;
  if (outcome === 'failed') {
    recordFailure(jobId, jobSet, 'import_failed');
    if (useWorkspaceContextStore.getState().accountEpoch === promptOwner)
      await leaveUnsent(message, promptOwner);
    return;
  }
  const quickPromptChatId = globalThis.crypto.randomUUID();
  const quickPromptUserMessageId = globalThis.crypto.randomUUID();
  const open = async (): Promise<boolean> => {
    const stamp = await resolveSendIdentity(promptOwner);
    if (
      stamp === null ||
      useWorkspaceContextStore.getState().accountEpoch !== promptOwner
    )
      return false;
    const state = await window.api.appAdvisor.openWindow({
      botId: APP_ADVISOR_BOT_ID,
      layout: 'docked',
      focus: true,
      focusComposer: true,
      quickPrompt: message,
      ...(stamp !== undefined && { promptOwner: stamp }),
      quickPromptChatId,
      quickPromptUserMessageId,
    });
    if (useWorkspaceContextStore.getState().accountEpoch === promptOwner)
      useAppAdvisorStore.getState().syncWindowState(state);
    return true;
  };
  let opened = false;
  try {
    opened = await open();
  } catch (error: unknown) {
    reportClientAppError(error);
  }
  if (!opened) {
    recordFailure(jobId, jobSet, 'send_failed');
    await finishing;
    if (useWorkspaceContextStore.getState().accountEpoch === promptOwner)
      keepFirstJob(quickPromptUserMessageId, promptOwner, open);
    return;
  }
  const context = {
    job_id: jobId,
    job_set: jobSet,
    is_project_imported: outcome === 'imported',
  };
  startClientOperation(SEND, { context });
  succeedClientOperation(SEND, { context });
  await finishing;
}
