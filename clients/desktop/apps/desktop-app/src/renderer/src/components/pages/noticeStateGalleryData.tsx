import {
  QUEUED_MESSAGES_START_NOW_LABEL,
  QUEUED_MESSAGES_STALL_COPY,
  SESSION_RESUME_NOTICE_COPY,
  SETTINGS_NEXT_TURN_NOTICE_COPY,
} from '@canopy/ui-shared/components';
import type { ReactNode } from 'react';
import type {
  NoticeActionsPlacement,
  NoticeButtonVariant,
  NoticeIntent,
} from '@canopy/ui-shared/components';
import { NoticeList, NoticeListItem, RetryCountdown } from '@canopy/ui-shared';
import { LIFETIME_LIMIT_NOTICE_COPY } from '@canopy/ui-shared/components/chat/subagents/panel/LifetimeLimitNoticeDisplay';
import {
  AgentAssistantIcon,
  CoinsIcon,
  DocumentIcon,
  PluginsIcon,
  RevertIcon,
  SkillIcon,
  TimeslotIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  DATA_SHARING_OPT_IN_PERSONAL_COPY,
  DATA_SHARING_OPT_IN_STATE_COPY,
  DataSharingOptInScopeSummary,
  dataSharingOptInActionLabel,
  dataSharingOptInErrorText,
  dataSharingOptInHeadline,
} from '@canopy/ui-shared/components/DataSharingOptInCta';
import {
  CONTINUE_MENU_LABEL,
  FAILED_TURN_COPY,
  FIRST_SEND_FAILED_CHOOSE_MODEL_LABEL,
  FIRST_SEND_FAILED_RETRY_LABEL,
  NO_PROVIDER_COPY,
  POLICY_ONLY_DEAD_END_COPY,
  continueWithLabel,
  readyProviderMessage,
  resumeAtLabel,
  SWITCH_PROVIDER_LABEL,
  USAGE_LIMIT_RESUME_COPY,
  usageLimitMessage,
} from '@canopy/ui-shared/components';
import {
  FIRST_SEND_FAILED_TITLE,
  homeModelFailureMessage,
} from '@/components/home/homeModelFailureCopy';
import { SPLIT_PR_BLOCKER_COPY } from '@/lib/splitPrEligibilityInputs';
import type { HandoffSummaryKind } from '@canopy/desktop-shared/types';
import {
  HANDOFF_MODEL_CHOOSE_LABEL,
  handoffModelRepairCopyFor,
  type HandoffModelRepairFacts,
} from '@/lib/handoff-model-repair';
import { brandText } from '@/lib/brand';
import { summarizeLoadErrors } from '@/lib/summarizeLoadErrors';
import { SKILL_SHARE_NUDGE_COPY } from '@/components/chat/SkillShareNudgeBanner';
import {
  DRAFT_RESTORE_FAILED_MESSAGE,
  DRAFT_RESTORE_FAILED_TITLE,
  DRAFT_HANDOFF_WAITING_MESSAGE,
  DRAFT_HANDOFF_WAITING_RETRY,
  EARLIER_SEND_WAITING,
  EARLIER_SEND_WAITING_SEND,
  DRAFT_HANDOFF_WAITING_TITLE,
  RETURNED_TOO_LONG_COPY,
  RETURNED_TOO_LONG_DISCARD,
  RETURNED_TOO_LONG_TITLE,
  returnedTooLongMessage,
  DRAFT_SAVE_FAILED_TITLE,
  draftSaveFailedMessage,
} from '@/components/chat/chatDraftNoticeCopy';
import { SKILL_SUGGESTION_COPY } from '@canopy/ui-app';
import {
  CHAT_DELETED_ELSEWHERE_ACTION,
  CHAT_DELETED_ELSEWHERE_TITLE,
  chatDeletedElsewhereNotice,
  chatFilesNotAttachedNotice,
} from '@canopy/ui-app/composer-recovery';
import { automationRevealNoticeCopy } from '@/components/automations/automationRevealNotice';
import { installRevealNotice } from '@/components/share/installRevealNotice';
import { automationRunsInMessage } from '@canopy/execution-engine/lib/automation-context-copy';
import { CONTACT_ORG_ADMIN_COPY } from '@/lib/openBillingPage';
import {
  CHAT_RENAME_FAILED_TITLE,
  CHAT_STATE_COMMAND_FAILED_NOTICE,
  CHAT_STATE_CONFLICT_NOTICE,
  CHAT_STATE_CONFLICT_TITLE,
  CHAT_STATE_REFRESH_ERROR_HEADING,
  CHAT_STATE_REFRESH_ERROR_HELPER,
  CHAT_STATE_REFRESH_RETRY_LABEL,
  CHAT_STATE_REFRESHING_TOAST,
} from '@/stores/chat/revisioned-copy';

const brand = brandText.appName;

function handoffModelRepairEntry(
  id: string,
  title: string,
  note: string,
  facts: HandoffModelRepairFacts,
  kind: HandoffSummaryKind = 'continue-on-other-harness',
): NoticeGalleryEntry {
  const copy = handoffModelRepairCopyFor(facts, kind);
  return {
    id,
    title,
    note,
    intent: 'attention',
    heading: copy.title,
    message: copy.message,
    ...(kind === 'stale-session' ? { actionsPlacement: 'below' as const } : {}),
    actions: [
      ...(kind === 'stale-session' ? [{ label: 'Start new session' }] : []),
      { label: HANDOFF_MODEL_CHOOSE_LABEL },
      ...(copy.useDefaultLabel !== undefined
        ? [{ label: copy.useDefaultLabel, variant: 'primary' as const }]
        : []),
    ],
  };
}

function customizeLoadErrorEntry(
  id: string,
  title: string,
  note: string,
  stale: boolean,
): NoticeGalleryEntry {
  const summary = summarizeLoadErrors([
    {
      source: 'Shared workflows',
      message: `The app didn't get a reply from ${brand} Cloud.`,
      stale,
    },
  ]);
  return {
    id,
    title,
    note,
    intent: 'destructive',
    heading: summary?.title,
    message: summary?.message ?? '',
  };
}

export interface NoticeGalleryAction {
  label: string;
  variant?: NoticeButtonVariant;
  disabled?: boolean;
}

export interface NoticeGalleryEntry {
  id: string;
  title: string;
  note?: string;
  intent: NoticeIntent;
  icon?: ReactNode | null;
  heading?: ReactNode;
  message: ReactNode;
  detail?: ReactNode;
  actions?: readonly NoticeGalleryAction[];
  aside?: ReactNode;
  actionsPlacement?: NoticeActionsPlacement;
  dismissible?: boolean;
  live?: boolean;
}

export interface NoticeGallerySection {
  id: string;
  title: string;
  note: string;
  entries: readonly NoticeGalleryEntry[];
}

export const NOTICE_GALLERY_SECTIONS: readonly NoticeGallerySection[] = [
  {
    id: 'delegation-lifetime-limit',
    title: 'Managed-delegate lifetime limit',
    note: 'Shared panel and refused-chat notices. The capability gate is static; unavailable storage never claims the worktree is full.',
    entries: [
      {
        id: 'lifetime-limit-full',
        title: 'Full: extension available',
        intent: 'attention',
        heading: LIFETIME_LIMIT_NOTICE_COPY.fullTitle,
        message: LIFETIME_LIMIT_NOTICE_COPY.fullMessage,
        actions: [
          { label: LIFETIME_LIMIT_NOTICE_COPY.extend, variant: 'primary' },
        ],
      },
      {
        id: 'lifetime-limit-at-cap',
        title: 'Full: build maximum',
        intent: 'attention',
        heading: LIFETIME_LIMIT_NOTICE_COPY.fullTitle,
        message: LIFETIME_LIMIT_NOTICE_COPY.atCapMessage,
      },
      {
        id: 'lifetime-limit-read-only',
        title: 'Full: extension unavailable',
        intent: 'attention',
        heading: LIFETIME_LIMIT_NOTICE_COPY.fullTitle,
        message: LIFETIME_LIMIT_NOTICE_COPY.readOnlyMessage,
      },
      {
        id: 'lifetime-limit-unavailable',
        title: 'Status unavailable',
        intent: 'neutral',
        heading: LIFETIME_LIMIT_NOTICE_COPY.unavailableTitle,
        message: LIFETIME_LIMIT_NOTICE_COPY.unavailableMessage,
      },
      {
        id: 'lifetime-limit-gated',
        title: 'Capability gated',
        intent: 'neutral',
        live: false,
        heading: LIFETIME_LIMIT_NOTICE_COPY.gatedTitle,
        message: LIFETIME_LIMIT_NOTICE_COPY.gatedMessage,
      },
      {
        id: 'lifetime-limit-pending',
        title: 'Extension pending',
        intent: 'attention',
        heading: LIFETIME_LIMIT_NOTICE_COPY.fullTitle,
        message: LIFETIME_LIMIT_NOTICE_COPY.fullMessage,
        actions: [
          {
            label: LIFETIME_LIMIT_NOTICE_COPY.extend,
            variant: 'primary',
            disabled: true,
          },
        ],
      },
      {
        id: 'lifetime-limit-failed',
        title: 'Extension failed',
        intent: 'attention',
        heading: LIFETIME_LIMIT_NOTICE_COPY.fullTitle,
        message: LIFETIME_LIMIT_NOTICE_COPY.fullMessage,
        detail: LIFETIME_LIMIT_NOTICE_COPY.failed,
        actions: [
          { label: LIFETIME_LIMIT_NOTICE_COPY.extend, variant: 'primary' },
        ],
      },
      {
        id: 'lifetime-limit-uncertain',
        title: 'Extension uncertain',
        intent: 'attention',
        heading: LIFETIME_LIMIT_NOTICE_COPY.fullTitle,
        message: LIFETIME_LIMIT_NOTICE_COPY.fullMessage,
        detail: LIFETIME_LIMIT_NOTICE_COPY.uncertain,
        actions: [
          { label: LIFETIME_LIMIT_NOTICE_COPY.extend, variant: 'primary' },
        ],
      },
    ],
  },
  {
    id: 'standing-conditions',
    title: 'Standing conditions',
    note: 'One app-level banner: the highest-ranked active condition and a count of the rest. Appearance only; detection lives in the hosts.',
    entries: [
      {
        id: 'standing-offline',
        title: 'Device offline',
        note: 'Hides conditions that need the network from the banner and its count.',
        intent: 'attention',
        heading: "Couldn't reach the network.",
        message: 'Check your connection, then try again.',
      },
      {
        id: 'standing-session-expired',
        title: 'Session expired, with one more issue',
        note: 'Offers Open settings instead for a manual credential.',
        intent: 'attention',
        heading: 'Your login has expired.',
        message: 'Log in again to continue.',
        aside: '1 more issue',
        actions: [{ label: 'Log in' }],
      },
      {
        id: 'standing-runtime-defect',
        title: 'Claude or Codex unreachable (defect)',
        note: 'Two failed auth probes, 5 seconds apart. Retests every 30 seconds until it recovers.',
        intent: 'destructive',
        heading: "Couldn't connect to Claude.",
        message: 'Retry, or switch to another model.',
        aside: '2 more issues',
        actions: [{ label: 'Retry now' }, { label: 'Report this' }],
        actionsPlacement: 'below',
      },
      {
        id: 'standing-runtime-external',
        title: 'Ollama unreachable (external)',
        note: 'Retests every 30 seconds, and clears on the next send.',
        intent: 'attention',
        heading: "Couldn't reach Ollama.",
        message: 'Start it or check its connection settings.',
        actions: [{ label: 'Open settings' }],
      },
      {
        id: 'standing-sync-paused',
        title: 'Sync paused',
        note: 'Clears on its own when sync resumes.',
        intent: 'neutral',
        heading: 'Sync is paused.',
        message: 'Your work is saved on this device and syncs later.',
      },
    ],
  },
  {
    id: 'composer',
    title: 'Composer',
    note: 'Above the chat input, one at a time: the most important by COMPOSER_NOTICE_ORDER shows and the rest wait, while a refused change that is outranked is cleared. Every one is a short title for the state, then the choice or next step on the same line.',
    entries: [
      {
        id: 'session-resume-failed',
        title: 'Saved session: resume failed',
        note: 'Explicitly creates a fresh chat with an unsent text draft. The original session stays intact.',
        intent: 'attention',
        heading: SESSION_RESUME_NOTICE_COPY.title,
        message: SESSION_RESUME_NOTICE_COPY.message,
        actions: [
          { label: SESSION_RESUME_NOTICE_COPY.action, variant: 'primary' },
        ],
      },
      {
        id: 'session-resume-failed-disabled',
        title: 'Saved session: recovery unavailable while busy or disconnected',
        intent: 'attention',
        heading: SESSION_RESUME_NOTICE_COPY.title,
        message: SESSION_RESUME_NOTICE_COPY.message,
        actions: [
          {
            label: SESSION_RESUME_NOTICE_COPY.action,
            variant: 'primary',
            disabled: true,
          },
        ],
      },
      {
        id: 'plan-mode-suggestion',
        title: 'Multi-step draft: plan mode suggestion',
        intent: 'neutral',
        heading: 'Plan first?',
        message:
          'This looks like a multi-step task. Plan mode works out the approach before making changes.',
        actions: [{ label: 'Plan first', variant: 'primary' }],
        dismissible: true,
      },
      {
        id: 'usage-limit-arrival-routed',
        title: 'Credits bought: using AI Credits',
        note: "Buy credits chose AI Credits for this chat once the purchase landed. The purchase is the card's state until the first credits turn starts, so no balance repeats it. The sentence says the chat stays on credits until the user switches back (CAN-8724), so the reset time beside the secondary switch only says when switching back would work.",
        intent: 'positive',
        heading: '16 AI Credits added.',
        message:
          'Ready to use. This chat stays on AI Credits until you switch back.',
        aside: (
          <span className="pr-1 shrink-0 whitespace-nowrap tabular-nums fg-tertiary">
            Claude resets 5:30 PM
          </span>
        ),
        actions: [{ label: 'Switch to subscription' }],
      },
      {
        id: 'claude-turn-limit',
        title: 'Claude chat: turn limit reached',
        intent: 'destructive',
        heading: 'Claude turn limit reached',
        message: 'Resume to continue where Claude left off.',
        actions: [
          { label: 'Claude settings' },
          { label: 'Resume', variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'gateway-turn-failed-before-dispatch',
        title: 'Gateway turn failed: refused before sending',
        note: 'Gallery only. Shown only when main confirms a local refusal with no request sent across the whole turn (CAN-9268). The gateway name is masked in replay; Details starts collapsed.',
        intent: 'destructive',
        heading: "Couldn't send this to Halvorsen Bob",
        message: 'Nothing was sent. Try again or choose another provider.',
        actions: [
          { label: 'Choose another provider' },
          { label: 'Try again', variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'gateway-turn-failed-response',
        title: 'Gateway turn failed: the gateway returned an error',
        note: 'Gallery only. The gateway answered with an error status, so the notice makes no claim that nothing was sent. Details shows the HTTP status; main sends no provider text, which stays in the transcript.',
        intent: 'destructive',
        heading: 'Halvorsen Bob returned an error',
        message: 'Try again or choose another provider.',
        actions: [
          { label: 'Choose another provider' },
          { label: 'Try again', variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'usage-limit-scheduled',
        title: 'Usage limit reached: resume scheduled',
        note: 'After Resume at … the message states the outcome and Cancel resume replaces the used button; dismissing does not cancel. Provider choice stays the way to keep going now.',
        intent: 'attention',
        heading: 'Codex usage limit reached',
        message: USAGE_LIMIT_RESUME_COPY.scheduled('Tue 9:00 AM'),
        actions: [
          { label: USAGE_LIMIT_RESUME_COPY.cancel },
          { label: SWITCH_PROVIDER_LABEL, variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'usage-limit-schedule-failed',
        title: 'Usage limit reached: scheduling failed',
        note: 'Post-action feedback is the only thing that ever appears under the line.',
        intent: 'attention',
        heading: 'Codex usage limit reached',
        message: usageLimitMessage('6:00 PM'),
        detail: "Couldn't schedule the resume.",
        actions: [
          { label: resumeAtLabel('6:00 PM') },
          { label: SWITCH_PROVIDER_LABEL, variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'usage-limit-pricing',
        title: 'Usage limit reached: switch provider',
        note: 'Provider choice (CAN-6860): no single other provider is ready, so the one primary opens the provider list. Credits are one row there; nothing on the notice sells.',
        intent: 'attention',
        heading: 'Claude usage limit reached',
        message: usageLimitMessage('6:00 PM'),
        actions: [
          { label: resumeAtLabel('6:00 PM') },
          { label: SWITCH_PROVIDER_LABEL, variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'usage-limit-continue-with',
        title: 'Usage limit reached: continue with another provider',
        note: 'Exactly one other provider can keep this chat going now, so the primary names it.',
        intent: 'attention',
        heading: 'Claude usage limit reached',
        message: usageLimitMessage('6:00 PM'),
        actions: [
          { label: resumeAtLabel('6:00 PM') },
          { label: continueWithLabel('codex', 'Codex'), variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'several-notices-compete',
        title: 'Several notices at once: only the winner shows',
        note: 'A usage limit and "This chat needs a provider" both apply. The usage limit ranks higher in COMPOSER_NOTICE_ORDER, so it is the only notice shown; closing it reveals the provider notice if that still applies.',
        intent: 'attention',
        heading: 'Claude usage limit reached',
        message: usageLimitMessage('6:00 PM'),
        actions: [
          { label: resumeAtLabel('6:00 PM') },
          { label: SWITCH_PROVIDER_LABEL, variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'usage-limit-pricing-handoff',
        title: 'Usage limit reached: finishing checkout',
        note: 'After Buy credits in the provider list opens the browser, the checkout step replaces the limit, as on every purchase path. Waiting is not a warning.',
        intent: 'neutral',
        icon: <TimeslotIcon size={16} aria-hidden="true" />,
        heading: 'Finish checkout in your browser',
        message: 'Your credits show up here once the payment goes through.',
        actions: [
          { label: USAGE_LIMIT_RESUME_COPY.resumeWhenBack('Claude') },
          { label: 'Reopen billing' },
          { label: 'Check again', variant: 'primary' },
        ],
        actionsPlacement: 'below',
        dismissible: true,
      },
      {
        id: 'usage-limit-contact-admin',
        title: 'Usage limit reached: org has no headroom',
        intent: 'attention',
        heading: 'Claude usage limit reached',
        message: CONTACT_ORG_ADMIN_COPY,
        actions: [{ label: USAGE_LIMIT_RESUME_COPY.resumeWhenBack('Claude') }],
        dismissible: true,
      },
      {
        id: 'usage-limit-unknown-reset',
        title: 'Usage limit reached: no reset time',
        note: 'The provider gave no reset, so Resume waits for usage to clear instead of sending now (CAN-7483).',
        intent: 'attention',
        heading: 'Claude usage limit reached',
        message: USAGE_LIMIT_RESUME_COPY.unknownReset('Claude'),
        actions: [
          { label: USAGE_LIMIT_RESUME_COPY.resumeWhenBack('Claude') },
          { label: SWITCH_PROVIDER_LABEL, variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'usage-limit-resume-checking',
        title: 'Usage limit reached: usage check pending',
        note: 'The time is the next usage check, not a promised send. It moves on after each check that finds the limit still reached.',
        intent: 'attention',
        heading: 'Claude usage limit reached',
        message: USAGE_LIMIT_RESUME_COPY.checking(
          'Sat, Nov 21, 9:15 AM',
          'Claude',
        ),
        actions: [
          { label: USAGE_LIMIT_RESUME_COPY.cancel },
          { label: SWITCH_PROVIDER_LABEL, variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'usage-limit-resume-expired',
        title: 'Usage limit reached: usage check stopped',
        note: 'After seven days the check stops without sending. Unreadable usage reads differently.',
        intent: 'attention',
        heading: 'Claude usage limit reached',
        message: USAGE_LIMIT_RESUME_COPY.unknownReset('Claude'),
        detail: USAGE_LIMIT_RESUME_COPY.expired('Claude'),
        actions: [
          { label: USAGE_LIMIT_RESUME_COPY.resumeWhenBack('Claude') },
          { label: SWITCH_PROVIDER_LABEL, variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'no-billing-source',
        title: 'No billing source: not connected',
        note: 'Also a signed-out provider and a dispatch dead end: each says the chat needs a provider. Connect is the alternative; the one primary opens the provider list.',
        intent: 'attention',
        heading: NO_PROVIDER_COPY.title,
        message: NO_PROVIDER_COPY.message,
        actions: [
          { label: 'Connect Claude' },
          { label: SWITCH_PROVIDER_LABEL, variant: 'primary' },
        ],
      },
      {
        id: 'no-billing-source-zero-credits',
        title: 'No billing source: signed out with 0 AI Credits',
        note: 'A remembered AI Credits choice at a settled zero balance no longer counts as a way to pay. This notice owns the slot alone: no Using AI Credits card beside it, and Send opens the provider list with the draft kept.',
        intent: 'attention',
        heading: NO_PROVIDER_COPY.title,
        message: NO_PROVIDER_COPY.message,
        actions: [
          { label: 'Connect Claude' },
          { label: SWITCH_PROVIDER_LABEL, variant: 'primary' },
        ],
      },
      {
        id: 'no-billing-source-one-ready',
        title: 'No billing source: one provider ready',
        note: 'The message names the one ready source, as the Continue menu does.',
        intent: 'attention',
        heading: NO_PROVIDER_COPY.title,
        message: readyProviderMessage(continueWithLabel('codex', 'Codex'), {
          failedTurn: false,
        }),
        actions: [{ label: CONTINUE_MENU_LABEL, variant: 'primary' }],
      },
      {
        id: 'no-billing-source-runtime',
        title: 'No billing source: a send already failed',
        intent: 'attention',
        heading: FAILED_TURN_COPY.title,
        message: FAILED_TURN_COPY.message,
        actions: [{ label: SWITCH_PROVIDER_LABEL, variant: 'primary' }],
      },
      {
        id: 'no-billing-source-policy',
        title: 'No billing source: org policy dead end',
        note: 'No button can help, so the message carries the next step.',
        intent: 'attention',
        heading: POLICY_ONLY_DEAD_END_COPY.title,
        message: POLICY_ONLY_DEAD_END_COPY.message,
      },
      {
        id: 'no-billing-source-handoff',
        title: 'No billing source: finishing checkout',
        note: 'After Buy credits in the provider list opens the browser, the title and message name the step. Waiting is not a warning, and every action is a button on its own row.',
        intent: 'neutral',
        icon: <TimeslotIcon size={16} aria-hidden="true" />,
        heading: 'Finish checkout in your browser',
        message: 'Your credits show up here once the payment goes through.',
        actions: [
          { label: 'Connect Claude instead' },
          { label: 'Reopen billing' },
          { label: 'Check again', variant: 'primary' },
        ],
        actionsPlacement: 'below',
      },
      {
        id: 'no-billing-source-handoff-uncovered',
        title: 'No billing source: Check again found nothing yet',
        note: 'The verdict becomes the title instead of a footnote.',
        intent: 'neutral',
        icon: <TimeslotIcon size={16} aria-hidden="true" />,
        heading: 'No credits yet',
        message: "If you've paid, they may still be on the way.",
        actions: [
          { label: 'Connect Claude instead' },
          { label: 'Reopen billing' },
          { label: 'Check again', variant: 'primary' },
        ],
        actionsPlacement: 'below',
      },
      {
        id: 'no-billing-source-handoff-failed',
        title: 'No billing source: Check again failed',
        note: 'Says nothing about the balance; Check again is the retry.',
        intent: 'attention',
        heading: "Couldn't check your balance",
        message: '',
        actions: [
          { label: 'Connect Claude instead' },
          { label: 'Check again', variant: 'primary' },
        ],
        actionsPlacement: 'below',
      },
      {
        id: 'no-billing-source-arrival-card',
        title: 'No billing source: credits bought',
        note: 'The Using AI Credits card confirms the purchase, with no second notice and no switch back to a subscription that could not pay. Clears on the next send.',
        intent: 'positive',
        heading: '16 AI Credits added.',
        message: 'Ready to use in this chat.',
      },
      {
        id: 'no-billing-source-arrival-notice',
        title: 'No billing source: credits bought, no card',
        note: 'Only for a chat that has no Using AI Credits card, such as a credits-only model without a provider login.',
        intent: 'positive',
        heading: '16 AI Credits added.',
        message: 'Send your message now.',
        dismissible: true,
      },
      {
        id: 'home-first-send-model-refused',
        title: 'Home: selected model refused before sending',
        note: 'CAN-5021. Home keeps the whole draft; the action opens the Home model picker and takes focus.',
        intent: 'destructive',
        heading: FIRST_SEND_FAILED_TITLE,
        message: homeModelFailureMessage('not-routable', 'Sonnet 4.5'),
        actions: [
          { label: FIRST_SEND_FAILED_CHOOSE_MODEL_LABEL, variant: 'primary' },
        ],
      },
      {
        id: 'chat-first-send-model-refused',
        title: 'Chat: first send kept after its model was refused',
        note: 'CAN-5021. The prompt stays above; nothing sends until Try again.',
        intent: 'destructive',
        heading: FIRST_SEND_FAILED_TITLE,
        message: homeModelFailureMessage('model-rejected', 'Sonnet 4.5'),
        actions: [
          { label: FIRST_SEND_FAILED_RETRY_LABEL },
          { label: FIRST_SEND_FAILED_CHOOSE_MODEL_LABEL, variant: 'primary' },
        ],
      },
      {
        id: 'transient-retry-counting',
        title: 'Transient provider error: retrying',
        note: 'Live countdown from the shared RetryCountdown.',
        intent: 'attention',
        heading: "Claude didn't respond",
        message: (
          <RetryCountdown
            attempt={2}
            maxAttempts={5}
            nextRetryAt={Date.now() + 90_000}
            exhausted={false}
          />
        ),
        dismissible: true,
      },
      {
        id: 'transient-retry-exhausted',
        title: 'Transient provider error: gave up',
        intent: 'attention',
        heading: "Claude didn't respond",
        message: (
          <RetryCountdown
            attempt={5}
            maxAttempts={5}
            nextRetryAt={null}
            exhausted
          />
        ),
        dismissible: true,
      },
      {
        id: 'gateway-key-missing',
        title: 'AI gateway: key missing',
        intent: 'attention',
        heading: 'Your AI gateway needs a key',
        message:
          'Acme routes your agents through its own AI gateway, so add your gateway key to send this.',
        actions: [{ label: 'Add gateway key', variant: 'primary' }],
      },
      {
        id: 'gateway-key-stale',
        title: 'AI gateway: endpoint moved',
        intent: 'attention',
        heading: 'Your AI gateway moved',
        message:
          'Acme moved its AI gateway, so add a key for the new one to send this.',
        actions: [{ label: 'Add gateway key', variant: 'primary' }],
      },
      {
        id: 'gateway-key-rejected',
        title: 'AI gateway: key rejected',
        intent: 'attention',
        heading: 'Your AI gateway rejected your key',
        message:
          "Acme didn't accept your gateway key, so paste a current one or ask an org admin for a new key.",
        actions: [{ label: 'Add gateway key', variant: 'primary' }],
      },
      {
        id: 'plan-detected',
        title: 'Plan document detected',
        intent: 'neutral',
        icon: <DocumentIcon size={16} aria-hidden="true" />,
        heading: 'Track rollout-plan.md as a plan?',
        message:
          'Review and comment on it in Plans, then implement it from there.',
        actions: [{ label: 'Track plan', variant: 'primary' }],
        dismissible: true,
      },
      {
        id: 'skill-share-nudge-skill',
        title: 'Share suggestion: skill',
        note: 'Shown once per skill, after repeated use of one that is not shared anywhere.',
        intent: 'neutral',
        icon: <SkillIcon size={16} aria-hidden="true" />,
        heading: SKILL_SHARE_NUDGE_COPY.title('release-notes'),
        message: SKILL_SHARE_NUDGE_COPY.skillMessage,
        actions: [{ label: SKILL_SHARE_NUDGE_COPY.action, variant: 'primary' }],
        dismissible: true,
      },
      {
        id: 'skill-share-nudge-plugin',
        title: 'Share suggestion: plugin',
        note: 'Uses of any skill in the plugin count toward the same suggestion.',
        intent: 'neutral',
        icon: <PluginsIcon size={16} aria-hidden="true" />,
        heading: SKILL_SHARE_NUDGE_COPY.title('Release tools'),
        message: SKILL_SHARE_NUDGE_COPY.pluginMessage,
        actions: [{ label: SKILL_SHARE_NUDGE_COPY.action, variant: 'primary' }],
        dismissible: true,
      },
      {
        id: 'skill-suggestion-prompt',
        title: 'Skill suggestion: repeated request',
        note: 'Shown on the next repeat after a scan confirms the user keeps asking for the same kind of task.',
        intent: 'neutral',
        icon: <SkillIcon size={16} aria-hidden="true" />,
        heading: SKILL_SUGGESTION_COPY.title(4),
        message: SKILL_SUGGESTION_COPY.promptMessage,
        actions: [
          { label: SKILL_SUGGESTION_COPY.dismissForever, variant: 'secondary' },
          { label: SKILL_SUGGESTION_COPY.create, variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'skill-suggestion-chain',
        title: 'Skill suggestion: skill chain',
        note: 'The same skills run in the same order across several chats.',
        intent: 'neutral',
        icon: <SkillIcon size={16} aria-hidden="true" />,
        heading: SKILL_SUGGESTION_COPY.title(3),
        message: SKILL_SUGGESTION_COPY.chainMessage(3),
        actions: [
          { label: SKILL_SUGGESTION_COPY.dismissForever, variant: 'secondary' },
          { label: SKILL_SUGGESTION_COPY.create, variant: 'primary' },
        ],
        dismissible: true,
      },
      {
        id: 'routing-status-personal',
        title: 'AI Credits routing: personal balance',
        note: 'A persistent AI Credits choice for this chat, or account routing that always uses AI Credits (CAN-8724). The stay sentence leads, the balance follows, and the trailing slot keeps the reset time beside the secondary switch; it may wrap at the narrowest composer width. Account routing only at usage limits states no duration: the balance alone, with no reset time.',
        intent: 'neutral',
        icon: <CoinsIcon size={16} aria-hidden="true" />,
        heading: 'Using AI Credits',
        message:
          'This chat stays on AI Credits until you switch back. 1,240 credits left.',
        aside: (
          <span className="pr-1 shrink-0 whitespace-nowrap tabular-nums fg-tertiary">
            Claude resets 5:30 PM
          </span>
        ),
        actions: [{ label: 'Switch to subscription' }],
      },
      {
        id: 'routing-status-session-unknown',
        title: 'AI Credits routing: just this chat, reset unknown',
        note: 'Session routing started while the reset time could not be read (CAN-7484). The sentence states the end condition until a later usage read learns the reset; it may wrap at the narrowest composer width.',
        intent: 'neutral',
        icon: <CoinsIcon size={16} aria-hidden="true" />,
        heading: 'Using AI Credits',
        message:
          'This chat stays on AI Credits until you switch back. 1,240 credits left.',
        actions: [{ label: 'Switch to subscription' }],
      },
      {
        id: 'routing-status-session-reset',
        title: 'AI Credits routing: just this chat, reset known',
        note: 'Session routing ends at the reset, so the trailing slot names the plan the chat returns to and when (CAN-7484).',
        intent: 'neutral',
        icon: <CoinsIcon size={16} aria-hidden="true" />,
        heading: 'Using AI Credits',
        message: '1,240 credits left.',
        aside: (
          <span className="pr-1 shrink-0 whitespace-nowrap tabular-nums fg-tertiary">
            Back to Claude Pro at 5:30 PM
          </span>
        ),
        actions: [{ label: 'Switch to subscription' }],
      },
      {
        id: 'routing-status-org',
        title: 'AI Credits routing: org pool',
        intent: 'neutral',
        icon: <CoinsIcon size={16} aria-hidden="true" />,
        heading: 'Using AI Credits',
        message: "Acme's shared credit pool is covering this session.",
        aside: (
          <span className="min-w-0 max-w-64 truncate pr-3 font-medium">
            Covered by Acme
          </span>
        ),
      },
      {
        id: 'routing-status-empty',
        title: 'AI Credits routing: empty wallet',
        note: 'A known zero (or negative) balance with no org pool: the card never claims the session is paid with AI Credits. Only shows while a provider login still carries the chat; signed out, the No billing source notice owns the slot.',
        intent: 'neutral',
        icon: <CoinsIcon size={16} aria-hidden="true" />,
        heading: 'Using AI Credits',
        message: 'No AI Credits left.',
        actions: [{ label: 'Switch to subscription' }],
      },
      {
        id: 'memory-hold-one',
        title: 'Memory hold: one message',
        note: 'Messages held while memory is high (CAN-11017). Send stays enabled; Start now sends the oldest held message.',
        intent: 'attention',
        heading: '1 message waiting for memory',
        message:
          'Memory is high, so new turns wait while running ones finish. Your message starts on its own.',
        actions: [
          { label: 'Open performance settings' },
          { label: 'Start now', variant: 'primary' },
        ],
      },
      {
        id: 'memory-hold-several',
        title: 'Memory hold: several messages',
        intent: 'attention',
        heading: '3 messages waiting for memory',
        message:
          'Memory is high, so new turns wait while running ones finish. They start in order on their own.',
        actions: [
          { label: 'Open performance settings' },
          { label: 'Start now', variant: 'primary' },
        ],
      },
      {
        id: 'resource-guard-concurrency',
        title: 'Resource guard: concurrency cap',
        intent: 'attention',
        heading: 'Sending paused',
        message: `${brand} is at its limit of 4 concurrent chat turns, so wait for one to finish before sending another.`,
        actions: [{ label: 'Open performance settings' }],
      },
      {
        id: 'stuck-agent',
        title: 'Stuck agent',
        intent: 'attention',
        heading: 'No response for 6 minutes',
        message: 'The agent might be stuck.',
        actions: [{ label: 'Check status' }],
        dismissible: true,
      },
      {
        id: 'stuck-agent-checked',
        title: 'Stuck agent: checked state',
        intent: 'attention',
        heading: 'No response for 6 minutes',
        message: 'The agent is still working.',
      },
      {
        id: 'catching-up',
        title: 'Catching up',
        note: 'Main is behind the agent. Replaces the stuck warning and offers no action; the minutes follow the lag.',
        intent: 'neutral',
        heading: 'Catching up',
        message: 'Updates are about 2 minutes behind the agent.',
      },
      {
        id: 'settings-next-turn',
        title: 'Settings change during a reply',
        note: 'The running reply keeps its old settings, so a new message queues with the settings_change reason (CAN-7356).',
        intent: 'neutral',
        heading: SETTINGS_NEXT_TURN_NOTICE_COPY.title,
        message: SETTINGS_NEXT_TURN_NOTICE_COPY.message,
      },
      {
        id: 'draft-restore-failed',
        title: 'Saved draft unreadable',
        note: "Shown once, on the chat whose stored draft couldn't be read when it loaded. The composer starts empty.",
        intent: 'attention',
        heading: DRAFT_RESTORE_FAILED_TITLE,
        message: DRAFT_RESTORE_FAILED_MESSAGE,
        dismissible: true,
      },
      {
        id: 'draft-save-failed',
        title: 'Draft not saved',
        note: 'Shown once per session, on the chat whose draft first failed to save (too long or storage full). Typing carries on.',
        intent: 'attention',
        heading: DRAFT_SAVE_FAILED_TITLE,
        message: draftSaveFailedMessage(),
        dismissible: true,
      },
      {
        id: 'draft-handoff-waiting',
        title: 'Bot handoff waiting',
        note: "CAN-9556. A migrated task's handoff that doesn't fit beside this chat's draft stays queued; the draft is kept as it was. Try again adds it once the draft is shorter; it is also tried on each reload.",
        intent: 'attention',
        heading: DRAFT_HANDOFF_WAITING_TITLE,
        message: DRAFT_HANDOFF_WAITING_MESSAGE,
        actions: [{ label: DRAFT_HANDOFF_WAITING_RETRY, variant: 'primary' }],
      },
      {
        id: 'earlier-send-waiting',
        title: 'Message waiting for an earlier one',
        note: 'CAN-9908. Shown once a message has waited ten seconds for an earlier one in its chat, also when the chat is opened again. Send now skips only that wait. A scheduled message says Schedule now.',
        intent: 'attention',
        message: EARLIER_SEND_WAITING,
        actions: [{ label: EARLIER_SEND_WAITING_SEND, variant: 'primary' }],
      },
      {
        id: 'returned-message-too-long',
        title: 'Unsent message too long for the message box',
        note: 'CAN-9908. A refused or stopped message that no draft can hold stays stored, over a reload too, until Discard. The sentence before it is why it was refused, when known.',
        intent: 'attention',
        heading: RETURNED_TOO_LONG_TITLE,
        message: returnedTooLongMessage(),
        actions: [
          { label: RETURNED_TOO_LONG_DISCARD },
          { label: RETURNED_TOO_LONG_COPY, variant: 'primary' },
        ],
      },
      {
        id: 'cloud-chat-deleted-elsewhere',
        title: 'Cloud chat deleted on another device',
        note: 'CAN-6614. The draft and attachments stay above and Send is off. Start new chat opens a new task in the same project with the draft, attaching each file again from the disk; Discard asks first when the draft has text.',
        intent: 'attention',
        heading: CHAT_DELETED_ELSEWHERE_TITLE,
        message: chatDeletedElsewhereNotice({
          draft: true,
          attachments: 1,
          attachAgain: [],
        }),
        actions: [
          { label: 'Discard' },
          { label: CHAT_DELETED_ELSEWHERE_ACTION, variant: 'primary' },
        ],
      },
      {
        id: 'cloud-chat-deleted-elsewhere-pasted',
        title: 'Cloud chat deleted on another device: pasted files',
        note: 'CAN-6614. A pasted file, or one dragged from another app, has no file on this computer to read again, so the new chat asks for it. With some such files, the message names them.',
        intent: 'attention',
        heading: CHAT_DELETED_ELSEWHERE_TITLE,
        message: chatDeletedElsewhereNotice({
          draft: true,
          attachments: 3,
          attachAgain: ['screenshot.png', 'notes.txt'],
        }),
        actions: [
          { label: 'Discard' },
          { label: CHAT_DELETED_ELSEWHERE_ACTION, variant: 'primary' },
        ],
      },
      {
        id: 'cloud-chat-files-not-attached',
        title: 'New chat from a deleted one: files not attached',
        note: 'CAN-6614. On the new chat, for each file it couldn’t take: a pasted one, or one that moved on disk since it was attached.',
        intent: 'attention',
        message: chatFilesNotAttachedNotice(['screenshot.png', 'brief.md']),
        dismissible: true,
      },
      handoffModelRepairEntry(
        'handoff-model-repair-local',
        "Handoff model can't run: local model, hosted default",
        'CAN-8112. In the switch-model dialog after Start new chat; Start new chat stays as the retry after starting Ollama.',
        {
          modelName: 'Llama 3',
          reason: 'local-unavailable',
          defaultName: 'Claude Haiku 4.5',
          defaultLeavesComputer: true,
        },
      ),
      handoffModelRepairEntry(
        'handoff-model-repair-no-default',
        "Handoff model can't run: default unavailable too",
        'CAN-8112. The default is the model that failed, so only Choose a model.',
        { modelName: 'Claude Haiku 4.5', reason: 'unavailable' },
      ),
      handoffModelRepairEntry(
        'handoff-model-repair-session',
        "Handoff model can't run: Hand off session",
        "CAN-8112. Replaces a read-only session's notice after Hand off session; Start new session stays, and Hand off session stays only for a local model.",
        {
          modelName: 'GPT-5.5',
          reason: 'unavailable',
          defaultName: 'Claude Haiku 4.5',
        },
        'stale-session',
      ),
      {
        id: 'chat-state-refreshing',
        title: 'Chat state: refreshing',
        note: 'No glyph, no live region: a quiet status line.',
        intent: 'neutral',
        icon: null,
        message: CHAT_STATE_REFRESHING_TOAST,
        live: false,
      },
      {
        id: 'chat-state-refresh-error',
        title: 'Chat state: refresh failed',
        intent: 'destructive',
        heading: CHAT_STATE_REFRESH_ERROR_HEADING,
        message: CHAT_STATE_REFRESH_ERROR_HELPER,
        actions: [
          { label: CHAT_STATE_REFRESH_RETRY_LABEL, variant: 'primary' },
        ],
      },
      {
        id: 'chat-state-conflict',
        title: 'Chat state: changed elsewhere',
        intent: 'attention',
        heading: CHAT_STATE_CONFLICT_TITLE,
        message: CHAT_STATE_CONFLICT_NOTICE,
        dismissible: true,
      },
      {
        id: 'chat-state-command-failed',
        title: 'Chat state: rename not saved',
        note: "A refused change the user just made names what didn't happen. Background changes that are refused stay silent.",
        intent: 'attention',
        heading: CHAT_RENAME_FAILED_TITLE,
        message: CHAT_STATE_COMMAND_FAILED_NOTICE,
        dismissible: true,
      },
      {
        id: 'queue-stall-turn-failed',
        title: "Queue stopped: last reply failed and didn't let go",
        note: 'Above the queued messages of an idle chat whose queue has not started for 30 seconds. Start now sends the first queued message (CAN-11026).',
        intent: 'attention',
        heading: QUEUED_MESSAGES_STALL_COPY.turn_failed.title,
        message: QUEUED_MESSAGES_STALL_COPY.turn_failed.message,
        actions: [
          { label: QUEUED_MESSAGES_START_NOW_LABEL, variant: 'primary' },
        ],
      },
      {
        id: 'queue-stall-question',
        title: 'Queue waiting: question pending',
        note: 'A hold that clears by itself names what it waits for and offers no Start now (CAN-11026).',
        intent: 'neutral',
        heading: QUEUED_MESSAGES_STALL_COPY.question.title,
        message: QUEUED_MESSAGES_STALL_COPY.question.message,
      },
    ],
  },
  {
    id: 'transcript',
    title: 'Transcript',
    note: 'Notices that belong to a turn rather than to the composer: a title carries the state and the message explains it.',
    entries: [
      {
        id: 'proxy-error-no-response',
        title: "Proxy error: provider didn't respond",
        intent: 'attention',
        heading: "The service didn't respond",
        message: 'It may be busy; try again in a moment.',
        actions: [
          { label: 'Copy details' },
          { label: 'Try again', variant: 'primary' },
        ],
      },
      {
        id: 'transcript-sync-failed',
        title: 'Claude Code transcript sync failed',
        intent: 'attention',
        heading: 'Claude Code transcript sync failed at 10:11 AM',
        message:
          'The terminal session kept running, but this transcript may be missing its latest turns.',
        live: false,
      },
      {
        id: 'transcript-reverted',
        title: 'Reverted prior turn',
        intent: 'attention',
        icon: <RevertIcon size={16} aria-hidden="true" />,
        heading: 'Reverted prior turn at 10:14 AM',
        message: 'The files changed in that turn were restored.',
        live: false,
      },
    ],
  },
  {
    id: 'pipelines',
    title: 'Workflows',
    note: 'Run detail and the editor.',
    entries: [
      {
        id: 'pipeline-paused',
        title: 'Run paused on a usage limit',
        intent: 'attention',
        heading: 'Run paused',
        message:
          'Claude usage limit reached. Steps on Claude wait until the quota resets. 2 paused steps need attention.',
        actions: [
          { label: 'Schedule resume' },
          { label: 'Resume run', variant: 'primary' },
        ],
      },
      {
        id: 'terminal-mode',
        title: 'Step running in terminal mode',
        note: 'Operational status ink on the glyph, not an intent.',
        intent: 'neutral',
        icon: (
          <AgentAssistantIcon
            size={16}
            aria-hidden="true"
            className="fg-info"
          />
        ),
        heading: 'Running in terminal mode',
        message: 'This step runs as a managed Claude Code worker.',
        actions: [{ label: 'View worker' }],
      },
      {
        id: 'terminal-mode-queued',
        title: 'Step queued for a worker',
        intent: 'neutral',
        icon: (
          <AgentAssistantIcon
            size={16}
            aria-hidden="true"
            className="fg-info"
          />
        ),
        heading: 'Queued',
        message: 'Waiting for an available Claude Code worker slot.',
      },
      {
        id: 'editor-read-only',
        title: 'Read-only workflow',
        intent: 'attention',
        heading: 'Read-only workflow',
        message: 'Duplicate this shared workflow to make local changes.',
        live: false,
      },
      {
        id: 'editor-validation',
        title: 'Validation errors',
        intent: 'destructive',
        heading: '2 validation issues',
        message: (
          <NoticeList>
            <NoticeListItem>
              jobs.build.steps[1]: `run` or `uses` is required.
            </NoticeListItem>
            <NoticeListItem>
              on.dispatch.inputs.branch: unknown input type `text`.
            </NoticeListItem>
          </NoticeList>
        ),
      },
    ],
  },
  {
    id: 'settings',
    title: 'Settings and pages',
    note: 'The same primitive on settings tabs, panels, and dialogs.',
    entries: [
      {
        id: 'file-readonly-hint-edit',
        title: 'Read-only preview: typing in a Cowork Markdown file',
        note: 'File viewer. Raised by a typing attempt in an editable rendered view; Cowork names the raw view Edit. Escape or dismiss returns focus to the preview.',
        intent: 'neutral',
        heading: 'Formatted view is read-only.',
        message: 'Switch to Edit to change the text.',
        actions: [{ label: 'Switch to Edit', variant: 'primary' }],
        dismissible: true,
      },
      {
        id: 'file-readonly-hint-source',
        title: 'Read-only preview: typing in a Code project table',
        note: 'File viewer. Code projects keep the Source label.',
        intent: 'neutral',
        heading: 'Table view is read-only.',
        message: 'Switch to Source to change the text.',
        actions: [{ label: 'Switch to Source', variant: 'primary' }],
        dismissible: true,
      },
      {
        id: 'file-readonly-hint-html',
        title: 'Read-only preview: editable HTML',
        note: 'File viewer. The HTML frame keeps its own keys, so the hint stays in place while the rendered view is shown. Not dismissible.',
        intent: 'neutral',
        heading: 'Formatted view is read-only.',
        message: 'Switch to Edit to change the text.',
        actions: [{ label: 'Switch to Edit', variant: 'primary' }],
        live: false,
      },
      {
        id: 'data-sharing-opt-in-offer',
        title: 'Data-sharing opt-in: offer',
        note: 'Organization memory settings. Quiet and static; dismissal hides it on this device.',
        intent: 'neutral',
        icon: null,
        message: (
          <>
            <p className="font-medium fg-primary">
              {dataSharingOptInHeadline('organization-memory')}
            </p>
            <DataSharingOptInScopeSummary
              organizationName="Acme"
              productName={brand}
              allowedScopes={['metadata', 'transcripts']}
              additionalScopes={['summaries']}
            />
          </>
        ),
        actions: [
          { label: dataSharingOptInActionLabel('Acme'), variant: 'primary' },
        ],
        actionsPlacement: 'below',
        dismissible: true,
        live: false,
      },
      {
        id: 'data-sharing-opt-in-partial',
        title: 'Data-sharing opt-in: partly restricted by policy',
        intent: 'neutral',
        icon: null,
        message: (
          <>
            <p className="font-medium fg-primary">
              {dataSharingOptInHeadline('leaderboards')}
            </p>
            <DataSharingOptInScopeSummary
              organizationName="Acme"
              productName={brand}
              allowedScopes={['metadata']}
              skippedScopes={['plans']}
            />
          </>
        ),
        detail: dataSharingOptInErrorText('application-failed'),
        actions: [{ label: 'Try again', variant: 'primary' }],
        actionsPlacement: 'below',
      },
      {
        id: 'data-sharing-opt-in-personal',
        title: 'Data-sharing opt-in: personal project',
        note: 'Invite modal for personal work with work stats Off. Only the viewer sees what it saves.',
        intent: 'neutral',
        icon: null,
        message: (
          <>
            <p className="font-medium fg-primary">
              {dataSharingOptInHeadline('shared-projects')}
            </p>
            <ul className="flex flex-col gap-0.5 break-words fg-tertiary">
              <li>
                {DATA_SHARING_OPT_IN_PERSONAL_COPY.saves(['metadata'], brand)}
              </li>
              <li>{DATA_SHARING_OPT_IN_PERSONAL_COPY.audience}</li>
            </ul>
          </>
        ),
        actions: [
          {
            label: DATA_SHARING_OPT_IN_PERSONAL_COPY.actionLabel,
            variant: 'primary',
          },
        ],
        actionsPlacement: 'below',
        live: false,
      },
      {
        id: 'data-sharing-opt-in-saved',
        title: 'Data-sharing opt-in: saved',
        intent: 'neutral',
        icon: null,
        heading: DATA_SHARING_OPT_IN_STATE_COPY.savedTitle,
        message: DATA_SHARING_OPT_IN_STATE_COPY.savedDetail,
      },
      {
        id: 'data-sharing-opt-in-managed',
        title: 'Data-sharing opt-in: managed by the organization',
        intent: 'neutral',
        icon: null,
        message: DATA_SHARING_OPT_IN_STATE_COPY.managed('Acme'),
        live: false,
      },
      {
        id: 'data-dir-fallback',
        title: `${brand}: data folder fallback`,
        intent: 'attention',
        heading: 'Using an existing data folder from a previous install.',
        message: `${brand} is storing its data in ~/.${brand.toLowerCase()}-legacy.`,
        detail:
          'Switching to the primary folder moves nothing; restart after switching.',
        actions: [{ label: 'Use primary folder', variant: 'primary' }],
      },
      {
        id: 'ollama-unsupported',
        title: 'Ollama: unsupported server',
        intent: 'attention',
        heading: 'Ollama server not supported',
        message: 'Update Ollama 0.3.2 to 0.6.0 or newer to use local models.',
        actions: [
          { label: 'Detect again' },
          { label: 'Download Ollama', variant: 'primary' },
        ],
      },
      {
        id: 'ollama-install-failed',
        title: 'Ollama: install failed',
        intent: 'destructive',
        heading: 'Install failed',
        message: 'The Ollama install failed.',
        actions: [
          { label: 'Browse…' },
          { label: 'Detect again' },
          { label: 'Install Ollama', variant: 'primary' },
        ],
        actionsPlacement: 'below',
      },
      {
        id: 'mcp-oauth-note',
        title: 'MCP server: OAuth note',
        intent: 'attention',
        heading: 'OAuth covers proxied sessions',
        message: 'The static token is kept only for non-OAuth use.',
        live: false,
      },
      {
        id: 'mcp-delete-cleanup-incomplete',
        title: 'MCP server: deleted, cleanup incomplete',
        note: 'CAN-7362: the server is gone, so nothing offers a retry. Customize shows this above the list once the delete dialog closes.',
        intent: 'attention',
        heading: 'Tracker was deleted from this device.',
        message: 'Cleanup is incomplete.',
        actions: [{ label: 'Open repair', variant: 'primary' }],
        dismissible: true,
      },
      {
        id: 'usage-fetch-error',
        title: 'Usage: fetch failed',
        intent: 'attention',
        heading: 'Usage not loaded',
        message: 'Try again to load Claude usage.',
        note: 'The raw error opens under the message from a secondary action, never a text link.',
        actions: [
          { label: 'Show details' },
          { label: 'Try again', variant: 'primary' },
        ],
      },
      {
        id: 'cloud-account-recovery',
        title: 'Account: saved login unreadable',
        note: 'The reset is destructive, so it stays secondary; the confirmation dialog carries the weight.',
        intent: 'attention',
        heading: "Saved login can't be read",
        message:
          'Another copy of the app may have changed it. Reset it to log in again.',
        actions: [{ label: 'Reset saved login' }],
      },
      {
        id: 'split-preflight-blockers',
        title: 'Split PR: not ready',
        intent: 'destructive',
        heading: 'Not ready to start',
        message: `${SPLIT_PR_BLOCKER_COPY.uncommitted_changes}. ${SPLIT_PR_BLOCKER_COPY.active_chats}.`,
        live: false,
      },
      {
        id: 'import-privacy',
        title: 'Import session: privacy note',
        intent: 'attention',
        heading: 'Exports are not redacted',
        message:
          'They hold the full transcript and uncommitted repository changes, are private to your account, and leave out unpushed commits.',
        live: false,
      },
      {
        id: 'pr-merge-conflict',
        title: 'Pull request: merge conflict',
        intent: 'attention',
        heading: 'Merge conflict',
        message: 'Resolve it on the branch before this pull request can merge.',
      },
      {
        id: 'archived-truncation',
        title: 'Archive: changed-files list truncated',
        intent: 'attention',
        heading: 'List truncated',
        message: 'Showing the first 50,000 of 61,204 changed files.',
        live: false,
      },
      {
        id: 'bg-process-output-unreadable',
        title: 'Background process: output file unreadable',
        note: 'The detail modal fell back to the output captured while the task ran.',
        intent: 'attention',
        heading: 'Showing captured output only',
        message: "The output file couldn't be read.",
      },
      {
        id: 'bg-process-output-truncated',
        title: 'Background process: output truncated',
        note: 'No title: the whole notice is the one thing it has to say.',
        intent: 'attention',
        message: 'Showing the latest output only.',
      },
      {
        id: 'error-banner',
        title: 'ErrorBanner (shared)',
        note: 'The shared destructive notice used by list pages and the web app.',
        intent: 'destructive',
        heading: "Couldn't load skills.",
        message: 'Try again.',
      },
      customizeLoadErrorEntry(
        'customize-shared-workflows-refresh-failed',
        'Customize: shared workflows refresh failed',
        'A refresh of shared workflows failed while the earlier rows stay listed.',
        true,
      ),
      customizeLoadErrorEntry(
        'customize-shared-workflows-load-failed',
        'Customize: shared workflows load failed',
        'The first load of shared workflows failed, so none are listed.',
        false,
      ),
      {
        id: 'automation-installed-off',
        title: 'Workflows: installed from a share link, off',
        note: 'Shown on Workflows → Library after a share-link install. A fresh install is always off.',
        intent: 'positive',
        heading: automationRevealNoticeCopy('installed', {
          kind: 'shown',
          enabled: false,
          runsInLabel: null,
        }).title,
        message: automationRevealNoticeCopy('installed', {
          kind: 'shown',
          enabled: false,
          runsInLabel: null,
        }).message,
        dismissible: true,
      },
      {
        id: 'automation-installed-on',
        title: 'Workflows: installed, turned on since',
        note: 'The message follows the live enabled state.',
        intent: 'positive',
        heading: automationRevealNoticeCopy('installed', {
          kind: 'shown',
          enabled: true,
          runsInLabel: null,
        }).title,
        message: automationRevealNoticeCopy('installed', {
          kind: 'shown',
          enabled: true,
          runsInLabel: null,
        }).message,
        dismissible: true,
      },
      {
        id: 'automation-updated-on',
        title: 'Workflows: updated, still on',
        note: 'A shared update kept the schedule, so the copy stayed on.',
        intent: 'positive',
        heading: automationRevealNoticeCopy('updated', {
          kind: 'shown',
          enabled: true,
          runsInLabel: null,
        }).title,
        message: automationRevealNoticeCopy('updated', {
          kind: 'shown',
          enabled: true,
          runsInLabel: null,
        }).message,
        dismissible: true,
      },
      {
        id: 'automation-updated-off',
        title: 'Workflows: updated, off',
        note: 'A shared update changed the schedule, or the copy was already off.',
        intent: 'positive',
        heading: automationRevealNoticeCopy('updated', {
          kind: 'shown',
          enabled: false,
          runsInLabel: null,
        }).title,
        message: automationRevealNoticeCopy('updated', {
          kind: 'shown',
          enabled: false,
          runsInLabel: null,
        }).message,
        dismissible: true,
      },
      {
        id: 'automation-installed-other-context',
        title: 'Workflows: installed outside the selected context',
        note: 'An organization is selected, so the row stays hidden and the notice names where it runs.',
        intent: 'positive',
        heading: automationRevealNoticeCopy('installed', {
          kind: 'shown',
          enabled: true,
          runsInLabel: automationRunsInMessage('Personal'),
        }).title,
        message: automationRevealNoticeCopy('installed', {
          kind: 'shown',
          enabled: true,
          runsInLabel: automationRunsInMessage('Personal'),
        }).message,
        dismissible: true,
      },
      {
        id: 'automation-installed-unavailable',
        title: 'Workflows: installed, row not found',
        note: 'The install succeeded, but a refresh still did not return the row.',
        intent: 'positive',
        heading: automationRevealNoticeCopy('installed', {
          kind: 'unavailable',
        }).title,
        message: automationRevealNoticeCopy('installed', {
          kind: 'unavailable',
        }).message,
        dismissible: true,
      },
      {
        id: 'share-install-skill',
        title: 'Install review: skill installed',
        note: 'Toast after the install review closes and the skill opens under Installed › Skills (CAN-3710). Plugin, workflow and agent read the same way.',
        intent: 'positive',
        message: installRevealNotice('skill', 'installed'),
      },
      {
        id: 'share-install-pipeline-updated',
        title: 'Install review: workflow updated',
        note: 'An update lands on the same Library row, marked.',
        intent: 'positive',
        message: installRevealNotice('pipeline', 'updated'),
      },
      {
        id: 'share-install-project',
        title: 'Install review: project added',
        note: 'A project template opens the new project.',
        intent: 'positive',
        message: installRevealNotice('workspace', 'installed'),
      },
      {
        id: 'share-install-collection-partial',
        title: 'Install review: collection with unavailable items',
        note: "The install's own status replaces the default, so a partial install is never reported as complete.",
        intent: 'positive',
        message: installRevealNotice(
          'collection',
          'installed',
          'Collection installed with 2 items unavailable.',
        ),
      },
    ],
  },
];
