/** @jest-environment jsdom */
/**
 * CAN-8615: with Bots on, work a person sends to a custom Bot names that
 * Bot everywhere, never the Orchestrator, and no form asks for a raw Bot id.
 * The schedule form's "Runs in" line names the picked Bot, the workflow
 * Run dialog shows a Bot input as the Bot picker and starts it on the
 * Orchestrator, and a custom Bot chat's alert is titled with the Bot's name.
 * The schedule Designer's Start chat card names the picked Bot too, and
 * follows the pick as it changes (CAN-8715).
 * A custom Bot the window cannot name (Bots off, or deleted) is "a Bot".
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { BotsSnapshot } from '@canopy/app-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  BotIdentityDirectoryProvider,
  createBotIdentityDirectory,
} from '@canopy/ui-shared';
import type { AutomationAction } from '@canopy/desktop-shared/types';
import type { PipelineInputDef } from '@canopy/execution-engine/types/pipeline';
import { AutomationAuthorTargetRequirement } from '@/components/automations/AutomationAuthorTargetRequirement';
import {
  emptyFormState,
  type FormState,
} from '@/components/automations/form/automationFormState';
import { useAutomationActionCard } from '@/components/workflows/edit/useAutomationActionCard';
import { PipelineTriggerBotInputField } from '@/components/activity/PipelineTriggerBotInputField';
import { seedInitialInputValues } from '@/lib/pipelineTriggerInputs';
import { useLabsExperimentsStore } from '@/stores/labsExperimentsStore';
import { BotChatNamesSync } from '@/components/bots/BotChatNamesSync';
import {
  getChatToastAttribution,
  getUnreadChatToastContext,
} from '@/stores/chat/notifications';

const BOT_ID: BotId = 'bot_01m8s1g2qf0nex3ns0tne8ac24';
const GONE_BOT_ID: BotId = 'bot_01m8s1g2qf0nex3ns0tne8ac25';
const NOW = '2026-12-01T16:00:00.000Z';

const releaseLead = {
  botId: BOT_ID,
  kind: 'custom',
  name: 'Release Lead',
  description: null,
  glyph: { kind: 'default' },
  pins: [],
  showInSidebar: true,
  pinnedToTop: false,
  primaryChatId: '85d86537-0000-4000-8000-000000000001',
  primaryRevision: 1,
  createdAt: NOW,
  updatedAt: NOW,
  revision: 1,
  deletedAt: null,
} as const;

const readySnapshot: BotsSnapshot = {
  status: 'ready',
  bots: [releaseLead],
} as unknown as BotsSnapshot;

let botsSnapshot: BotsSnapshot = readySnapshot;

jest.mock('@canopy/app-state/bots', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@canopy/app-state/bots',
  );
  return {
    ...actual,
    useSharedBotsSnapshot: (): BotsSnapshot => botsSnapshot,
  };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(node: ReactNode): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
  return container;
}

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
  botsSnapshot = readySnapshot;
});

beforeAll(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom has no canvas; a Bot glyph's color probe then reads no theme.
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

function askAction(botId?: BotId): AutomationAction {
  const action: AutomationAction = {
    type: 'app_advisor_prompt',
    prompt: 'Reply with the single word: ready',
    ...(botId !== undefined ? { botId } : {}),
  };
  return action;
}

function runsInLine(action: AutomationAction): string {
  const view = render(
    <BotIdentityDirectoryProvider
      directory={createBotIdentityDirectory([releaseLead])}
    >
      <AutomationAuthorTargetRequirement
        action={action}
        installed={false}
        onChange={(): void => undefined}
      />
    </BotIdentityDirectoryProvider>,
  );
  return (
    view.querySelector('[data-testid="automation-summary-runs-in"] p')
      ?.textContent ?? ''
  );
}

describe('the schedule form names the picked Bot', () => {
  it('reads "Runs in Release Lead" once Release Lead is picked', () => {
    expect(runsInLine(askAction(BOT_ID))).toBe('Runs in Release Lead');
  });

  it('still reads "Runs in Orchestrator" for the Orchestrator', () => {
    expect(runsInLine(askAction())).toBe('Runs in Orchestrator');
  });

  it('reads "Runs in a Bot" for a Bot the window cannot name', () => {
    expect(runsInLine(askAction(GONE_BOT_ID))).toBe('Runs in a Bot');
  });
});

function StartChatCardDetail({
  state,
}: {
  readonly state: FormState;
}): ReactNode {
  const card = useAutomationActionCard(state, null, []);
  return <span data-testid="card-detail">{card.detail}</span>;
}

function designerDraft(botId: string): FormState {
  return {
    ...emptyFormState(),
    prompt: 'Reply with the single word: ok',
    botId,
  };
}

describe("the schedule Designer's Start chat card names the picked Bot", () => {
  const directory = createBotIdentityDirectory([releaseLead]);
  const cardDetail = (view: HTMLDivElement): string =>
    view.querySelector('[data-testid="card-detail"]')?.textContent ?? '';

  it('names Release Lead once picked, and the Orchestrator again after', () => {
    const view = render(
      <BotIdentityDirectoryProvider directory={directory}>
        <StartChatCardDetail state={designerDraft(BOT_ID)} />
      </BotIdentityDirectoryProvider>,
    );
    expect(cardDetail(view)).toBe('Release Lead');
    act(() => {
      root?.render(
        <BotIdentityDirectoryProvider directory={directory}>
          <StartChatCardDetail state={designerDraft(APP_ADVISOR_BOT_ID)} />
        </BotIdentityDirectoryProvider>,
      );
    });
    expect(cardDetail(view)).toBe('Orchestrator');
  });

  it('reads Orchestrator with no custom Bot picked', () => {
    const view = render(
      <BotIdentityDirectoryProvider directory={directory}>
        <StartChatCardDetail state={designerDraft('')} />
      </BotIdentityDirectoryProvider>,
    );
    expect(cardDetail(view)).toBe('Orchestrator');
  });

  it('reads "a Bot" for a Bot the window cannot name', () => {
    const view = render(
      <BotIdentityDirectoryProvider directory={directory}>
        <StartChatCardDetail state={designerDraft(GONE_BOT_ID)} />
      </BotIdentityDirectoryProvider>,
    );
    expect(cardDetail(view)).toBe('a Bot');
  });
});

describe('the workflow Run dialog never asks for a raw Bot id', () => {
  const defs: Record<string, PipelineInputDef> = {
    bot_id: { type: 'string', required: true },
    topic: { type: 'string' },
  };

  it('starts an empty Bot input on the Orchestrator, so the run sends it', () => {
    const values = seedInitialInputValues(defs, undefined, new Set(['bot_id']));
    expect(values.bot_id).toBe(APP_ADVISOR_BOT_ID);
    expect(values.topic).toBe('');
  });

  it('keeps the Bot a caller seeded', () => {
    const values = seedInitialInputValues(
      defs,
      { bot_id: BOT_ID },
      new Set(['bot_id']),
    );
    expect(values.bot_id).toBe(BOT_ID);
  });

  it('shows the Bot input as the Bot picker with the picked Bot named', () => {
    const view = render(
      <PipelineTriggerBotInputField
        name="bot_id"
        value={BOT_ID}
        onChange={(): void => undefined}
        disabled={false}
      />,
    );
    const picker = view.querySelector(
      '[data-testid="trigger-input-bot-bot_id"]',
    );
    expect(picker?.textContent).toContain('Release Lead');
    expect(view.querySelector('input#trigger-input-bot_id')).toBeNull();
  });
});

describe("a custom Bot chat's alert is titled with that Bot", () => {
  const botProjectId = projectIdForBotId(BOT_ID);

  function labsBots(enabled: boolean): void {
    useLabsExperimentsStore.setState({
      hydrated: true,
      snapshot: {
        generation: 1,
        revision: 1,
        scope: 'local',
        ready: true,
        choicesReady: true,
        earlyAccessEnabled: true,
        updatedAt: NOW,
        experiments: [{ id: BOTS_EXPERIMENT_ID, enabled }],
      } as never,
    });
  }

  // The main window's mount: its Bot identity directory, mirrored for its
  // alerts. No Bot write admission: only the Bot window admits writes, and
  // the main window raises these alerts while the Orchestrator floats or
  // docks there.
  function mountMainWindowNames(
    bots: Parameters<typeof createBotIdentityDirectory>[0],
  ): void {
    render(
      <BotIdentityDirectoryProvider
        directory={createBotIdentityDirectory(bots)}
      >
        <BotChatNamesSync />
      </BotIdentityDirectoryProvider>,
    );
  }

  beforeEach(() => {
    labsBots(true);
  });

  function alertFor(projectId: string): string {
    return getUnreadChatToastContext({
      projectId,
      worktreeId: 'home',
      chatId: '894fc9eb-0000-4000-8000-000000000001',
      chatTitle: 'Reply with the single word: ready',
      reason: 'activity',
      agentResponsePreview: 'ready',
    }).message;
  }

  it('names Release Lead, not the Orchestrator, in the main window', () => {
    mountMainWindowNames([releaseLead]);
    expect(alertFor(botProjectId)).toBe(
      'Release Lead: Reply with the single word: ready: ready',
    );
    const { meta } = getChatToastAttribution({
      projectId: botProjectId,
      worktreeId: 'home',
      chatId: '894fc9eb-0000-4000-8000-000000000001',
    });
    expect(meta.workspaceName).toBe('Release Lead');
    expect(meta.title).toBe('Release Lead');
  });

  it("keeps the Orchestrator's own chats named Orchestrator", () => {
    mountMainWindowNames([releaseLead]);
    expect(alertFor(APP_ADVISOR_PROJECT_ID)).toBe(
      'Orchestrator: Reply with the single word: ready: ready',
    );
  });

  it('names a deleted Bot "a Bot", never the Orchestrator', () => {
    mountMainWindowNames([{ ...releaseLead, deletedAt: NOW }]);
    expect(alertFor(botProjectId)).toBe(
      'A Bot: Reply with the single word: ready: ready',
    );
  });

  it('names a Bot "a Bot" while Bots is off in Labs', () => {
    mountMainWindowNames([releaseLead]);
    labsBots(false);
    expect(alertFor(botProjectId)).toBe(
      'A Bot: Reply with the single word: ready: ready',
    );
  });
});
