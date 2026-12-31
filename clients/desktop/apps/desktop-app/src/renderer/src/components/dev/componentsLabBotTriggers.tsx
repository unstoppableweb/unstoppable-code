import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { SlackInterestListedTerm } from '@canopy/protocol/remote-control/slack-interest-terms';
import { SlackInterestTermsPanel } from '@canopy/ui-app/orchestrator/SlackInterestTermsPanel';
import type {
  AccountLinearLabels,
  AccountLinearLinks,
  AccountLinearLinkStartResult,
} from '@canopy/protocol/settings/account-linear-link';
import { Button } from '@canopy/ui-shared/components';
import type { BotsWriteFailureReason } from '@canopy/app-core';
import {
  applyBotTriggerChange,
  defaultBotTriggerLabel,
  EMPTY_BOT_TRIGGER_SETTINGS,
  type BotTriggerChange,
  type BotTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';
import {
  botTemplateProvenance,
  isBotTriggerChangeSuggested,
  type BotTemplateProvenance,
} from '@canopy/protocol/bots/bot-templates';
import type { AccountTelegramLinks } from '@canopy/protocol/settings/account-telegram-link';
import {
  botTelegramLinkState,
  BotTriggersPanel,
  useBotTelegramTrigger,
  useLinearTriggerConnection,
  type BotTelegramLinkRead,
  type BotTelegramTrigger,
  type BotThisComputerSetupHost,
  type BotWebhookHost,
  type LinearConnectionPort,
  type LinearConnectionState,
  type LinearConnectRefusal,
  type LinearTriggerConnection,
} from '@canopy/ui-app/bots';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';
import { GmailTriggerSpecimenCells } from './componentsLabBotGmailTrigger';

const BOT_NAME = 'Design Review';

const ALL_SET_UP: BotTriggerSettings = {
  linear: {
    events: { assigned: true, mentioned: false, labelled: true },
    label: defaultBotTriggerLabel(BOT_NAME),
  },
  github: {
    events: { ci_failed: false, pr_merged: false, review_requested: false },
  },
  webhook: { events: { call: true }, webhookId: null },
  gmail: null,
};

const LINEAR_SET_UP: BotTriggerSettings = {
  ...EMPTY_BOT_TRIGGER_SETTINGS,
  linear: {
    events: { assigned: true, mentioned: true, labelled: true },
    label: null,
  },
};

/** Every Linear connection state the Triggers tab draws (CAN-10221). */
const LINEAR_STATES: readonly {
  readonly id: string;
  readonly label: string;
  readonly state: LinearConnectionState;
  readonly refusal?: LinearConnectRefusal;
  readonly setUp: boolean;
}[] = [
  {
    id: 'signed-out',
    label: 'signed out',
    state: { kind: 'signed_out' },
    setUp: false,
  },
  {
    id: 'loading',
    label: 'checking',
    state: { kind: 'loading' },
    setUp: false,
  },
  {
    id: 'load-failed',
    label: 'couldn’t check',
    state: { kind: 'load_failed' },
    setUp: false,
  },
  {
    id: 'unavailable',
    label: 'not available',
    state: { kind: 'unavailable' },
    setUp: false,
  },
  {
    id: 'not-paired',
    label: 'computer not paired',
    state: { kind: 'not_paired' },
    setUp: false,
  },
  {
    id: 'not-connected',
    label: 'not connected',
    state: { kind: 'not_connected' },
    setUp: false,
  },
  {
    id: 'refused',
    label: 'connect refused',
    state: { kind: 'not_connected' },
    refusal: 'too_many_attempts',
    setUp: false,
  },
  {
    id: 'connecting',
    label: 'finishing in the browser',
    state: { kind: 'connecting' },
    setUp: false,
  },
  {
    id: 'not-finished',
    label: 'didn’t finish in the browser',
    state: { kind: 'not_connected' },
    refusal: 'not_finished',
    setUp: false,
  },
  {
    id: 'set-up-disconnect-failed',
    label: 'set up, disconnect failed',
    state: { kind: 'ready', workspaceName: 'Acme', linkId: 'lab-link' },
    refusal: 'disconnect_failed',
    setUp: true,
  },
  {
    id: 'elsewhere',
    label: 'on another computer',
    state: { kind: 'elsewhere', computerName: 'Studio Mac' },
    setUp: false,
  },
  {
    id: 'needs-attention',
    label: 'needs attention',
    state: { kind: 'needs_attention' },
    setUp: false,
  },
  {
    id: 'ask-admin',
    label: 'no app in the workspace',
    state: { kind: 'ask_admin', workspaceName: 'Acme' },
    setUp: false,
  },
  {
    id: 'ready',
    label: 'ready',
    state: { kind: 'ready', workspaceName: 'Acme', linkId: 'lab-link' },
    setUp: false,
  },
  {
    id: 'set-up-not-connected',
    label: 'set up, not connected',
    state: { kind: 'not_connected' },
    setUp: true,
  },
  {
    id: 'set-up-ready',
    label: 'set up and ready',
    state: { kind: 'ready', workspaceName: 'Acme', linkId: 'lab-link' },
    setUp: true,
  },
];

/**
 * One panel over local state; changes apply through the same
 * `applyBotTriggerChange` the settings writer uses.
 */
/**
 * A Linear connection in one state, over local state: Install Linear app
 * opens nothing and goes to "connecting"; Try again and the move confirm
 * behave as on a real tab. The silent label shows as a status line.
 */
function useLabLinearConnection(
  initial: LinearConnectionState | undefined,
  refusal: LinearConnectRefusal | null,
): { linear: LinearTriggerConnection | undefined; ensured: readonly string[] } {
  const [state, setState] = useState(initial);
  const [ensured, setEnsured] = useState<readonly string[]>([]);
  if (state === undefined) return { linear: undefined, ensured };
  return {
    ensured,
    linear: {
      state,
      starting: false,
      refusal,
      connect: (): void => setState({ kind: 'connecting' }),
      cancel: (): void => setState({ kind: 'not_connected' }),
      retry: (): void => setState({ kind: 'not_connected' }),
      disconnect: (): void => setState({ kind: 'not_connected' }),
      disconnecting: false,
      labels: state.kind === 'ready' ? ['design', 'needs-design-review'] : [],
      ensureLabel: (label): void =>
        setEnsured((current) =>
          current.includes(label) ? current : [...current, label],
        ),
    },
  };
}

/** A Bot's Slack terms, every origin, enough to wrap (CAN-10305). */
const LAB_SLACK_TERMS: readonly SlackInterestListedTerm[] = [
  { text: 'Design Review', kind: 'name', origin: 'botName' },
  {
    text: 'Mockups and visual design reviews.',
    kind: 'phrase',
    origin: 'botDescription',
  },
  { text: 'canopy', kind: 'name', origin: 'project' },
  { text: 'canopy-docs', kind: 'name', origin: 'repo' },
  { text: '#14112', kind: 'id', origin: 'pullRequest' },
  { text: 'CAN-10305', kind: 'id', origin: 'issue' },
  { text: 'Polish the settings dialog', kind: 'phrase', origin: 'pullRequest' },
  { text: 'Slack as the first Triggers tab', kind: 'phrase', origin: 'issue' },
  { text: 'design-system', kind: 'name', origin: 'repo' },
];

/** The Bot's Slack settings over in-memory terms; Remove takes a moment. */
function LabSlackTerms({
  id,
  initial,
}: {
  readonly id: string;
  readonly initial: readonly SlackInterestListedTerm[];
}): JSX.Element {
  const [terms, setTerms] = useState(initial);
  const [removing, setRemoving] = useState<string | null>(null);
  return (
    <SlackInterestTermsPanel
      agent={{ kind: 'bot', botId: 'bot_01jabcdefghjkmnpqrstvwxyz9' }}
      controls={{
        view: { status: 'terms', terms },
        loading: false,
        removing,
        removeFailure: null,
        remove: (text): void => {
          setRemoving(text);
          window.setTimeout(() => {
            setTerms((current) => current.filter((t) => t.text !== text));
            setRemoving(null);
          }, 400);
        },
        retry: (): void => setTerms(initial),
      }}
      testIdPrefix={`lab-${id}`}
    />
  );
}

function TriggersSample({
  botId,
  initial,
  failure = null,
  loadFailed = false,
  webhookFailure = null,
  linearState,
  refusal = null,
  botName = BOT_NAME,
  slack = null,
  computerSetup,
  createdFromTemplate = null,
  pinnable = false,
}: {
  readonly botId: string;
  readonly initial: BotTriggerSettings | null;
  readonly failure?: BotsWriteFailureReason | null;
  readonly loadFailed?: boolean;
  readonly webhookFailure?: string | null;
  readonly linearState?: LinearConnectionState;
  readonly refusal?: LinearConnectRefusal | null;
  readonly botName?: string;
  readonly slack?: ReactNode;
  /** This computer isn't set up yet, and setting it up succeeds or fails. */
  readonly computerSetup?: 'succeeds' | 'fails';
  /** The template the Bot was made from (CAN-10493). */
  readonly createdFromTemplate?: BotTemplateProvenance | null;
  /** Starts with no pinned project and a lab switch that pins one. */
  readonly pinnable?: boolean;
}): JSX.Element {
  const [triggers, setTriggers] = useState(initial);
  const [pinned, setPinned] = useState(!pinnable);
  const [paired, setPaired] = useState(computerSetup === undefined);
  // Lab only: a made-up setup that takes a moment; nothing leaves the lab.
  const thisComputer = useMemo((): BotThisComputerSetupHost | undefined => {
    if (computerSetup === undefined) return undefined;
    return {
      appName: 'Unstoppable Code',
      allowsUpdates: true,
      run: () =>
        new Promise((resolve) => {
          window.setTimeout(() => {
            if (computerSetup === 'fails') {
              resolve({ ok: false, reason: 'hosted_pairing_busy' });
              return;
            }
            setPaired(true);
            resolve({ ok: true });
          }, 800);
        }),
    };
  }, [computerSetup]);
  const { linear, ensured } = useLabLinearConnection(linearState, refusal);
  const [urls, setUrls] = useState(0);
  // As the settings writer: a template's setup applies only while the Bot
  // records that suggestion.
  const change = (next: BotTriggerChange): void =>
    setTriggers((current) =>
      current === null ||
      !isBotTriggerChangeSuggested(createdFromTemplate, next)
        ? current
        : applyBotTriggerChange(current, next, new Date().toISOString()),
    );
  // A made-up URL per Create or Regenerate; nothing leaves the lab.
  const webhookId = triggers?.webhook?.webhookId ?? null;
  const webhook: BotWebhookHost = {
    url:
      webhookId === null
        ? null
        : `https://canopy.example/api/v1/webhook/bots/cwh_lab_${webhookId}`,
    failure: webhookFailure,
    rotate: (): void => {
      setUrls(urls + 1);
      change({ op: 'setWebhookId', webhookId: `lab-${urls + 1}` });
    },
    remove: (): void => change({ op: 'remove', source: 'webhook' }),
    needsComputerSetup: !paired,
  };
  return (
    <div className="w-full max-w-xl">
      {ensured.length === 0 ? null : (
        <p
          className="pb-2 text-xs fg-tertiary"
          data-testid={`lab-${botId}-ensured`}
        >
          Label ensured: {ensured.join(', ')}
        </p>
      )}
      {pinnable ? (
        <div className="pb-2">
          <Button
            variant="secondary"
            size="compact"
            onClick={(): void => setPinned(!pinned)}
            data-testid={`lab-${botId}-pin`}
          >
            {pinned ? 'Lab: unpin the project' : 'Lab: pin a project'}
          </Button>
        </div>
      ) : null}
      <BotTriggersPanel
        botId={botId}
        botName={botName}
        triggers={triggers}
        loadFailed={loadFailed}
        failure={failure}
        onRetry={(): void => undefined}
        onChange={change}
        hasPinnedProjects={pinned}
        repositories={pinned ? ['canopy'] : []}
        createdFromTemplate={createdFromTemplate}
        {...(linear === undefined
          ? { linearLabels: ['design', 'needs-design-review'] }
          : { linear })}
        webhook={webhook}
        {...(thisComputer === undefined ? {} : { thisComputer })}
        slack={slack}
        testIdPrefix={`lab-${botId}`}
      />
    </div>
  );
}

/** What a Bot made from this template records (CAN-10493). */
function labTemplate(id: string): BotTemplateProvenance | null {
  return botTemplateProvenance({ id, version: 1 }) ?? null;
}

/** This lab computer's made-up relay device, for the Telegram tab. */
const LAB_DEVICE = 'lab-device-here';

const LAB_TELEGRAM_COMPUTERS: AccountTelegramLinks['computers'] = [
  {
    remoteId: 'lab-here',
    name: 'Studio Mac',
    online: true,
    deviceId: LAB_DEVICE,
  },
  {
    remoteId: 'lab-other',
    name: 'Work laptop',
    online: true,
    deviceId: 'lab-device-other',
  },
];

function labTelegramRead(
  link: Partial<AccountTelegramLinks['links'][number]> | null,
  available = true,
  computers: AccountTelegramLinks['computers'] = LAB_TELEGRAM_COMPUTERS,
): BotTelegramLinkRead {
  return {
    kind: 'read',
    links: {
      available,
      unavailableReason: available ? null : 'client_disabled',
      botUsername: 'UnstoppableCodeBot',
      links:
        link === null
          ? []
          : [
              {
                linkId: 'lab-telegram-link',
                accountName: '@lab_person',
                computer: LAB_TELEGRAM_COMPUTERS[0],
                status: 'active',
                attentionReason: null,
                linkedAt: '2026-12-18T00:00:00.000Z',
                ...link,
              },
            ],
      computers,
    },
  };
}

/** Every Telegram link state the Triggers tab draws (CAN-10499). */
const TELEGRAM_STATES: readonly {
  readonly id: string;
  readonly label: string;
  readonly read: BotTelegramLinkRead;
  readonly listening?: boolean;
  readonly readOnly?: boolean;
  readonly answers?: BotTelegramTrigger['answers'];
  readonly loadFailed?: boolean;
  /** How Connect Telegram shows; no Connect when absent. */
  readonly connect?: 'idle' | 'waiting' | 'failed';
  /** Send Telegram here failed last time. */
  readonly moveFailed?: boolean;
}[] = [
  {
    id: 'not-set-up',
    label: 'this computer not set up',
    read: labTelegramRead(null, true, [LAB_TELEGRAM_COMPUTERS[1]]),
  },
  {
    id: 'not-connected',
    label: 'not connected',
    read: labTelegramRead(null),
    connect: 'idle',
  },
  {
    id: 'connect-waiting',
    label: 'waiting for Start in Telegram',
    read: labTelegramRead(null),
    connect: 'waiting',
  },
  {
    id: 'connect-failed',
    label: 'Connect didn’t finish',
    read: labTelegramRead(null),
    connect: 'failed',
  },
  {
    id: 'not-connected-no-connect',
    label: 'not connected, Connect can’t run here',
    read: labTelegramRead(null),
  },
  {
    id: 'elsewhere',
    label: 'linked to another computer',
    read: labTelegramRead({ computer: LAB_TELEGRAM_COMPUTERS[1] }),
  },
  {
    id: 'elsewhere-shared',
    label: 'linked to another computer with the same name',
    read: labTelegramRead(
      {
        computer: { ...LAB_TELEGRAM_COMPUTERS[1], name: 'Studio Mac' },
      },
      true,
      [
        LAB_TELEGRAM_COMPUTERS[0],
        { ...LAB_TELEGRAM_COMPUTERS[1], name: 'Studio Mac' },
      ],
    ),
  },
  {
    id: 'move-failed',
    label: 'Send Telegram here failed',
    read: labTelegramRead({ computer: LAB_TELEGRAM_COMPUTERS[1] }),
    moveFailed: true,
  },
  {
    id: 'offline',
    label: 'linked to another computer, offline',
    read: labTelegramRead({
      computer: { ...LAB_TELEGRAM_COMPUTERS[1], online: false },
    }),
  },
  {
    id: 'unknown',
    label: 'computer unknown',
    read: labTelegramRead({
      computer: { ...LAB_TELEGRAM_COMPUTERS[0], deviceId: null },
    }),
  },
  {
    id: 'paused',
    label: 'paused',
    read: labTelegramRead({ status: 'paused' }),
  },
  {
    id: 'attention',
    label: 'needs attention',
    read: labTelegramRead({
      status: 'needs_attention',
      attentionReason: 'connection_invalid',
    }),
  },
  {
    id: 'channel-off',
    label: 'Telegram unavailable, still linked',
    read: labTelegramRead({}, false),
  },
  {
    id: 'not-listening',
    label: 'this computer not listening',
    read: labTelegramRead({}),
    listening: false,
  },
  { id: 'ready', label: 'ready', read: labTelegramRead({}) },
  { id: 'load-failed', label: 'couldn’t check', read: { kind: 'failed' } },
  {
    id: 'loading',
    label: 'still checking (shown only when it was the tab left open)',
    read: { kind: 'loading' },
  },
  {
    id: 'settings-failed',
    label: 'the Bot’s settings couldn’t be read',
    read: labTelegramRead({}),
    answers: null,
    loadFailed: true,
  },
  {
    id: 'unavailable',
    label: 'not offered (no Telegram tab)',
    read: { kind: 'unavailable' },
  },
  {
    id: 'read-only',
    label: 'web Remote Control, read only',
    read: labTelegramRead({}),
    readOnly: true,
    answers: true,
  },
  {
    id: 'read-only-elsewhere',
    label: 'web Remote Control, linked to another computer',
    read: labTelegramRead({ computer: LAB_TELEGRAM_COMPUTERS[1] }),
    readOnly: true,
    answers: true,
  },
  {
    id: 'read-only-older',
    label: 'web Remote Control, older computer',
    read: labTelegramRead({}),
    readOnly: true,
    answers: 'unknown',
  },
];

/**
 * The Telegram tab over a made-up link read, through the real status rules;
 * the switch, Turn on and Open Connections change only this lab.
 */
function TelegramTriggersSample({
  id,
  read,
  listening: initialListening = true,
  readOnly = false,
  answers: initialAnswers = false,
  loadFailed = false,
  connect,
  moveFailed = false,
}: {
  readonly id: string;
  readonly read: BotTelegramLinkRead;
  readonly listening?: boolean;
  readonly readOnly?: boolean;
  readonly answers?: BotTelegramTrigger['answers'];
  readonly loadFailed?: boolean;
  readonly connect?: 'idle' | 'waiting' | 'failed';
  readonly moveFailed?: boolean;
}): JSX.Element {
  const [answers, setAnswers] = useState(initialAnswers);
  const [listening, setListening] = useState(initialListening);
  const [turningOn, setTurningOn] = useState(false);
  const [opened, setOpened] = useState(0);
  const telegram: BotTelegramTrigger = {
    link: botTelegramLinkState({
      read,
      deviceId: LAB_DEVICE,
      here: readOnly ? 'controlled' : 'this_computer',
      listening: readOnly ? null : listening,
    }),
    botUsername: read.kind === 'read' ? read.links.botUsername : '',
    answers,
    onRetry: (): void => undefined,
    watchSetUp: (): void => undefined,
    onOpenConnections: (): void => setOpened((count) => count + 1),
    ...(readOnly
      ? {}
      : {
          onAnswersChange: setAnswers,
          sendHere: {
            run: (): void => setOpened((count) => count + 1),
            busy: false,
            failed: moveFailed,
          },
          ...(connect === undefined
            ? {}
            : {
                connect: {
                  run: (): void => setOpened((count) => count + 1),
                  busy: false,
                  waiting: connect === 'waiting',
                  failed: connect === 'failed',
                  cancel: (): void => undefined,
                },
              }),
          turnOn: {
            run: (): void => {
              setTurningOn(true);
              window.setTimeout(() => {
                setListening(true);
                setTurningOn(false);
              }, 800);
            },
            busy: turningOn,
            failed: false,
          },
        }),
  };
  return (
    <div className="w-full max-w-xl">
      {opened === 0 ? null : (
        <p
          className="pb-2 text-xs fg-tertiary"
          data-testid={`lab-${id}-opened`}
        >
          Lab buttons pressed: {opened}
        </p>
      )}
      <BotTriggersPanel
        botId={`lab-telegram-${id}`}
        botName={BOT_NAME}
        triggers={loadFailed ? null : ALL_SET_UP}
        loadFailed={loadFailed}
        failure={null}
        onRetry={(): void => undefined}
        onChange={(): void => undefined}
        hasPinnedProjects
        repositories={['canopy']}
        telegram={telegram}
        {...(readOnly ? { readOnly: { webhookUrlSet: false } } : {})}
        testIdPrefix={`lab-telegram-${id}`}
      />
    </div>
  );
}

/**
 * The Telegram tab through the real hook over an in-memory cloud: Set up
 * this computer, Connect Telegram (Start lands three seconds after the deep
 * link "opens"), Send Telegram here and Turn on each flip the tab by itself
 * (CAN-10612, T6/T7). Nothing leaves the lab.
 */
function LiveTelegramSample({
  start,
}: {
  readonly start: 'not_set_up' | 'elsewhere';
}): JSX.Element {
  const cloud = useRef<{
    paired: boolean;
    linkedTo: 'here' | 'other' | null;
  }>({
    paired: start !== 'not_set_up',
    linkedTo: start === 'elsewhere' ? 'other' : null,
  });
  const [paired, setPaired] = useState(cloud.current.paired);
  const [listening, setListeningHere] = useState(start !== 'elsewhere');
  const [answers, setAnswers] = useState(false);
  const [opened, setOpened] = useState(0);
  const timers = useRef<number[]>([]);
  useEffect(
    () => (): void => {
      for (const timer of timers.current) window.clearTimeout(timer);
    },
    [],
  );
  const later = (run: () => void, ms: number): void => {
    timers.current.push(window.setTimeout(run, ms));
  };
  const readLinks = (): Promise<AccountTelegramLinks> => {
    const { paired: here, linkedTo } = cloud.current;
    const computers = here
      ? LAB_TELEGRAM_COMPUTERS
      : [LAB_TELEGRAM_COMPUTERS[1]];
    const read = labTelegramRead(
      linkedTo === null
        ? null
        : {
            computer:
              linkedTo === 'here'
                ? LAB_TELEGRAM_COMPUTERS[0]
                : LAB_TELEGRAM_COMPUTERS[1],
          },
      true,
      computers,
    );
    return read.kind === 'read'
      ? Promise.resolve(read.links)
      : Promise.reject(new Error('lab'));
  };
  const thisComputer = useMemo(
    (): BotThisComputerSetupHost => ({
      appName: 'Unstoppable Code',
      allowsUpdates: true,
      run: () =>
        new Promise((resolve) => {
          later(() => {
            cloud.current.paired = true;
            setPaired(true);
            resolve({ ok: true });
          }, 800);
        }),
    }),
    [],
  );
  const telegram = useBotTelegramTrigger({
    readLinks,
    deviceId: paired ? LAB_DEVICE : null,
    here: 'this_computer',
    listening,
    answers,
    onAnswersChange: setAnswers,
    onOpenConnections: (): void => setOpened((count) => count + 1),
    setListening: (on: boolean): Promise<void> =>
      new Promise((resolve) => {
        later(() => {
          setListeningHere(on);
          resolve();
        }, 600);
      }),
    startLink: () => {
      later(() => {
        cloud.current.linkedTo = 'here';
      }, 3_000);
      return Promise.resolve({
        ok: true,
        url: 'https://t.me/UnstoppableCodeBot?start=lab',
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
    },
    moveLink: () =>
      new Promise((resolve) => {
        later(() => {
          cloud.current.linkedTo = 'here';
          resolve({ ok: true });
        }, 600);
      }),
    openUrl: (): void => setOpened((count) => count + 1),
  });
  return (
    <div className="w-full max-w-xl">
      {opened === 0 ? null : (
        <p className="pb-2 text-xs fg-tertiary">Lab links opened: {opened}</p>
      )}
      <BotTriggersPanel
        botId={`lab-telegram-live-${start}`}
        botName={BOT_NAME}
        triggers={ALL_SET_UP}
        loadFailed={false}
        failure={null}
        onRetry={(): void => undefined}
        onChange={(): void => undefined}
        hasPinnedProjects
        repositories={['canopy']}
        telegram={telegram}
        thisComputer={thisComputer}
        testIdPrefix={`lab-telegram-live-${start}`}
      />
    </div>
  );
}

const LAB_COMPUTERS: NonNullable<AccountLinearLinks['computers']> = [
  {
    remoteId: 'lab-r-here',
    name: 'This Mac',
    online: true,
    deviceId: 'lab-dev-here',
  },
  {
    remoteId: 'lab-r-other',
    name: 'Studio Mac',
    online: true,
    deviceId: 'lab-dev-other',
  },
];

function labLink(
  linkId: string,
  remoteId: string,
  name: string,
): AccountLinearLinks['links'][number] {
  return {
    linkId,
    workspaceName: 'Acme',
    computer: { remoteId, name },
    status: 'active',
    attentionReason: null,
    linkedAt: new Date(0).toISOString(),
  };
}

/**
 * The real Linear connection hook over an in-memory cloud: Install Linear
 * app starts a (pretend) Linear connection, and the buttons change what the cloud
 * answers next, read again as a window focus does.
 */
function LiveLinearSample(): JSX.Element {
  const cloud = useRef<AccountLinearLinks>({
    available: true,
    unavailableReason: null,
    links: [],
    computers: LAB_COMPUTERS,
    connectPending: false,
  });
  // A cloud slower than the tab's 3-second poll, as staging was (CAN-10457).
  const [slow, setSlow] = useState(false);
  const slowRef = useRef(slow);
  useEffect(() => {
    slowRef.current = slow;
  }, [slow]);
  const port = useMemo<LinearConnectionPort>(
    () => ({
      readLinks: (): Promise<AccountLinearLinks> => {
        // The answer is what the cloud held when the read was sent.
        const answer = cloud.current;
        return new Promise((resolve) =>
          window.setTimeout(() => resolve(answer), slowRef.current ? 5000 : 0),
        );
      },
      startLink: (): Promise<AccountLinearLinkStartResult> => {
        cloud.current = { ...cloud.current, connectPending: true };
        return Promise.resolve({
          ok: true,
          authorizeUrl: 'https://linear.app/oauth/authorize',
        });
      },
      removeLink: (linkId: string): Promise<unknown> => {
        cloud.current = {
          ...cloud.current,
          links: cloud.current.links.filter((link) => link.linkId !== linkId),
        };
        return Promise.resolve({ ok: true });
      },
      readLabels: (): Promise<AccountLinearLabels> =>
        Promise.resolve({ labels: ['design'] }),
      ensureLabel: (): Promise<unknown> => Promise.resolve({ ok: true }),
    }),
    [],
  );
  const linear = useLinearTriggerConnection({
    client: port,
    thisDeviceId: 'lab-dev-here',
    openExternal: (): void => undefined,
  });
  const [triggers, setTriggers] = useState<BotTriggerSettings | null>(
    EMPTY_BOT_TRIGGER_SETTINGS,
  );
  // Each answer ends the browser step, as the callback does; the tab
  // finds it by its own reads (no focus event), as after a real approval.
  const answer = (links: AccountLinearLinks['links']): void => {
    cloud.current = { ...cloud.current, links, connectPending: false };
  };
  return (
    <div className="w-full max-w-xl">
      <div className="flex flex-wrap gap-2 pb-3">
        <Button
          size="compact"
          variant="ghost"
          onClick={(): void =>
            answer([labLink('lab-l1', 'lab-r-here', 'This Mac')])
          }
          data-testid="lab-linear-live-lands-here"
        >
          Linear connects here
        </Button>
        <Button
          size="compact"
          variant="ghost"
          onClick={(): void =>
            answer([labLink('lab-l2', 'lab-r-other', 'Studio Mac')])
          }
          data-testid="lab-linear-live-moved"
        >
          Connected from Studio Mac
        </Button>
        <Button
          size="compact"
          variant="ghost"
          onClick={(): void => answer([])}
          data-testid="lab-linear-live-cancelled"
        >
          Cancelled in the browser
        </Button>
        <Button
          size="compact"
          variant="ghost"
          onClick={(): void => setSlow((now) => !now)}
          data-testid="lab-linear-live-slow"
        >
          {slow ? 'Fast cloud' : 'Slow cloud (5 s reads)'}
        </Button>
      </div>
      <BotTriggersPanel
        botId="lab-linear-live"
        botName={BOT_NAME}
        triggers={triggers}
        loadFailed={false}
        failure={null}
        onRetry={(): void => undefined}
        onChange={(change): void =>
          setTriggers((current) =>
            current === null
              ? current
              : applyBotTriggerChange(
                  current,
                  change,
                  new Date().toISOString(),
                ),
          )
        }
        hasPinnedProjects
        repositories={['canopy']}
        linear={linear}
        testIdPrefix="lab-lab-linear-live"
      />
    </div>
  );
}

export function BotTriggersSpecimen(): JSX.Element {
  return (
    <SpecimenPanel>
      <SpecimenCell label="Nothing set up">
        <TriggersSample
          botId="lab-triggers-empty"
          initial={EMPTY_BOT_TRIGGER_SETTINGS}
        />
      </SpecimenCell>
      <SpecimenCell label="Every source set up">
        <TriggersSample botId="lab-triggers-all" initial={ALL_SET_UP} />
      </SpecimenCell>
      <SpecimenCell label="Slack first, then every source">
        <TriggersSample
          botId="lab-triggers-slack"
          initial={ALL_SET_UP}
          slack={<LabSlackTerms id="slack-first" initial={LAB_SLACK_TERMS} />}
        />
      </SpecimenCell>
      <SpecimenCell label="Slack alone (release flag off)">
        <div className="w-full max-w-xl">
          <LabSlackTerms id="slack-alone" initial={LAB_SLACK_TERMS} />
        </div>
      </SpecimenCell>
      <SpecimenCell label="Slack: no terms">
        <div className="w-full max-w-xl">
          <LabSlackTerms id="slack-empty" initial={[]} />
        </div>
      </SpecimenCell>
      <SpecimenCell label="A save failed">
        <TriggersSample
          botId="lab-triggers-failed"
          initial={ALL_SET_UP}
          failure="settings_unreadable"
        />
      </SpecimenCell>
      <SpecimenCell label="Creating the URL failed">
        <TriggersSample
          botId="lab-triggers-webhook-failed"
          initial={EMPTY_BOT_TRIGGER_SETTINGS}
          webhookFailure="Couldn’t create the URL. Try again."
        />
      </SpecimenCell>
      <SpecimenCell label="Loading">
        <TriggersSample botId="lab-triggers-loading" initial={null} />
      </SpecimenCell>
      <SpecimenCell label="Couldn’t load">
        <TriggersSample
          botId="lab-triggers-load-failed"
          initial={null}
          loadFailed
        />
      </SpecimenCell>
      {LINEAR_STATES.map(({ id, label, state, refusal, setUp }) => (
        <SpecimenCell key={id} label={`Linear: ${label}`}>
          <TriggersSample
            botId={`lab-linear-${id}`}
            initial={setUp ? LINEAR_SET_UP : EMPTY_BOT_TRIGGER_SETTINGS}
            linearState={state}
            refusal={refusal ?? null}
          />
        </SpecimenCell>
      ))}
      <SpecimenCell label="This computer not set up: setup succeeds (CAN-10271)">
        <TriggersSample
          botId="lab-computer-setup-ok"
          initial={EMPTY_BOT_TRIGGER_SETTINGS}
          linearState={{ kind: 'not_paired' }}
          computerSetup="succeeds"
        />
      </SpecimenCell>
      <SpecimenCell label="This computer not set up: setup fails">
        <TriggersSample
          botId="lab-computer-setup-fails"
          initial={EMPTY_BOT_TRIGGER_SETTINGS}
          linearState={{ kind: 'not_paired' }}
          computerSetup="fails"
        />
      </SpecimenCell>
      <SpecimenCell label="Linear set up, this computer not set up">
        <TriggersSample
          botId="lab-computer-setup-linear-on"
          initial={LINEAR_SET_UP}
          linearState={{ kind: 'not_paired' }}
          computerSetup="succeeds"
        />
      </SpecimenCell>
      <SpecimenCell label="Telegram: live, from this computer not set up to ready">
        <LiveTelegramSample start="not_set_up" />
      </SpecimenCell>
      <SpecimenCell label="Telegram: live, from another computer to ready">
        <LiveTelegramSample start="elsewhere" />
      </SpecimenCell>
      {TELEGRAM_STATES.map(({ id, label, ...sample }) => (
        <SpecimenCell key={id} label={`Telegram: ${label}`}>
          <TelegramTriggersSample id={id} {...sample} />
        </SpecimenCell>
      ))}
      <GmailTriggerSpecimenCells />
      <SpecimenCell label="Linear: live connection over an in-memory cloud">
        <LiveLinearSample />
      </SpecimenCell>
      <SpecimenCell label="Made from PR reviewer, no project pinned (CAN-10493)">
        <TriggersSample
          botId="lab-template-pr-reviewer"
          botName="PR reviewer"
          initial={EMPTY_BOT_TRIGGER_SETTINGS}
          createdFromTemplate={labTemplate('pr-reviewer')}
          pinnable
        />
      </SpecimenCell>
      <SpecimenCell label="Made from Issue triage, Linear ready">
        <TriggersSample
          botId="lab-template-issue-triage"
          botName="Issue triage"
          initial={EMPTY_BOT_TRIGGER_SETTINGS}
          createdFromTemplate={labTemplate('project-triage')}
          linearState={{
            kind: 'ready',
            workspaceName: 'Acme',
            linkId: 'lab-link',
          }}
        />
      </SpecimenCell>
      <SpecimenCell label="Made from Deploy watch">
        <TriggersSample
          botId="lab-template-deploy-watch"
          botName="Deploy watch"
          initial={EMPTY_BOT_TRIGGER_SETTINGS}
          createdFromTemplate={labTemplate('deploy-watch')}
        />
      </SpecimenCell>
      <SpecimenCell label="Linear: a name with no letters or numbers">
        <TriggersSample
          botId="lab-linear-shared-handle"
          initial={LINEAR_SET_UP}
          linearState={{
            kind: 'ready',
            workspaceName: 'Acme',
            linkId: 'lab-link',
          }}
          botName="🎨 ✨"
        />
      </SpecimenCell>
    </SpecimenPanel>
  );
}
