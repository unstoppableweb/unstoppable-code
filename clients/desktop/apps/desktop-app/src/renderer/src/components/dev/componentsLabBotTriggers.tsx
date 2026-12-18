import { useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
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
  BotTriggersPanel,
  useLinearTriggerConnection,
  type BotWebhookHost,
  type LinearConnectionPort,
  type LinearConnectionState,
  type LinearConnectRefusal,
  type LinearTriggerConnection,
} from '@canopy/ui-app/bots';
import { SpecimenCell, SpecimenPanel } from './componentsLabParts';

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
    state: { kind: 'ready', workspaceName: 'Acme' },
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
    state: { kind: 'ready', workspaceName: 'Acme' },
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
      retry: (): void => setState({ kind: 'not_connected' }),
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
}): JSX.Element {
  const [triggers, setTriggers] = useState(initial);
  const { linear, ensured } = useLabLinearConnection(linearState, refusal);
  const [urls, setUrls] = useState(0);
  const change = (next: BotTriggerChange): void =>
    setTriggers((current) =>
      current === null ? current : applyBotTriggerChange(current, next),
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
      <BotTriggersPanel
        botId={botId}
        botName={botName}
        triggers={triggers}
        loadFailed={loadFailed}
        failure={failure}
        onRetry={(): void => undefined}
        onChange={change}
        hasPinnedProjects
        repositories={['canopy', 'canopy-docs']}
        linearAppUser="Unstoppable"
        {...(linear === undefined
          ? { linearLabels: ['design', 'needs-design-review'] }
          : { linear })}
        webhook={webhook}
        slack={slack}
        testIdPrefix={`lab-${botId}`}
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
  });
  const port = useMemo<LinearConnectionPort>(
    () => ({
      readLinks: (): Promise<AccountLinearLinks> =>
        Promise.resolve(cloud.current),
      startLink: (): Promise<AccountLinearLinkStartResult> =>
        Promise.resolve({
          ok: true,
          authorizeUrl: 'https://linear.app/oauth/authorize',
        }),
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
  const answer = (links: AccountLinearLinks['links']): void => {
    cloud.current = { ...cloud.current, links };
    window.dispatchEvent(new Event('focus'));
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
          data-testid="lab-linear-live-disconnected"
        >
          Disconnected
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
            current === null ? current : applyBotTriggerChange(current, change),
          )
        }
        hasPinnedProjects
        repositories={['canopy']}
        linearAppUser="Unstoppable"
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
      <SpecimenCell label="Linear: live connection over an in-memory cloud">
        <LiveLinearSample />
      </SpecimenCell>
      <SpecimenCell label="Linear: a name with no letters or numbers">
        <TriggersSample
          botId="lab-linear-shared-handle"
          initial={LINEAR_SET_UP}
          linearState={{ kind: 'ready', workspaceName: 'Acme' }}
          botName="🎨 ✨"
        />
      </SpecimenCell>
    </SpecimenPanel>
  );
}
