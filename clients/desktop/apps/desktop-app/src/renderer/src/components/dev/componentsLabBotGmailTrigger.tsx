/**
 * Components lab: the Triggers panel's Gmail tab (CAN-10507) over a made-up
 * poller status. Turn on, the toggle, the filter, Remove, Check again and
 * Connect change only this lab; nothing reads mail or leaves the lab.
 */
import { useMemo, useRef, useState, type JSX } from 'react';
import {
  applyBotTriggerChange,
  EMPTY_BOT_TRIGGER_SETTINGS,
  type BotGmailTriggerShown,
  type BotTriggerSettings,
  type BotTriggersShown,
} from '@canopy/protocol/bots/bot-triggers';
import type {
  GmailTriggerStatus,
  GmailTriggerStatusReply,
} from '@canopy/protocol/bots/gmail-trigger-status';
import {
  BotTriggersPanel,
  useBotGmailStatus,
  type BotGmailStatusHost,
} from '@canopy/ui-app/bots';
import { SpecimenCell } from './componentsLabParts';

const BOT_NAME = 'Inbox helper';
const COOLDOWN_MS = 2 * 60_000;

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

type CheckedStatus = Extract<GmailTriggerStatus, { state: 'checked' }>;

function checked(
  outcome: CheckedStatus['outcome'],
  extra: Partial<
    Pick<
      CheckedStatus,
      'stale' | 'failing' | 'skipped' | 'labelsOverLimit' | 'searchFailed'
    >
  > = {},
  minutes = 5,
): CheckedStatus {
  return {
    state: 'checked',
    outcome,
    checkedAt: minutesAgo(minutes),
    stale: false,
    failing: false,
    skipped: false,
    labelsOverLimit: false,
    searchFailed: false,
    ...extra,
  };
}

const GMAIL_ON: BotTriggerSettings = {
  ...EMPTY_BOT_TRIGGER_SETTINGS,
  gmail: {
    events: { new_mail: true },
    from: ['billing@example.com', '@example.org'],
    subject: ['invoice'],
    label: null,
    since: minutesAgo(60),
  },
};

/**
 * Editable, as on desktop, with a lab poller: check now finds nothing new
 * and takes a moment; within 2 minutes of the last check it answers the
 * same status, as the real cooldown does.
 */
function GmailSample({
  id,
  initial,
  status,
}: {
  readonly id: string;
  readonly initial: BotTriggerSettings;
  readonly status: GmailTriggerStatus;
}): JSX.Element {
  const [triggers, setTriggers] = useState(initial);
  const [connects, setConnects] = useState(0);
  const poller = useRef(status);
  const host = useMemo<BotGmailStatusHost>(
    () => ({
      read: (): Promise<GmailTriggerStatusReply> =>
        Promise.resolve(poller.current),
      check: (): Promise<GmailTriggerStatusReply> =>
        new Promise((resolve) => {
          window.setTimeout(() => {
            const last = poller.current;
            const recent =
              last.state === 'checked' &&
              Date.now() - Date.parse(last.checkedAt) < COOLDOWN_MS;
            if (
              !recent &&
              (last.state === 'checked' || last.state === 'unchecked')
            )
              poller.current = {
                ...(last.state === 'checked'
                  ? last
                  : checked({ kind: 'ok', caughtUp: false })),
                checkedAt: new Date().toISOString(),
                stale: false,
              };
            resolve(poller.current);
          }, 800);
        }),
    }),
    [],
  );
  const gmailSettings = triggers.gmail;
  const { status: shown, check } = useBotGmailStatus(
    host,
    gmailSettings === null ? 'none' : String(gmailSettings.events.new_mail),
  );
  return (
    <div className="w-full max-w-xl">
      {connects === 0 ? null : (
        <p
          className="pb-2 text-xs fg-tertiary"
          data-testid={`lab-gmail-${id}-connects`}
        >
          Opened Claude’s connectors: {connects}
        </p>
      )}
      {gmailSettings === null ? null : (
        <p
          className="pb-2 text-xs fg-tertiary"
          data-testid={`lab-gmail-${id}-saved`}
        >
          Saved filter: from [{gmailSettings.from.join(', ')}], subject [
          {gmailSettings.subject.join(' ')}], label [{gmailSettings.label ?? ''}
          ]
        </p>
      )}
      <BotTriggersPanel
        botId={`lab-gmail-${id}`}
        botName={BOT_NAME}
        triggers={triggers}
        loadFailed={false}
        failure={null}
        onRetry={(): void => undefined}
        onChange={(change): void =>
          setTriggers((current) =>
            applyBotTriggerChange(current, change, new Date().toISOString()),
          )
        }
        hasPinnedProjects
        repositories={['canopy']}
        gmail={{
          status: shown,
          check,
          onConnect: (): void => setConnects((count) => count + 1),
        }}
        testIdPrefix={`lab-gmail-${id}`}
      />
    </div>
  );
}

/** Read only, as web Remote Control shows it. */
function ReadOnlyGmailSample({
  id,
  triggers,
  status,
}: {
  readonly id: string;
  readonly triggers: BotTriggersShown;
  readonly status: GmailTriggerStatus | undefined;
}): JSX.Element {
  return (
    <div className="w-full max-w-xl">
      <BotTriggersPanel
        botId={`lab-gmail-${id}`}
        botName={BOT_NAME}
        triggers={triggers}
        loadFailed={false}
        failure={null}
        onRetry={(): void => undefined}
        onChange={(): void => undefined}
        hasPinnedProjects
        repositories={['canopy']}
        readOnly={{ webhookUrlSet: false }}
        gmail={{ status }}
        testIdPrefix={`lab-gmail-${id}`}
      />
    </div>
  );
}

const EDITABLE: readonly {
  readonly id: string;
  readonly label: string;
  readonly initial: BotTriggerSettings;
  readonly status: GmailTriggerStatus;
}[] = [
  {
    id: 'not-set-up',
    label: 'not set up, then Turn on',
    initial: EMPTY_BOT_TRIGGER_SETTINGS,
    status: { state: 'unchecked' },
  },
  {
    id: 'ok',
    label: 'checked, with mail caught up, skipped and over the label cap',
    initial: GMAIL_ON,
    status: checked(
      { kind: 'ok', caughtUp: true },
      { skipped: true, labelsOverLimit: true },
    ),
  },
  {
    id: 'not-linked',
    label: 'Gmail not connected in Claude',
    initial: GMAIL_ON,
    status: checked({ kind: 'not_connected', reason: 'gmail_not_linked' }),
  },
  {
    id: 'no-tool',
    label: 'connected, search not offered',
    initial: GMAIL_ON,
    status: checked({ kind: 'no_gmail_tool' }),
  },
  {
    id: 'own-sign-in',
    label: 'not the person’s own Claude login',
    initial: GMAIL_ON,
    status: checked({ kind: 'not_connected', reason: 'own_sign_in' }),
  },
  {
    id: 'api-key',
    label: 'an API key is set',
    initial: GMAIL_ON,
    status: checked({ kind: 'not_connected', reason: 'api_key' }),
  },
  {
    id: 'failing',
    label: 'failing and stale',
    initial: GMAIL_ON,
    status: checked(
      { kind: 'error', reason: 'failed' },
      { failing: true, stale: true, searchFailed: true },
      70,
    ),
  },
  {
    id: 'model-blocked',
    label: 'model not allowed',
    initial: GMAIL_ON,
    status: checked({ kind: 'error', reason: 'model_blocked' }),
  },
  {
    id: 'bot-modes',
    label: 'needs Bot modes',
    initial: GMAIL_ON,
    status: { state: 'needs_bot_modes' },
  },
  {
    id: 'usage',
    label: 'usage limit',
    initial: GMAIL_ON,
    status: { state: 'usage_limit' },
  },
];

/** Gmail as the computer sends it to the web: no `since`. */
const GMAIL_SHOWN: BotGmailTriggerShown = {
  events: { new_mail: true },
  from: ['billing@example.com', '@example.org'],
  subject: ['invoice'],
  label: 'Receipts',
};

export function GmailTriggerSpecimenCells(): JSX.Element {
  return (
    <>
      {EDITABLE.map(({ id, label, initial, status }) => (
        <SpecimenCell key={id} label={`Gmail: ${label}`}>
          <GmailSample id={id} initial={initial} status={status} />
        </SpecimenCell>
      ))}
      <SpecimenCell label="Gmail: web Remote Control, read only">
        <ReadOnlyGmailSample
          id="web"
          triggers={{ ...EMPTY_BOT_TRIGGER_SETTINGS, gmail: GMAIL_SHOWN }}
          status={checked({ kind: 'ok', caughtUp: false })}
        />
      </SpecimenCell>
      <SpecimenCell label="Gmail: web, not set up">
        <ReadOnlyGmailSample
          id="web-not-set-up"
          triggers={EMPTY_BOT_TRIGGER_SETTINGS}
          status={undefined}
        />
      </SpecimenCell>
      <SpecimenCell label="Gmail: web, computer doesn’t say">
        <ReadOnlyGmailSample
          id="web-unknown"
          triggers={{ ...EMPTY_BOT_TRIGGER_SETTINGS, gmail: undefined }}
          status={undefined}
        />
      </SpecimenCell>
    </>
  );
}
