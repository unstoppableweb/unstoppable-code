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
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { BOT_FIRST_ONBOARDING_MARKER } from '../first-run-marker';
import {
  finishOnboarding,
  type OnboardingFinish,
  type OnboardingImportOutcome,
} from './onboardingImports';

const SEND = 'canopy.onboarding_first_job_send';
const FAIL = 'canopy.onboarding_first_job_fail';

/** Why a first job wasn't sent: never its text. */
type FirstJobFailure = 'import_failed' | 'send_failed';

/** What the first-job step hands to the app once the dialog has closed. */
export interface FirstJobHandoff {
  /** The job picked, or `null` for Skip: nothing is sent or added. */
  readonly jobId: FirstJobId | null;
  readonly jobSet: FirstJobSet;
  /** The message to send, with the project, topic or words filled in. */
  readonly message: string;
  /** The tour's project to add first, or nothing to add. */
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

/** Posts the draft for the Bot window; false when storage refused it. */
function postDraft(chatId: string, message: string): boolean {
  try {
    postChatDraftText(chatId, message);
    return true;
  } catch (error: unknown) {
    reportClientAppError(error);
    return false;
  }
}

/**
 * Leaves the job in the Orchestrator's composer, unsent, and opens it there:
 * in its Primary chat, through the draft inbox the Bot window reads (as a
 * migrated task's handoff is). Without a Primary to hold it, or when the
 * window can't be opened, the text goes to Home's composer, which starts on
 * the bot after this onboarding: the job always ends up somewhere visible.
 */
async function leaveUnsent(message: string): Promise<void> {
  try {
    await openUnsent(message);
  } catch (error: unknown) {
    reportClientAppError(error);
    useNavigationStore.getState().requestHomeComposerText(message);
  }
}

async function openUnsent(message: string): Promise<void> {
  const chatId = await readOrchestratorPrimaryChatId({
    listBots: (): Promise<BotsSnapshot> =>
      ipcCanopyClient.bots?.list() ??
      Promise.resolve({ status: 'unavailable' }),
    readChatTabIds: async (scope): Promise<readonly string[]> =>
      (await window.api.chat.getState(scope)).tabsFile.tabs.map(
        (tab) => tab.id,
      ),
  });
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

/**
 * The first-job step's handoff (CAN-10444), after the dialog has closed:
 * 1. First run, and bot-first onboarding with it, is marked done, and the
 *    tour's project is added through first run's own import ("Adding…" in
 *    the sidebar).
 * 2. The Orchestrator opens docked on a new chat beside its Primary with the
 *    job sent as the person's first message, through the quick prompt on its
 *    window request: for a tour, once its project is added; for any other
 *    job at once, beside 1, so the person never waits on Home for setup the
 *    job doesn't need (Personal's Chats can take seconds on a fresh profile).
 * 3. If the project wasn't added, or the send was refused, the job waits in
 *    the Orchestrator's composer unsent, and the sidebar row offers Try
 *    again. A job sent at once doesn't depend on 1: a setup that fails under
 *    it is reported, and the job still runs.
 *
 * Skip goes through 1 only, with nothing added. The handoff settles once 1
 * has, on every path.
 */
export async function handOffFirstJob({
  jobId,
  jobSet,
  message,
  finish,
}: FirstJobHandoff): Promise<void> {
  // A setup that throws counts as a failed import: the job is left unsent
  // rather than lost.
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
  // A job with a project to add (only a tour picks one) waits for it to be
  // added; any other opens at once.
  const outcome = finish.picked.length > 0 ? await finishing : 'none';
  if (outcome === 'failed') {
    recordFailure(jobId, jobSet, 'import_failed');
    await leaveUnsent(message);
    return;
  }
  try {
    // Docked, as Home's send to the bot opens it: a page in this window.
    const state = await window.api.appAdvisor.openWindow({
      botId: APP_ADVISOR_BOT_ID,
      layout: 'docked',
      focus: true,
      focusComposer: true,
      quickPrompt: message,
      quickPromptChatId: globalThis.crypto.randomUUID(),
      quickPromptUserMessageId: globalThis.crypto.randomUUID(),
    });
    useAppAdvisorStore.getState().syncWindowState(state);
  } catch (error: unknown) {
    reportClientAppError(error);
    recordFailure(jobId, jobSet, 'send_failed');
    // Home's composer, the fallback, is ready once setup is done.
    await finishing;
    await leaveUnsent(message);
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
