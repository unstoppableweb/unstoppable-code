import { create } from 'zustand';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  botTemplate,
  type BotTemplate,
  type BotTemplateId,
} from '@canopy/protocol/bots/bot-templates';
import type { BotJobSuggestion } from '@canopy/protocol/bots/job-suggestion';
import { isBotId, type BotId } from '@canopy/protocol/chat-targets';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  NewBotSetupRequest,
  WorkspaceContext,
} from '@canopy/desktop-shared/types';
import type { BotStartChoice } from '@canopy/ui-app/bots';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  applyBotStart,
  retryBotStart,
  type BotStartPorts,
  type BotStartRequest,
  type BotStartResult,
} from '@/lib/bots/applyBotStart';
import {
  resolveSendIdentity,
  useWorkspaceContextStore,
} from './workspaceContextStore';
import { followsLocalSend } from './chat/local-refusal';
import { ownsLocalSend } from './chat/local-send-owner';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import { closeLiveShare } from '@/live-share/live-share-viewer-store';
import {
  closeDockedAppAdvisorForBack,
  leaveFirstJobPage,
} from '@/stores/appAdvisorStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

export interface NewBotSetupFailure {
  readonly step: 'identity' | 'job';
  readonly message: string;
  readonly retry: boolean;
}

export interface NewBotFirstJob {
  readonly text: string;
  readonly messageId: string;
  readonly state: 'sending' | 'unconfirmed';
}

export type NewBotSetupState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'chat';
      readonly chatId: string;
      readonly shown: boolean;
      readonly botId: string | null;
      readonly named: boolean;
      readonly name: string;
      readonly glyph: BotGlyph;
      readonly glyphChosen: boolean;
      readonly editingIdentity: boolean;
      readonly answer: string | null;
      readonly jobTemplateId: BotTemplateId | null;
      readonly pendingTemplateId: BotTemplateId | null;
      readonly browsingTemplates: boolean;
      readonly editingJob: boolean;
      readonly busy: 'thinking' | 'creating' | 'saving' | null;
      readonly jobRequestId: string | null;
      readonly jobSuggestion: BotJobSuggestion['suggested'] | null;
      readonly firstJob: NewBotFirstJob | null;
      readonly failure: NewBotSetupFailure | null;
      readonly turningOn: boolean;
      readonly start: BotStartResult | null;
      readonly startChoice: BotStartChoice | null;
      readonly startChoiceEdited: boolean;
      readonly startAttempt: string;
      readonly editingStart: boolean;
      readonly editingProject: boolean;
      readonly proposal: NewBotSetupRequest['proposalRef'] | null;
      readonly prefill: {
        readonly job: string | null;
        readonly pins: readonly string[];
      } | null;
    };

export type NewBotSetupChat = Extract<NewBotSetupState, { kind: 'chat' }>;

interface NewBotSetupStore {
  readonly setup: NewBotSetupState;
  readonly start: (from?: NewBotSetupRequest, template?: BotTemplate) => void;
  readonly leave: () => void;
  readonly park: () => void;
  readonly resume: () => void;
  readonly update: (
    chatId: string,
    change: Partial<Omit<NewBotSetupChat, 'kind' | 'chatId' | 'shown'>>,
  ) => void;
}

function newBotDraftKept(setup: NewBotSetupChat): boolean {
  return (
    setup.named &&
    setup.botId === null &&
    setup.proposal === null &&
    (setup.busy === 'thinking' ||
      (setup.busy === null && setup.answer === null))
  );
}

function blankSetup(): NewBotSetupChat {
  return {
    kind: 'chat',
    chatId: globalThis.crypto.randomUUID(),
    shown: true,
    botId: null,
    named: false,
    name: '',
    glyph: { kind: 'default' },
    glyphChosen: false,
    editingIdentity: false,
    answer: null,
    jobTemplateId: null,
    pendingTemplateId: null,
    browsingTemplates: false,
    editingJob: false,
    busy: null,
    jobRequestId: null,
    jobSuggestion: null,
    firstJob: null,
    failure: null,
    turningOn: false,
    start: null,
    startChoice: null,
    startChoiceEdited: false,
    startAttempt: globalThis.crypto.randomUUID(),
    editingStart: false,
    editingProject: false,
    proposal: null,
    prefill: null,
  };
}

export const useNewBotSetupStore = create<NewBotSetupStore>((set) => ({
  setup: { kind: 'idle' },
  start: (from, template): void => {
    const name = template?.name ?? from?.prefill.name ?? '';
    const glyph = template?.glyph ?? from?.prefill.glyph ?? null;
    set({
      setup: {
        ...blankSetup(),
        named: name !== '',
        name,
        glyph: glyph ?? { kind: 'default' },
        glyphChosen: glyph !== null,
        pendingTemplateId: template?.id ?? null,
        proposal: from?.proposalRef ?? null,
        prefill:
          from === undefined
            ? null
            : { job: from.prefill.job, pins: [...from.prefill.pins] },
      },
    });
  },
  leave: (): void => {
    if (useNewBotSetupStore.getState().setup.kind === 'idle') return;
    set({ setup: { kind: 'idle' } });
  },
  park: (): void => {
    const { setup } = useNewBotSetupStore.getState();
    if (setup.kind !== 'chat' || !setup.shown) return;
    set({
      setup: newBotDraftKept(setup)
        ? {
            ...blankSetup(),
            shown: false,
            named: true,
            name: setup.name,
            glyph: setup.glyph,
            glyphChosen: setup.glyphChosen,
          }
        : { kind: 'idle' },
    });
  },
  resume: (): void => {
    const { setup } = useNewBotSetupStore.getState();
    if (setup.kind !== 'chat' || setup.shown) return;
    set({ setup: { ...setup, shown: true } });
  },
  update: (chatId, change): void => {
    const { setup } = useNewBotSetupStore.getState();
    if (setup.kind !== 'chat' || setup.chatId !== chatId) return;
    set({ setup: { ...setup, ...change } });
  },
}));

export function newBotJobComplete(setup: NewBotSetupChat): boolean {
  return (
    setup.botId !== null &&
    !setup.editingJob &&
    setup.busy !== 'creating' &&
    setup.busy !== 'thinking' &&
    setup.failure?.step !== 'job'
  );
}

export function useNewBotSetupActive(): boolean {
  const active = useNewBotSetupStore(
    (s) => s.setup.kind === 'chat' && s.setup.shown,
  );
  return useLabsExperimentEnabled(BOTS_EXPERIMENT_ID) && active;
}

function workspaceKey(context: WorkspaceContext): string {
  return context.kind === 'organization'
    ? `organization:${context.organizationId}`
    : context.kind;
}

useWorkspaceContextStore.subscribe((next, previous) => {
  const { setup, leave } = useNewBotSetupStore.getState();
  const switchedByPerson =
    workspaceKey(next.state.context) !== workspaceKey(previous.state.context) &&
    (next.pendingSwitches > 0 ||
      (next.appliedGeneration !== previous.appliedGeneration &&
        next.lastChangeReason === 'switch'));
  if (
    next.accountEpoch !== previous.accountEpoch ||
    (switchedByPerson && setup.kind === 'chat' && setup.botId === null)
  )
    leave();
});

registerPairedTeardown('new bot setup', (drops) => {
  const { setup } = useNewBotSetupStore.getState();
  if (setup.kind === 'chat' && setup.botId !== null && drops(setup.botId))
    useNewBotSetupStore.getState().leave();
});

export function takePendingNewBotTemplate(
  chatId: string,
): BotTemplateId | null {
  const { setup, update } = useNewBotSetupStore.getState();
  if (
    setup.kind !== 'chat' ||
    setup.chatId !== chatId ||
    setup.pendingTemplateId === null ||
    setup.botId !== null ||
    setup.busy !== null
  )
    return null;
  update(chatId, { pendingTemplateId: null });
  return setup.pendingTemplateId;
}

export type NewBotBackOutcome =
  | 'close-templates'
  | 'wait'
  | 'confirm-discard'
  | 'leave';

export function newBotBackOutcome(
  setup: NewBotSetupChat,
  card: { readonly name: string; readonly glyphChosen: boolean },
  createUnsettled: boolean,
): NewBotBackOutcome {
  if (setup.browsingTemplates) return 'close-templates';
  if (setup.botId !== null) return 'leave';
  if (setup.busy === 'creating') return 'wait';
  if (createUnsettled) return 'leave';
  const edited =
    setup.named ||
    setup.answer !== null ||
    card.name.trim() !== '' ||
    card.glyphChosen;
  return edited ? 'confirm-discard' : 'leave';
}

export function leaveNewBotSetup(): void {
  useNewBotSetupStore.getState().leave();
}

export function parkNewBotSetup(): void {
  useNewBotSetupStore.getState().park();
}

export function leaveNewBotSetupForDock(): void {
  const { setup } = useNewBotSetupStore.getState();
  if (setup.kind === 'chat' && setup.firstJob?.state === 'sending') return;
  parkNewBotSetup();
}

export function resumeNewBotDraft(): void {
  const before = useNewBotSetupStore.getState().setup;
  if (before.kind !== 'chat') return;
  closeLiveShare();
  if (before.shown) {
    leaveFirstJobPage();
    return;
  }
  useNewBotSetupStore.getState().resume();
  const close = closeDockedAppAdvisorForBack();
  if (close === null) {
    leaveFirstJobPage();
    return;
  }
  const parkThisDraft = (): void => {
    const latest = useNewBotSetupStore.getState().setup;
    if (latest.kind === 'chat' && latest.chatId === before.chatId)
      parkNewBotSetup();
  };
  void close.then((outcome) => {
    if (outcome === 'refused') parkThisDraft();
  }, parkThisDraft);
}

export function startNewBotDraft(): void {
  const { setup } = useNewBotSetupStore.getState();
  if (setup.kind === 'chat' && (!setup.shown || newBotDraftKept(setup))) {
    resumeNewBotDraft();
    return;
  }
  openNewBotDraft();
}

export function startNewBotDraftFromProposal(
  request: NewBotSetupRequest,
): void {
  const { setup } = useNewBotSetupStore.getState();
  if (
    setup.kind === 'chat' &&
    setup.proposal?.proposalId === request.proposalRef.proposalId &&
    setup.proposal.chatId === request.proposalRef.chatId
  ) {
    closeLiveShare();
    leaveFirstJobPage();
    return;
  }
  openNewBotDraft(request);
}

export function startNewBotDraftFromTemplate(templateId: BotTemplateId): void {
  const template = botTemplate(templateId);
  if (template === undefined) return;
  openNewBotDraft(undefined, template);
}

function openNewBotDraft(
  from?: NewBotSetupRequest,
  template?: BotTemplate,
): void {
  const before = useNewBotSetupStore.getState().setup;
  useNewBotSetupStore.getState().start(from, template);
  closeLiveShare();
  const close = closeDockedAppAdvisorForBack();
  if (close === null) {
    leaveFirstJobPage();
    return;
  }
  const { setup } = useNewBotSetupStore.getState();
  const chatId = setup.kind === 'chat' ? setup.chatId : null;
  const leaveThisDraft = (): void => {
    const latest = useNewBotSetupStore.getState().setup;
    if (latest.kind !== 'chat' || latest.chatId !== chatId) return;
    useNewBotSetupStore.setState({
      setup:
        before.kind === 'chat' && !before.shown ? before : { kind: 'idle' },
    });
  };
  void close.then((outcome) => {
    if (outcome === 'refused') leaveThisDraft();
  }, leaveThisDraft);
}

async function turnOnOnce(
  chatId: string,
  run: (
    botId: BotStartRequest['botId'],
    earlier: BotStartResult | null,
  ) => Promise<BotStartResult | null>,
): Promise<void> {
  const { setup, update } = useNewBotSetupStore.getState();
  if (
    setup.kind !== 'chat' ||
    setup.chatId !== chatId ||
    setup.turningOn ||
    setup.botId === null ||
    !isBotId(setup.botId)
  )
    return;
  update(chatId, { turningOn: true });
  try {
    const start = await run(setup.botId, setup.start);
    if (start !== null) update(chatId, { start });
  } finally {
    useNewBotSetupStore.getState().update(chatId, { turningOn: false });
  }
}

export function turnOnNewBotStart(
  chatId: string,
  request: Omit<BotStartRequest, 'botId'>,
  ports: BotStartPorts,
): Promise<void> {
  return turnOnOnce(chatId, (botId, earlier) =>
    applyBotStart({ ...request, botId }, ports, earlier),
  );
}

export function retryNewBotStart(
  chatId: string,
  ports: BotStartPorts,
  reviewed?: BotStartRequest['reviewed'],
): Promise<void> {
  return turnOnOnce(chatId, async (botId, earlier) =>
    earlier === null || earlier.request.botId !== botId
      ? null
      : retryBotStart(earlier, ports, reviewed),
  );
}

export const FIRST_JOB_CHECK_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 16_000, 16_000,
];

export interface NewBotFirstJobPorts {
  readonly primaryChatId: (botId: BotId) => Promise<string | null>;
  readonly countBefore: (
    botId: BotId,
    primaryChatId: string,
  ) => Promise<number | null>;
  readonly open: (request: {
    readonly promptOwner?: number;
    readonly botId: BotId;
    readonly text: string;
    readonly messageId: string;
  }) => Promise<void>;
  readonly landed: (
    botId: BotId,
    primaryChatId: string,
    messageId: string,
    userMessagesBefore: number | null,
  ) => Promise<boolean>;
  readonly wait: (ms: number) => Promise<void>;
  readonly giveBack: (text: string) => void;
}

export async function sendNewBotFirstJob(
  chatId: string,
  text: string,
  ports: NewBotFirstJobPorts,
): Promise<void> {
  const { setup, update } = useNewBotSetupStore.getState();
  const promptOwner = useWorkspaceContextStore.getState().accountEpoch;
  const job = text.trim();
  if (
    setup.kind !== 'chat' ||
    setup.chatId !== chatId ||
    setup.botId === null ||
    !isBotId(setup.botId) ||
    setup.firstJob?.state === 'sending' ||
    setup.firstJob?.text === job ||
    job === ''
  )
    return;
  const botId = setup.botId;
  const messageId = globalThis.crypto.randomUUID();
  update(chatId, { firstJob: { text: job, messageId, state: 'sending' } });
  const isCurrent = (): boolean => {
    const latest = useNewBotSetupStore.getState().setup;
    return (
      promptOwner === useWorkspaceContextStore.getState().accountEpoch &&
      latest.kind === 'chat' &&
      latest.chatId === chatId &&
      latest.firstJob?.messageId === messageId
    );
  };
  const signedIn = (): boolean =>
    !ownsLocalSend(promptOwner) && followsLocalSend(promptOwner);
  const mayOpen = (): boolean => isCurrent() || signedIn();
  const identity = resolveSendIdentity(promptOwner);
  const notShown = (): void => {
    if (!isCurrent()) return;
    useNewBotSetupStore.getState().update(chatId, {
      firstJob: { text: job, messageId, state: 'unconfirmed' },
    });
  };
  const giveBackAtSignIn = (): void => {
    if (!isCurrent()) return;
    const stop = useNewBotSetupStore.subscribe(() => {
      if (isCurrent()) return;
      stop();
      if (ownsLocalSend(promptOwner)) return;
      queueMicrotask(() => {
        if (signedIn()) ports.giveBack(job);
      });
    });
  };
  const unreadable = (error: unknown): null => {
    reportClientAppError(error);
    return null;
  };
  const primaryBefore = await ports.primaryChatId(botId).catch(unreadable);
  if (!mayOpen()) return;
  const before =
    primaryBefore === null
      ? null
      : await ports.countBefore(botId, primaryBefore).catch(unreadable);
  try {
    const stamp = await identity;
    if (!mayOpen()) return;
    if (stamp === null) throw new Error('Workspace identity unavailable.');
    await ports.open({
      botId,
      text: job,
      messageId,
      ...(stamp !== undefined && { promptOwner: stamp }),
    });
  } catch (error: unknown) {
    reportClientAppError(error);
    if (signedIn()) {
      ports.giveBack(job);
      return;
    }
    notShown();
    giveBackAtSignIn();
    return;
  }
  giveBackAtSignIn();
  for (const delay of FIRST_JOB_CHECK_DELAYS_MS) {
    await ports.wait(delay);
    if (!isCurrent()) return;
    const primaryChatId = await ports.primaryChatId(botId).catch(unreadable);
    if (!isCurrent()) return;
    if (
      primaryChatId !== null &&
      (await ports
        .landed(
          botId,
          primaryChatId,
          messageId,
          primaryChatId === primaryBefore ? before : null,
        )
        .catch(unreadable))
    ) {
      if (isCurrent()) leaveNewBotSetup();
      return;
    }
  }
  notShown();
}
