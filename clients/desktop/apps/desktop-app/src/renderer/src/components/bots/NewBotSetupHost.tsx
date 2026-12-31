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
import type {
  BotTemplate,
  BotTemplateId,
} from '@canopy/protocol/bots/bot-templates';
import type { BotJobSuggestion } from '@canopy/protocol/bots/job-suggestion';
import {
  botProposalSetUpCreateKey,
  type BotRecord,
} from '@canopy/protocol/canopy-core/core';
import { isBotId } from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  BotGlyph as BotGlyphMark,
  Button,
  ConfirmDialog,
  Heading,
  Surface,
  Tooltip,
} from '@canopy/ui-shared/components';
import { BackIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  AllTemplatesLink,
  BOT_TEMPLATE_GALLERY_COPY,
  BotTemplatesView,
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
import type { BotProposalView } from '@canopy/desktop-shared/lib/bot-proposals';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { ChatMessageItem } from '@/components/chat/ChatMessageItem';
import { WorktreeChatSurface } from '@/components/chat/WorktreeChatSurface';
import { ComposerPlaceholderContext } from '@/components/chat/composerPlaceholderContext';
import { TranscriptFooterContext } from '@/components/chat/transcriptFooterContext';
import { CollapsedTitlebarToggle } from '@/components/sidebar/CollapsedTitlebarToggle';
import { generateDesktopBotAvatar } from '@/lib/bots/desktop-bots-client';
import { useDesktopNewBotTemplates } from '@/lib/bots/new-bot-template-telemetry';
import {
  readFirstJobLanded,
  readPrimaryUserMessageCount,
  suggestDesktopBotJob,
} from '@/lib/bots/new-bot-job';
import {
  INSERT_CHAT_TEXT_EVENT,
  type InsertChatTextDetail,
} from '@/lib/editorSelectionContext';
import { LOCAL_DELIVERY_UNKNOWN } from '@/stores/chat/optimistic-presentation';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { ChatSurfaceProvider } from '@/stores/chat/surface-store';
import type { PendingQuestion } from '@/stores/chatStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import {
  leaveNewBotSetup,
  newBotBackOutcome,
  newBotJobComplete,
  sendNewBotFirstJob,
  takePendingNewBotTemplate,
  useNewBotSetupStore,
  type NewBotFirstJobPorts,
  type NewBotSetupChat,
} from '@/stores/newBotSetupStore';
import {
  createNewBotDraftSandbox,
  NEW_BOT_DRAFT_PROJECT_ID,
} from './newBotDraftSandbox';
import { giveBackFirstJob } from './giveBackFirstJob';
import { fullJob, jobDescription, oneLine } from './newBotJobText';
import { NewBotStartSteps } from './NewBotStartSteps';
import { useNewBotIdentity } from './useNewBotIdentity';

const NO_PENDING_QUESTIONS: PendingQuestion[] = [];

interface CreateAttempt {
  readonly draft: NewBotDraft;
  readonly request: BotsNewBotRequest;
}

function createKey(setup: NewBotSetupChat, attempt: number): string {
  if (setup.proposal !== null)
    return botProposalSetUpCreateKey(setup.proposal.proposalId);
  return attempt === 0
    ? `draft-${setup.chatId}`
    : `draft-${setup.chatId}-${String(attempt)}`;
}

async function answerSetUp(
  proposal: NonNullable<NewBotSetupChat['proposal']>,
  triesLeft = 1,
): Promise<BotProposalView | null> {
  try {
    const result = await window.api.botProposals.answer({
      ...proposal,
      answer: 'set_up',
    });
    if (result.error === null || triesLeft === 0) return result.view;
  } catch (error: unknown) {
    reportClientAppError(error);
    if (triesLeft === 0) return null;
  }
  return answerSetUp(proposal, triesLeft - 1);
}

function firstJobPorts(
  list: () => Promise<readonly BotRecord[] | null>,
): NewBotFirstJobPorts {
  return {
    primaryChatId: async (botId) =>
      (await list())?.find((bot) => bot.botId === botId)?.primaryChatId ?? null,
    countBefore: readPrimaryUserMessageCount,
    open: async ({ botId, text, messageId, promptOwner }) => {
      const state = await window.api.appAdvisor.openWindow({
        botId,
        layout: 'docked',
        focus: true,
        focusComposer: true,
        firstPrompt: text,
        ...(promptOwner !== undefined && { promptOwner }),
        firstPromptUserMessageId: messageId,
      });
      try {
        useAppAdvisorStore.getState().syncWindowState(state);
      } catch (error: unknown) {
        reportClientAppError(error);
      }
    },
    landed: readFirstJobLanded,
    wait: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
    giveBack: giveBackFirstJob,
  };
}

function composerHint(setup: NewBotSetupChat, shownName: string): string {
  if (!setup.named || setup.editingIdentity) return NEW_BOT_SETUP_COPY.nameHint;
  if (setup.botId === null || setup.editingJob)
    return NEW_BOT_SETUP_COPY.jobHint;
  return NEW_BOT_SETUP_COPY.afterSetupHint(shownName);
}

export function NewBotSetupHost({
  docked,
}: {
  readonly docked: boolean;
}): JSX.Element | null {
  const setup = useNewBotSetupStore((s) => s.setup);
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  useEffect(() => {
    if (!botsEnabled) leaveNewBotSetup();
  }, [botsEnabled]);
  if (setup.kind === 'idle' || !setup.shown || docked || !botsEnabled)
    return null;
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
  const { templates, countCreated } = useDesktopNewBotTemplates();
  const identity = useNewBotIdentity();
  const createdBot =
    setup.botId === null
      ? undefined
      : listed.find((bot) => bot.botId === setup.botId);

  const current = useCallback((): NewBotSetupChat | null => {
    const value = useNewBotSetupStore.getState().setup;
    return value.kind === 'chat' && value.chatId === chatId ? value : null;
  }, [chatId]);
  const update = useCallback(
    (change: Partial<Omit<NewBotSetupChat, 'kind' | 'chatId'>>): void =>
      useNewBotSetupStore.getState().update(chatId, change),
    [chatId],
  );

  const attempt = useRef(0);
  const replay = useRef<CreateAttempt | null>(null);
  const listedRef = useRef(listed);
  listedRef.current = listed;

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

  const adoptProposalBot = useCallback(async (): Promise<boolean> => {
    const proposal = current()?.proposal ?? null;
    if (proposal === null) return false;
    const view = await answerSetUp(proposal);
    const botId = view?.createdBotId;
    if (botId === undefined || current() === null) return false;
    leaveNewBotSetup();
    useAppAdvisorStore.getState().openBot(botId, { docked: true });
    return true;
  }, [current]);

  const sendCreate = useCallback(
    (create: CreateAttempt, retryName: boolean): void => {
      const { request } = create;
      const newBot = bots?.newBot;
      if (newBot === undefined) return;
      const proposal = current()?.proposal ?? null;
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
          if (result.ok && proposal !== null) void answerSetUp(proposal);
          if (current() === null) return;
          if (!result.ok) {
            if (result.reason === 'offline') {
              unknown();
              return;
            }
            replay.current = null;
            attempt.current += 1;
            const value = current();
            if (
              result.reason === 'name_conflict' &&
              retryName &&
              value !== null
            ) {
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
                        createKey(value, attempt.current),
                      ),
                    },
                    false,
                  );
                })
                .catch(unknown);
              return;
            }
            refuse(result.reason, request.template !== undefined);
            if (proposal !== null) void adoptProposalBot();
            return;
          }
          countCreated(request);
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
    [bots, chatId, current, countCreated, adoptProposalBot, refuse, update],
  );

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
      const base = applyNewBotTemplate(newBotDraft(), job.template?.id ?? null);
      const draft: NewBotDraft = {
        ...base,
        name: freeNewBotName(value.name, listedRef.current),
        glyph: glyph.kind === 'default' ? base.glyph : glyph,
        description: job.description,
        pins: [...(value.prefill?.pins ?? [])],
      };
      sendCreate(
        {
          draft,
          request: newBotRequest(draft, createKey(value, attempt.current)),
        },
        true,
      );
    },
    [bots, current, sendCreate, update],
  );

  const retry = useCallback((): void => {
    const attempted = replay.current;
    if (attempted !== null) sendCreate(attempted, true);
  }, [sendCreate]);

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

  const describeTypedJob = useCallback(
    (
      text: string,
      then: (description: string, suggestion: BotJobSuggestion | null) => void,
    ): void => {
      const requestId = globalThis.crypto.randomUUID();
      update({ busy: 'thinking', jobRequestId: requestId, failure: null });
      void suggestDesktopBotJob(requestId, text).then((suggestion): void => {
        if (current()?.jobRequestId !== requestId) return;
        update({ busy: null, jobRequestId: null });
        then(suggestion?.description ?? jobDescription(text), suggestion);
      });
    },
    [current, update],
  );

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

  const editIdentity = (): void => {
    const name = createdBot?.name ?? setup.name;
    const glyph = createdBot?.glyph ?? setup.glyph;
    identity.setName(name);
    if (glyph.kind !== 'default') identity.setGlyph(glyph);
    update({ editingIdentity: true, failure: null });
  };

  const pickTemplate = (template: BotTemplate): void => {
    update({ jobSuggestion: null });
    create(
      NEW_BOT_SETUP_COPY.pickTemplate(template.name),
      { description: template.description, template },
      setup.glyphChosen ? setup.glyph : template.glyph,
    );
  };

  const pendingTemplate =
    setup.pendingTemplateId === null
      ? undefined
      : templates.find((t) => t.id === setup.pendingTemplateId);
  const pendingReady =
    pendingTemplate !== undefined &&
    setup.botId === null &&
    setup.busy === null &&
    replay.current === null;
  const pickTemplateRef = useRef(pickTemplate);
  pickTemplateRef.current = pickTemplate;
  useEffect(() => {
    if (!pendingReady || pendingTemplate === undefined) return;
    if (takePendingNewBotTemplate(chatId) === pendingTemplate.id)
      pickTemplateRef.current(pendingTemplate);
  }, [chatId, pendingReady, pendingTemplate]);

  const pickFromView = (templateId: BotTemplateId): void => {
    const template = templates.find((t) => t.id === templateId);
    update({ browsingTemplates: false });
    if (template !== undefined) pickTemplate(template);
  };
  const closeTemplates = useCallback(
    (): void => update({ browsingTemplates: false }),
    [update],
  );

  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const backOutcome = newBotBackOutcome(
    setup,
    identity,
    replay.current !== null,
  );
  const goBack = (): void => {
    if (backOutcome === 'wait') return;
    if (backOutcome === 'close-templates') closeTemplates();
    else if (backOutcome === 'confirm-discard') setConfirmDiscard(true);
    else leaveNewBotSetup();
  };
  const discard = (): void => {
    setConfirmDiscard(false);
    const latest = current();
    if (
      latest !== null &&
      newBotBackOutcome(latest, identity, replay.current !== null) ===
        'confirm-discard'
    )
      leaveNewBotSetup();
  };

  const editJob = (): void => {
    const text = createdBot?.description ?? setup.answer ?? '';
    update({ editingJob: true, failure: null });
    const detail: InsertChatTextDetail = { text, targetTabId: chatId };
    document.dispatchEvent(new CustomEvent(INSERT_CHAT_TEXT_EVENT, { detail }));
  };

  const [firstJobHandOff] = useState(() =>
    firstJobPorts(async () => {
      const fresh = await bots?.list();
      return fresh?.status === 'ready' ? fresh.bots : null;
    }),
  );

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
      const free = value.busy === null || value.busy === 'thinking';
      if (value.botId === null) {
        if (!free || replay.current !== null) return;
        update({ answer: trimmed, jobTemplateId: null });
        describeTypedJob(trimmed, (description, suggestion): void => {
          update({ jobSuggestion: suggestion?.suggested ?? null });
          create(
            trimmed,
            { description, template: null },
            current()?.glyph ?? value.glyph,
          );
        });
        return;
      }
      if (value.editingJob) {
        if (!free) return;
        const save = (
          description: string,
          suggestion: BotJobSuggestion | null,
          typed: boolean,
        ): void => {
          void saveBotEdit('job', { description }).then((saved): void => {
            if (!saved) return;
            update({
              editingJob: false,
              answer: trimmed,
              ...(typed
                ? { jobSuggestion: suggestion?.suggested ?? null }
                : {}),
            });
          });
        };
        if (value.jobTemplateId !== null)
          save(jobDescription(trimmed), null, false);
        else
          describeTypedJob(trimmed, (description, suggestion): void =>
            save(description, suggestion, true),
          );
        return;
      }
      void sendNewBotFirstJob(chatId, trimmed, firstJobHandOff);
    },
    [
      applyIdentity,
      chatId,
      create,
      current,
      describeTypedJob,
      firstJobHandOff,
      identity,
      saveBotEdit,
      update,
    ],
  );
  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;

  const [proposalChecked, setProposalChecked] = useState(
    () => setup.proposal === null,
  );
  useEffect(() => {
    if (proposalChecked) return;
    let live = true;
    void adoptProposalBot().then((opened): void => {
      if (live && !opened) setProposalChecked(true);
    });
    return (): void => {
      live = false;
    };
  }, [adoptProposalBot, proposalChecked]);
  const prefillJob = setup.prefill?.job ?? null;
  const prefillAnswered = useRef(false);
  const waitsForJob =
    setup.named &&
    !setup.editingIdentity &&
    setup.botId === null &&
    setup.answer === null;
  useEffect(() => {
    if (
      !proposalChecked ||
      prefillJob === null ||
      !waitsForJob ||
      prefillAnswered.current
    )
      return;
    prefillAnswered.current = true;
    onSendRef.current(prefillJob);
  }, [prefillJob, proposalChecked, waitsForJob]);

  const [sandbox] = useState(() =>
    createNewBotDraftSandbox(chatId, (text) => onSendRef.current(text)),
  );
  const [startedAt] = useState(() => Date.now());
  useEffect(() => {
    sandbox.setMessages([
      {
        id: 'new-bot-setup',
        role: 'assistant',
        timestamp: startedAt,
        blocks: [],
      },
    ]);
  }, [sandbox, startedAt]);

  const shownName = createdBot?.name ?? setup.name;
  const shownGlyph = createdBot?.glyph ?? setup.glyph;
  const shownJob = createdBot?.description ?? null;
  const identityDone = setup.named && !setup.editingIdentity;
  const jobDone = newBotJobComplete(setup);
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
      step === 'job' &&
      (setup.busy === 'creating' ||
        (setup.busy === 'thinking' && !setup.editingJob))
        ? NEW_BOT_SETUP_COPY.creating
        : (setup.busy === 'saving' || setup.busy === 'thinking') &&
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

  const footer = (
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
              <div className="flex justify-center">
                <AllTemplatesLink
                  onClick={(): void => update({ browsingTemplates: true })}
                />
              </div>
            </div>
          ) : null}
          {status('job')}
          {jobDone
            ? message(
                'new-bot-summary',
                'assistant',
                NEW_BOT_SETUP_COPY.done(
                  shownName,
                  oneLine(fullJob(shownJob, setup.answer)),
                ),
                3,
              )
            : null}
        </BotSetupStep>
      )}
      {jobDone && setup.botId !== null && isBotId(setup.botId) ? (
        <NewBotStartSteps
          setup={setup}
          botId={setup.botId}
          bot={createdBot}
          botName={shownName}
          job={fullJob(shownJob, setup.answer)}
          renderLine={(id, text, at): JSX.Element =>
            message(id, 'assistant', text, at)
          }
        />
      ) : null}
      {setup.firstJob === null ? null : (
        <div className="flex flex-col gap-2" data-testid="new-bot-first-job">
          {message('new-bot-first-job', 'user', setup.firstJob.text, 7)}
          <div className="flex flex-wrap items-center gap-2 px-3">
            <p
              className="text-s fg-tertiary"
              role="status"
              data-testid="new-bot-first-job-status"
            >
              {setup.firstJob.state === 'sending'
                ? NEW_BOT_SETUP_COPY.firstJobSending(shownName)
                : LOCAL_DELIVERY_UNKNOWN}
            </p>
          </div>
        </div>
      )}
    </div>
  );

  const titleName = setup.named ? shownName : NEW_BOT_COPY.newBot;
  return (
    <section
      className="flex h-full w-full flex-col"
      data-testid="new-bot-setup-host"
    >
      <div className="electron-drag flex shrink-0 items-center gap-2 p-2">
        <CollapsedTitlebarToggle />
        <div
          className="flex min-w-0 items-center gap-2 pl-1"
          data-testid="new-bot-setup-title"
        >
          <Tooltip
            label={NEW_BOT_SETUP_COPY.backWhileCreating}
            suppressed={backOutcome !== 'wait'}
          >
            <Button
              type="button"
              variant="ghost"
              size="compact"
              className="electron-no-drag"
              onClick={goBack}
              aria-disabled={backOutcome === 'wait' ? true : undefined}
              data-testid="new-bot-setup-back"
            >
              <span className="inline-flex items-center gap-1 fg-secondary">
                <BackIcon size="sm" aria-hidden />
                {BOT_TEMPLATE_GALLERY_COPY.back}
              </span>
            </Button>
          </Tooltip>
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
      </div>
      <Surface
        as="section"
        variant="workspace-panel"
        className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
      >
        {setup.browsingTemplates ? (
          <div className="min-h-0 flex-1 overflow-auto">
            <div className="mx-auto w-full max-w-[var(--chat-reading-width)] px-6 py-6">
              <BotTemplatesView
                templates={templates}
                onPick={pickFromView}
                onBack={closeTemplates}
                backLabel={BOT_TEMPLATE_GALLERY_COPY.back}
                headingInset="none"
              />
            </div>
          </div>
        ) : null}
        <div
          className={`min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${setup.browsingTemplates ? 'hidden' : 'flex'}`}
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
      {confirmDiscard ? (
        <ConfirmDialog
          title={NEW_BOT_SETUP_COPY.discardTitle}
          message={NEW_BOT_SETUP_COPY.discardMessage}
          confirmLabel={NEW_BOT_SETUP_COPY.discard}
          destructive
          onConfirm={discard}
          onCancel={(): void => setConfirmDiscard(false)}
          dataTestId="new-bot-setup-discard"
        />
      ) : null}
    </section>
  );
}
