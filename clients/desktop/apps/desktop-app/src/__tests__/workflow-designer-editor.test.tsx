/** @jest-environment jsdom */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  Pipeline,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import { serializePipelineDocument } from '@canopy/pipeline-interop/serialize-pipeline';

jest.mock('@/hooks/useShareAccess', () => ({
  useShareAccess: (): object => ({
    requestShare: (): undefined => undefined,
    shareGateModal: null,
  }),
}));
jest.mock('../renderer/src/hooks/useCurrentUiStateReporter', () => ({
  useCurrentUiStateReporter: (): undefined => undefined,
}));
jest.mock('../renderer/src/components/pipeline/SharePipelineModal', () => ({
  SharePipelineModal: (): null => null,
}));
jest.mock('@/lib/navigation/settings-destinations', () => ({
  openCloudAccountSettings: (): undefined => undefined,
}));
jest.mock('@/client/interface-tools-client', () => ({
  contributeInterfaceTools: (): (() => void) => (): undefined => undefined,
}));
// The model picker reads the account's models over IPC, which jsdom lacks;
// an Ask an agent step's Setup mounts it (CAN-7836 phase 03).
jest.mock('@/components/chat/ModelPicker', () => ({
  ModelPicker: (): null => null,
}));

import {
  usePipelineEditorSession,
  type PipelineEditorSession,
} from '../renderer/src/components/pipeline/usePipelineEditorSession';
import { PipelineEditorBody } from '../renderer/src/components/pipeline/PipelineEditorBody';
import {
  ACTION_SETUP_SPECS,
  ASK_AN_AGENT_TOOLS_LABELS,
  readActionSetupValue,
  readAskAnAgentSetup,
  workflowSetupLayout,
  workflowStepCardKey,
} from '@canopy/ui-app/workflows';
import { WorkflowDesigner, builtinActionId } from '@canopy/ui-app/workflows';
import {
  projectWorkflowStack,
  type WorkflowStackNode,
} from '@canopy/pipeline-interop/workflow-designer';
import {
  initClaudeModels,
  initCodexModels,
  initModelAliases,
} from '@canopy/execution-engine/model-catalog';
import { parseModelPackageConfig } from '@canopy/desktop-shared/model-config';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import {
  botScheduleRows,
  type BotScheduleRow,
  type BotScheduleSource,
} from '@canopy/protocol/bots/bot-schedules';
import {
  BotSchedulePresetPicker,
  BotSchedulesPanel,
  BotTriggersPanel,
  NewBotDialog,
  type BotScheduleActions,
  type BotSchedulesPanelProps,
  type BotTriggersPanelProps,
} from '@canopy/ui-app/bots';
import type {
  BotsClient,
  BotsNewBotRequest,
  BotsNewBotResult,
  BotsSnapshot,
} from '@canopy/app-core';
import { renderBotTemplateInstructions } from '@canopy/app-core/bots';
import { useNewBotDialog } from '@canopy/app-state/bots';
import {
  BOT_TEMPLATES,
  botTemplate,
  botTemplateProvenance,
  type BotTemplateRef,
} from '@canopy/protocol/bots/bot-templates';
import {
  EMPTY_BOT_TRIGGER_SETTINGS,
  type BotTriggerChange,
} from '@canopy/protocol/bots/bot-triggers';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { buildTimeSlotOptions } from '../renderer/src/lib/timeSlotOptions';
import { scheduleTimeZoneNote } from '../renderer/src/lib/scheduleRunsIn';
import { designerCardLines } from '../renderer/src/lib/designerCardLines';
import { getDraftValidation } from '../renderer/src/lib/pipelineEditor';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
// The editor opens in Flow, whose canvas measures itself; jsdom cannot.
Reflect.set(
  globalThis,
  'ResizeObserver',
  class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  },
);

/**
 * Each card's step type, in the order the designer numbers its cards: a
 * step's action, a script, or an empty job. A task label can cover several
 * actions (the hello-world samples are all "Sample step").
 */
function cardTypes(
  nodes: readonly WorkflowStackNode[],
  types: string[] = [],
): string[] {
  for (const node of nodes) {
    if (node.kind === 'step') {
      types.push(
        node.uses !== undefined
          ? (builtinActionId(node.uses) ?? node.uses)
          : node.script
            ? 'run'
            : 'step',
      );
    } else if (node.kind === 'empty-job') types.push('empty-job');
    else if (node.kind === 'parallel')
      for (const column of node.columns) cardTypes(column.nodes, types);
    else if (node.kind === 'paths')
      for (const path of node.paths) cardTypes(path.nodes, types);
    else
      for (const layer of node.layers)
        for (const job of layer) cardTypes(job.nodes, types);
  }
  return types;
}

const ROOT = resolve(__dirname, '../../../..');
const CORPUS_DIRS = [
  'packages/desktop-shared/resources/pipelines',
  'example-pipelines',
];

/** Brand tokens rendered as for the canopy brand, as the corpus golden does. */
function renderBrandTokens(text: string): string {
  return text
    .replaceAll('{{BRAND_EXPRESSION_ROOT}}', 'canopy')
    .replaceAll('{{BRAND_REPORT_ACTION_ID}}', 'pipeline-report')
    .replaceAll('{{BRAND_OUTPUT_VARIABLE_NAME}}', 'brandOutput')
    .replace(/\{\{BRAND_[A-Z_]+\}\}/g, 'BRAND');
}

/**
 * The bundled model catalog, as the app loads it at startup: the corpus
 * names its models by these aliases (`opus`), which draft validation reads.
 */
const MODEL_CONFIG = parseModelPackageConfig(
  JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')),
);
beforeAll(() => {
  initModelAliases(MODEL_CONFIG.modelAliases);
  initClaudeModels(MODEL_CONFIG.claudeModels);
  initCodexModels(MODEL_CONFIG.codexModels);
});

const corpus = CORPUS_DIRS.flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map(
      (name) =>
        [
          `${dir}/${name}`,
          renderBrandTokens(readFileSync(join(ROOT, dir, name), 'utf8')),
        ] as const,
    ),
);

function infoFor(pipeline: Pipeline): PipelineInfo {
  return {
    id: 'corpus',
    name: pipeline.name,
    filename: 'corpus.yaml',
    description: '',
    icon: '',
    createdAt: '',
    updatedAt: '',
    triggerTypes: ['dispatch'],
    stepCount: 1,
    revision: 1,
    source: 'user',
    readonly: false,
  };
}

let session: PipelineEditorSession | null = null;
function Harness(): JSX.Element {
  session = usePipelineEditorSession(
    { pipelineId: 'corpus' },
    { bindShortcuts: false },
  );
  return <PipelineEditorBody session={session} />;
}

const current = (): PipelineEditorSession => {
  if (!session) throw new Error('not rendered');
  return session;
};

async function settle(): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
  });
}

describe('workflow designer in the editor (CAN-4224)', () => {
  let root: Root;
  let container: HTMLDivElement;
  const get = jest.fn();
  const save = jest.fn<
    Promise<{ success: boolean; data: PipelineInfo }>,
    [{ content: Pipeline }]
  >();

  beforeEach(() => {
    Object.defineProperty(window, 'pipelines', {
      configurable: true,
      value: { get, save },
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    session = null;
    get.mockReset();
    save.mockReset();
  });

  it('loads the bundled and example corpus', () => {
    expect(corpus.length).toBeGreaterThan(10);
  });

  it.each(corpus)(
    'opens %s in the designer, selects one card of each kind, and saves it unchanged',
    async (_file, text) => {
      // The editor gets its own parse, so nothing it does can reach `pipeline`.
      // It opens an editable copy without the `readonly` marker, as it always
      // has, so that is what an unedited save writes.
      const pipeline = parsePipelineText(text);
      delete pipeline.readonly;
      const info = infoFor(pipeline);
      get.mockResolvedValue({
        success: true,
        data: { content: parsePipelineText(text), info },
      });
      save.mockResolvedValue({ success: true, data: info });
      act(() => {
        root.render(<Harness />);
      });
      await settle();
      expect(current().editor.pipeline).not.toBeNull();

      act(() => {
        current().setMainView('designer');
      });
      expect(
        container.querySelector('[data-testid="workflow-designer"]'),
      ).not.toBeNull();
      // A valid corpus workflow's cards warn about nothing (CAN-7836
      // phase 08): warnings are its draft validation's, and it has none.
      expect(
        container.querySelector(
          '[data-testid="workflow-designer-card-warning"]',
        ),
      ).toBeNull();
      // Selecting a card opens its details panel, which must not edit it,
      // on either of its tabs (CAN-7836). One card of each kind, keyed by
      // its step type and task label: each select renders the whole stack
      // again, so every card of a 69-card workflow took longer than Jest's
      // 5 s on a busy runner (CAN-8361). Every kind is still opened in every
      // workflow.
      const cards = [
        ...container.querySelectorAll<HTMLElement>(
          '[data-testid="workflow-designer-card"]',
        ),
      ];
      const types = cardTypes(projectWorkflowStack(pipeline).nodes);
      expect(types).toHaveLength(cards.length);
      const kinds = new Set<string>();
      let settingsTabs = 0;
      for (const card of cards) {
        const label = (
          card.querySelector('.fg-tertiary')?.textContent ?? ''
        ).replace(/^\d+\.\s*/, '');
        const kind = `${types[Number(card.dataset.workflowCard) - 1]}:${label}`;
        if (kinds.has(kind)) continue;
        kinds.add(kind);
        act(() => card.click());
        expect(
          container.querySelector('[data-testid="workflow-details-panel"]'),
        ).not.toBeNull();
        const settings = container.querySelector<HTMLElement>(
          '[data-testid="workflow-details-panel-tab-settings"]',
        );
        if (settings) {
          settingsTabs += 1;
          act(() => settings.click());
        }
      }
      // Every corpus workflow has a step that isn't a split, with Settings.
      expect(settingsTabs).toBeGreaterThan(0);
      act(() => {
        current().editor.setSelection({ type: 'none' });
      });

      expect(current().editor.isDirty).toBe(false);
      expect(current().editor.canSave).toBe(false);

      await act(async () => {
        await current().editor.save();
      });
      expect(save).toHaveBeenCalledTimes(1);
      const content = save.mock.calls[0]?.[0].content;
      if (!content) throw new Error('nothing saved');
      expect(content).toEqual(pipeline);
      expect(serializePipelineDocument(content)).toBe(
        serializePipelineDocument(pipeline),
      );
    },
  );
});

/**
 * Card lines (CAN-7836 phase 08): a card's detail comes from the reader its
 * Setup panel uses, and its warning only from draft validation.
 */
describe('workflow designer card lines', () => {
  let detailedTotal = 0;
  it.each(corpus)(
    '%s: every detail comes from its panel’s reader, and nothing warns',
    (_file, text) => {
      const pipeline = parsePipelineText(text);
      const lines = designerCardLines(pipeline, getDraftValidation(pipeline));
      let detailed = 0;
      for (const [jobId, job] of Object.entries(pipeline.jobs)) {
        job.steps.forEach((step, stepIndex) => {
          const line = lines.get(workflowStepCardKey(jobId, stepIndex));
          expect(line?.warning).toBeUndefined();
          const detail = line?.detail;
          const layout = workflowSetupLayout(step.uses);
          if (step.run === undefined && layout === null) {
            // No layout: the card keeps its action ref.
            expect(detail).toBeUndefined();
            return;
          }
          if (detail === undefined) return;
          detailed += 1;
          const parts = detail.text.split(' · ');
          const inputs = step.with ?? {};
          if (layout === 'ask-an-agent') {
            const setup = readAskAnAgentSetup(inputs);
            // A model set by an expression is left out.
            if (setup.model.kind === 'other')
              expect(detail.text).not.toContain(setup.model.text);
            if (setup.tools.kind === 'value')
              expect(parts).toContain(
                ASK_AN_AGENT_TOOLS_LABELS[setup.tools.value],
              );
          }
          if (layout === 'action-form') {
            const spec = ACTION_SETUP_SPECS.find(
              (candidate) =>
                candidate.action === builtinActionId(step.uses ?? ''),
            );
            // Each text part is a value its panel's fields read.
            const values = (spec?.fields ?? []).map((field) =>
              readActionSetupValue(field, inputs),
            );
            for (const value of values)
              if (value.kind === 'held')
                expect(parts).not.toContain(value.text.trim());
          }
          // A script names its shell and working directory, as Setup shows them.
          if (step.run !== undefined && step.uses === undefined)
            for (const part of parts)
              expect([
                step.shell,
                `in ${step.working_directory ?? ''}`,
              ]).toContain(part);
        });
      }
      // Counted across the corpus below.
      detailedTotal += detailed;
    },
  );

  it('the corpus draws a detail line for each layout it holds', () => {
    // Per layout: steps that set a field the line names, and those with a line.
    const named = new Map<string, number>();
    const lined = new Map<string, number>();
    for (const [, text] of corpus) {
      const pipeline = parsePipelineText(text);
      const lines = designerCardLines(pipeline, []);
      for (const [jobId, job] of Object.entries(pipeline.jobs))
        job.steps.forEach((step, stepIndex) => {
          const layout =
            step.run !== undefined && step.uses === undefined
              ? 'script'
              : workflowSetupLayout(step.uses);
          if (layout === null) return;
          const inputs = step.with ?? {};
          // A field the line names, set to a value its panel shows (an
          // expression is left out of the line, as it is from the picker).
          const setup = readAskAnAgentSetup(inputs);
          const setsNamedField =
            layout === 'script'
              ? step.shell !== undefined || step.working_directory !== undefined
              : layout === 'ask-an-agent'
                ? [setup.model, setup.thinking, setup.tools].some(
                    (choice) => choice.kind === 'value',
                  )
                : true;
          if (!setsNamedField) return;
          named.set(layout, (named.get(layout) ?? 0) + 1);
          if (lines.get(workflowStepCardKey(jobId, stepIndex))?.detail)
            lined.set(layout, (lined.get(layout) ?? 0) + 1);
        });
    }
    // The corpus holds Ask an agent steps and scripts with a shell.
    expect(named.get('ask-an-agent') ?? 0).toBeGreaterThan(0);
    expect(named.get('script') ?? 0).toBeGreaterThan(0);
    // Every Ask an agent step and script that sets one has its line; every
    // other layout the corpus holds draws at least one.
    for (const layout of ['ask-an-agent', 'script'])
      expect([layout, lined.get(layout) ?? 0]).toEqual([
        layout,
        named.get(layout) ?? 0,
      ]);
    for (const layout of named.keys())
      expect([layout, (lined.get(layout) ?? 0) > 0]).toEqual([layout, true]);
    expect(detailedTotal).toBeGreaterThan(0);
  });

  it('a step that sets no field its line names has no line, on purpose', () => {
    const pipeline = parsePipelineText(`name: plain
on:
  dispatch: {}
jobs:
  main:
    steps:
      - uses: builtin/agent-prompt
        with:
          prompt: Hello
      - run: echo hi
`);
    const lines = designerCardLines(pipeline, getDraftValidation(pipeline));
    expect(lines.get(workflowStepCardKey('main', 0))?.detail).toBeUndefined();
    expect(lines.get(workflowStepCardKey('main', 1))?.detail).toBeUndefined();
  });

  it('a step whose action reference isn’t text has no line and never breaks the Designer', () => {
    const pipeline = parsePipelineText(`name: odd
on:
  dispatch: {}
jobs:
  main:
    steps:
      - uses: 42
      - uses: true
      - uses: {}
      - uses: builtin/agent-prompt
        with:
          model: { name: sonnet }
          permission_preset: [read_only]
          thinking_effort: 7
`);
    const lines = designerCardLines(pipeline, getDraftValidation(pipeline));
    for (const index of [0, 1, 2])
      expect(
        lines.get(workflowStepCardKey('main', index))?.detail,
      ).toBeUndefined();
    expect(lines.get(workflowStepCardKey('main', 3))?.detail).toBeUndefined();
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <WorkflowDesigner
          stack={projectWorkflowStack(pipeline)}
          selection={{ type: 'none' }}
          onClearSelection={(): void => undefined}
          cardLines={lines}
        />,
      );
    });
    expect(
      container.querySelectorAll('[data-testid="workflow-designer-card"]')
        .length,
    ).toBeGreaterThan(0);
    act(() => root.unmount());
    container.remove();
  });

  it('an unknown model warns on its own card, worded for it, and a read-only workflow shows none', () => {
    const pipeline = parsePipelineText(`name: models
on:
  dispatch: {}
jobs:
  main:
    steps:
      - id: known
        uses: builtin/agent-prompt
        with:
          prompt: Hello
          thinking_effort: medium
          permission_preset: read_only
      - id: unknown
        uses: builtin/agent-prompt
        with:
          prompt: Hello
          model: no-such-model
`);
    const lines = designerCardLines(pipeline, getDraftValidation(pipeline));
    expect(lines.get(workflowStepCardKey('main', 0))?.warning).toBeUndefined();
    expect(lines.get(workflowStepCardKey('main', 0))?.detail?.text).toBe(
      'Medium · Read only',
    );
    expect(lines.get(workflowStepCardKey('main', 1))?.warning).toBe(
      '“no-such-model” isn’t a model or model alias this workflow knows.',
    );
    expect(
      designerCardLines(pipeline, []).get(workflowStepCardKey('main', 1))
        ?.warning,
    ).toBeUndefined();
  });

  it('the Designer draws a step’s warning on its own card', () => {
    const pipeline = parsePipelineText(`name: models
on:
  dispatch: {}
jobs:
  main:
    steps:
      - id: known
        uses: builtin/agent-prompt
        with:
          prompt: Hello
      - id: unknown
        uses: builtin/agent-prompt
        with:
          prompt: Hello
          model: no-such-model
`);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <WorkflowDesigner
          stack={projectWorkflowStack(pipeline)}
          selection={{ type: 'none' }}
          onClearSelection={(): void => undefined}
          cardLines={designerCardLines(pipeline, getDraftValidation(pipeline))}
        />,
      );
    });
    const cards = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-testid="workflow-designer-card"]',
      ),
    ];
    const warned = cards.map(
      (card) =>
        card.querySelector('[data-testid="workflow-designer-card-warning"]') !==
        null,
    );
    expect(warned).toEqual([false, true]);
    act(() => root.unmount());
    container.remove();
  });
});

/**
 * A Bot's Schedules tab (CAN-10510), shared by desktop and the web Portal and
 * not yet mounted (CAN-10489 slice 5 mounts it). Rows come from S1's real
 * `botScheduleRows` over stored records. Times are named in the computer's
 * zone, which here is Asia/Tokyo, never the zone this test runs in.
 */
describe("A Bot's Schedules tab (CAN-10510)", () => {
  // 20:00 UTC is 05:00 the next day in Tokyo.
  const now = Date.parse('2026-12-18T20:00:00.000Z');
  const zone = 'Asia/Tokyo';
  let root: Root;
  let container: HTMLDivElement;

  function activity(
    fields: Partial<ScheduledActivity> = {},
  ): ScheduledActivity {
    return {
      version: 1,
      id: 'routine-1',
      name: 'Morning summary',
      enabled: true,
      schedule: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'local' },
      action: {
        type: 'app_advisor_prompt',
        botId: 'bot_desk',
        prompt: 'Summarize yesterday SECRET-PROMPT',
      },
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      // 09:00 on Dec 19 in Tokyo: today there, tomorrow in UTC.
      nextRunAt: '2026-12-19T00:00:00.000Z',
      failureCount: 0,
      ...fields,
    };
  }

  /** A record as stored, with values this build's types don't name. */
  function stored(fields: Partial<BotScheduleSource>): BotScheduleSource {
    return { ...activity(), ...fields };
  }

  /** Every kind of row the tab shows, through S1's real reader. */
  function storedRows(): BotScheduleRow[] {
    return botScheduleRows(
      [
        activity({
          lastResult: {
            status: 'failure',
            completedAt: '2026-12-18T18:00:00.000Z',
            message: 'SECRET-MESSAGE',
          },
        }),
        activity({
          id: 'off',
          name: 'Paused digest',
          enabled: false,
          disabledReason: 'Its Bot was deleted.',
        }),
        activity({
          id: 'shared',
          name: 'Shared check',
          reviewHold: 'shared-bot',
        }),
        stored({
          id: 'template',
          name: 'Template check',
          reviewHold: 'bot-template',
        }),
        stored({ id: 'held-other', name: 'Odd hold', reviewHold: 'future' }),
        activity({
          id: 'waiting',
          name: 'Waiting run',
          usageLimitWait: {
            provider: 'claude',
            scheduledFor: '2026-12-19T00:00:00.000Z',
            since: '2026-12-18T19:00:00.000Z',
          },
        }),
        activity({
          id: 'custom',
          name: 'Every seven',
          schedule: {
            kind: 'cron',
            expression: '*/7 * * * *',
            timezone: 'local',
          },
        }),
        activity({
          id: 'once',
          name: 'Year end',
          schedule: {
            kind: 'one_time',
            runAt: '2026-12-31T00:30:00.000Z',
            timezone: 'local',
          },
          nextRunAt: '2026-12-31T00:30:00.000Z',
        }),
        stored({
          id: 'unknown',
          name: 'Elsewhere zone',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * *',
            timezone: 'Europe/Paris',
          },
        }),
        activity({
          id: 'workflow',
          name: 'Workflow run',
          action: { type: 'worktree_pipeline', pipelineId: 'p1' },
        }),
        // A send with a purpose (here a Home send) isn't the Bot's.
        activity({
          id: 'composer',
          name: 'Composer send',
          action: {
            type: 'worktree_prompt',
            workspaceId: 'ws-1',
            prompt: 'later',
            purpose: 'scheduled_task',
          },
        }),
      ],
      new Date(now),
    );
  }

  function actions(): jest.Mocked<BotScheduleActions> {
    return {
      setEnabled: jest.fn(),
      review: jest.fn(),
      edit: jest.fn(),
      remove: jest.fn(),
      create: jest.fn(),
    };
  }

  function render(props: BotSchedulesPanelProps): void {
    act(() => root.render(<BotSchedulesPanel {...props} />));
  }

  const byId = (id: string): HTMLElement | null =>
    document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const text = (id: string): string => byId(id)?.textContent ?? '';
  const click = (id: string): void => {
    const element = byId(id);
    if (element === null) throw new Error(`no ${id}`);
    act(() => element.click());
  };
  const row = (id: string): string => `bot-schedules-row-${id}`;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    jest.useRealTimers();
  });

  it('shows loading, off and unreadable, and Retry reads again', () => {
    jest.useFakeTimers();
    const onRetry = jest.fn();
    const common = {
      timeZone: zone,
      now,
      onRetry,
      testIdPrefix: 'bot',
      mode: 'read-only',
    } as const;
    render({ ...common, schedules: { status: 'loading' } });
    act(() => {
      jest.advanceTimersByTime(5_000);
    });
    expect(byId('bot-schedules-skeleton')).not.toBeNull();
    expect(byId('bot-schedules-time-zone')).toBeNull();

    render({ ...common, schedules: { status: 'off' } });
    expect(text('bot-schedules-off')).toBe('Bots are off on your computer.');
    expect(byId('bot-schedules-time-zone')).toBeNull();

    render({ ...common, schedules: { status: 'unreadable' } });
    expect(text('bot-schedules-load-error')).toContain(
      'Couldn’t load this Bot’s schedules.',
    );
    click('bot-schedules-retry');
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('offers New schedule when there are none, only where schedules change', () => {
    const edit = actions();
    const common = {
      schedules: { status: 'ok', rows: [] },
      timeZone: zone,
      now,
      onRetry: jest.fn(),
      testIdPrefix: 'bot',
    } as const;
    render({ ...common, mode: 'edit', actions: edit });
    expect(text('bot-schedules-empty')).toContain('No schedules yet');
    expect(text('bot-schedules-empty')).toContain(
      'Have this Bot start work on its own, like a summary every weekday at 09:00.',
    );
    expect(text('bot-schedules-time-zone')).toBe(
      'Times are in Tokyo time (UTC+9).',
    );
    expect(byId('bot-schedules-read-only')).toBeNull();
    click('bot-schedules-new');
    expect(edit.create).toHaveBeenCalledTimes(1);

    render({ ...common, mode: 'read-only' });
    expect(text('bot-schedules-empty')).toContain('No schedules yet');
    expect(byId('bot-schedules-new')).toBeNull();
    expect(text('bot-schedules-read-only')).toContain(
      'Change this Bot’s schedules in the app on your computer.',
    );
  });

  it("lists each schedule's words, status and times in the computer's zone", () => {
    const edit = actions();
    render({
      schedules: { status: 'ok', rows: storedRows() },
      mode: 'edit',
      actions: edit,
      timeZone: zone,
      now,
      onRetry: jest.fn(),
      testIdPrefix: 'bot',
    });
    // The chat's own scheduled message isn't listed.
    expect(byId(row('composer'))).toBeNull();
    expect(text(row('routine-1'))).toContain('Morning summary');
    expect(text(`${row('routine-1')}-when`)).toBe('Every weekday at 09:00');
    expect(text(`${row('routine-1')}-status`)).toBe(
      'Next: Today, 9:00 AM · Last run failed 2h ago',
    );
    expect(text(`${row('off')}-status`)).toBe('Off · Its Bot was deleted.');
    expect(text(`${row('shared')}-status`)).toBe(
      'Off · Came with a shared Bot',
    );
    expect(text(`${row('template')}-status`)).toBe(
      'Off · Came with the Bot’s template',
    );
    expect(text(`${row('held-other')}-status`)).toBe('Off · Needs your review');
    // S1 leaves the next run out while it waits for a usage limit.
    expect(text(`${row('waiting')}-status`)).toBe(
      'Waiting for usage limits to reset',
    );
    // A cron that isn't a preset also shows itself.
    expect(text(`${row('custom')}-when`)).toContain('*/7 * * * *');
    expect(text(`${row('once')}-when`)).toBe('Once, Dec 31 at 9:30 AM');
    expect(text(`${row('once')}-status`)).toBe('Next: Dec 31, 9:30 AM');
    // A trigger this build can't read: shown, with no switch.
    expect(text(`${row('unknown')}-when`)).toBe(
      'This schedule can’t be shown here',
    );
    expect(text(`${row('unknown')}-status`)).toContain('On');
    expect(byId(`${row('unknown')}-switch`)).toBeNull();
    // Nothing from the prompt or the run's message reaches the tab.
    expect(document.body.textContent).not.toContain('SECRET');

    // A browser that doesn't know the zone names no time at all.
    render({
      schedules: { status: 'ok', rows: storedRows() },
      mode: 'read-only',
      timeZone: 'Not/AZone',
      now,
      onRetry: jest.fn(),
      testIdPrefix: 'bot',
    });
    expect(text(`${row('routine-1')}-status`)).toBe(
      'On · Last run failed 2h ago',
    );
    expect(text(`${row('once')}-when`)).toBe('Once');
  });

  it('switches unheld schedules, sends held ones to review, and waits on a pending save', () => {
    const edit = actions();
    const props = {
      schedules: { status: 'ok', rows: storedRows() },
      mode: 'edit',
      actions: edit,
      timeZone: zone,
      now,
      onRetry: jest.fn(),
      testIdPrefix: 'bot',
    } as const;
    render(props);
    click(`${row('routine-1')}-switch`);
    expect(edit.setEnabled).toHaveBeenLastCalledWith('routine-1', false);
    click(`${row('off')}-switch`);
    expect(edit.setEnabled).toHaveBeenLastCalledWith('off', true);
    for (const held of ['shared', 'template', 'held-other']) {
      expect(byId(`${row(held)}-switch`)).toBeNull();
      click(`${row(held)}-review`);
      expect(edit.review).toHaveBeenLastCalledWith(held);
    }
    expect(edit.setEnabled).toHaveBeenCalledTimes(2);

    render({ ...props, pendingIds: new Set(['routine-1']) });
    const pending = byId(`${row('routine-1')}-switch`);
    const pendingControl =
      pending instanceof HTMLInputElement ||
      pending instanceof HTMLButtonElement
        ? pending
        : pending?.querySelector('input, button');
    expect(pendingControl?.hasAttribute('disabled')).toBe(true);

    render({ ...props, failure: 'The schedule couldn’t be changed.' });
    expect(text('bot-schedules-failure')).toBe(
      'The schedule couldn’t be changed.',
    );
  });

  it('edits any schedule, deletes a chat schedule only after the confirm, and drops a stale confirm', () => {
    const edit = actions();
    const props = {
      schedules: { status: 'ok', rows: storedRows() },
      mode: 'edit',
      actions: edit,
      timeZone: zone,
      now,
      onRetry: jest.fn(),
      testIdPrefix: 'bot',
    } as const;
    render(props);
    click(`${row('workflow')}-more`);
    expect(byId(`${row('workflow')}-delete`)).toBeNull();
    click(`${row('workflow')}-edit`);
    expect(edit.edit).toHaveBeenLastCalledWith('workflow');

    click(`${row('routine-1')}-more`);
    click(`${row('routine-1')}-delete`);
    expect(text('bot-schedules-delete-dialog')).toContain(
      'Delete this schedule?',
    );
    click('bot-schedules-delete-cancel');
    expect(byId('bot-schedules-delete-dialog')).toBeNull();
    expect(edit.remove).not.toHaveBeenCalled();

    click(`${row('routine-1')}-more`);
    click(`${row('routine-1')}-delete`);
    click('bot-schedules-delete-confirm');
    expect(edit.remove).toHaveBeenCalledTimes(1);
    expect(edit.remove).toHaveBeenCalledWith('routine-1');

    // Deleted elsewhere while the confirm is open: it closes and sends nothing.
    click(`${row('off')}-more`);
    click(`${row('off')}-delete`);
    const without = storedRows().filter((entry) => entry.id !== 'off');
    render({ ...props, schedules: { status: 'ok', rows: without } });
    expect(byId('bot-schedules-delete-dialog')).toBeNull();
    render(props);
    expect(byId('bot-schedules-delete-dialog')).toBeNull();
    expect(edit.remove).toHaveBeenCalledTimes(1);
  });

  it('read-only shows the same rows with no switch, review, menu or New schedule', () => {
    render({
      schedules: { status: 'ok', rows: storedRows() },
      mode: 'read-only',
      timeZone: zone,
      now,
      onRetry: jest.fn(),
      testIdPrefix: 'bot',
    });
    expect(text('bot-schedules-read-only')).toContain('Read-only here');
    expect(text(`${row('routine-1')}-status`)).toBe(
      'On · Next: Today, 9:00 AM · Last run failed 2h ago',
    );
    expect(text(`${row('shared')}-status`)).toBe(
      'Off · Came with a shared Bot',
    );
    expect(text('bot-schedules-time-zone')).toBe(
      'Times are in Tokyo time (UTC+9).',
    );
    const offered = document.body.querySelectorAll(
      '[data-testid$="-switch"], [data-testid$="-review"], [data-testid$="-more"], [data-testid="bot-schedules-new"]',
    );
    expect(offered).toHaveLength(0);
  });
});

/**
 * The schedule editor's preset picker (CAN-10511), shown while Bots are on.
 * The cron text is the schedule: each preset writes it through S1's real
 * `cronForPreset`, and a stored cron opens on the preset it reads as, or as
 * Custom with its text unchanged.
 */
describe('Bot schedule preset picker (CAN-10511)', () => {
  let root: Root;
  let container: HTMLDivElement;
  let expression = '';
  const written: string[] = [];

  function Host(): JSX.Element {
    return (
      <BotSchedulePresetPicker
        expression={expression}
        onExpressionChange={(next): void => {
          written.push(next);
          expression = next;
        }}
        timeOptions={(keep) => buildTimeSlotOptions({ keep: [keep] })}
        timeZoneNote={scheduleTimeZoneNote({ kind: 'local' }, 'Asia/Tokyo')}
        testIdPrefix="pick"
        custom={
          <input
            data-testid="pick-cron"
            value={expression}
            onChange={(event): void => {
              expression = event.target.value;
            }}
          />
        }
      />
    );
  }

  function render(): void {
    act(() => root.render(<Host />));
  }

  const byId = (id: string): HTMLElement | null =>
    document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const shown = (id: string): string | undefined =>
    byId(id)?.getAttribute('data-value') ?? undefined;
  function choose(id: string, value: string): void {
    const trigger = byId(id);
    if (trigger === null) throw new Error(`no ${id}`);
    act(() => trigger.click());
    const option = document.body.querySelector<HTMLElement>(
      `[role="option"][data-value="${value}"]`,
    );
    if (option === null) throw new Error(`no option ${value} in ${id}`);
    act(() => option.click());
    // The host keeps the text; render what it now holds.
    render();
  }

  /** Types `next` into the host's cron field, as a person's keystroke does. */
  function typeCron(next: string): HTMLInputElement {
    const input = byId('pick-cron');
    if (!(input instanceof HTMLInputElement)) throw new Error('no cron field');
    act(() => {
      // The prototype's setter, as a keystroke sets it, so React sees a change.
      Reflect.set(HTMLInputElement.prototype, 'value', next, input);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    render();
    return input;
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    written.length = 0;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('offers the five presets and names the time zone', () => {
    expression = '0 9 * * *';
    render();
    act(() => byId('pick-kind')?.click());
    expect(
      Array.from(document.body.querySelectorAll('[role="option"]')).map(
        (option) => option.textContent,
      ),
    ).toEqual([
      'Every hour',
      'Every day',
      'Every weekday',
      'Every week',
      'Custom',
    ]);
    act(() => byId('pick-kind')?.click());
    expect(byId('pick-time-zone')?.textContent).toBe(
      'Times are in Asia/Tokyo.',
    );
    // Times follow where the schedule runs, never assumed to be here.
    expect(scheduleTimeZoneNote({ kind: 'local' })).toBe(
      'Times are in this computer’s time zone.',
    );
    expect(
      scheduleTimeZoneNote({ kind: 'cloud', timeZone: 'UTC' }, 'Asia/Tokyo'),
    ).toBe(
      'Times are in UTC, where the cloud runs it. The cloud sets its next runs.',
    );
    expect(scheduleTimeZoneNote({ kind: 'cloud' }, 'Asia/Tokyo')).toBe(
      'Runs in the cloud. The cloud sets its time zone and next runs.',
    );
    expect(scheduleTimeZoneNote({ kind: 'unknown' }, 'Asia/Tokyo')).toBe(
      'Next runs show once its location is known.',
    );
  });

  it('writes each preset through its cron and keeps the time it has', () => {
    expression = '0 9 * * *';
    render();
    expect(shown('pick-kind')).toBe('daily');
    expect(shown('pick-time')).toBe('09:00');
    choose('pick-kind', 'weekdays');
    expect(expression).toBe('0 9 * * 1-5');
    choose('pick-time', '13:30');
    expect(expression).toBe('30 13 * * 1-5');
    choose('pick-kind', 'weekly');
    expect(expression).toBe('30 13 * * 1');
    expect(shown('pick-day')).toBe('1');
    choose('pick-day', '5');
    expect(expression).toBe('30 13 * * 5');
    choose('pick-kind', 'hourly');
    expect(expression).toBe('0 * * * *');
    expect(byId('pick-time')).toBeNull();
    choose('pick-kind', 'daily');
    expect(expression).toBe('0 9 * * *');
    expect(written).toEqual([
      '0 9 * * 1-5',
      '30 13 * * 1-5',
      '30 13 * * 1',
      '30 13 * * 5',
      '0 * * * *',
      '0 9 * * *',
    ]);
  });

  it('opens a stored cron on its preset, and any other as Custom unchanged', () => {
    expression = '0 9 * * 1-5';
    render();
    expect(shown('pick-kind')).toBe('weekdays');
    expect(shown('pick-time')).toBe('09:00');
    expect(byId('pick-cron')).toBeNull();

    // Off the quarter hour, the saved time stays selected.
    expression = '7 9 * * 1-5';
    render();
    expect(shown('pick-time')).toBe('09:07');

    for (const custom of ['*/7 * * * *', '30 * * * *', '0 9 1 * *', '']) {
      expression = custom;
      render();
      expect(shown('pick-kind')).toBe('custom');
      expect(byId('pick-cron')?.getAttribute('value')).toBe(custom);
    }
    expect(written).toEqual([]);
  });

  it('Custom keeps the text until a preset is picked', () => {
    expression = '0 9 * * 1-5';
    render();
    choose('pick-kind', 'custom');
    expect(written).toEqual([]);
    expect(shown('pick-kind')).toBe('custom');
    expect(byId('pick-cron')?.getAttribute('value')).toBe('0 9 * * 1-5');
    // A preset-shaped cron typed in Custom stays Custom.
    expression = '0 10 * * *';
    render();
    expect(shown('pick-kind')).toBe('custom');
    choose('pick-kind', 'weekly');
    expect(expression).toBe('0 10 * * 1');
    expect(shown('pick-kind')).toBe('weekly');
  });

  it('a saved custom cron stays Custom while typed through a preset shape', () => {
    expression = '*/7 * * * *';
    render();
    expect(shown('pick-kind')).toBe('custom');
    const field = byId('pick-cron');
    if (!(field instanceof HTMLInputElement)) throw new Error('no cron field');
    act(() => field.focus());
    for (const typed of ['0 9 * * 1', '0 9 * * 1,', '0 9 * * 1,3']) {
      const input = typeCron(typed);
      expect(shown('pick-kind')).toBe('custom');
      // The same field, still focused: no keystroke is lost.
      expect(byId('pick-cron')).toBe(input);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe(typed);
    }
    expect(written).toEqual([]);
    // Picking a preset still switches.
    choose('pick-kind', 'daily');
    expect(expression).toBe('0 9 * * *');
    expect(shown('pick-kind')).toBe('daily');
    expect(byId('pick-cron')).toBeNull();

    // A new schedule starts on its preset and switches when one is picked.
    act(() => root.unmount());
    root = createRoot(container);
    expression = '0 9 * * *';
    render();
    expect(shown('pick-kind')).toBe('daily');
    choose('pick-kind', 'weekdays');
    expect(expression).toBe('0 9 * * 1-5');
    expect(shown('pick-kind')).toBe('weekdays');
  });
});

/**
 * New Bot's template gallery (CAN-10494), the shared dialog over the real
 * `useNewBotDialog`, the real catalog and the real instructions composer.
 * The host's `newBot` answers as main does: the Bot, whether the edited
 * instructions were saved, and, when a template was named, whether its
 * setup (provenance and held routines) was saved.
 */
describe('New Bot template gallery (CAN-10494)', () => {
  const at = '2026-12-18T00:00:00.000Z';
  function record(name: string): BotRecord {
    return {
      botId: 'bot_01jabcdefghjkmnpqrstvwxyt3',
      kind: 'custom',
      name,
      description: null,
      glyph: { kind: 'default' },
      pins: [],
      showInSidebar: true,
      pinnedToTop: false,
      primaryChatId: 'chat-1',
      primaryRevision: 1,
      createdAt: at,
      updatedAt: at,
      revision: 0,
      deletedAt: null,
    };
  }
  const unavailable = { ok: false, reason: 'unavailable' } as const;
  function client(
    newBot: (request: BotsNewBotRequest) => Promise<BotsNewBotResult>,
  ): BotsClient {
    return {
      list: () =>
        Promise.resolve({ status: 'ready', bots: [], writable: true }),
      create: () => Promise.resolve(unavailable),
      newBot,
      update: () => Promise.resolve(unavailable),
      setPins: () => Promise.resolve(unavailable),
      updatePlacement: () => Promise.resolve(unavailable),
      setPlacementPins: () => Promise.resolve(unavailable),
      delete: () => Promise.resolve(unavailable),
      archive: () => Promise.resolve({ ...unavailable, message: null }),
      unarchive: () => Promise.resolve({ ...unavailable, message: null }),
      archiveProgress: () => Promise.resolve({ status: 'unavailable' }),
      subscribe: () => (): void => undefined,
    };
  }

  let root: Root;
  let container: HTMLDivElement;
  let requests: BotsNewBotRequest[];
  let answers: BotsNewBotResult[];
  let counted: BotTemplateRef[];
  let created: BotRecord[];

  function Harness({
    bots,
    showSuggestedTriggers,
  }: {
    readonly bots: readonly BotRecord[];
    readonly showSuggestedTriggers: boolean;
  }): JSX.Element {
    const snapshot: BotsSnapshot = { status: 'ready', bots, writable: true };
    let key = 0;
    const dialog = useNewBotDialog(
      client((request) => {
        requests.push(request);
        const answer = answers.shift();
        return Promise.resolve(answer ?? { ok: false, reason: 'offline' });
      }),
      snapshot,
      {
        onCreated: (bot) => created.push(bot),
        onCreatedFromTemplate: (template) => counted.push(template),
        newKey: () => `key-${(key += 1)}`,
      },
    );
    return (
      <>
        <button type="button" data-testid="open" onClick={dialog.open} />
        <NewBotDialog
          dialog={dialog}
          projects={[]}
          showSuggestedTriggers={showSuggestedTriggers}
        />
      </>
    );
  }

  const byId = (id: string): HTMLElement | null =>
    document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const text = (id: string): string => byId(id)?.textContent ?? '';
  const value = (id: string): string => {
    const field = byId(id);
    return field instanceof HTMLInputElement ||
      field instanceof HTMLTextAreaElement
      ? field.value
      : '';
  };
  const click = (id: string): void => {
    const element = byId(id);
    if (element === null) throw new Error(`no ${id}`);
    act(() => element.click());
  };
  const type = (id: string, next: string): void => {
    const field = byId(id);
    if (
      !(
        field instanceof HTMLInputElement ||
        field instanceof HTMLTextAreaElement
      )
    )
      throw new Error(`no field ${id}`);
    const proto =
      field instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    act(() => {
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(field, next);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const settle = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve();
    });
  };
  function render(
    bots: readonly BotRecord[] = [],
    showSuggestedTriggers = true,
  ): void {
    act(() =>
      root.render(
        <Harness bots={bots} showSuggestedTriggers={showSuggestedTriggers} />,
      ),
    );
  }
  function template(id: string): NonNullable<ReturnType<typeof botTemplate>> {
    const found = botTemplate(id);
    if (found === undefined) throw new Error(`no template ${id}`);
    return found;
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    requests = [];
    answers = [];
    counted = [];
    created = [];
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('opens on the gallery: Start from scratch first, then every template in list order', () => {
    render();
    click('open');
    expect(byId('new-bot-form')).toBeNull();
    const rows = [
      ...document.body.querySelectorAll<HTMLElement>(
        '[data-testid="new-bot-gallery-list"] [data-testid^="new-bot-template-"]',
      ),
    ].map((row) => row.dataset.testid);
    expect(rows).toEqual([
      'new-bot-template-scratch',
      ...BOT_TEMPLATES.map((entry) => `new-bot-template-${entry.id}`),
    ]);
    for (const entry of BOT_TEMPLATES)
      expect(text(`new-bot-template-${entry.id}`)).toContain(entry.name);
  });

  it('a pick fills a free name, the description and the job; the instructions follow the name until edited', () => {
    const ci = template('ci-failures');
    render([record(ci.name)]);
    click('open');
    click('new-bot-template-ci-failures');
    expect(value('new-bot-name')).toBe(`${ci.name} 2`);
    expect(value('new-bot-description')).toBe(ci.description);
    expect(value('new-bot-instructions')).toBe(
      renderBotTemplateInstructions(ci, {
        name: `${ci.name} 2`,
        description: ci.description,
      }),
    );
    expect(text('new-bot-template-name')).toBe(`From the ${ci.name} template`);
    expect(text('new-bot-comes-with')).toContain('GitHub: CI failed');
    // One item: the singular line (CAN-10616 P3).
    expect(text('new-bot-comes-with')).toContain(
      'It stays off until you turn it on.',
    );
    type('new-bot-name', 'Build doctor');
    expect(value('new-bot-instructions')).toBe(
      renderBotTemplateInstructions(ci, {
        name: 'Build doctor',
        description: ci.description,
      }),
    );
  });

  it('lists suggested triggers only where the host shows the Triggers tab, and routines always', () => {
    render([], false);
    click('open');
    click('new-bot-template-pr-reviewer');
    expect(byId('new-bot-comes-with')).toBeNull();
    click('new-bot-change-template');
    click('new-bot-template-release-coordinator');
    const comes = text('new-bot-comes-with');
    expect(comes).not.toContain('GitHub');
    expect(comes).toContain('Weekly release status: Every Thursday at 15:00');
  });

  it('Change template switches the fields, keeps edited instructions and says so', () => {
    render();
    click('open');
    click('new-bot-template-ci-failures');
    click('new-bot-change-template');
    expect(byId('new-bot-gallery')).not.toBeNull();
    // Back returns to the form unchanged.
    click('new-bot-gallery-cancel');
    expect(value('new-bot-name')).toBe('CI fixer');
    click('new-bot-change-template');
    click('new-bot-template-daily-standup');
    const standup = template('daily-standup');
    expect(value('new-bot-name')).toBe(standup.name);
    expect(value('new-bot-description')).toBe(standup.description);
    expect(value('new-bot-instructions')).toBe(
      renderBotTemplateInstructions(standup, {
        name: standup.name,
        description: standup.description,
      }),
    );
    expect(text('new-bot-comes-with')).toContain('Every weekday at 09:00');
    expect(byId('new-bot-kept-instructions')).toBeNull();
    type('new-bot-instructions', 'My own instructions');
    click('new-bot-change-template');
    click('new-bot-template-docs-keeper');
    expect(value('new-bot-name')).toBe(template('docs-keeper').name);
    expect(value('new-bot-instructions')).toBe('My own instructions');
    expect(byId('new-bot-kept-instructions')).not.toBeNull();
  });

  it('Create names the template; an unfinished setup keeps the dialog, Try again replays the same key, and the count is sent once', async () => {
    const standup = template('daily-standup');
    render();
    click('open');
    click('new-bot-template-daily-standup');
    const bot = record(standup.name);
    answers.push({
      ok: true,
      bot,
      instructionsSaved: true,
      templateSetupSaved: false,
    });
    click('new-bot-create');
    await settle();
    expect(requests).toHaveLength(1);
    const [first] = requests;
    expect(first?.template).toEqual({
      id: standup.id,
      version: standup.version,
    });
    expect(first?.instructions).toBe(
      renderBotTemplateInstructions(standup, {
        name: standup.name,
        description: standup.description,
      }),
    );
    expect(byId('new-bot-template-not-saved')).not.toBeNull();
    expect(text('new-bot-create')).toBe('Try again');
    expect(created).toEqual([]);
    expect(counted).toEqual([{ id: standup.id, version: standup.version }]);
    answers.push({
      ok: true,
      bot,
      instructionsSaved: true,
      templateSetupSaved: true,
    });
    click('new-bot-create');
    await settle();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(first);
    expect(byId('new-bot-dialog')).toBeNull();
    expect(created).toEqual([bot]);
    expect(counted).toHaveLength(1);
  });

  it('Start from scratch sends no template and no instructions, and counts nothing', async () => {
    render();
    click('open');
    click('new-bot-template-scratch');
    expect(text('new-bot-template-name')).toBe('From scratch');
    expect(byId('new-bot-comes-with')).toBeNull();
    type('new-bot-name', 'Helper');
    answers.push({ ok: true, bot: record('Helper'), instructionsSaved: true });
    click('new-bot-create');
    await settle();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.template).toBeUndefined();
    expect(requests[0]?.instructions).toBeUndefined();
    expect(counted).toEqual([]);
  });

  it('closing mid-form sends nothing, and New Bot opens on the gallery again', () => {
    render();
    click('open');
    click('new-bot-template-pr-reviewer');
    click('new-bot-cancel');
    expect(byId('new-bot-dialog')).toBeNull();
    click('open');
    expect(byId('new-bot-gallery')).not.toBeNull();
    expect(requests).toEqual([]);
  });
});

/**
 * The Triggers tab's template suggestion (CAN-10493), kept here by
 * CAN-10494: a source not set up on a Bot made from a template names the
 * template and its events, and Turn on sends exactly those events.
 */
describe('Triggers tab template suggestion (CAN-10493)', () => {
  let root: Root;
  let container: HTMLDivElement;
  const pr = botTemplateProvenance({ id: 'pr-reviewer', version: 1 }) ?? null;
  const triage =
    botTemplateProvenance({ id: 'project-triage', version: 1 }) ?? null;
  const deploy =
    botTemplateProvenance({ id: 'deploy-watch', version: 1 }) ?? null;

  function render(
    over: Partial<BotTriggersPanelProps>,
    changes: BotTriggerChange[] = [],
  ): void {
    const props: BotTriggersPanelProps = {
      botId: 'bot_01jabcdefghjkmnpqrstvwxyt3',
      botName: 'PR reviewer',
      triggers: EMPTY_BOT_TRIGGER_SETTINGS,
      loadFailed: false,
      failure: null,
      onRetry: () => undefined,
      onChange: (change) => changes.push(change),
      hasPinnedProjects: false,
      repositories: [],
      testIdPrefix: 't',
      ...over,
    };
    act(() => root.render(<BotTriggersPanel {...props} />));
  }
  const byId = (id: string): HTMLElement | null =>
    container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const click = (id: string): void => {
    const element = byId(id);
    if (element === null) throw new Error(`no ${id}`);
    act(() => element.click());
  };
  const disabled = (id: string): boolean => {
    const element = byId(id);
    return element instanceof HTMLButtonElement && element.disabled;
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    localStorage.clear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('GitHub without a pin shows the suggestion and the pin line, and Turn on waits', () => {
    expect(pr).not.toBeNull();
    render({ createdFromTemplate: pr });
    click('t-triggers-tab-github');
    expect(byId('t-triggers-github-suggestion')?.textContent).toBe(
      'Suggested by PR reviewer: Review requested',
    );
    expect(byId('t-triggers-github-empty')?.textContent).toContain(
      'Pin a project to this Bot first.',
    );
    expect(disabled('t-triggers-github-setup')).toBe(true);
  });

  it('GitHub with a pin: Turn on sends exactly the suggested events', () => {
    const changes: BotTriggerChange[] = [];
    render({ createdFromTemplate: pr, hasPinnedProjects: true }, changes);
    click('t-triggers-tab-github');
    click('t-triggers-github-setup');
    expect(changes).toEqual([
      { op: 'setUpWith', source: 'github', events: ['review_requested'] },
    ]);
  });

  it('a Bot made from scratch shows no suggestion and Turn on is the plain set up', () => {
    const changes: BotTriggerChange[] = [];
    render({ createdFromTemplate: null, hasPinnedProjects: true }, changes);
    click('t-triggers-tab-github');
    expect(byId('t-triggers-github-suggestion')).toBeNull();
    click('t-triggers-github-setup');
    expect(changes).toEqual([{ op: 'setUp', source: 'github' }]);
  });

  it('Linear lists both events and Turn on sends them with the default label', () => {
    const changes: BotTriggerChange[] = [];
    render({ createdFromTemplate: triage, botName: 'Issue triage' }, changes);
    click('t-triggers-tab-linear');
    expect(byId('t-triggers-linear-suggestion')?.textContent).toBe(
      'Suggested by Issue triage: Assigned, Labelled',
    );
    click('t-triggers-linear-setup');
    expect(changes).toEqual([
      {
        op: 'setUpWith',
        source: 'linear',
        events: ['assigned', 'labelled'],
        label: 'bot:issue-triage',
      },
    ]);
  });

  it('the webhook shows its suggestion and keeps Create URL', () => {
    const changes: BotTriggerChange[] = [];
    render({ createdFromTemplate: deploy }, changes);
    click('t-triggers-tab-webhook');
    expect(byId('t-triggers-webhook-suggestion')?.textContent).toBe(
      'Suggested by Deploy watch: Webhook call',
    );
    click('t-triggers-webhook-setup');
    expect(changes).toEqual([{ op: 'setUp', source: 'webhook' }]);
  });

  it('read-only hosts and set-up sources show no suggestion', () => {
    render({ createdFromTemplate: pr, readOnly: { webhookUrlSet: false } });
    click('t-triggers-tab-github');
    expect(byId('t-triggers-github-suggestion')).toBeNull();
    render({
      createdFromTemplate: pr,
      readOnly: undefined,
      hasPinnedProjects: true,
      triggers: {
        ...EMPTY_BOT_TRIGGER_SETTINGS,
        github: {
          events: {
            ci_failed: false,
            pr_merged: false,
            review_requested: true,
          },
        },
      },
    });
    expect(byId('t-triggers-github-suggestion')).toBeNull();
    expect(byId('t-triggers-github-setup')).toBeNull();
  });
});
