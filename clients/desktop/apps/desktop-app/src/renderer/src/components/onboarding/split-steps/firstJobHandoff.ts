import {
  reportClientAppError,
  startClientOperation,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';
import type { BotsSnapshot } from '@canopy/app-core';
import type { AppAdvisorWindowOpenRequest } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { postChatDraftText } from '@/lib/chatDraftInbox';
import { readOrchestratorPrimaryChatId } from '@/lib/bots/orchestrator-primary';
import type { FirstJobId, FirstJobSet } from '@/lib/onboarding/firstJobs';
import {
  resolveSendIdentity,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';
import { getChatToastAttribution } from '@/stores/chat/notifications';
import { useGitHubStore } from '@/stores/githubStore';
import { beginAppAdvisorDockRequest } from '@/stores/appAdvisorDockIntent';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import {
  beginFirstJobOpening,
  type FirstJobOpening,
  type FirstJobOpeningControl,
} from '@/stores/firstJobOpeningStore';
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

function tellUnsent(chatId: string): void {
  const { meta, onClick } = getChatToastAttribution({
    projectId: APP_ADVISOR_PROJECT_ID,
    worktreeId: BOT_PRIMARY_SCOPE_ID,
    chatId,
  });
  useGitHubStore
    .getState()
    .addToast(
      "Your message wasn't sent. It's waiting in the Primary chat's message box.",
      'info',
      onClick,
      meta,
    );
}

async function leaveUnsent(
  message: string,
  owner: number,
  isOnScreen: () => boolean,
): Promise<void> {
  try {
    await openUnsent(message, owner, isOnScreen);
  } catch (error: unknown) {
    reportClientAppError(error);
    if (useWorkspaceContextStore.getState().accountEpoch !== owner) return;
    useNavigationStore.getState().requestHomeComposerText(message);
  }
}

async function openUnsent(
  message: string,
  owner: number,
  isOnScreen: () => boolean,
): Promise<void> {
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
  if (!isOnScreen()) {
    tellUnsent(chatId);
    return;
  }
  const answered = beginAppAdvisorDockRequest({
    docked: true,
    botId: APP_ADVISOR_BOT_ID,
  });
  try {
    const state = await window.api.appAdvisor.openWindow({
      chatId,
      layout: 'docked',
      focus: true,
      focusComposer: true,
    });
    useAppAdvisorStore.getState().syncWindowState(state);
    answered(state);
  } catch (error: unknown) {
    answered(null);
    if (isOnScreen()) throw error;
    reportClientAppError(error);
    tellUnsent(chatId);
  }
}

function keepFirstJob(
  id: string,
  owner: number,
  reopen: (retry: () => void) => FirstJobOpeningControl,
  open: () => Promise<boolean>,
): () => void {
  const store = useOnboardingImportsStore;
  let active = true;
  let busy = false;
  const removeRow = (): void =>
    store.setState(({ rows }) => ({
      rows: rows.filter((row) => row.id !== id),
    }));
  const remove = (): void => {
    active = false;
    unsubscribe();
    removeRow();
  };
  const unsubscribe = useWorkspaceContextStore.subscribe((state) => {
    if (state.accountEpoch !== owner) remove();
  });
  const retry = async (): Promise<void> => {
    if (!active || busy) return;
    busy = true;
    const opening = reopen(retryNow);
    try {
      if (await open()) remove();
      else opening.failed(retryNow);
    } catch (error) {
      reportClientAppError(error);
      opening.failed(retryNow);
    } finally {
      busy = false;
    }
  };
  const retryNow = (): void => {
    void retry();
  };
  store.setState(({ rows }) => ({
    rows: [
      ...rows,
      {
        id,
        name: 'First job',
        status: 'failed',
        message: "Couldn't send your first job.",
        onRetry: retryNow,
        onDismiss: removeRow,
      },
    ],
  }));
  return retryNow;
}

export async function handOffFirstJob({
  jobId,
  jobSet,
  message,
  finish,
}: FirstJobHandoff): Promise<void> {
  const promptOwner = useWorkspaceContextStore.getState().accountEpoch;
  const quickPromptChatId = globalThis.crypto.randomUUID();
  const quickPromptUserMessageId = globalThis.crypto.randomUUID();
  const importing = finish.picked.length > 0;
  const begin = (
    start: Pick<FirstJobOpening, 'phase' | 'retry'>,
  ): FirstJobOpeningControl =>
    beginFirstJobOpening({
      chatId: quickPromptChatId,
      messageId: quickPromptUserMessageId,
      text: message,
      ...start,
    });
  let opening =
    jobId === null
      ? null
      : begin({ phase: importing ? 'importing' : 'sending' });
  const finishing = finishOnboarding(finish, {
    openImported: false,
    markers: [BOT_FIRST_ONBOARDING_MARKER],
  }).catch((error: unknown): OnboardingImportOutcome => {
    reportClientAppError(error);
    return 'failed';
  });
  if (jobId === null || opening === null) {
    await finishing;
    return;
  }
  const outcome = importing ? await finishing : 'none';
  if (useWorkspaceContextStore.getState().accountEpoch !== promptOwner) return;
  if (outcome === 'failed') {
    recordFailure(jobId, jobSet, 'import_failed');
    await leaveUnsent(message, promptOwner, opening.isOnScreen);
    opening.end();
    return;
  }
  opening.sending();
  const reopen = (retry: () => void): FirstJobOpeningControl => {
    opening = begin({ phase: 'retrying', retry });
    return opening;
  };
  const open = async (): Promise<boolean> => {
    const stamp = await resolveSendIdentity(promptOwner);
    if (
      stamp === null ||
      useWorkspaceContextStore.getState().accountEpoch !== promptOwner
    )
      return false;
    const request: AppAdvisorWindowOpenRequest = {
      botId: APP_ADVISOR_BOT_ID,
      quickPrompt: message,
      ...(stamp !== undefined && { promptOwner: stamp }),
      quickPromptChatId,
      quickPromptUserMessageId,
    };
    if (opening?.isOnScreen() !== true) {
      await window.api.appAdvisor.ensureWindow(request);
      return true;
    }
    const answered = beginAppAdvisorDockRequest({
      docked: true,
      botId: APP_ADVISOR_BOT_ID,
    });
    try {
      const state = await window.api.appAdvisor.openWindow({
        ...request,
        layout: 'docked',
        focus: true,
        focusComposer: true,
      });
      if (useWorkspaceContextStore.getState().accountEpoch === promptOwner)
        useAppAdvisorStore.getState().syncWindowState(state);
      answered(state);
      opening?.opened(state);
    } catch (error) {
      answered(null);
      throw error;
    }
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
      opening.failed(
        keepFirstJob(quickPromptUserMessageId, promptOwner, reopen, open),
      );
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
