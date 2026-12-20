/**
 * The conversational New Bot setup (CAN-10611). While a setup shows, it
 * stands in for the page under it, as the docked Bot page does: the Bot
 * page's top bar, then the real chat surface (`WorktreeChatSurface`, as a
 * Bot's Primary chat renders it) over a local draft session
 * (`newBotDraftSandbox`). The setup's steps show after the transcript's rows
 * through `TranscriptFooterContext`; the composer is the chat's own, with a
 * hint for the current step (`ComposerPlaceholderContext`).
 *
 * Steps 1–2 (CAN-10617): the name and face, then the job. The Bot is
 * created once, on the job's first answer (a template or a typed job),
 * through the person's own New Bot route (`BotsClient.newBot`); after that,
 * each pencil edits the Bot through `BotsClient.editBot` at the revision
 * the registry shows. What the steps show after a write comes from the
 * registry snapshot, never from what was sent.
 *
 * Only the main window mounts this (`App.tsx`), so a setup never shows in a
 * Bot window. Navigation leaves it through the covering-page leave
 * (`lib/mainContentCoverLeave.ts`).
 */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type {
  BotsEditRequest,
  BotsNewBotRequest,
  BotsWriteFailureReason,
} from '@canopy/app-core';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  applyNewBotTemplate,
  freeNewBotName,
  newBotDraft,
  newBotRequest,
  useSharedBotsSnapshot,
  type NewBotDraft,
} from '@canopy/app-state/bots';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type { BotTemplate } from '@canopy/protocol/bots/bot-templates';
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  type BotRecord,
} from '@canopy/protocol/canopy-core/core';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  BotGlyph as BotGlyphMark,
  Button,
  Heading,
  Surface,
} from '@canopy/ui-shared/components';
import {
  BotDraftGlyph,
  BotNamedHeader,
  BotSetupCard,
  BotSetupEditButton,
  BotSetupStep,
  BotTemplateBubbles,
  botSettingsFailureCopy,
  NEW_BOT_COPY,
  NEW_BOT_SETUP_COPY,
  newBotFailureCopy,
} from '@canopy/ui-app/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { ChatMessageItem } from '@/components/chat/ChatMessageItem';
import { WorktreeChatSurface } from '@/components/chat/WorktreeChatSurface';
import { ComposerPlaceholderContext } from '@/components/chat/composerPlaceholderContext';
import { TranscriptFooterContext } from '@/components/chat/transcriptFooterContext';
import { CoworkTopBar } from '@/components/panels/CoworkTopBar';
import { CollapsedTitlebarToggle } from '@/components/sidebar/CollapsedTitlebarToggle';
import { generateDesktopBotAvatar } from '@/lib/bots/desktop-bots-client';
import { useDesktopNewBotTemplates } from '@/lib/bots/new-bot-template-telemetry';
import { postChatDraftText } from '@/lib/chatDraftInbox';
import {
  INSERT_CHAT_TEXT_EVENT,
  type InsertChatTextDetail,
} from '@/lib/editorSelectionContext';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { ChatSurfaceProvider } from '@/stores/chat/surface-store';
import type { PendingQuestion } from '@/stores/chatStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import {
  leaveNewBotSetup,
  useNewBotSetupStore,
  type NewBotSetupChat,
} from '@/stores/newBotSetupStore';
import {
  createNewBotDraftSandbox,
  NEW_BOT_DRAFT_PROJECT_ID,
} from './newBotDraftSandbox';
import { useNewBotIdentity } from './useNewBotIdentity';

const NO_PENDING_QUESTIONS: PendingQuestion[] = [];

/**
 * One create: the draft and the request built from it. A replay sends the
 * request unchanged; a retry with another name builds a new one from the
 * draft.
 */
interface CreateAttempt {
  readonly draft: NewBotDraft;
  readonly request: BotsNewBotRequest;
}

/** A typed job as the Bot's one-line description. */
function jobDescription(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > BOT_DESCRIPTION_MAX_LENGTH
    ? `${line.slice(0, BOT_DESCRIPTION_MAX_LENGTH - 1).trimEnd()}…`
    : line;
}

function lowerFirst(text: string): string {
  return `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

/**
 * The create's idempotency key (R-B3a): fixed per draft, so a replay after
 * an unknown outcome returns the Bot already created. A definite refusal
 * created nothing, and the next create gets the next attempt's key. Main
 * accepts letters, digits, `_` and `-` only.
 */
function createKey(chatId: string, attempt: number): string {
  return attempt === 0
    ? `draft-${chatId}`
    : `draft-${chatId}-${String(attempt)}`;
}

/** What the composer's send does at each step. */
function composerHint(setup: NewBotSetupChat, shownName: string): string {
  if (!setup.named || setup.editingIdentity) return NEW_BOT_SETUP_COPY.nameHint;
  if (setup.botId === null || setup.editingJob)
    return NEW_BOT_SETUP_COPY.jobHint;
  return NEW_BOT_SETUP_COPY.afterSetupHint(shownName);
}

export function NewBotSetupHost({
  docked,
}: {
  /**
   * Whether a Bot page is docked over the main area. Starting a draft closes
   * it (`startNewBotDraft`); until main has, the setup doesn't show.
   */
  readonly docked: boolean;
}): JSX.Element | null {
  const setup = useNewBotSetupStore((s) => s.setup);
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  // Bots Labs turned off: the setup goes with them.
  useEffect(() => {
    if (!botsEnabled) leaveNewBotSetup();
  }, [botsEnabled]);
  if (setup.kind === 'idle' || docked || !botsEnabled) return null;
  return <NewBotSetupPage key={setup.chatId} setup={setup} />;
}

function NewBotSetupPage({
  setup,
}: {
  readonly setup: NewBotSetupChat;
}): JSX.Element {
  const { chatId } = setup;
  const client = useOptionalCanopyClient();
  const bots = client?.capabilities.bots === true ? client.bots : undefined;
  const snapshot = useSharedBotsSnapshot();
  const listed: readonly BotRecord[] =
    snapshot.status === 'ready' ? snapshot.bots : [];
  const { templates, onCreatedFromTemplate } = useDesktopNewBotTemplates();
  const identity = useNewBotIdentity();
  const createdBot =
    setup.botId === null
      ? undefined
      : listed.find((bot) => bot.botId === setup.botId);

  // Every result is applied only to this setup (the store's chatId guard).
  const current = useCallback((): NewBotSetupChat | null => {
    const value = useNewBotSetupStore.getState().setup;
    return value.kind === 'chat' && value.chatId === chatId ? value : null;
  }, [chatId]);
  const update = useCallback(
    (change: Partial<Omit<NewBotSetupChat, 'kind' | 'chatId'>>): void =>
      useNewBotSetupStore.getState().update(chatId, change),
    [chatId],
  );

  // The create's attempt (its key) and the request an unknown or partial
  // outcome replays unchanged; the templates already counted.
  const attempt = useRef(0);
  const replay = useRef<CreateAttempt | null>(null);
  const counted = useRef(new Set<string>());
  const listedRef = useRef(listed);
  listedRef.current = listed;

  /** A definite refusal: step 2 asks again, saying why. */
  const refuse = useCallback(
    (reason: BotsWriteFailureReason, fromTemplate: boolean): void =>
      update({
        busy: null,
        answer: null,
        jobTemplateId: null,
        failure: {
          step: 'job',
          message:
            fromTemplate && reason === 'invalid_input'
              ? NEW_BOT_SETUP_COPY.templateChanged
              : newBotFailureCopy(reason),
          retry: false,
        },
      }),
    [update],
  );

  const sendCreate = useCallback(
    (create: CreateAttempt, retryName: boolean): void => {
      const { request } = create;
      const newBot = bots?.newBot;
      if (newBot === undefined) return;
      update({ busy: 'creating', failure: null });
      const unknown = (): void => {
        replay.current = create;
        update({
          busy: null,
          failure: {
            step: 'job',
            message: newBotFailureCopy('offline'),
            retry: true,
          },
        });
      };
      void newBot(request)
        .then((result): void => {
          if (current() === null) return;
          if (!result.ok) {
            if (result.reason === 'offline') {
              unknown();
              return;
            }
            // Refused: nothing was created under this key.
            replay.current = null;
            attempt.current += 1;
            const value = current();
            if (
              result.reason === 'name_conflict' &&
              retryName &&
              value !== null
            ) {
              // R-B3d: core is the authority on names; recompute against a
              // fresh list and retry once under a new key. The request is
              // built again from the draft, so everything rendered from the
              // name (a template's instructions) names the new one.
              void (bots?.list() ?? Promise.resolve(null))
                .then((fresh): void => {
                  const draft: NewBotDraft = {
                    ...create.draft,
                    name: freeNewBotName(
                      value.name,
                      fresh?.status === 'ready'
                        ? fresh.bots
                        : listedRef.current,
                    ),
                  };
                  sendCreate(
                    {
                      draft,
                      request: newBotRequest(
                        draft,
                        createKey(chatId, attempt.current),
                      ),
                    },
                    false,
                  );
                })
                .catch(unknown);
              return;
            }
            refuse(result.reason, request.template !== undefined);
            return;
          }
          const template = request.template;
          if (
            template !== undefined &&
            !counted.current.has(request.idempotencyKey)
          ) {
            counted.current.add(request.idempotencyKey);
            onCreatedFromTemplate(template);
          }
          const finished =
            result.instructionsSaved && result.templateSetupSaved !== false;
          replay.current = finished ? null : create;
          update({
            botId: result.bot.botId,
            busy: null,
            failure: finished
              ? null
              : {
                  step: 'job',
                  message: NEW_BOT_SETUP_COPY.setupNotFinished,
                  retry: true,
                },
          });
        })
        .catch(unknown);
    },
    [bots, chatId, current, onCreatedFromTemplate, refuse, update],
  );

  /** Step 2's first answer creates the Bot (R-B3a). */
  const create = useCallback(
    (
      answer: string,
      job: {
        readonly description: string;
        readonly template: BotTemplate | null;
      },
      glyph: BotGlyph,
    ): void => {
      const value = current();
      if (
        value === null ||
        value.botId !== null ||
        value.busy !== null ||
        replay.current !== null
      )
        return;
      if (bots?.newBot === undefined) {
        update({
          failure: {
            step: 'job',
            message: NEW_BOT_SETUP_COPY.notAvailable,
            retry: false,
          },
        });
        return;
      }
      update({ answer, jobTemplateId: job.template?.id ?? null });
      // R-B3b: a template goes by id and version; main resolves the rest.
      const base = applyNewBotTemplate(newBotDraft(), job.template?.id ?? null);
      const draft: NewBotDraft = {
        ...base,
        name: freeNewBotName(value.name, listedRef.current),
        glyph: glyph.kind === 'default' ? base.glyph : glyph,
        description: job.description,
      };
      sendCreate(
        {
          draft,
          request: newBotRequest(draft, createKey(chatId, attempt.current)),
        },
        true,
      );
    },
    [bots, chatId, current, sendCreate, update],
  );

  const retry = useCallback((): void => {
    const attempted = replay.current;
    if (attempted !== null) sendCreate(attempted, true);
  }, [sendCreate]);

  /**
   * R-B3c: an edit after the create, at the revision the registry shows. A
   * refusal says why under its step; the steps keep showing the registry's
   * values, never what was sent.
   */
  const saveBotEdit = useCallback(
    async (
      step: 'identity' | 'job',
      change: Omit<
        BotsEditRequest,
        'botId' | 'expectedRevision' | 'idempotencyKey'
      >,
    ): Promise<boolean> => {
      const value = current();
      const editBot = bots?.editBot;
      if (value === null || value.botId === null || editBot === undefined)
        return false;
      const botId = value.botId;
      update({ busy: 'saving', failure: null });
      const fail = (reason: BotsWriteFailureReason): false => {
        update({
          busy: null,
          failure: {
            step,
            // The setup shows the registry's values, so a conflict needs
            // only a retry; settings' copy points at a reloaded form.
            message:
              reason === 'revision_conflict'
                ? NEW_BOT_SETUP_COPY.changedElsewhere
                : botSettingsFailureCopy(reason),
            retry: false,
          },
        });
        return false;
      };
      try {
        let bot = listedRef.current.find((row) => row.botId === botId);
        if (bot === undefined) {
          const fresh = await bots?.list();
          bot =
            fresh?.status === 'ready'
              ? fresh.bots.find((row) => row.botId === botId)
              : undefined;
        }
        if (bot === undefined) return fail('offline');
        const result = await editBot({
          botId,
          expectedRevision: bot.revision,
          idempotencyKey: globalThis.crypto.randomUUID(),
          ...change,
        });
        if (current() === null) return false;
        if (!result.ok) return fail(result.reason);
        update({ busy: null });
        return true;
      } catch (error: unknown) {
        reportClientAppError(error);
        return fail('offline');
      }
    },
    [bots, current, update],
  );

  /** Step 1's answer: the name and avatar the row and title take. */
  const applyIdentity = useCallback(
    (rawName: string, glyph: BotGlyph, glyphChosen: boolean): void => {
      const value = current();
      const name = rawName.replace(/\s+/g, ' ').trim();
      if (value === null || name === '' || value.busy !== null) return;
      const botId = value.botId;
      if (botId === null) {
        update({
          named: true,
          editingIdentity: false,
          name,
          glyph,
          glyphChosen,
          failure: null,
        });
        return;
      }
      void saveBotEdit('identity', {
        name: freeNewBotName(
          name,
          listedRef.current.filter((other) => other.botId !== botId),
        ),
        ...(glyph.kind === 'default' ? {} : { glyph }),
      }).then((saved): void => {
        if (saved) update({ editingIdentity: false, name, glyph, glyphChosen });
      });
    },
    [current, saveBotEdit, update],
  );

  const continueNamed = useCallback(
    (): void =>
      applyIdentity(identity.name, identity.glyph, identity.glyphChosen),
    [applyIdentity, identity.glyph, identity.glyphChosen, identity.name],
  );

  // The pencil re-opens the card with the name and avatar the Bot has now.
  const editIdentity = (): void => {
    const name = createdBot?.name ?? setup.name;
    const glyph = createdBot?.glyph ?? setup.glyph;
    identity.setName(name);
    if (glyph.kind !== 'default') identity.setGlyph(glyph);
    update({ editingIdentity: true, failure: null });
  };

  const pickTemplate = (template: BotTemplate): void => {
    // A template brings its icon only when the person chose none.
    create(
      NEW_BOT_SETUP_COPY.pickTemplate(template.name),
      { description: template.description, template },
      setup.glyphChosen ? setup.glyph : template.glyph,
    );
  };

  /**
   * Step 2's pencil: the job goes back in the composer to change. Its
   * template stays: the Bot's instructions and routines came from it, so a
   * different template isn't offered once the Bot exists.
   */
  const editJob = (): void => {
    const text = createdBot?.description ?? setup.answer ?? '';
    update({ editingJob: true, failure: null });
    const detail: InsertChatTextDetail = { text, targetTabId: chatId };
    document.dispatchEvent(new CustomEvent(INSERT_CHAT_TEXT_EVENT, { detail }));
  };

  // The composer's send: the name, then the job (R-B3e: the plain summary),
  // then a message for the new Bot, waiting in its Primary chat unsent (the
  // onboarding's unsent handoff).
  const onSend = useCallback(
    (text: string): void => {
      const value = current();
      const trimmed = text.trim();
      if (value === null || trimmed === '') return;
      if (!value.named || value.editingIdentity) {
        identity.setName(trimmed);
        applyIdentity(trimmed, identity.glyph, identity.glyphChosen);
        return;
      }
      if (value.botId === null) {
        create(
          trimmed,
          { description: jobDescription(trimmed), template: null },
          value.glyph,
        );
        return;
      }
      if (value.editingJob) {
        if (value.busy !== null) return;
        void saveBotEdit('job', { description: jobDescription(trimmed) }).then(
          (saved): void => {
            if (saved) update({ editingJob: false, answer: trimmed });
          },
        );
        return;
      }
      const botId = value.botId;
      const primaryChatId =
        listedRef.current.find((bot) => bot.botId === botId)?.primaryChatId ??
        null;
      leaveNewBotSetup();
      if (primaryChatId !== null) postChatDraftText(primaryChatId, trimmed);
      void window.api.appAdvisor
        .openWindow({
          botId,
          layout: 'docked',
          focus: true,
          focusComposer: true,
        })
        .then((state) => useAppAdvisorStore.getState().syncWindowState(state))
        .catch(reportClientAppError);
    },
    [applyIdentity, create, current, identity, saveBotEdit, update],
  );
  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;

  const [sandbox] = useState(() =>
    createNewBotDraftSandbox(chatId, (text) => onSendRef.current(text)),
  );
  const [startedAt] = useState(() => Date.now());
  useEffect(() => {
    // The steps show after the transcript's rows; one empty row keeps the
    // chat's message list in place of its empty state.
    sandbox.setMessages([
      {
        id: 'new-bot-setup',
        role: 'assistant',
        timestamp: startedAt,
        blocks: [],
      },
    ]);
  }, [sandbox, startedAt]);

  // G6: once created, the registry's values.
  const shownName = createdBot?.name ?? setup.name;
  const shownGlyph = createdBot?.glyph ?? setup.glyph;
  const shownJob = createdBot?.description ?? null;
  const identityDone = setup.named && !setup.editingIdentity;
  const jobDone = setup.botId !== null && !setup.editingJob;
  const message = (
    id: string,
    role: 'user' | 'assistant',
    text: string,
    at: number,
  ): JSX.Element => (
    <ChatMessageItem
      message={{
        id,
        role,
        timestamp: startedAt + at,
        blocks: [{ type: 'text', text }],
      }}
      chatPendingQuestions={NO_PENDING_QUESTIONS}
    />
  );
  const status = (step: 'identity' | 'job'): JSX.Element | null => {
    const failure = setup.failure?.step === step ? setup.failure : null;
    const busy =
      setup.busy === 'creating' && step === 'job'
        ? NEW_BOT_SETUP_COPY.creating
        : setup.busy === 'saving' &&
            ((step === 'identity' && setup.editingIdentity) ||
              (step === 'job' && setup.editingJob))
          ? NEW_BOT_SETUP_COPY.saving
          : null;
    if (failure === null && busy === null) return null;
    return (
      <div className="flex flex-wrap items-center gap-2 px-3">
        <p
          className="text-s fg-tertiary"
          role="status"
          data-testid={`new-bot-setup-${step}-status`}
        >
          {busy ?? failure?.message}
        </p>
        {busy === null && failure?.retry === true ? (
          <Button
            variant="secondary"
            size="compact"
            onClick={retry}
            data-testid="new-bot-setup-retry"
          >
            {NEW_BOT_SETUP_COPY.tryAgain}
          </Button>
        ) : null}
      </div>
    );
  };

  // Rebuilt only when this host renders, which is when a step's state, the
  // card or the registry changes.
  const footer = (
    // Each step is the Bot's line and the person's answer, numbered in the
    // gutter; a wider gap between steps than inside one. Every element sits
    // on the Bot's text line (the chat's rows inset text by px-3).
    <div className="flex flex-col gap-8" data-testid="new-bot-setup-thread">
      <BotSetupStep
        number={1}
        state={identityDone ? 'answered' : 'current'}
        testId="new-bot-setup-step-identity"
      >
        {message('new-bot-hello', 'assistant', NEW_BOT_SETUP_COPY.hello, 0)}
        <div className="px-3">
          {identityDone ? (
            <BotNamedHeader
              name={shownName}
              glyph={shownGlyph}
              {...(setup.busy === null ? { onEdit: editIdentity } : {})}
            />
          ) : (
            <BotSetupCard
              name={identity.name}
              glyph={identity.glyph}
              suggestions={identity.suggestions}
              tileSeeds={identity.tileSeeds}
              selectedTile={identity.selectedTile}
              theme={identity.theme}
              busy={identity.busy || setup.busy !== null}
              rootRef={identity.rootRef}
              onNameChange={identity.setName}
              onSelectTile={identity.selectTile}
              onShuffle={identity.shuffle}
              onUseGenerated={identity.applyGenerated}
              onGlyphChange={identity.setGlyph}
              generateAvatar={generateDesktopBotAvatar}
              onContinue={continueNamed}
            />
          )}
        </div>
        {status('identity')}
      </BotSetupStep>
      {!setup.named ? null : (
        <BotSetupStep
          number={2}
          state={jobDone ? 'answered' : 'current'}
          testId="new-bot-setup-step-job"
        >
          {message(
            'new-bot-ask-job',
            'assistant',
            NEW_BOT_SETUP_COPY.askJob,
            1,
          )}
          {setup.answer !== null && !setup.editingJob ? (
            // The answer spans the column like the name card; its pencil
            // sits inside it, at its right padding, and its text keeps clear
            // of the pencil.
            <div
              className="relative px-3 [&_[data-testid=remote-control-chat-message-content]]:pr-10"
              data-testid="bot-setup-job-answer"
            >
              {message('new-bot-job-answer', 'user', setup.answer, 2)}
              {setup.botId === null || setup.busy !== null ? null : (
                <span className="absolute right-6 top-1/2 -translate-y-1/2">
                  <BotSetupEditButton
                    label={NEW_BOT_SETUP_COPY.editJob}
                    onClick={editJob}
                    testId="bot-setup-edit-job"
                  />
                </span>
              )}
            </div>
          ) : setup.botId === null && setup.busy === null ? (
            <div className="px-3">
              <BotTemplateBubbles
                templates={templates}
                onPick={(templateId): void => {
                  const template = templates.find((t) => t.id === templateId);
                  if (template !== undefined) pickTemplate(template);
                }}
              />
            </div>
          ) : null}
          {status('job')}
          {jobDone
            ? message(
                'new-bot-summary',
                'assistant',
                NEW_BOT_SETUP_COPY.done(
                  shownName,
                  lowerFirst(shownJob ?? setup.answer ?? ''),
                ),
                3,
              )
            : null}
        </BotSetupStep>
      )}
    </div>
  );

  const titleName = setup.named ? shownName : NEW_BOT_COPY.newBot;
  return (
    <section
      className="flex h-full w-full flex-col"
      data-testid="new-bot-setup-host"
    >
      {/* The Bot page's top bar, as `AppAdvisorDockPage` draws it. */}
      <CoworkTopBar
        workspaceId={NEW_BOT_DRAFT_PROJECT_ID}
        readOnlyContent={{
          leadingAccessory: <CollapsedTitlebarToggle />,
          statusContent: (
            <div
              className="flex min-w-0 items-center gap-2 pl-1"
              data-testid="new-bot-setup-title"
            >
              {setup.named && shownGlyph.kind !== 'default' ? (
                <BotGlyphMark value={shownGlyph} size="xs" />
              ) : (
                <BotDraftGlyph testId="new-bot-setup-dashed-avatar" />
              )}
              <Heading level={1} variant="title" truncate className="min-w-0">
                <span className={setup.named ? POSTHOG_REPLAY_MASK_CLASS : ''}>
                  {titleName}
                </span>
              </Heading>
            </div>
          ),
        }}
      />
      <Surface
        as="section"
        variant="workspace-panel"
        className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
      >
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          data-testid="new-bot-setup-chat"
        >
          <ChatSurfaceProvider
            scope={{
              store: sandbox.store,
              mode: 'sandbox',
              disconnected: false,
            }}
          >
            <ComposerPlaceholderContext.Provider
              value={composerHint(setup, shownName)}
            >
              <TranscriptFooterContext.Provider value={footer}>
                <WorktreeChatSurface
                  chatTabId={chatId}
                  worktreeSelection={{
                    projectId: NEW_BOT_DRAFT_PROJECT_ID,
                    worktreeId: chatId,
                  }}
                  visible
                  isActivePanel
                />
              </TranscriptFooterContext.Provider>
            </ComposerPlaceholderContext.Provider>
          </ChatSurfaceProvider>
        </div>
      </Surface>
    </section>
  );
}
