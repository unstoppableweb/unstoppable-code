/** @jest-environment jsdom */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountWebhookTokens } from '@canopy/protocol/settings/account-webhook-tokens';
import type {
  AccountWorkflowWebhooks,
  WorkflowWebhookBindingView,
} from '@canopy/protocol/settings/account-workflow-webhooks';
import type { WorkflowWebhookCatalog } from '@canopy/protocol/workflow-webhooks';
import { SettingsHostProvider, type SettingsUiHost } from '../../host';
import { SlackLinkHostProvider } from '../../slack/slack-settings-host';
import {
  MessagingAppsSlotsProvider,
  type MessagingThisComputerState,
} from '../../messaging/messaging-apps-host';
import { MessagingAppsSettings } from '../../messaging/MessagingAppsSettings';
import { WebhooksSection } from '../WebhooksSection';
import { WorkflowWebhooks } from '../WorkflowWebhooks';
import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import { BackgroundTaskDetailModal } from '../../../code/activity/BackgroundTaskDetailModal';
import { AnsiOutput } from '@canopy/ui-shared/components';
import type { BackgroundTaskFullOutput } from '../../../code/activity/background-tasks-section';
import { registerIssueReferencePreviewsSuite } from '../../../code/__tests__/issue-reference-previews-suite';
import { registerIssueTrackerChoiceSuite } from '../../organization/settings/__tests__/issue-tracker-choice-suite';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const THIS_DEVICE = 'device-this';
const SECRET = `cwh_${'A'.repeat(43)}`;
const TOKEN_A = '11111111-1111-4111-8111-111111111111';
const TOKEN_B = '22222222-2222-4222-8222-222222222222';
const CREATED = '33333333-3333-4333-8333-333333333333';
const BINDING = '44444444-4444-4444-8444-444444444444';
const NOW = Date.parse('2026-12-04T12:00:00.000Z');
const WORKFLOW_KEY = 'user:investigate-incident';

const THIS_COMPUTER = {
  remoteId: 'remote-this',
  name: 'MacBook Pro',
  online: true,
  deviceId: THIS_DEVICE,
};
const STUDIO = {
  remoteId: 'remote-studio',
  name: 'Studio Mac',
  online: true,
  deviceId: 'device-studio',
};

function settingsHost(
  parts: Partial<Record<keyof SettingsUiHost, unknown>>,
): SettingsUiHost;
function settingsHost(parts: object): object {
  return parts;
}

function token(
  tokenId: string,
  name: string,
  lastUsedAt: string | null,
  computer = THIS_COMPUTER,
): AccountWebhookTokens['tokens'][number] {
  return {
    tokenId,
    name,
    computer,
    lastUsedAt,
    createdAt: '2026-12-01T00:00:00.000Z',
  };
}

const CATALOG: WorkflowWebhookCatalog = {
  workflows: [
    {
      ref: { source: 'user', pipelineId: 'investigate-incident' },
      key: WORKFLOW_KEY,
      name: 'Investigate incident',
      definitionRevision: 'aaaaaaaaaaaaaaaa',
      scopes: ['global'],
      inputs: {
        incidentUrl: { type: 'string', required: true, hasDefault: false },
        service: { type: 'string', required: false, hasDefault: true },
      },
      outputs: [
        {
          jobId: 'investigate',
          jobName: 'Investigate',
          output: 'summary',
          matrix: false,
        },
        { jobId: 'fan', jobName: 'Fan out', output: 'part', matrix: true },
      ],
      browserSites: ['https://example.com'],
      eligible: true,
    },
  ],
  projects: [],
};

function binding(
  state: WorkflowWebhookBindingView['state'],
  overrides: Partial<WorkflowWebhookBindingView> = {},
): WorkflowWebhookBindingView {
  return {
    bindingId: BINDING,
    name: 'Investigate incidents',
    state,
    computer: THIS_COMPUTER,
    workflow: {
      ref: { source: 'user', pipelineId: 'investigate-incident' },
      key: WORKFLOW_KEY,
      name: 'Investigate incident',
    },
    destination: { value: { kind: 'global' }, label: 'No project' },
    revision: 'bbbbbbbbbbbbbbbb',
    definitionRevision: 'aaaaaaaaaaaaaaaa',
    currentDefinitionRevision: null,
    exposedInputs: {
      incidentUrl: { type: 'string', required: true, hasDefault: false },
    },
    fixedInputNames: [],
    outputs: {
      summary: {
        jobId: 'investigate',
        output: 'summary',
        decode: 'string',
        required: true,
      },
    },
    queue: { busy: 'queue', offline: 'refuse', deadlineMs: 3_600_000 },
    tokens: [],
    recentRuns: [],
    publicationError: null,
    publicationKey: '55555555-5555-4555-8555-555555555555',
    createdAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:00.000Z',
    ...overrides,
  };
}

interface Write {
  readonly operation: string;
  readonly input: unknown;
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};

const offered = (
  bindings: WorkflowWebhookBindingView[] = [],
): AccountWorkflowWebhooks => ({
  available: true,
  bindings,
  computers: [THIS_COMPUTER, STUDIO],
});
const notOffered = { available: false, bindings: [], computers: [] };

function harness(
  data: AccountWebhookTokens = { tokens: [], computers: [] },
  { bindings: initial, ...workflows } = offered(),
  query = '',
): {
  writes: Write[];
  reads: Write[];
  openExternal: jest.Mock;
  host: SettingsUiHost;
  refuseNextPublish: () => void;
} {
  const writes: Write[] = [];
  const reads: Write[] = [];
  const openExternal = jest.fn();
  let { tokens } = data;
  let bindings = initial;
  let refuse = false;
  const answers: Record<string, (input: Record<string, unknown>) => unknown> = {
    'account.webhook.tokens.read': () => ({ ...data, tokens }),
    'account.webhook.workflows.read': ({ workflowKey: key }) => ({
      ...workflows,
      bindings: bindings.filter(
        ({ workflow }) => key === undefined || workflow.key === key,
      ),
    }),
    'account.webhook.workflows.catalog.read': () => ({
      ok: true,
      catalog: CATALOG,
    }),
    'account.telegram.link.read': () => ({
      available: true,
      unavailableReason: null,
      botUsername: 'CanopyBot',
      links: [],
      computers: [],
    }),
    'account.telegram.link.start': () => ({
      ok: true,
      url: 'https://t.me/CanopyBot?start=token',
      expiresAt: '2026-12-04T12:10:00.000Z',
    }),
    'account.webhook.tokens.create': ({ name, remoteId }) => {
      const computer = remoteId === STUDIO.remoteId ? STUDIO : THIS_COMPUTER;
      const created = token(CREATED, String(name), null, computer);
      tokens = [created, ...tokens];
      return { ok: true, token: created, secret: SECRET };
    },
    'account.webhook.tokens.revoke': ({ tokenId }) => {
      tokens = tokens.filter((each) => each.tokenId !== tokenId);
      return { ok: true };
    },
    'account.webhook.workflows.publish': () => {
      bindings = [
        refuse
          ? binding('pending', { publicationError: 'offline' })
          : binding('enabled'),
      ];
      const refused = refuse;
      refuse = false;
      return refused
        ? {
            ok: false,
            reason: 'computer_offline',
            message: 'offline',
            bindingId: BINDING,
          }
        : { ok: true, binding: bindings[0] };
    },
    'account.webhook.workflows.tokens.create': ({ name }) => ({
      ok: true,
      token: token(TOKEN_B, String(name), null),
      secret: SECRET,
    }),
    'account.webhook.workflows.disable': () => {
      bindings = [binding('disabled')];
      return { binding: bindings[0] };
    },
  };
  const answer =
    (log: Write[]) =>
    (operation: string, input: unknown): Promise<unknown> => {
      log.push({ operation, input });
      const reply = answers[operation];
      return reply
        ? Promise.resolve(reply(record(input)))
        : Promise.reject(new Error(`unexpected ${operation}`));
    };
  const client = {
    read: answer(reads),
    write: answer(writes),
    subscribe: () => (): void => undefined,
  };
  const navigation = { openExternal };
  const router = { push: jest.fn(), replace: jest.fn() };
  const params = new URLSearchParams(query);
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const host = settingsHost({
    client,
    privacy: { blockClassName: '', maskClassName: '' },
    webOrigin: () => 'https://web.test',
    logger: () => logger,
    useRouter: () => router,
    usePathname: () => '/account/integrations',
    useSearchParams: () => params,
    useNavigation: () => navigation,
    useBrand: () => ({ displayName: 'Canopy' }),
  });
  return {
    writes,
    reads,
    openExternal,
    host,
    refuseNextPublish: () => {
      refuse = true;
    },
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ['queueMicrotask'] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  jest.useRealTimers();
});

async function settle(change: () => void): Promise<void> {
  await act(async () => {
    change();
    await Promise.resolve();
  });
  for (let i = 0; i < 6; i += 1)
    await act(async () => {
      await Promise.resolve();
    });
}

const show = (element: JSX.Element): Promise<void> =>
  settle(() => root.render(element));

const showSettings = (
  host: SettingsUiHost,
  children: JSX.Element = connections,
  thisComputer: MessagingThisComputerState = {
    deviceId: THIS_DEVICE,
    listening: () => null,
  },
): Promise<void> =>
  show(
    <SettingsHostProvider host={host}>
      <SlackLinkHostProvider
        ports={{
          kind: 'thisComputer',
          connectThisComputer: () => Promise.resolve({ ok: true }),
        }}
      >
        <MessagingAppsSlotsProvider
          slots={{ useThisComputer: () => thisComputer }}
        >
          {children}
        </MessagingAppsSlotsProvider>
      </SlackLinkHostProvider>
    </SettingsHostProvider>,
  );

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector(`[data-testid="${testId}"]`);
const textOf = (testId: string): string => byTestId(testId)?.textContent ?? '';

async function click(testId: string): Promise<void> {
  const element = byTestId(testId);
  if (element === null) throw new Error(`no ${testId}`);
  await settle(() => element.click());
}

async function type(testId: string, value: string): Promise<void> {
  const input = byTestId(testId);
  if (!(input instanceof HTMLInputElement)) throw new Error(`no ${testId}`);
  await settle(() => {
    Reflect.set(HTMLInputElement.prototype, 'value', value, input);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function check(testId: string): Promise<void> {
  const element = byTestId(testId);
  const input = element?.querySelector('input') ?? element;
  if (!(input instanceof HTMLInputElement)) throw new Error(`no ${testId}`);
  await settle(() => input.click());
}

async function revoke(tokenId: string): Promise<void> {
  await click(`webhook-token-${tokenId}-more`);
  await click(`webhook-token-${tokenId}-revoke`);
}

async function submitToken(name: string): Promise<void> {
  await type('webhook-create-name', name);
  await click('webhook-create-submit');
}

const connections = <WebhooksSection userId="user-1" messageOffered />;

it('offers each kind of webhook only where it is available', async () => {
  const { host, reads } = harness(undefined, notOffered);
  await showSettings(
    host,
    <WebhooksSection userId="user-1" messageOffered={false} />,
  );
  expect(byTestId('webhooks-section')).toBeNull();
  expect(reads.map((read) => read.operation)).not.toContain(
    'account.webhook.tokens.read',
  );
  await showSettings(host);
  expect(byTestId('message-webhooks-row')).not.toBeNull();
  expect(byTestId('workflow-webhooks-row')).toBeNull();
  await showSettings(harness().host);
  expect(textOf('message-webhooks-description')).toBe(
    'Send messages to your agent and get a response',
  );
  expect(textOf('workflow-webhooks-description')).toBe(
    'Run a workflow with your inputs and get results',
  );
});

it('creates a message webhook for this computer, shows its token once, listens, and stops with the last one', async () => {
  const { host, writes } = harness({
    tokens: [token(TOKEN_A, 'n8n', null, STUDIO)],
    computers: [STUDIO, THIS_COMPUTER],
  });
  let listening = false;
  const setListening = jest.fn((_channel: string, value: boolean) => {
    listening = value;
    return Promise.resolve();
  });
  await showSettings(host, connections, {
    deviceId: THIS_DEVICE,
    listening: (channel) => (channel === 'webhook' ? listening : null),
    setListening,
  });
  await click('webhook-create');
  expect(textOf('webhook-create-computer')).toContain(
    'This computer (MacBook Pro)',
  );
  await submitToken('  iPhone Shortcuts ');
  expect(writes).toEqual([
    {
      operation: 'account.webhook.tokens.create',
      input: { name: 'iPhone Shortcuts', remoteId: THIS_COMPUTER.remoteId },
    },
  ]);
  expect(setListening.mock.calls).toEqual([['webhook', true]]);
  expect(textOf('webhook-created-token')).toBe(SECRET);
  const example = textOf('webhook-created-example');
  expect(example).toContain(
    'curl -X POST https://web.test/api/v1/messaging/webhook/messages',
  );
  expect(example).not.toContain(SECRET);
  await click('webhook-created-done');
  expect(document.body.innerHTML).not.toContain(SECRET);
  expect(textOf(`webhook-token-row-${CREATED}-meta`)).toBe(
    'This computer · never used',
  );
  await click(`webhook-token-row-${CREATED}-manage`);
  await revoke(CREATED);
  await click('webhook-revoke-confirm');
  expect(setListening.mock.calls).toEqual([
    ['webhook', true],
    ['webhook', false],
  ]);
});

it('revokes a message webhook only after asking, and only the one named', async () => {
  const { host, writes } = harness({
    tokens: [
      token(TOKEN_A, 'iPhone Shortcuts', '2026-12-04T09:00:00.000Z'),
      token(TOKEN_B, 'n8n', null, STUDIO),
    ],
    computers: [THIS_COMPUTER, STUDIO],
  });
  const setListening = jest.fn(() => Promise.resolve());
  await showSettings(host, connections, {
    deviceId: THIS_DEVICE,
    listening: () => false,
    setListening,
  });
  expect(textOf('webhook-not-listening')).toContain(
    "This computer isn't listening for Webhook messages",
  );
  await click('webhook-turn-on');
  expect(setListening.mock.calls).toEqual([['webhook', true]]);
  expect(textOf(`webhook-token-row-${TOKEN_A}-meta`)).toBe(
    'This computer · last used 3 hours ago',
  );
  await click(`webhook-token-row-${TOKEN_A}-manage`);
  expect(textOf('webhook-manage-dialog')).toContain('Studio Mac · never used');
  await revoke(TOKEN_B);
  expect(textOf('webhook-revoke-dialog')).toContain('Revoke "n8n"?');
  await click('confirm-dialog-cancel');
  expect(writes).toEqual([]);
  await revoke(TOKEN_B);
  await click('webhook-revoke-confirm');
  expect(writes).toEqual([
    { operation: 'account.webhook.tokens.revoke', input: { tokenId: TOKEN_B } },
  ]);
  expect(byTestId(`webhook-token-row-${TOKEN_B}`)).toBeNull();
  expect(byTestId(`webhook-token-row-${TOKEN_A}`)).not.toBeNull();
});

const publishes = (writes: readonly Write[]): Record<string, unknown>[] =>
  writes
    .filter((write) => write.operation === 'account.webhook.workflows.publish')
    .map((write) => record(write.input));

async function walkToReview(): Promise<void> {
  await click('workflow-webhook-continue');
  await click('workflow-webhook-result-investigate.summary-select');
  await click('workflow-webhook-continue');
  await click('workflow-webhook-continue');
}

const trigger = (
  <WorkflowWebhooks
    userId="user-1"
    workflow={{ key: WORKFLOW_KEY, name: 'Investigate incident' }}
  >
    {(part) => (
      <div data-testid="trigger-host">
        {part.rows}
        {part.overlays}
      </div>
    )}
  </WorkflowWebhooks>
);
const BINDING_STATE = `workflow-webhook-binding-${BINDING}-state`;

it('enables a workflow webhook only with consent, then shows its token once', async () => {
  const { host, writes, reads } = harness();
  await showSettings(host, trigger);
  await click('trigger-workflow-webhooks-add');
  expect(textOf('workflow-webhook-fixed-workflow')).toContain(
    'Investigate incident',
  );
  expect(reads).toContainEqual({
    operation: 'account.webhook.workflows.catalog.read',
    input: { remoteId: THIS_COMPUTER.remoteId },
  });
  await walkToReview();
  expect(textOf('workflow-webhook-review')).toContain(
    'incidentUrl supplied by request',
  );
  expect(textOf('workflow-webhook-browser-use')).toMatch(
    /Anyone with a token.*https:\/\/example\.com.*accounts logged in.*Inputs they send can change/,
  );
  await click('workflow-webhook-enable');
  expect(writes).toEqual([]);
  await check('workflow-webhook-consent');
  await click('workflow-webhook-enable');
  const [published] = publishes(writes);
  expect(published).toMatchObject({
    remoteId: THIS_COMPUTER.remoteId,
    definitionRevision: 'aaaaaaaaaaaaaaaa',
    consent: true,
    retainedFixed: [],
    config: {
      workflow: { source: 'user', pipelineId: 'investigate-incident' },
      destination: { kind: 'global' },
      inputs: { exposed: ['incidentUrl'], fixed: {} },
      outputs: binding('enabled').outputs,
      queue: { busy: 'queue', offline: 'refuse', deadlineMs: 3_600_000 },
    },
  });
  expect(published?.bindingId).toBeUndefined();
  await type('workflow-webhook-token-name', 'Incident automation');
  await click('workflow-webhook-enabled-create-token');
  expect(writes.at(-1)).toEqual({
    operation: 'account.webhook.workflows.tokens.create',
    input: { bindingId: BINDING, name: 'Incident automation' },
  });
  expect(textOf('workflow-webhook-token-secret')).toBe(SECRET);
  const example = textOf('workflow-webhook-example');
  for (const part of [
    `curl -X POST https://web.test/api/v1/webhook/workflows/${BINDING}/runs`,
    'Idempotency-Key',
    '"incidentUrl"',
  ])
    expect(example).toContain(part);
  expect(example).not.toContain(SECRET);
  await click('workflow-webhook-token-done');
  expect(document.body.innerHTML).not.toContain(SECRET);
  expect(textOf(BINDING_STATE)).toBe('Enabled');
});

it('finishes the same workflow webhook when a refused publication is retried', async () => {
  const { host, writes, refuseNextPublish } = harness();
  refuseNextPublish();
  await showSettings(host);
  expect(byTestId('workflow-webhooks-items')).toBeNull();
  await click('workflow-webhooks-add');
  await click('workflow-webhook-back');
  expect(byTestId('workflow-webhook-wizard')).toBeNull();
  expect(writes).toEqual([]);
  await click('workflow-webhooks-add');
  await click('workflow-webhook-workflow');
  await settle(() =>
    document
      .querySelectorAll<HTMLElement>('[role="option"]')
      .forEach((option) => {
        if (option.textContent?.includes('Investigate incident'))
          option.click();
      }),
  );
  await walkToReview();
  await check('workflow-webhook-consent');
  await click('workflow-webhook-enable');
  expect(textOf('workflow-webhook-wizard')).toContain(
    'That computer is offline',
  );
  await click('workflow-webhook-enable');
  const attempts = publishes(writes);
  expect(attempts).toHaveLength(2);
  const [first, second] = attempts;
  expect(first?.publicationKey).toMatch(/\S/);
  expect(second?.publicationKey).toEqual(first?.publicationKey);
  expect(second?.bindingId).toBe(BINDING);
  expect(byTestId('workflow-webhook-enabled')).not.toBeNull();
});

it('lists a workflow webhook in settings and on its workflow, and disables it in both only after asking', async () => {
  const other = binding('enabled', {
    bindingId: '66666666-6666-4666-8666-666666666666',
    name: 'Same name, other project',
    workflow: {
      ref: {
        source: 'project',
        pipelineId: 'investigate-incident',
        projectId: 'project-b',
        fileName: 'investigate.yml',
      },
      key: 'project:project-b::investigate.yml',
      name: 'Investigate incident',
    },
  });
  const { host, writes } = harness(
    undefined,
    offered([binding('enabled'), other]),
  );
  await showSettings(
    host,
    <>
      {connections}
      {trigger}
    </>,
  );
  const manage = (within: string): HTMLElement[] =>
    Array.from(
      byTestId(within)?.querySelectorAll<HTMLElement>(
        '[data-testid^="workflow-webhook-binding-"][data-testid$="-manage"]',
      ) ?? [],
    );
  expect(manage('workflow-webhooks-items')).toHaveLength(2);
  const onWorkflow = manage('trigger-host');
  expect(onWorkflow).toHaveLength(1);
  await settle(() => onWorkflow[0]?.click());
  expect(textOf('workflow-webhook-manage-facts')).toContain(BINDING);
  await click('workflow-webhook-disable');
  expect(writes).toEqual([]);
  await click('workflow-webhook-disable-confirm');
  expect(writes).toEqual([
    {
      operation: 'account.webhook.workflows.disable',
      input: { bindingId: BINDING },
    },
  ]);
  expect(
    Array.from(
      document.querySelectorAll(`[data-testid="${BINDING_STATE}"]`),
      (each) => each.textContent,
    ),
  ).toEqual(['Disabled', 'Disabled']);
});

it('opens a linked workflow webhook, and approves its changed workflow only with consent, keeping fixed values', async () => {
  const changed = binding('needs_review', {
    fixedInputNames: ['service'],
    currentDefinitionRevision: 'cccccccccccccccc',
  });
  const { host, writes } = harness(
    undefined,
    offered([changed]),
    `workflowWebhook=${BINDING}&run=77777777-7777-4777-8777-777777777777`,
  );
  await showSettings(host);
  expect(textOf(BINDING_STATE)).toBe('Needs review');
  expect(textOf('workflow-webhook-manage-facts')).toContain(BINDING);
  await click('workflow-webhook-review-changes');
  expect(textOf('workflow-webhook-browser-use')).toContain(
    'https://example.com',
  );
  await click('workflow-webhook-approve-revision');
  expect(writes).toEqual([]);
  await check('workflow-webhook-changes-consent');
  await click('workflow-webhook-approve-revision');
  const [approved] = publishes(writes);
  expect(approved).toMatchObject({
    bindingId: BINDING,
    definitionRevision: 'aaaaaaaaaaaaaaaa',
    retainedFixed: ['service'],
    consent: true,
  });
  expect(record(record(approved?.config).inputs).fixed).toEqual({});
});

const SET_UP_REMOTE = 'remote-just-set-up';

describe.each([
  {
    channel: 'webhook',
    screen: connections,
    open: 'webhook-create',
    dialog: 'webhook-create-dialog',
    computer: 'webhook-create-computer',
    cancel: 'webhook-create-cancel',
    confirm: (): Promise<void> => submitToken('Shortcuts'),
    write: {
      operation: 'account.webhook.tokens.create',
      input: { name: 'Shortcuts', remoteId: SET_UP_REMOTE },
    },
    done: 'webhook-created-dialog',
  },
  {
    channel: 'telegram',
    screen: <MessagingAppsSettings userId="user-1" channels={['telegram']} />,
    open: 'telegram-link-connect',
    dialog: 'telegram-link-connect-dialog',
    computer: 'telegram-link-connect-computer',
    cancel: 'telegram-link-connect-cancel',
    confirm: (): Promise<void> => click('telegram-link-connect-confirm'),
    write: {
      operation: 'account.telegram.link.start',
      input: { remoteId: SET_UP_REMOTE },
    },
    done: 'telegram-link-finish-dialog',
  },
])('$channel on a computer that is not set up yet', (flow) => {
  type Prepared = Awaited<
    ReturnType<NonNullable<MessagingThisComputerState['prepare']>>
  >;

  async function start(): Promise<
    ReturnType<typeof harness> & {
      prepare: jest.Mock;
      finish: (result: Prepared) => Promise<void>;
      fail: () => Promise<void>;
    }
  > {
    const h = harness();
    let resolve: (result: Prepared) => void = () => undefined;
    let reject: (error: Error) => void = () => undefined;
    const prepare = jest.fn(
      () =>
        new Promise<Prepared>((ok, no) => {
          resolve = ok;
          reject = no;
        }),
    );
    const setListening = jest.fn((): Promise<never> =>
      Promise.reject(new Error('already listening')),
    );
    await showSettings(h.host, flow.screen, {
      deviceId: null,
      listening: () => false,
      setListening,
      prepare,
    });
    await click(flow.open);
    expect(textOf(flow.computer)).toContain('This computer');
    await flow.confirm();
    expect(prepare.mock.calls).toEqual([[flow.channel]]);
    expect(h.writes).toEqual([]);
    return {
      ...h,
      prepare,
      finish: async (result): Promise<void> => {
        await settle((): void => resolve(result));
        expect(setListening).not.toHaveBeenCalled();
      },
      fail: () => settle(() => reject(new Error('bridge gone'))),
    };
  }

  it('connects only once the computer is ready', async () => {
    const { writes, finish } = await start();
    await finish({ ok: true, remoteId: SET_UP_REMOTE });
    expect(writes).toEqual([flow.write]);
    expect(byTestId(flow.done)).not.toBeNull();
  });

  it('connects nothing and says why when setup fails', async () => {
    const busy = await start();
    await busy.finish({ ok: false, reason: 'hosted_pairing_busy' });
    expect(busy.writes).toEqual([]);
    expect(textOf(flow.dialog)).toContain(
      'Another pairing is in progress. Try again in a moment.',
    );
    act(() => root.unmount());
    root = createRoot(container);
    const broken = await start();
    await broken.fail();
    expect(broken.writes).toEqual([]);
    expect(textOf(flow.dialog)).toContain(
      "Couldn't pair this computer. Try again.",
    );
  });

  it('connects nothing when the dialog was closed meanwhile', async () => {
    const { writes, openExternal, finish } = await start();
    await click(flow.cancel);
    await finish({ ok: true, remoteId: SET_UP_REMOTE });
    expect(writes).toEqual([]);
    expect(openExternal).not.toHaveBeenCalled();
    expect(byTestId(flow.done)).toBeNull();
  });
});

it('repairs a computer already set up before creating its webhook', async () => {
  const { host, writes } = harness({ tokens: [], computers: [THIS_COMPUTER] });
  const { remoteId } = THIS_COMPUTER;
  const prepare = jest.fn(() =>
    Promise.resolve({ ok: true as const, remoteId }),
  );
  await showSettings(host, connections, {
    deviceId: THIS_DEVICE,
    listening: () => true,
    prepare,
  });
  await click('webhook-create');
  expect(
    textOf('webhook-create-computer').match(/This computer/g),
  ).toHaveLength(1);
  await submitToken('Shortcuts');
  expect(prepare.mock.calls).toEqual([['webhook']]);
  expect(writes[0]?.input).toEqual({ name: 'Shortcuts', remoteId });
});

it('offers no computer setup on the web', async () => {
  const web = { deviceId: null, listening: (): null => null };
  await showSettings(harness().host, connections, web);
  await click('webhook-create');
  expect(byTestId('webhook-create-no-computer')).not.toBeNull();
  expect(byTestId('webhook-create-submit')?.hasAttribute('disabled')).toBe(
    true,
  );
});

describe('the background output dialog', () => {
  const task: BackgroundTask = {
    id: 'row-1',
    kind: 'bash',
    status: 'running',
    title: 'Start the dev server',
    ownerToolUseId: 'toolu_1',
    parentTaskId: null,
    startedAt: NOW,
    settledAt: null,
    updatedAt: NOW,
    lastDescription: null,
    summary: null,
    outputLines: [],
    canStop: false,
  };
  const showOutput = (
    outputGeneration: string,
    reply: Partial<BackgroundTaskFullOutput> | null,
    source = true,
  ): Promise<void> =>
    show(
      <BackgroundTaskDetailModal
        task={task}
        actions={{
          getDetail: () => ({
            outputGeneration,
            ...(source && { outputSource: 'row-1' }),
          }),
          readFullOutput: () =>
            reply
              ? Promise.resolve({ lines: [], truncated: false, ...reply })
              : new Promise(() => undefined),
        }}
        onClose={() => undefined}
      />,
    );
  const shown = (): string => document.body.textContent ?? '';

  it('drops output its host now withholds, and stops loading when its computer goes', async () => {
    await showOutput('first', null);
    expect(shown()).toContain('Loading output');
    await showOutput('first', null, false);
    expect(shown()).not.toContain('Loading output');
    expect(shown()).toContain('No output available');
    await showOutput('second', { lines: ['deploy token'] });
    expect(shown()).toContain('deploy token');
    await showOutput('third', { unavailable: true });
    expect(shown()).not.toContain('deploy token');
    expect(shown()).toContain('No output available');
    expect(shown()).not.toContain('Showing captured output only');
  });

  it('shows every line despite broken escape codes, each cut to a bound', async () => {
    await showOutput('first', {
      lines: [
        'link \u001b]8;;https://example.test',
        'open \u001b]8;;https://a.test\u0007label',
        'paren \u001b(',
        'y'.repeat(70_000),
        `\u001b[31m${'r'.repeat(70_000)}\u001b[0m`,
        'after all',
      ],
    });
    for (const text of ['link', 'paren', '\u2026\u001b[0m', 'after all'])
      expect(shown()).toContain(text);
    expect(shown()).toContain(`${'y'.repeat(65_536)}\u2026`);
    for (const text of [
      'example.test',
      'a.test',
      '\u001b(',
      'y'.repeat(65_537),
    ])
      expect(shown()).not.toContain(text);
    await show(
      <AnsiOutput
        lines={[...Array<string>(20_000).fill('\u001b[32mok'), 'first', 'last']}
        maxRenderLines={2}
      />,
    );
    expect(shown()).toContain('first');
    expect(shown()).not.toContain('\u2026');
  });

  it('keeps the newest 4,000,000 characters', async () => {
    const lines = [0, 1, 2, 3, 4].map((n) => `${n}${'z'.repeat(999_999)}`);
    await showOutput('first', { lines });
    expect(shown()).not.toContain('0zzz');
    for (const n of [1, 2, 3, 4]) expect(shown()).toContain(`${n}zzz`);
    await showOutput('second', { lines: [`${'w'.repeat(4_100_000)}newest`] });
    expect(shown()).toContain('wnewest');
  });
});

registerIssueReferencePreviewsSuite();
registerIssueTrackerChoiceSuite();
