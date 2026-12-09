/** @jest-environment jsdom */
/**
 * Settings → Connections → Webhooks, shared by desktop and web: message
 * webhooks (CAN-9006, design review mockups A1, A2, C1–C3, D4 and E3) and
 * workflow webhooks (personal webhook workflows, approved UX of December 5,
 * 2026), and the workflow page's Trigger tab that shares them.
 *
 * Message webhooks pin what a person can do with their webhook tokens: they
 * live in their own Webhooks section, never Messaging apps, and stay there
 * when workflow webhooks aren't offered; Add opens Create even when tokens
 * exist; Create names the token and picks one computer, starting on this
 * computer on a desktop; the value shows once, with an example that never
 * repeats it, and is gone once the dialog closes; each token is a compact
 * row with Manage, which lists each token with its computer and last use;
 * Revoke asks first and revokes only the token it names; on a desktop a
 * token here turns listening on, its last revoke turns it off, and Turn on
 * is offered while it's off.
 *
 * Workflow webhooks pin the one shared dialog and controller: Add opens the
 * four-step setup over the page; Cancel writes nothing; Enable sends the
 * person's explicit consent with a publication key that a retry reuses, so
 * an interrupted setup never makes a second binding; the token shows once
 * with a request example for this binding; the Trigger tab lists only its
 * exact workflow's bindings and opens setup with the workflow fixed; a write
 * in one entry point refreshes the other; a changed workflow is reviewed
 * and approved as a new revision that keeps its fixed values on the
 * computer; Disable asks first. A break makes a binding without consent,
 * duplicates one on retry, leaves a token's value on screen, or lets the
 * two entry points disagree.
 */
import { act, type JSX, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountWebhookTokens } from '@canopy/protocol/settings/account-webhook-tokens';
import type {
  AccountWorkflowWebhooks,
  WorkflowWebhookBindingView,
} from '@canopy/protocol/settings/account-workflow-webhooks';
import type { WorkflowWebhookCatalog } from '@canopy/protocol/workflow-webhooks';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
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
import type {
  BackgroundTaskDetail,
  BackgroundTaskFullOutput,
  BackgroundTaskHostActions,
} from '../../../code/activity/background-tasks-section';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const THIS_DEVICE = 'device-this';
const SECRET = `cwh_${'A'.repeat(43)}`;
const TOKEN_A = '11111111-1111-4111-8111-111111111111';
const TOKEN_B = '22222222-2222-4222-8222-222222222222';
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

interface Harness {
  readonly writes: Write[];
  readonly reads: Write[];
  readonly host: SettingsUiHost;
  setWorkflows(next: AccountWorkflowWebhooks): void;
  /** The next publish answers this refusal instead. */
  refuseNextPublish(): void;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function harness(
  data: AccountWebhookTokens,
  workflows: AccountWorkflowWebhooks = {
    available: true,
    bindings: [],
    computers: [THIS_COMPUTER, STUDIO],
  },
  query = '',
): Harness {
  const writes: Write[] = [];
  const reads: Write[] = [];
  let current = data;
  let currentWorkflows = workflows;
  let refuse = false;
  const client = {
    read: (operation: string, input: unknown): Promise<unknown> => {
      reads.push({ operation, input });
      if (operation === 'account.webhook.tokens.read')
        return Promise.resolve(current);
      if (operation === 'account.webhook.workflows.read') {
        const key = record(input).workflowKey;
        return Promise.resolve({
          ...currentWorkflows,
          bindings: currentWorkflows.bindings.filter(
            (each) => key === undefined || each.workflow.key === key,
          ),
        });
      }
      if (operation === 'account.webhook.workflows.catalog.read')
        return Promise.resolve({ ok: true, catalog: CATALOG });
      return Promise.reject(new Error(`unexpected read ${operation}`));
    },
    write: (operation: string, input: unknown): Promise<unknown> => {
      writes.push({ operation, input });
      const fields = record(input);
      if (operation === 'account.webhook.tokens.create') {
        const created = token(
          '33333333-3333-4333-8333-333333333333',
          String(fields.name),
          null,
          fields.remoteId === STUDIO.remoteId ? STUDIO : THIS_COMPUTER,
        );
        current = { ...current, tokens: [created, ...current.tokens] };
        return Promise.resolve({ ok: true, token: created, secret: SECRET });
      }
      if (operation === 'account.webhook.tokens.revoke') {
        current = {
          ...current,
          tokens: current.tokens.filter(
            (each) => each.tokenId !== fields.tokenId,
          ),
        };
        currentWorkflows = {
          ...currentWorkflows,
          bindings: currentWorkflows.bindings.map((each) => ({
            ...each,
            tokens: each.tokens.filter((t) => t.tokenId !== fields.tokenId),
          })),
        };
        return Promise.resolve({ ok: true });
      }
      if (operation === 'account.webhook.workflows.publish') {
        if (refuse) {
          refuse = false;
          currentWorkflows = {
            ...currentWorkflows,
            bindings: [binding('pending', { publicationError: 'offline' })],
          };
          return Promise.resolve({
            ok: false,
            reason: 'computer_offline',
            message: 'offline',
            bindingId: BINDING,
          });
        }
        const enabled = binding('enabled');
        currentWorkflows = { ...currentWorkflows, bindings: [enabled] };
        return Promise.resolve({ ok: true, binding: enabled });
      }
      if (operation === 'account.webhook.workflows.tokens.create') {
        const created = {
          tokenId: TOKEN_B,
          name: String(fields.name),
          lastUsedAt: null,
          createdAt: '2026-12-04T12:00:00.000Z',
        };
        currentWorkflows = {
          ...currentWorkflows,
          bindings: currentWorkflows.bindings.map((each) => ({
            ...each,
            tokens: [created, ...each.tokens],
          })),
        };
        return Promise.resolve({ ok: true, token: created, secret: SECRET });
      }
      if (operation === 'account.webhook.workflows.disable') {
        const disabled = binding('disabled');
        currentWorkflows = { ...currentWorkflows, bindings: [disabled] };
        return Promise.resolve({ binding: disabled });
      }
      return Promise.resolve({ ok: true });
    },
    subscribe: () => (): void => undefined,
  };
  const navigation = { openExternal: jest.fn() };
  const router = { push: jest.fn(), replace: jest.fn() };
  const params = new URLSearchParams(query);
  const host = {
    client,
    privacy: { blockClassName: '', maskClassName: '' },
    webOrigin: () => 'https://web.test',
    logger: () => ({
      info: (): void => undefined,
      warn: (): void => undefined,
      error: (): void => undefined,
    }),
    useRouter: () => router,
    usePathname: () => '/account/integrations',
    useSearchParams: () => params,
    useNavigation: () => navigation,
    useBrand: () => ({ displayName: 'Canopy' }),
  } as unknown as SettingsUiHost;
  return {
    writes,
    reads,
    host,
    setWorkflows: (next) => {
      currentWorkflows = next;
    },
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
  container.remove();
  document.body.innerHTML = '';
  jest.useRealTimers();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1)
    await act(async () => {
      await Promise.resolve();
    });
}

async function render(
  element: JSX.Element,
  wrap: (children: ReactNode) => JSX.Element,
): Promise<void> {
  await act(async () => {
    root.render(wrap(element));
    await Promise.resolve();
  });
  await flush();
}

function desktopWrap(
  host: SettingsUiHost,
  thisComputer: MessagingThisComputerState = {
    deviceId: THIS_DEVICE,
    listening: () => null,
  },
): (children: ReactNode) => JSX.Element {
  return (children) => (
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
    </SettingsHostProvider>
  );
}

function byTestId(testId: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testId}"]`);
}

async function click(testId: string): Promise<void> {
  const element = byTestId(testId);
  if (element === null) throw new Error(`no ${testId}`);
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
  await flush();
}

async function type(testId: string, value: string): Promise<void> {
  const input = byTestId(testId);
  if (!(input instanceof HTMLInputElement)) throw new Error(`no ${testId}`);
  await act(async () => {
    // React tracks the value through the prototype's setter.
    Reflect.set(HTMLInputElement.prototype, 'value', value, input);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
}

async function check(testId: string): Promise<void> {
  const element = byTestId(testId);
  const input =
    element instanceof HTMLInputElement
      ? element
      : element?.querySelector('input');
  if (!(input instanceof HTMLInputElement)) throw new Error(`no ${testId}`);
  await act(async () => {
    input.click();
    await Promise.resolve();
  });
  await flush();
}

const connections = <WebhooksSection userId="user-1" messageOffered />;

describe('the Webhooks section', () => {
  it('is its own section, apart from Messaging apps, with both types', async () => {
    const { host } = harness({ tokens: [], computers: [THIS_COMPUTER] });
    await render(
      <>
        <MessagingAppsSettings userId="user-1" channels={['webhook']} />
        {connections}
      </>,
      desktopWrap(host),
    );
    // Messaging apps never lists the personal webhook.
    expect(
      byTestId('messaging-apps-section')?.querySelector(
        '[data-testid="message-webhooks-row"]',
      ),
    ).toBeNull();
    const section = byTestId('webhooks-section');
    expect(section?.textContent).toContain('Webhooks');
    expect(byTestId('message-webhooks-description')?.textContent).toBe(
      'Send messages to your agent and get a response',
    );
    expect(byTestId('workflow-webhooks-description')?.textContent).toBe(
      'Run a workflow with your inputs and get results',
    );
    expect(byTestId('webhook-create')?.textContent).toBe('Add');
    expect(byTestId('workflow-webhooks-add')?.textContent).toBe('Add');
  });

  it('keeps message webhooks where workflow webhooks are not offered', async () => {
    const { host } = harness(
      {
        tokens: [token(TOKEN_A, 'iPhone Shortcuts', null)],
        computers: [THIS_COMPUTER],
      },
      { available: false, bindings: [], computers: [] },
    );
    await render(connections, desktopWrap(host));
    expect(byTestId('message-webhooks-row')).not.toBeNull();
    expect(byTestId(`webhook-token-row-${TOKEN_A}`)).not.toBeNull();
    expect(byTestId('workflow-webhooks-row')).toBeNull();
  });

  it('is absent where neither is offered', async () => {
    const { host, reads } = harness(
      { tokens: [], computers: [] },
      { available: false, bindings: [], computers: [] },
    );
    await render(
      <WebhooksSection userId="user-1" messageOffered={false} />,
      desktopWrap(host),
    );
    expect(byTestId('webhooks-section')).toBeNull();
    expect(
      reads.some((read) => read.operation === 'account.webhook.tokens.read'),
    ).toBe(false);
  });
});

describe('message webhooks: create and shown once', () => {
  it('creates for the picked computer, shows the value once, then drops it', async () => {
    const { host, writes } = harness({
      tokens: [token(TOKEN_A, 'n8n', null, STUDIO)],
      computers: [STUDIO, THIS_COMPUTER],
    });
    await render(connections, desktopWrap(host));
    // Add opens Create even when tokens exist.
    await click('webhook-create');
    expect(byTestId('webhook-create-dialog')).not.toBeNull();
    // A desktop starts on this computer.
    expect(byTestId('webhook-create-computer')?.textContent).toContain(
      'This computer (MacBook Pro)',
    );
    await type('webhook-create-name', '  iPhone Shortcuts ');
    await click('webhook-create-submit');
    expect(writes).toEqual([
      {
        operation: 'account.webhook.tokens.create',
        input: { name: 'iPhone Shortcuts', remoteId: THIS_COMPUTER.remoteId },
      },
    ]);
    expect(byTestId('webhook-created-token')?.textContent).toBe(SECRET);
    const example = byTestId('webhook-created-example')?.textContent ?? '';
    expect(example).toContain(
      'curl -X POST https://web.test/api/v1/messaging/webhook/messages',
    );
    expect(example).toContain('Bearer cwh_…');
    expect(example).not.toContain(SECRET);
    await click('webhook-created-done');
    expect(byTestId('webhook-created-dialog')).toBeNull();
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(
      byTestId('webhook-token-row-33333333-3333-4333-8333-333333333333-meta')
        ?.textContent,
    ).toBe('This computer · never used');
  });
});

describe('message webhooks: manage and revoke', () => {
  it('lists each token and revokes only after asking, only the one named', async () => {
    const { host, writes } = harness({
      tokens: [
        token(TOKEN_A, 'iPhone Shortcuts', '2026-12-04T09:00:00.000Z'),
        token(TOKEN_B, 'n8n', null, STUDIO),
      ],
      computers: [THIS_COMPUTER, STUDIO],
    });
    await render(connections, desktopWrap(host));
    expect(byTestId(`webhook-token-row-${TOKEN_A}-meta`)?.textContent).toBe(
      'This computer · last used 3 hours ago',
    );
    expect(byTestId(`webhook-token-row-${TOKEN_A}-manage`)?.textContent).toBe(
      'Manage',
    );
    await click(`webhook-token-row-${TOKEN_A}-manage`);
    const dialog = byTestId('webhook-manage-dialog');
    expect(dialog?.textContent).toContain('iPhone Shortcuts');
    expect(dialog?.textContent).toContain(
      'MacBook Pro · last used 3 hours ago',
    );
    expect(dialog?.textContent).toContain('Studio Mac · never used');

    await click(`webhook-token-${TOKEN_B}-more`);
    await click(`webhook-token-${TOKEN_B}-revoke`);
    expect(byTestId('webhook-revoke-dialog')?.textContent).toContain(
      'Revoke "n8n"?',
    );
    expect(writes).toEqual([]);

    // Cancel goes back to the list and revokes nothing.
    const cancel = byTestId('confirm-dialog-cancel');
    await act(async () => {
      cancel?.click();
      await Promise.resolve();
    });
    await flush();
    expect(writes).toEqual([]);
    expect(byTestId('webhook-manage-dialog')).not.toBeNull();

    await click(`webhook-token-${TOKEN_B}-more`);
    await click(`webhook-token-${TOKEN_B}-revoke`);
    await click('webhook-revoke-confirm');
    expect(writes).toEqual([
      {
        operation: 'account.webhook.tokens.revoke',
        input: { tokenId: TOKEN_B },
      },
    ]);
    expect(byTestId(`webhook-token-row-${TOKEN_B}`)).toBeNull();
    expect(byTestId(`webhook-token-row-${TOKEN_A}`)).not.toBeNull();
  });
});

describe('message webhooks: listening on this computer', () => {
  /** This desktop, listening for the webhook or not; the rest unknown. */
  function here(webhook: boolean): MessagingThisComputerState & {
    setListening: jest.Mock;
  } {
    const state = { webhook };
    return {
      deviceId: THIS_DEVICE,
      listening: (channel: MessagingChannelId) =>
        channel === 'webhook' ? state.webhook : null,
      setListening: jest.fn(
        (channel: MessagingChannelId, value: boolean): Promise<void> => {
          if (channel === 'webhook') state.webhook = value;
          return Promise.resolve();
        },
      ),
    };
  }

  it('offers Turn on for the webhook alone while a token here is not heard', async () => {
    const { host } = harness({
      tokens: [token(TOKEN_A, 'iPhone Shortcuts', null)],
      computers: [THIS_COMPUTER],
    });
    const computer = here(false);
    await render(connections, desktopWrap(host, computer));
    expect(byTestId('webhook-not-listening')?.textContent).toContain(
      "This computer isn't listening for Webhook messages",
    );
    await click('webhook-turn-on');
    expect(computer.setListening.mock.calls).toEqual([['webhook', true]]);
  });

  it('turns listening on for a token created here, and off with its last token here', async () => {
    const { host } = harness({
      tokens: [],
      computers: [THIS_COMPUTER, STUDIO],
    });
    const computer = here(false);
    await render(connections, desktopWrap(host, computer));
    await click('webhook-create');
    await type('webhook-create-name', 'Shortcuts');
    await click('webhook-create-submit');
    expect(computer.setListening.mock.calls).toEqual([['webhook', true]]);
    await click('webhook-created-done');
    const created = '33333333-3333-4333-8333-333333333333';
    await click(`webhook-token-row-${created}-manage`);
    await click(`webhook-token-${created}-more`);
    await click(`webhook-token-${created}-revoke`);
    await click('webhook-revoke-confirm');
    expect(computer.setListening.mock.calls).toEqual([
      ['webhook', true],
      ['webhook', false],
    ]);
  });
});

function publishes(writes: readonly Write[]): Record<string, unknown>[] {
  return writes
    .filter((write) => write.operation === 'account.webhook.workflows.publish')
    .map((write) => record(write.input));
}

async function walkToReview(): Promise<void> {
  await click('workflow-webhook-continue');
  await click('workflow-webhook-result-investigate.summary-select');
  await click('workflow-webhook-continue');
  await click('workflow-webhook-continue');
}

describe('workflow webhooks: setup', () => {
  it('Cancel writes nothing and returns to the page', async () => {
    const { host, writes } = harness({ tokens: [], computers: [] });
    await render(connections, desktopWrap(host));
    await click('workflow-webhooks-add');
    expect(byTestId('workflow-webhook-wizard')).not.toBeNull();
    await click('workflow-webhook-back');
    expect(byTestId('workflow-webhook-wizard')).toBeNull();
    expect(writes).toEqual([]);
  });

  it('enables only with consent, then shows the token once with this binding’s example', async () => {
    const { host, writes, reads } = harness({ tokens: [], computers: [] });
    await render(
      <WorkflowWebhooks
        userId="user-1"
        workflow={{ key: WORKFLOW_KEY, name: 'Investigate incident' }}
      >
        {(part) => (
          <>
            {part.rows}
            {part.overlays}
          </>
        )}
      </WorkflowWebhooks>,
      desktopWrap(host),
    );
    // The Trigger tab reads only its exact workflow's bindings.
    expect(
      reads.find((read) => read.operation === 'account.webhook.workflows.read')
        ?.input,
    ).toEqual({ workflowKey: WORKFLOW_KEY });
    expect(byTestId('trigger-workflow-webhooks-empty')?.textContent).toBe(
      'No webhooks yet.',
    );
    await click('trigger-workflow-webhooks-add');
    // The workflow is fixed; the computer defaults to this one, read live.
    expect(byTestId('workflow-webhook-fixed-workflow')?.textContent).toContain(
      'Investigate incident',
    );
    expect(
      reads.find(
        (read) => read.operation === 'account.webhook.workflows.catalog.read',
      )?.input,
    ).toEqual({ remoteId: THIS_COMPUTER.remoteId });
    await walkToReview();
    expect(byTestId('workflow-webhook-review')?.textContent).toContain(
      'incidentUrl supplied by request',
    );
    const enable = byTestId('workflow-webhook-enable');
    expect(enable?.hasAttribute('disabled')).toBe(true);
    await click('workflow-webhook-enable');
    expect(publishes(writes)).toEqual([]);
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
        outputs: {
          summary: {
            jobId: 'investigate',
            output: 'summary',
            decode: 'string',
            required: true,
          },
        },
        queue: { busy: 'queue', offline: 'refuse', deadlineMs: 3_600_000 },
      },
    });
    expect(published?.bindingId).toBeUndefined();
    expect(byTestId('workflow-webhook-enabled')).not.toBeNull();
    await type('workflow-webhook-token-name', 'Incident automation');
    await click('workflow-webhook-enabled-create-token');
    expect(writes.at(-1)).toEqual({
      operation: 'account.webhook.workflows.tokens.create',
      input: { bindingId: BINDING, name: 'Incident automation' },
    });
    expect(byTestId('workflow-webhook-token-secret')?.textContent).toBe(SECRET);
    const example = byTestId('workflow-webhook-example')?.textContent ?? '';
    expect(example).toContain(
      `curl -X POST https://web.test/api/v1/webhook/workflows/${BINDING}/runs`,
    );
    expect(example).toContain('Idempotency-Key');
    expect(example).toContain('"incidentUrl"');
    expect(example).not.toContain(SECRET);
    await click('workflow-webhook-token-done');
    expect(document.body.innerHTML).not.toContain(SECRET);
    // The new binding is listed under its workflow with its state.
    expect(
      byTestId(`workflow-webhook-binding-${BINDING}-state`)?.textContent,
    ).toBe('Enabled');
  });

  it('a retried publication reuses its key, so it completes one binding', async () => {
    const h = harness({ tokens: [], computers: [] });
    h.refuseNextPublish();
    await render(connections, desktopWrap(h.host));
    await click('workflow-webhooks-add');
    // Connections picks the workflow; this computer's catalog has one.
    const select = byTestId('workflow-webhook-workflow');
    await act(async () => {
      select?.click();
      await Promise.resolve();
    });
    await flush();
    const option = Array.from(
      document.querySelectorAll('[role="option"]'),
    ).find((each) => each.textContent?.includes('Investigate incident'));
    await act(async () => {
      if (option instanceof HTMLElement) option.click();
      await Promise.resolve();
    });
    await flush();
    await walkToReview();
    await check('workflow-webhook-consent');
    await click('workflow-webhook-enable');
    expect(byTestId('workflow-webhook-wizard')?.textContent).toContain(
      'That computer is offline',
    );
    await click('workflow-webhook-enable');
    const [first, second] = publishes(h.writes);
    expect(first?.publicationKey).toEqual(second?.publicationKey);
    expect(second?.bindingId).toBe(BINDING);
    expect(byTestId('workflow-webhook-enabled')).not.toBeNull();
  });
});

describe('workflow webhooks: manage from either entry point', () => {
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

  it('lists the same binding in both and refreshes both after a write', async () => {
    const h = harness(
      { tokens: [], computers: [] },
      {
        available: true,
        bindings: [
          binding('enabled'),
          binding('enabled', {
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
          }),
        ],
        computers: [THIS_COMPUTER],
      },
    );
    await render(
      <>
        {connections}
        {trigger}
      </>,
      desktopWrap(h.host),
    );
    // Connections lists both; the Trigger tab only its exact workflow's.
    expect(
      byTestId('workflow-webhooks-items')?.querySelectorAll(
        '[data-testid^="workflow-webhook-binding-"][data-testid$="-manage"]',
      ).length,
    ).toBe(2);
    const triggerHost = byTestId('trigger-host');
    expect(
      triggerHost?.querySelectorAll(
        '[data-testid^="workflow-webhook-binding-"][data-testid$="-manage"]',
      ).length,
    ).toBe(1);
    const readsBefore = h.reads.filter(
      (read) => read.operation === 'account.webhook.workflows.read',
    ).length;
    const manage = triggerHost?.querySelector(
      `[data-testid="workflow-webhook-binding-${BINDING}-manage"]`,
    );
    await act(async () => {
      if (manage instanceof HTMLElement) manage.click();
      await Promise.resolve();
    });
    await flush();
    expect(byTestId('workflow-webhook-manage-facts')?.textContent).toContain(
      BINDING,
    );
    await click('workflow-webhook-disable');
    expect(h.writes).toEqual([]);
    await click('workflow-webhook-disable-confirm');
    expect(h.writes).toEqual([
      {
        operation: 'account.webhook.workflows.disable',
        input: { bindingId: BINDING },
      },
    ]);
    // Both views read again, and both show the disabled state.
    expect(
      h.reads.filter(
        (read) => read.operation === 'account.webhook.workflows.read',
      ).length,
    ).toBeGreaterThanOrEqual(readsBefore + 2);
    expect(
      Array.from(
        document.querySelectorAll(
          `[data-testid="workflow-webhook-binding-${BINDING}-state"]`,
        ),
      ).map((each) => each.textContent),
    ).toEqual(['Disabled', 'Disabled']);
  });

  it('approves a changed workflow as a new revision that keeps its fixed values', async () => {
    const h = harness(
      { tokens: [], computers: [] },
      {
        available: true,
        bindings: [
          binding('needs_review', {
            fixedInputNames: ['service'],
            currentDefinitionRevision: 'cccccccccccccccc',
          }),
        ],
        computers: [THIS_COMPUTER],
      },
    );
    await render(connections, desktopWrap(h.host));
    expect(
      byTestId(`workflow-webhook-binding-${BINDING}-state`)?.textContent,
    ).toBe('Needs review');
    expect(
      byTestId(`workflow-webhook-binding-${BINDING}-manage`)?.textContent,
    ).toBe('Manage');
    await click(`workflow-webhook-binding-${BINDING}-manage`);
    await click('workflow-webhook-review-changes');
    expect(byTestId('workflow-webhook-changes')).not.toBeNull();
    await click('workflow-webhook-approve-revision');
    expect(publishes(h.writes)).toEqual([]);
    await check('workflow-webhook-changes-consent');
    await click('workflow-webhook-approve-revision');
    const [approved] = publishes(h.writes);
    expect(approved).toMatchObject({
      bindingId: BINDING,
      definitionRevision: 'aaaaaaaaaaaaaaaa',
      retainedFixed: ['service'],
      consent: true,
    });
    expect(record(record(approved?.config).inputs).fixed).toEqual({});
  });

  it('a run link opens its binding in Connections', async () => {
    const h = harness(
      { tokens: [], computers: [] },
      {
        available: true,
        bindings: [binding('enabled')],
        computers: [THIS_COMPUTER],
      },
      `workflowWebhook=${BINDING}&run=77777777-7777-4777-8777-777777777777`,
    );
    await render(connections, desktopWrap(h.host));
    expect(byTestId('workflow-webhook-manage-facts')?.textContent).toContain(
      BINDING,
    );
    expect(h.writes).toEqual([]);
  });
});

describe('this computer is set up first, the same way for every channel (CAN-9002)', () => {
  const SET_UP_REMOTE = '44444444-4444-4444-8444-444444444444';

  /** A promise the test settles, to see what waits on it. */
  function deferred<T>(): {
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
  } {
    let resolve: (value: T) => void = () => undefined;
    const promise = new Promise<T>((settle) => {
      resolve = settle;
    });
    return { promise, resolve };
  }

  /** A fresh desktop: no relay device yet, nothing listening, a setup port. */
  function freshDesktop(
    prepare: MessagingThisComputerState['prepare'],
  ): MessagingThisComputerState & { setListening: jest.Mock } {
    return {
      deviceId: null,
      listening: () => false,
      setListening: jest.fn(() => Promise.resolve()),
      prepare,
    };
  }

  function telegramHarness(): Harness & { readonly opened: jest.Mock } {
    const writes: { operation: string; input: unknown }[] = [];
    const base = harness({ tokens: [], computers: [] });
    const data = {
      available: true,
      unavailableReason: null,
      botUsername: 'CanopyBot',
      links: [],
      // Not set up for agents anywhere yet.
      computers: [],
    };
    const client = {
      read: (operation: string): Promise<unknown> =>
        operation === 'account.telegram.link.read'
          ? Promise.resolve(data)
          : Promise.reject(new Error(`unexpected read ${operation}`)),
      write: (operation: string, input: unknown): Promise<unknown> => {
        writes.push({ operation, input });
        return Promise.resolve({
          ok: true,
          url: 'https://t.me/CanopyBot?start=token',
          expiresAt: '2026-12-04T12:10:00.000Z',
        });
      },
    };
    const opened = jest.fn();
    const navigation = { openExternal: opened };
    return {
      ...base,
      writes,
      opened,
      host: {
        ...base.host,
        client,
        useNavigation: () => navigation,
      } as unknown as SettingsUiHost,
    };
  }

  it('creates a webhook token on a fresh desktop only once this computer is ready', async () => {
    const { host, writes } = harness({ tokens: [], computers: [] });
    const ready = deferred<{ ok: true; remoteId: string }>();
    const prepare = jest.fn(() => ready.promise);
    const computer = freshDesktop(prepare);
    await render(connections, desktopWrap(host, computer));
    await click('webhook-create');
    // Not set up for agents yet, and still the choice, first.
    expect(byTestId('webhook-create-no-computer')).toBeNull();
    expect(byTestId('webhook-create-computer')?.textContent).toContain(
      'This computer',
    );
    await type('webhook-create-name', 'Shortcuts');
    await click('webhook-create-submit');
    expect(prepare.mock.calls).toEqual([['webhook']]);
    // Nothing is created while the setup runs.
    expect(writes).toEqual([]);
    await act(async () => {
      ready.resolve({ ok: true, remoteId: SET_UP_REMOTE });
      await Promise.resolve();
    });
    await flush();
    expect(writes).toEqual([
      {
        operation: 'account.webhook.tokens.create',
        input: { name: 'Shortcuts', remoteId: SET_UP_REMOTE },
      },
    ]);
    expect(byTestId('webhook-created-token')?.textContent).toBe(SECRET);
    // The setup turned listening on for the webhook; nothing else does.
    expect(computer.setListening).not.toHaveBeenCalled();
  });

  it('creates nothing and says why when this computer could not be set up', async () => {
    const { host, writes } = harness({ tokens: [], computers: [] });
    const prepare = jest.fn(() =>
      Promise.resolve({
        ok: false as const,
        reason: 'hosted_pairing_busy' as const,
      }),
    );
    await render(connections, desktopWrap(host, freshDesktop(prepare)));
    await click('webhook-create');
    await type('webhook-create-name', 'Shortcuts');
    await click('webhook-create-submit');
    expect(writes).toEqual([]);
    expect(byTestId('webhook-create-dialog')?.textContent).toContain(
      'Another pairing is in progress. Try again in a moment.',
    );
  });

  it('sets an already set-up desktop up again before its token, which repairs it when needed', async () => {
    const { host, writes } = harness({
      tokens: [],
      computers: [THIS_COMPUTER, STUDIO],
    });
    const prepare = jest.fn(() =>
      Promise.resolve({ ok: true as const, remoteId: THIS_COMPUTER.remoteId }),
    );
    await render(
      connections,
      desktopWrap(host, {
        deviceId: THIS_DEVICE,
        listening: () => true,
        prepare,
      }),
    );
    await click('webhook-create');
    // Listed once, by name, not twice.
    expect(
      byTestId('webhook-create-computer')?.textContent?.match(/This computer/g),
    ).toHaveLength(1);
    await type('webhook-create-name', 'Shortcuts');
    await click('webhook-create-submit');
    expect(prepare.mock.calls).toEqual([['webhook']]);
    expect(writes).toEqual([
      {
        operation: 'account.webhook.tokens.create',
        input: { name: 'Shortcuts', remoteId: THIS_COMPUTER.remoteId },
      },
    ]);
  });

  it('makes the Telegram link on a fresh desktop only once this computer is ready', async () => {
    const { host, writes } = telegramHarness();
    const ready = deferred<{ ok: true; remoteId: string }>();
    const prepare = jest.fn(() => ready.promise);
    const computer = freshDesktop(prepare);
    await render(
      <MessagingAppsSettings userId="user-1" channels={['telegram']} />,
      desktopWrap(host, computer),
    );
    await click('telegram-link-connect');
    expect(byTestId('telegram-link-connect-computer')?.textContent).toContain(
      'This computer',
    );
    await click('telegram-link-connect-confirm');
    expect(prepare.mock.calls).toEqual([['telegram']]);
    expect(writes).toEqual([]);
    await act(async () => {
      ready.resolve({ ok: true, remoteId: SET_UP_REMOTE });
      await Promise.resolve();
    });
    await flush();
    expect(writes).toEqual([
      {
        operation: 'account.telegram.link.start',
        input: { remoteId: SET_UP_REMOTE },
      },
    ]);
    expect(byTestId('telegram-link-finish-dialog')).not.toBeNull();
    expect(computer.setListening).not.toHaveBeenCalled();
  });

  it('makes no Telegram link and says why when this computer could not be set up', async () => {
    const { host, writes } = telegramHarness();
    const prepare = jest.fn(() => Promise.reject(new Error('bridge gone')));
    await render(
      <MessagingAppsSettings userId="user-1" channels={['telegram']} />,
      desktopWrap(host, freshDesktop(prepare)),
    );
    await click('telegram-link-connect');
    await click('telegram-link-connect-confirm');
    expect(writes).toEqual([]);
    expect(byTestId('telegram-link-connect-dialog')?.textContent).toContain(
      "Couldn't pair this computer. Try again.",
    );
  });

  it('makes nothing when the dialog closes while this computer is set up', async () => {
    const webhook = harness({ tokens: [], computers: [] });
    const ready = deferred<{ ok: true; remoteId: string }>();
    await render(
      connections,
      desktopWrap(
        webhook.host,
        freshDesktop(() => ready.promise),
      ),
    );
    await click('webhook-create');
    await type('webhook-create-name', 'Shortcuts');
    await click('webhook-create-submit');
    await click('webhook-create-cancel');
    await act(async () => {
      ready.resolve({ ok: true, remoteId: SET_UP_REMOTE });
      await Promise.resolve();
    });
    await flush();
    expect(webhook.writes).toEqual([]);
    expect(byTestId('webhook-created-dialog')).toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    const telegram = telegramHarness();
    const linked = deferred<{ ok: true; remoteId: string }>();
    await render(
      <MessagingAppsSettings userId="user-1" channels={['telegram']} />,
      desktopWrap(
        telegram.host,
        freshDesktop(() => linked.promise),
      ),
    );
    await click('telegram-link-connect');
    await click('telegram-link-connect-confirm');
    await click('telegram-link-connect-cancel');
    await act(async () => {
      linked.resolve({ ok: true, remoteId: SET_UP_REMOTE });
      await Promise.resolve();
    });
    await flush();
    expect(telegram.writes).toEqual([]);
    expect(telegram.opened).not.toHaveBeenCalled();
    expect(byTestId('telegram-link-finish-dialog')).toBeNull();
  });

  it('offers no setup where the host does not run on a computer (web)', async () => {
    const { host, writes } = harness({ tokens: [], computers: [] });
    await render(
      connections,
      desktopWrap(host, { deviceId: null, listening: () => null }),
    );
    await click('webhook-create');
    expect(byTestId('webhook-create-no-computer')).not.toBeNull();
    expect(byTestId('webhook-create-submit')?.hasAttribute('disabled')).toBe(
      true,
    );
    expect(writes).toEqual([]);
  });
});

// The shared background output dialog (CAN-8752 part 2b). It lives in this
// file because this is @canopy/ui-app's DOM golden; it pins how the dialog
// treats a host's output read, which a paired desktop window makes on
// another computer.
describe('the background output dialog drops output its host withholds (CAN-8752)', () => {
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
  const modal = (actions: BackgroundTaskHostActions): JSX.Element => (
    <BackgroundTaskDetailModal
      task={task}
      actions={actions}
      onClose={() => undefined}
    />
  );
  const shown = (): string => document.body.textContent ?? '';

  it('clears output it already showed once a re-read finds the host withholds it, as for a forgotten chat', async () => {
    let detail: BackgroundTaskDetail = {
      outputSource: 'row-1',
      outputGeneration: 'first',
    };
    const replies: BackgroundTaskFullOutput[] = [
      { lines: ['deploy token [secret:API_TOKEN]'], truncated: false },
      { lines: [], truncated: false, unavailable: true },
    ];
    const actions = (): BackgroundTaskHostActions => ({
      getDetail: () => detail,
      readFullOutput: () => {
        const reply = replies.shift();
        return reply
          ? Promise.resolve(reply)
          : Promise.reject(new Error('no reply'));
      },
    });
    await render(modal(actions()), (children) => <>{children}</>);
    expect(shown()).toContain('deploy token [secret:API_TOKEN]');
    detail = { ...detail, outputGeneration: 'second' };
    await render(modal(actions()), (children) => <>{children}</>);
    expect(shown()).not.toContain('deploy token');
    expect(shown()).toContain('No output available');
    expect(shown()).not.toContain('Showing captured output only');
  });

  it('shows a line that ends inside an escape sequence without it, and the lines after it, each cut to a bound (CAN-9783)', async () => {
    const actions: BackgroundTaskHostActions = {
      getDetail: () => ({ outputSource: 'row-1', outputGeneration: 'first' }),
      readFullOutput: () =>
        Promise.resolve({
          lines: [
            'link \u001b]8;;https://example.test',
            'plain after',
            'y'.repeat(70_000),
          ],
          truncated: false,
        }),
    };
    await render(modal(actions), (children) => <>{children}</>);
    expect(shown()).toContain('link');
    expect(shown()).not.toContain('example.test');
    expect(shown()).toContain('plain after');
    expect(shown()).toContain(`${'y'.repeat(65_536)}\u2026`);
    expect(shown()).not.toContain('y'.repeat(65_537));
  });

  it('keeps the newest lines within 4,000,000 characters (CAN-9783)', async () => {
    const actions: BackgroundTaskHostActions = {
      getDetail: () => ({ outputSource: 'row-1', outputGeneration: 'first' }),
      readFullOutput: () =>
        Promise.resolve({
          lines: Array.from(
            { length: 5 },
            (_, index) => `${index}${'z'.repeat(999_999)}`,
          ),
          truncated: false,
        }),
    };
    await render(modal(actions), (children) => <>{children}</>);
    expect(shown()).not.toContain('0zzz');
    for (const index of [1, 2, 3, 4]) expect(shown()).toContain(`${index}zzz`);
    // A newest line over the cap alone keeps the end a row shows whole.
    await render(
      modal({
        getDetail: () => ({
          outputSource: 'row-1',
          outputGeneration: 'second',
        }),
        readFullOutput: () =>
          Promise.resolve({
            lines: [`${'w'.repeat(4_100_000)}newest end`],
            truncated: false,
          }),
      }),
      (children) => <>{children}</>,
    );
    expect(shown()).toContain('wnewest end');
  });

  it('holds nothing AnsiUp would keep from a line, and resets a cut line (CAN-9783)', async () => {
    const actions: BackgroundTaskHostActions = {
      getDetail: () => ({ outputSource: 'row-1', outputGeneration: 'first' }),
      readFullOutput: () =>
        Promise.resolve({
          lines: [
            'open \u001b]8;;https://a.test\u0007label',
            'paren \u001b(',
            `\u001b[31m${'r'.repeat(70_000)}\u001b[0m`,
            'after all',
          ],
          truncated: false,
        }),
    };
    await render(modal(actions), (children) => <>{children}</>);
    // A link whose closer never comes, and ESC with one character after it.
    expect(shown()).not.toContain('a.test');
    expect(shown()).not.toContain('\u001b(');
    // The colour a cut line set ends with it.
    expect(shown()).toContain('\u2026\u001b[0m');
    expect(shown()).toContain('after all');
  });

  it("applies a hidden tail's colour codes apart, so the first row shown keeps its text (CAN-9783)", async () => {
    const hidden = Array.from({ length: 20_000 }, () => '\u001b[32mok');
    await render(
      <AnsiOutput
        lines={[...hidden, 'first shown', 'last']}
        maxRenderLines={2}
      />,
      (children) => <>{children}</>,
    );
    expect(shown()).toContain('first shown');
    expect(shown()).not.toContain('\u2026');
  });

  it('stops loading when the output source goes before its first read answers, as when its computer drops off', async () => {
    let detail: BackgroundTaskDetail = {
      outputSource: 'row-1',
      outputGeneration: 'first',
    };
    const actions = (): BackgroundTaskHostActions => ({
      getDetail: () => detail,
      readFullOutput: () => new Promise<BackgroundTaskFullOutput>(() => {}),
    });
    await render(modal(actions()), (children) => <>{children}</>);
    expect(shown()).toContain('Loading output');
    detail = { outputGeneration: 'first' };
    await render(modal(actions()), (children) => <>{children}</>);
    expect(shown()).not.toContain('Loading output');
    expect(shown()).toContain('No output available');
  });
});
