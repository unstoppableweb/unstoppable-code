/**
 * The conversational New Bot setup (CAN-10611): renderer-local and only in
 * the main window, which alone mounts `NewBotSetupHost`. Nothing here is
 * persisted: leaving an uncreated draft discards it. While `botId` is null
 * the setup is a draft, listed as the sidebar's "New Bot" row.
 */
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
import type { NewBotSetupRequest } from '@canopy/desktop-shared/types';
import type { BotStartChoice } from '@canopy/ui-app/bots';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  applyBotStart,
  retryBotStart,
  type BotStartPorts,
  type BotStartRequest,
  type BotStartResult,
} from '@/lib/bots/applyBotStart';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import { closeDockedAppAdvisorForBack } from '@/stores/appAdvisorStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

/** A setup step's last write that failed, said under that step. */
export interface NewBotSetupFailure {
  readonly step: 'identity' | 'job';
  readonly message: string;
  /** Try again replays the same request (an unknown or partial outcome). */
  readonly retry: boolean;
}

/**
 * The first job, handed to the new Bot's Primary chat once (CAN-10625). Its
 * message id is new for every send, so a lost one is sent again under
 * another id, never the same one.
 */
export interface NewBotFirstJob {
  readonly text: string;
  readonly messageId: string;
  /** `not_shown`: the Primary chat didn't show it; Send again offers it. */
  readonly state: 'sending' | 'not_shown';
}

export type NewBotSetupState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'chat';
      /** The draft's own chat id, never a real chat. */
      readonly chatId: string;
      /** The created Bot; null while the setup is a draft. */
      readonly botId: string | null;
      /** Whether step 1 set the name and avatar the row and title show. */
      readonly named: boolean;
      readonly name: string;
      readonly glyph: BotGlyph;
      /** The person chose the avatar, so a template's icon doesn't replace it. */
      readonly glyphChosen: boolean;
      /** Step 1's pencil re-opened the card. */
      readonly editingIdentity: boolean;
      /** The person's answer to step 2, shown as their message. */
      readonly answer: string | null;
      /** The template step 2 was answered with; null for a typed job. */
      readonly jobTemplateId: BotTemplateId | null;
      /**
       * A template picked before the setup opened (the Bots page's
       * gallery): step 2 answers with it as soon as the setup can create.
       */
      readonly pendingTemplateId: BotTemplateId | null;
      /** Step 2's "All templates" view shows in place of the chat. */
      readonly browsingTemplates: boolean;
      /** Step 2's pencil re-opened it. */
      readonly editingJob: boolean;
      /**
       * Work in flight: describing a typed job (`thinking`), the create, or
       * an edit after it.
       */
      readonly busy: 'thinking' | 'creating' | 'saving' | null;
      /**
       * The typed job description being asked for; only its reply is used
       * (R4). A new send replaces it, so an older reply finds another id.
       */
      readonly jobRequestId: string | null;
      /**
       * What the typed job suggests for step 4, checked with the template
       * schema; null for a template job or when the call gave nothing. Input
       * only: it prefills step 4 and is never written (R-B5b).
       */
      readonly jobSuggestion: BotJobSuggestion['suggested'] | null;
      /** The first job handed to the new Bot; null before one. */
      readonly firstJob: NewBotFirstJob | null;
      readonly failure: NewBotSetupFailure | null;
      /** Turn on is running; a second click while it runs does nothing. */
      readonly turningOn: boolean;
      /** The last Turn on's answer, part by part; null before one. */
      readonly start: BotStartResult | null;
      /** Step 4's choice; null until its prefill was read. Renderer only. */
      readonly startChoice: BotStartChoice | null;
      /**
       * Whether the person changed the choice. Until they do it is only the
       * prefill, which follows what the template and routines read.
       */
      readonly startChoiceEdited: boolean;
      /** Names the next Turn on; every change to the choice makes a new one. */
      readonly startAttempt: string;
      /** Step 4's pencil re-opened it after a Turn on. */
      readonly editingStart: boolean;
      /** Step 3's pencil re-opened the project picker. */
      readonly editingProject: boolean;
      /**
       * The chat create proposal this setup came from (CAN-10626): its key
       * names the create, and the proposal is answered with the new Bot.
       */
      readonly proposal: NewBotSetupRequest['proposalRef'] | null;
      /** The proposal's job and pins, used by the one create. */
      readonly prefill: {
        readonly job: string | null;
        readonly pins: readonly string[];
      } | null;
    };

export type NewBotSetupChat = Extract<NewBotSetupState, { kind: 'chat' }>;

interface NewBotSetupStore {
  readonly setup: NewBotSetupState;
  /**
   * Opens a fresh draft, replacing any setup shown; from a chat proposal,
   * prefilled (its name answers step 1).
   */
  readonly start: (from?: NewBotSetupRequest, template?: BotTemplate) => void;
  /** Leaves the setup; an uncreated draft goes with it. */
  readonly leave: () => void;
  /**
   * Changes the setup `chatId` names; a no-op once it was left or replaced,
   * so a late write result never lands on another setup.
   */
  readonly update: (
    chatId: string,
    change: Partial<Omit<NewBotSetupChat, 'kind' | 'chatId'>>,
  ) => void;
}

export const useNewBotSetupStore = create<NewBotSetupStore>((set) => ({
  setup: { kind: 'idle' },
  start: (from, template): void => {
    const name = template?.name ?? from?.prefill.name ?? '';
    const glyph = template?.glyph ?? from?.prefill.glyph ?? null;
    set({
      setup: {
        kind: 'chat',
        chatId: globalThis.crypto.randomUUID(),
        botId: null,
        named: name !== '',
        name,
        glyph: glyph ?? { kind: 'default' },
        glyphChosen: glyph !== null,
        editingIdentity: false,
        answer: null,
        jobTemplateId: null,
        pendingTemplateId: template?.id ?? null,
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
  update: (chatId, change): void => {
    const { setup } = useNewBotSetupStore.getState();
    if (setup.kind !== 'chat' || setup.chatId !== chatId) return;
    set({ setup: { ...setup, ...change } });
  },
}));

/**
 * Step 2 is done: the Bot exists, its job isn't being edited or replayed,
 * and no job write is pending, so the template's setup (its instructions,
 * provenance and held routines) is saved. Steps 3–4 build on that setup:
 * they show only from then on, and step 2's check mark means the same.
 */
export function newBotJobComplete(setup: NewBotSetupChat): boolean {
  return (
    setup.botId !== null &&
    !setup.editingJob &&
    setup.busy !== 'creating' &&
    setup.busy !== 'thinking' &&
    setup.failure?.step !== 'job'
  );
}

/**
 * Whether a setup shows in place of the page under it: only with Bots Labs
 * on, so the pages never hide behind a setup that can't render.
 */
export function useNewBotSetupActive(): boolean {
  const active = useNewBotSetupStore((s) => s.setup.kind !== 'idle');
  return useLabsExperimentEnabled(BOTS_EXPERIMENT_ID) && active;
}

// A setup whose created Bot belongs to a computer being torn down leaves
// with it (CAN-8042). A draft holds no paired id.
registerPairedTeardown('new bot setup', (drops) => {
  const { setup } = useNewBotSetupStore.getState();
  if (setup.kind === 'chat' && setup.botId !== null && drops(setup.botId))
    useNewBotSetupStore.getState().leave();
});

/**
 * Takes the template the setup opened with, once (CAN-10651): only while
 * `chatId`'s setup has no Bot and nothing in flight. It is cleared as it is
 * taken, so a second call, a re-run effect or a later render gets null.
 */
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

/** What the setup's Back does (CAN-10651). */
export type NewBotBackOutcome =
  | 'close-templates'
  | 'wait'
  | 'confirm-discard'
  | 'leave';

/**
 * Back never promises to discard what main may have saved already. The
 * Templates view goes back to step 2. A created Bot just leaves (its empty
 * chat shows its setup). While a create runs, Back waits for its answer.
 * After a create whose outcome is unknown (`createUnsettled`: it is kept to
 * replay), the Bot may exist, so Back leaves without offering Discard; a
 * saved Bot stays like any other. Only a draft main has never been asked to
 * create can be discarded: it leaves quietly while untouched and asks first
 * once anything was entered, including a name or avatar typed in the card
 * but not yet sent.
 */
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

/** Leaves the setup. A no-op when none shows. */
export function leaveNewBotSetup(): void {
  useNewBotSetupStore.getState().leave();
}

/**
 * A Bot page was docked over the main area: the setup leaves with it, except
 * while its own first job is being handed over (R10). That dock is what
 * sends the job; the setup stays under it until the Primary chat shows the
 * message, so a lost one can still be sent again.
 */
export function leaveNewBotSetupForDock(): void {
  const { setup } = useNewBotSetupStore.getState();
  if (setup.kind === 'chat' && setup.firstJob?.state === 'sending') return;
  leaveNewBotSetup();
}

/**
 * Opens a New Bot draft. A docked Bot page is a native view over the main
 * area that would cover the setup, so it is closed first (dock-only, as Back
 * closes it). If main refuses that close, the page stays and the draft is
 * left: it couldn't show.
 */
export function startNewBotDraft(): void {
  openNewBotDraft();
}

/**
 * Opens the setup for a chat's create proposal, prefilled (CAN-10626). A
 * second request for the proposal the shown setup came from keeps that setup
 * (R-B6b), so a double click makes one draft.
 */
export function startNewBotDraftFromProposal(
  request: NewBotSetupRequest,
): void {
  const { setup } = useNewBotSetupStore.getState();
  if (
    setup.kind === 'chat' &&
    setup.proposal?.proposalId === request.proposalRef.proposalId &&
    setup.proposal.chatId === request.proposalRef.chatId
  )
    return;
  openNewBotDraft(request);
}

/**
 * Opens the setup with a template already chosen (the Bots page's gallery):
 * its name and avatar answer step 1, and step 2 answers with it at once.
 */
export function startNewBotDraftFromTemplate(templateId: BotTemplateId): void {
  const template = botTemplate(templateId);
  if (template === undefined) return;
  openNewBotDraft(undefined, template);
}

function openNewBotDraft(
  from?: NewBotSetupRequest,
  template?: BotTemplate,
): void {
  useNewBotSetupStore.getState().start(from, template);
  const close = closeDockedAppAdvisorForBack();
  if (close === null) return;
  const { setup } = useNewBotSetupStore.getState();
  const chatId = setup.kind === 'chat' ? setup.chatId : null;
  const leaveThisDraft = (): void => {
    const latest = useNewBotSetupStore.getState().setup;
    if (latest.kind === 'chat' && latest.chatId === chatId) leaveNewBotSetup();
  };
  void close.then((outcome) => {
    if (outcome === 'refused') leaveThisDraft();
  }, leaveThisDraft);
}

/**
 * Runs one Turn on for the setup `chatId` names (R-B4b): checked and marked
 * at once, so a second click while it runs does nothing. Its answer lands
 * only on that setup.
 */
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

/** Turn on: applies the step 4 choice to the setup's created Bot. */
export function turnOnNewBotStart(
  chatId: string,
  request: Omit<BotStartRequest, 'botId'>,
  ports: BotStartPorts,
): Promise<void> {
  return turnOnOnce(chatId, (botId, earlier) =>
    applyBotStart({ ...request, botId }, ports, earlier),
  );
}

/**
 * Try again after a partial Turn on: only its failed parts, as sent, with
 * the held routine the step shows now (`reviewed`, CAN-10514).
 */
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

/** When the first job's delivery is read again, after its hand-off (≈47 s). */
export const FIRST_JOB_CHECK_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 16_000, 16_000,
];

/** The first job's hand-off: main's open with the prompt, and reads of the Primary. */
export interface NewBotFirstJobPorts {
  /** The Bot's Primary chat id, when the registry lists it. */
  readonly primaryChatId: (botId: BotId) => Promise<string | null>;
  /** How many of the person's messages the Primary holds before the send. */
  readonly countBefore: (
    botId: BotId,
    primaryChatId: string,
  ) => Promise<number | null>;
  /** Opens the Bot docked with the first prompt (B5a). Rejects on refusal. */
  readonly open: (request: {
    readonly botId: BotId;
    readonly text: string;
    readonly messageId: string;
  }) => Promise<void>;
  /** R9: whether the Primary shows this send's message. */
  readonly landed: (
    botId: BotId,
    primaryChatId: string,
    messageId: string,
    userMessagesBefore: number | null,
  ) => Promise<boolean>;
  readonly wait: (ms: number) => Promise<void>;
}

/**
 * Hands the first job to the setup's new Bot (R8): once per message id,
 * with a new id for every send, and nothing while one is sending. The setup
 * leaves once the Primary chat shows the message; otherwise it offers Send
 * again. Every step applies only to the setup and send that started it.
 */
export async function sendNewBotFirstJob(
  chatId: string,
  text: string,
  ports: NewBotFirstJobPorts,
): Promise<void> {
  const { setup, update } = useNewBotSetupStore.getState();
  const job = text.trim();
  if (
    setup.kind !== 'chat' ||
    setup.chatId !== chatId ||
    setup.botId === null ||
    !isBotId(setup.botId) ||
    setup.firstJob?.state === 'sending' ||
    job === ''
  )
    return;
  const botId = setup.botId;
  const messageId = globalThis.crypto.randomUUID();
  update(chatId, { firstJob: { text: job, messageId, state: 'sending' } });
  const isCurrent = (): boolean => {
    const latest = useNewBotSetupStore.getState().setup;
    return (
      latest.kind === 'chat' &&
      latest.chatId === chatId &&
      latest.firstJob?.messageId === messageId
    );
  };
  const notShown = (): void => {
    if (!isCurrent()) return;
    useNewBotSetupStore.getState().update(chatId, {
      firstJob: { text: job, messageId, state: 'not_shown' },
    });
  };
  const primaryBefore = await ports.primaryChatId(botId);
  const before =
    primaryBefore === null
      ? null
      : await ports.countBefore(botId, primaryBefore);
  try {
    await ports.open({ botId, text: job, messageId });
  } catch (error: unknown) {
    reportClientAppError(error);
    notShown();
    return;
  }
  for (const delay of FIRST_JOB_CHECK_DELAYS_MS) {
    await ports.wait(delay);
    if (!isCurrent()) return;
    const primaryChatId = await ports.primaryChatId(botId);
    if (
      primaryChatId !== null &&
      (await ports.landed(
        botId,
        primaryChatId,
        messageId,
        primaryChatId === primaryBefore ? before : null,
      ))
    ) {
      if (isCurrent()) leaveNewBotSetup();
      return;
    }
  }
  notShown();
}
