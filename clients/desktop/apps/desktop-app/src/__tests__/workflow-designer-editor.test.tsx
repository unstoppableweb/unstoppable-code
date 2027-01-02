/** @jest-environment jsdom */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deserialize, serialize } from 'node:v8';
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
jest.mock('@/components/chat/ModelPicker', () => ({
  ModelPicker: ({ currentModel }: { currentModel: string }): JSX.Element => (
    <span data-testid="model-button" data-model={currentModel} />
  ),
}));

import { registerMessageBoxSendsSuite } from '@/components/chat/__tests__/message-box-sends-suite';
import { registerPinnedPromptRedrawSuite } from '@/components/chat/__tests__/pinned-prompt-redraw-suite';
import { registerPlanImportNoticeSuite } from '@/components/chat/__tests__/plan-import-notice-suite';
import { registerStopShortcutOpenPanelSuite } from '@/components/chat/__tests__/stop-shortcut-open-panel-suite';
import { registerFailedShareSaveSuite } from '../renderer/src/components/shared/__tests__/failed-share-save-suite';
import { registerGuestSignInSuite } from '@/stores/chat/__tests__/guest-signin-suite';
import { registerSharedChatDraftSuite } from '@/stores/chat/__tests__/shared-chat-draft-suite';
import { registerJiraSettingsSuite } from '../renderer/src/components/settings/__tests__/jira-settings-suite';
import { registerLinkedIssueChoicesSuite } from '../renderer/src/components/home/__tests__/linked-issue-choices-suite';
import { registerFirstChatMessageSuite } from '@/lib/app-actions/__tests__/first-chat-message-suite';
import { registerSubagentStopQueueSuite } from '@/components/subagents/__tests__/subagent-stop-queue-suite';
import { registerFileTabFillSuite } from '@/lib/panels/__tests__/file-tab-fill-suite';
import { registerManagedDelegationUnavailableSuite } from '../renderer/src/components/settings/__tests__/managed-delegation-unavailable-suite';
import { registerToolApprovalFileNameSuite } from '../renderer/src/components/settings/__tests__/tool-approval-file-name-suite';
import { registerNewTaskSignInSuite } from '../renderer/src/components/home/__tests__/new-task-sign-in-suite';
import { registerPastedIssueLinkSuite } from '../renderer/src/components/home/__tests__/pasted-issue-link-suite';
import { registerCreateTaskIssueSearchSuite } from '../renderer/src/components/worktree/__tests__/create-task-issue-search-suite';
import {
  usePipelineEditorSession,
  type PipelineEditorSession,
} from '../renderer/src/components/pipeline/usePipelineEditorSession';
import { PipelineEditorBody } from '../renderer/src/components/pipeline/PipelineEditorBody';
import {
  WorkflowDesigner,
  builtinActionId,
  pipelineTaskEntries,
  readAskAnAgentSetup,
  workflowSetupLayout,
  workflowStepCardKey,
} from '@canopy/ui-app/workflows';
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
import type {
  AutomationAction,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  botScheduleRows,
  type BotScheduleSource,
} from '@canopy/protocol/bots/bot-schedules';
import {
  BotSchedulePresetPicker,
  BotSchedulesPanel,
  BotTriggersPanel,
  type BotSchedulesPanelProps,
  type BotTriggersPanelProps,
} from '@canopy/ui-app/bots';
import { botTemplateProvenance } from '@canopy/protocol/bots/bot-templates';
import {
  EMPTY_BOT_TRIGGER_SETTINGS,
  type BotTriggerChange,
} from '@canopy/protocol/bots/bot-triggers';
import { buildTimeSlotOptions } from '../renderer/src/lib/timeSlotOptions';
import { scheduleTimeZoneNote } from '../renderer/src/lib/scheduleRunsIn';
import { designerCardLines } from '../renderer/src/lib/designerCardLines';
import { getDraftValidation } from '../renderer/src/lib/pipelineEditor';
import {
  getAutomationChatRunMode,
  getAutomationExistingChatTarget,
} from '@canopy/desktop-shared/lib/automations';
import {
  chatAutomationToPipeline,
  ownedPipelineToChatAction,
} from '@canopy/desktop-shared/lib/chat-automation-conversion';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import {
  activityToFormState,
  applyAppAdvisorActionCategorySelection,
  applyAppAdvisorRunModeSelection,
  applyAutomationFormBot,
  automationDraftFromSeed,
  automationFormChatRunMode,
  automationFormChatTarget,
  automationFormCustomBotId,
  botRunInModes,
  botTargetRunMode,
  buildAction,
  emptyFormState,
  type FormState,
} from '../renderer/src/components/automations/form/automationFormState';
import { withBotPrimaryTaskChoice } from '../renderer/src/lib/workflowTaskChoices';
import { registerMovedSavedPromptsSuite } from '../renderer/src/lib/__tests__/moved-saved-prompts-suite';
import { registerOneHomeEntryPerSendSuite } from '../renderer/src/lib/__tests__/one-home-entry-per-send-suite';
import { registerRefusedItemSaveSuite } from '../renderer/src/components/activity/__tests__/refused-item-save-suite';
import { registerPromptMentionProblemGolden } from '../renderer/src/lib/__tests__/prompt-mention-problem-suite';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
if (!('structuredClone' in globalThis))
  Reflect.set(globalThis, 'structuredClone', (value: unknown): unknown => {
    const copy: unknown = deserialize(serialize(value));
    return copy;
  });
Reflect.set(
  globalThis,
  'ResizeObserver',
  class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  },
);

let root: Root;
let container: HTMLDivElement;
const render = (ui: JSX.Element): void => act(() => root.render(ui));
const all = (id: string): HTMLElement[] => [
  ...document.body.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`),
];
const byId = (id: string): HTMLElement | null => all(id)[0] ?? null;
const text = (id: string): string | null => byId(id)?.textContent ?? null;
const click = (id: string): void => {
  const element = byId(id);
  if (element === null) throw new Error(`no ${id}`);
  act(() => element.click());
};

beforeAll(() => {
  const config = parseModelPackageConfig(
    JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')),
  );
  initModelAliases(config.modelAliases);
  initClaudeModels(config.claudeModels);
  initCodexModels(config.codexModels);
});
beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  localStorage.clear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  jest.useRealTimers();
});

const ROOT = resolve(__dirname, '../../../..');
const corpus = [
  'packages/desktop-shared/resources/pipelines',
  'example-pipelines',
].flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name): [string, string] => [
      `${dir}/${name}`,
      readFileSync(join(ROOT, dir, name), 'utf8')
        .replaceAll('{{BRAND_EXPRESSION_ROOT}}', 'canopy')
        .replaceAll('{{BRAND_REPORT_ACTION_ID}}', 'pipeline-report')
        .replaceAll('{{BRAND_OUTPUT_VARIABLE_NAME}}', 'brandOutput')
        .replace(/\{\{BRAND_[A-Z_]+\}\}/g, 'BRAND'),
    ]),
);

function cardTypes(nodes: readonly WorkflowStackNode[]): string[] {
  return nodes.flatMap((node) => {
    switch (node.kind) {
      case 'step':
        return node.uses === undefined
          ? [node.script ? 'run' : 'step']
          : [builtinActionId(node.uses) ?? node.uses];
      case 'empty-job':
        return ['empty-job'];
      case 'parallel':
        return node.columns.flatMap((column) => cardTypes(column.nodes));
      case 'paths':
        return node.paths.flatMap((path) => cardTypes(path.nodes));
      default:
        return node.layers.flat().flatMap((job) => cardTypes(job.nodes));
    }
  });
}

describe('the workflow designer', () => {
  let session: PipelineEditorSession | null = null;
  const current = (): PipelineEditorSession => {
    if (!session) throw new Error('not rendered');
    return session;
  };
  function Editor(): JSX.Element {
    session = usePipelineEditorSession(
      { pipelineId: 'corpus' },
      { bindShortcuts: false },
    );
    return <PipelineEditorBody session={session} />;
  }

  it('shows details for each configured card layout in the workflow corpus', () => {
    expect(corpus.length).toBeGreaterThan(10);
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
    expect(named.get('ask-an-agent') ?? 0).toBeGreaterThan(0);
    expect(named.get('script') ?? 0).toBeGreaterThan(0);
    for (const layout of ['ask-an-agent', 'script'])
      expect([layout, lined.get(layout) ?? 0]).toEqual([
        layout,
        named.get(layout) ?? 0,
      ]);
    expect([...named.keys()].filter((layout) => !lined.get(layout))).toEqual(
      [],
    );
  });

  it.each(corpus)(
    'opens %s with no warning, selects one card of each kind, and saves it unchanged',
    async (_file, source) => {
      const pipeline = parsePipelineText(source);
      delete pipeline.readonly;
      const info: PipelineInfo = {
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
      const save = jest.fn<Promise<object>, [{ content: Pipeline }]>(() =>
        Promise.resolve({ success: true, data: info }),
      );
      const content = parsePipelineText(source);
      Object.defineProperty(window, 'pipelines', {
        configurable: true,
        value: {
          get: () =>
            Promise.resolve({ success: true, data: { content, info } }),
          save,
        },
      });
      render(<Editor />);
      await act(async () => {
        for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
      });
      act(() => current().setMainView('designer'));
      expect(byId('workflow-designer')).not.toBeNull();
      expect(byId('workflow-designer-card-warning')).toBeNull();

      const cards = all('workflow-designer-card');
      const types = cardTypes(projectWorkflowStack(pipeline).nodes);
      expect(types).toHaveLength(cards.length);
      const kinds = new Set<string>();
      let settingsTabs = 0;
      for (const card of cards) {
        const label = card
          .querySelector('.fg-tertiary')
          ?.textContent?.replace(/^\d+\.\s*/, '');
        const kind = `${types[Number(card.dataset.workflowCard) - 1]}:${label}`;
        if (kinds.has(kind)) continue;
        kinds.add(kind);
        act(() => card.click());
        expect(byId('workflow-details-panel')).not.toBeNull();
        if (byId('workflow-details-panel-tab-settings') === null) continue;
        settingsTabs += 1;
        click('workflow-details-panel-tab-settings');
      }
      expect(settingsTabs).toBeGreaterThan(0);
      act(() => current().editor.setSelection({ type: 'none' }));

      expect(current().editor.isDirty).toBe(false);
      expect(current().editor.canSave).toBe(false);
      await act(async () => {
        await current().editor.save();
      });
      expect(save).toHaveBeenCalledTimes(1);
      const saved = save.mock.calls[0]?.[0].content;
      if (!saved) throw new Error('nothing saved');
      expect(saved).toEqual(pipeline);
      expect(serializePipelineDocument(saved)).toBe(
        serializePipelineDocument(pipeline),
      );
    },
  );

  it('sums up each step on its card, warns on the step at fault, and survives a step it can’t read', () => {
    const pipeline = parsePipelineText(`name: cards
on:
  dispatch: {}
model_aliases:
  - { id: house, name: House }
jobs:
  main:
    steps:
      - uses: builtin/agent-prompt
        with: { prompt: Hi, model: house, thinking_effort: medium, permission_preset: read_only }
      - uses: builtin/agent-prompt
        with: { prompt: Hi, model: '\${{ inputs.model }}', permission_preset: read_only }
      - run: pwd
        shell: bash
        working_directory: sub
      - uses: builtin/http-request
        with: { url: 'https://example.com/hook', method: post }
      - uses: builtin/agent-prompt
        with: { prompt: Hi, model: no-such-model }
      - uses: builtin/agent-prompt
        with: { prompt: Hi }
      - run: echo hi
      - uses: 42
      - uses: {}
      - uses: builtin/agent-prompt
        with: { model: { name: sonnet }, permission_preset: [read_only], thinking_effort: 7 }
`);
    const issues = getDraftValidation(pipeline);
    const lines = designerCardLines(pipeline, issues);
    const clean = designerCardLines(pipeline, []).get(
      workflowStepCardKey('main', 4),
    );
    expect(clean?.detail?.text).toBe('no-such-model');
    expect(clean?.warning).toBeUndefined();
    const line = (step: number): ReturnType<typeof lines.get> =>
      lines.get(workflowStepCardKey('main', step));
    expect(
      Array.from({ length: 10 }, (_, step) => line(step)?.detail?.text),
    ).toEqual([
      'house · Medium · Read only',
      'Read only',
      'bash · in sub',
      'POST · https://example.com/hook',
      'no-such-model',
      ...Array.from({ length: 5 }, () => undefined),
    ]);
    render(
      <WorkflowDesigner
        stack={projectWorkflowStack(pipeline)}
        selection={{ type: 'none' }}
        onClearSelection={(): void => undefined}
        cardLines={lines}
      />,
    );
    const warning =
      '“no-such-model” isn’t a model or model alias this workflow knows.';
    expect(
      all('workflow-designer-card')
        .slice(0, 7)
        .map(
          (card) =>
            card.querySelector('[data-testid="workflow-designer-card-warning"]')
              ?.textContent,
        ),
    ).toEqual([
      ...Array.from({ length: 4 }, () => undefined),
      warning,
      undefined,
      undefined,
    ]);
  });
});

function activity(fields: Partial<ScheduledActivity> = {}): ScheduledActivity {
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
    nextRunAt: '2026-12-19T00:00:00.000Z',
    failureCount: 0,
    ...fields,
  };
}

describe("a Bot's Schedules tab", () => {
  const now = Date.parse('2026-12-18T20:00:00.000Z');
  const onRetry = jest.fn();
  const show = (
    schedules: BotSchedulesPanelProps['schedules'],
    timeZone = 'Asia/Tokyo',
  ): void =>
    render(
      <BotSchedulesPanel
        {...{ schedules, timeZone, now, onRetry }}
        testIdPrefix="bot"
      />,
    );

  it('says when it is loading, when Bots are off, when it can’t read, and when there are none', () => {
    jest.useFakeTimers();
    show({ status: 'loading' });
    act(() => {
      jest.advanceTimersByTime(5_000);
    });
    expect(byId('bot-schedules-skeleton')).not.toBeNull();
    show({ status: 'off' });
    expect(text('bot-schedules-off')).toBe('Bots are off on your computer.');
    expect(byId('bot-schedules-time-zone')).toBeNull();
    show({ status: 'unreadable' });
    expect(text('bot-schedules-load-error')).toContain(
      'Couldn’t load this Bot’s schedules.',
    );
    click('bot-schedules-retry');
    expect(onRetry).toHaveBeenCalledTimes(1);
    show({ status: 'ok', rows: [] });
    expect(text('bot-schedules-empty')).toContain('No schedules yet');
    expect(text('bot-schedules-time-zone')).toBe(
      'Times are in Tokyo time (UTC+9).',
    );
  });

  it("lists each schedule read-only, with its words, status and times in the computer's zone, and nothing private", () => {
    const cron = (
      expression: string,
      timezone = 'local',
    ): BotScheduleSource['schedule'] => ({
      kind: 'cron',
      expression,
      timezone,
    });
    const weekdays = 'Every weekday at 09:00';
    const next = 'On · Next: Today, 9:00 AM';
    type Stored = Omit<Partial<ScheduledActivity>, 'reviewHold' | 'schedule'> &
      Pick<Partial<BotScheduleSource>, 'reviewHold' | 'schedule'>;
    const stored: [Stored, string, string][] = [
      [
        {
          lastResult: {
            status: 'failure',
            completedAt: '2026-12-18T18:00:00.000Z',
            message: 'SECRET-MESSAGE',
          },
        },
        weekdays,
        `${next} · Last run failed 2h ago`,
      ],
      [
        { enabled: false, disabledReason: 'Its Bot was deleted.' },
        weekdays,
        'Off · Its Bot was deleted.',
      ],
      [{ reviewHold: 'shared-bot' }, weekdays, 'Off · Came with a shared Bot'],
      [
        { reviewHold: 'bot-template' },
        weekdays,
        'Off · Came with the Bot’s template',
      ],
      [{ reviewHold: 'future' }, weekdays, 'Off · Needs your review'],
      [
        {
          usageLimitWait: {
            provider: 'claude',
            scheduledFor: '2026-12-19T00:00:00.000Z',
            since: '2026-12-18T19:00:00.000Z',
          },
        },
        weekdays,
        'Waiting for usage limits to reset',
      ],
      [{ schedule: cron('*/7 * * * *') }, '*/7 * * * *', next],
      [
        {
          schedule: {
            kind: 'one_time',
            runAt: '2026-12-31T00:30:00.000Z',
            timezone: 'local',
          },
          nextRunAt: '2026-12-31T00:30:00.000Z',
        },
        'Once, Dec 31 at 9:30 AM',
        'On · Next: Dec 31, 9:30 AM',
      ],
      [
        { schedule: cron('0 9 * * *', 'Europe/Paris') },
        'This schedule can’t be shown here',
        next,
      ],
      [
        { action: { type: 'worktree_pipeline', pipelineId: 'p1' } },
        weekdays,
        next,
      ],
    ];
    const rows = botScheduleRows(
      [
        ...stored.map(([fields], index) => ({
          ...activity({ id: `s${index}` }),
          ...fields,
        })),
        activity({
          id: 'composer',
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
    show({ status: 'ok', rows });
    expect(byId('bot-schedules-row-composer')).toBeNull();
    expect(text('bot-schedules-row-s0')).toContain('Morning summary');
    stored.forEach(([, when, status], index) => {
      const id = `bot-schedules-row-s${index}`;
      expect([text(`${id}-when`), text(`${id}-status`)]).toEqual([
        expect.stringContaining(when),
        status,
      ]);
    });
    expect(text('bot-schedules-time-zone')).toBe(
      'Times are in Tokyo time (UTC+9).',
    );
    expect(text('bot-schedules-read-only')).toContain(
      'Change this Bot’s schedules in the app on your computer.',
    );
    expect(container.querySelectorAll('button, [role="switch"]')).toHaveLength(
      0,
    );
    expect(document.body.textContent).not.toContain('SECRET');

    show({ status: 'ok', rows }, 'Not/AZone');
    expect(text('bot-schedules-row-s0-status')).toBe(
      'On · Last run failed 2h ago',
    );
    expect(text('bot-schedules-row-s7-when')).toBe('Once');
  });
});

describe('the schedule preset picker', () => {
  let expression = '';
  const written: string[] = [];
  const zone = 'Asia/Tokyo';

  function draw(next = expression): void {
    expression = next;
    render(
      <BotSchedulePresetPicker
        expression={expression}
        onExpressionChange={(cron): void => {
          written.push(cron);
          expression = cron;
        }}
        timeOptions={(keep) => buildTimeSlotOptions({ keep: [keep] })}
        timeZoneNote={scheduleTimeZoneNote({ kind: 'local' }, zone)}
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
      />,
    );
  }
  const shown = (id: string): string | null | undefined =>
    byId(id)?.getAttribute('data-value');
  const cronField = (): HTMLInputElement => {
    const input = byId('pick-cron');
    if (!(input instanceof HTMLInputElement)) throw new Error('no cron field');
    return input;
  };
  const choose = (id: string, value: string): void => {
    click(id);
    const option = document.body.querySelector<HTMLElement>(
      `[role="option"][data-value="${value}"]`,
    );
    if (option === null) throw new Error(`no option ${value} in ${id}`);
    act(() => option.click());
    draw();
  };
  beforeEach(() => {
    written.length = 0;
  });

  it('offers five presets, writes each as its cron with the time kept, and names the time zone', () => {
    draw('0 9 * * *');
    click('pick-kind');
    expect(
      Array.from(
        document.body.querySelectorAll('[role="option"]'),
        (option) => option.textContent,
      ),
    ).toEqual([
      'Every hour',
      'Every day',
      'Every weekday',
      'Every week',
      'Custom',
    ]);
    click('pick-kind');
    expect([shown('pick-kind'), shown('pick-time')]).toEqual([
      'daily',
      '09:00',
    ]);
    const picks: [string, string, string][] = [
      ['pick-kind', 'weekdays', '0 9 * * 1-5'],
      ['pick-time', '13:30', '30 13 * * 1-5'],
      ['pick-kind', 'weekly', '30 13 * * 1'],
      ['pick-day', '5', '30 13 * * 5'],
      ['pick-kind', 'hourly', '0 * * * *'],
      ['pick-kind', 'daily', '0 9 * * *'],
    ];
    for (const [field, value, cron] of picks) {
      choose(field, value);
      expect([shown(field), expression]).toEqual([value, cron]);
    }
    expect(written).toEqual(picks.map(([, , cron]) => cron));

    expect(text('pick-time-zone')).toBe('Times are in Asia/Tokyo.');
    expect(scheduleTimeZoneNote({ kind: 'local' })).toBe(
      'Times are in this computer’s time zone.',
    );
    expect(scheduleTimeZoneNote({ kind: 'cloud', timeZone: 'UTC' }, zone)).toBe(
      'Times are in UTC, where the cloud runs it. The cloud sets its next runs.',
    );
    expect(scheduleTimeZoneNote({ kind: 'cloud' }, zone)).toBe(
      'Runs in the cloud. The cloud sets its time zone and next runs.',
    );
    expect(scheduleTimeZoneNote({ kind: 'unknown' }, zone)).toBe(
      'Next runs show once its location is known.',
    );
  });

  it('opens a saved cron on its preset, and any other as Custom, changing neither', () => {
    draw('0 9 * * 1-5');
    expect(shown('pick-kind')).toBe('weekdays');
    expect(byId('pick-cron')).toBeNull();
    draw('7 9 * * 1-5');
    expect(shown('pick-time')).toBe('09:07');
    for (const custom of ['*/7 * * * *', '30 * * * *', '0 9 1 * *', '']) {
      draw(custom);
      expect([shown('pick-kind'), cronField().value]).toEqual([
        'custom',
        custom,
      ]);
    }
    expect(written).toEqual([]);
  });

  it('keeps the text and the focused field while a person types a cron, until they pick a preset', () => {
    draw('*/7 * * * *');
    const field = cronField();
    act(() => field.focus());
    for (const typed of ['0 9 * * 1', '0 9 * * 1,', '0 9 * * 1,3']) {
      act(() => {
        Reflect.set(HTMLInputElement.prototype, 'value', typed, field);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
      draw();
      expect(shown('pick-kind')).toBe('custom');
      expect(cronField()).toBe(field);
      expect(document.activeElement).toBe(field);
      expect(field.value).toBe(typed);
    }
    choose('pick-kind', 'daily');
    expect([shown('pick-kind'), expression]).toEqual(['daily', '0 9 * * *']);

    choose('pick-kind', 'custom');
    expect(cronField().value).toBe('0 9 * * *');
    draw('0 10 * * *');
    expect(shown('pick-kind')).toBe('custom');
    choose('pick-kind', 'weekly');
    expect(shown('pick-kind')).toBe('weekly');
    expect(written).toEqual(['0 9 * * *', '0 10 * * 1']);
  });
});

describe('the Triggers tab of a Bot made from a template', () => {
  const template = (
    id: string,
  ): BotTriggersPanelProps['createdFromTemplate'] => {
    const provenance = botTemplateProvenance({ id, version: 1 });
    if (!provenance) throw new Error(`no template ${id}`);
    return provenance;
  };
  const show = (
    source: string,
    over: Partial<BotTriggersPanelProps>,
  ): BotTriggerChange[] => {
    const changes: BotTriggerChange[] = [];
    render(
      <BotTriggersPanel
        botId="bot_01jabcdefghjkmnpqrstvwxyt3"
        botName="PR reviewer"
        triggers={EMPTY_BOT_TRIGGER_SETTINGS}
        loadFailed={false}
        failure={null}
        onRetry={() => undefined}
        onChange={(change) => changes.push(change)}
        hasPinnedProjects
        repositories={[]}
        testIdPrefix="t"
        {...over}
      />,
    );
    click(`t-triggers-tab-${source}`);
    return changes;
  };

  it.each<
    [string, string, string | null, string, string | null, BotTriggerChange]
  >([
    [
      'GitHub with exactly its suggested events',
      'github',
      'pr-reviewer',
      'PR reviewer',
      'Suggested by PR reviewer: Review requested',
      { op: 'setUpWith', source: 'github', events: ['review_requested'] },
    ],
    [
      'Linear with its suggested events and the default label',
      'linear',
      'project-triage',
      'Issue triage',
      'Suggested by Issue triage: Assigned, Labelled',
      {
        op: 'setUpWith',
        source: 'linear',
        events: ['assigned', 'labelled'],
        label: 'bot:issue-triage',
      },
    ],
    [
      'a webhook by creating its URL',
      'webhook',
      'deploy-watch',
      'Deploy watch',
      'Suggested by Deploy watch: Webhook call',
      { op: 'setUp', source: 'webhook' },
    ],
    [
      'GitHub plainly for a Bot made from scratch',
      'github',
      null,
      'PR reviewer',
      null,
      { op: 'setUp', source: 'github' },
    ],
  ])('turns on %s', (_label, source, from, botName, suggestion, change) => {
    const changes = show(source, {
      createdFromTemplate: from === null ? null : template(from),
      botName,
    });
    expect(text(`t-triggers-${source}-suggestion`)).toBe(suggestion);
    click(`t-triggers-${source}-setup`);
    expect(changes).toEqual([change]);
  });

  it('waits for a pinned project, and suggests nothing where nothing can be set up', () => {
    const createdFromTemplate = template('pr-reviewer');
    show('github', { createdFromTemplate, hasPinnedProjects: false });
    expect(text('t-triggers-github-suggestion')).toContain('Review requested');
    expect(text('t-triggers-github-empty')).toContain(
      'Pin a project first, then pick the events I react to.',
    );
    expect(byId('t-triggers-github-setup')).toHaveProperty('disabled', true);

    show('github', { createdFromTemplate, readOnly: { webhookUrlSet: false } });
    expect(byId('t-triggers-github-suggestion')).toBeNull();
    const events = {
      ci_failed: false,
      pr_merged: false,
      review_requested: true,
    };
    show('github', {
      createdFromTemplate,
      triggers: { ...EMPTY_BOT_TRIGGER_SETTINGS, github: { events } },
    });
    expect(byId('t-triggers-github-suggestion')).toBeNull();
    expect(byId('t-triggers-github-setup')).toBeNull();
  });
});

describe('a Bot schedule that posts to its Primary chat', () => {
  const customBot = 'bot_01m98b4882hae2b6y7ck6c7q5g';
  const prompt = 'Summarize yesterday';
  const saved = (state: FormState): AutomationAction | undefined =>
    buildAction({ ...state, prompt }).action;
  const fresh = (botsOn: boolean): FormState =>
    applyAppAdvisorActionCategorySelection(
      emptyFormState(),
      botTargetRunMode(botsOn, undefined),
    );

  it('is offered first and picked for a Bot, only while Bots are on', () => {
    const bot = fresh(true);
    expect(automationFormChatRunMode(bot)).toBe('primary_chat');
    expect(botRunInModes(true, bot)).toEqual([
      'primary_chat',
      'new_chat',
      'existing_chat',
    ]);
    const custom = applyAutomationFormBot(bot, customBot);
    expect(automationFormChatRunMode(custom)).toBe('primary_chat');
    expect(botRunInModes(true, custom)).toEqual(['primary_chat', 'new_chat']);
    const seeded = automationDraftFromSeed({ botId: customBot });
    expect(automationFormCustomBotId(seeded)).toBe(customBot);
    expect(automationFormChatRunMode(seeded)).toBe('primary_chat');
    const perRun = applyAppAdvisorRunModeSelection(custom, 'new_chat');
    expect(saved(perRun)).toEqual({
      type: 'app_advisor_prompt',
      botId: customBot,
      prompt,
    });
    expect(
      automationFormChatRunMode(
        applyAutomationFormBot(perRun, APP_ADVISOR_BOT_ID),
      ),
    ).toBe('new_chat');

    const off = fresh(false);
    expect(automationFormChatRunMode(off)).toBe('new_chat');
    expect(botRunInModes(false, off)).toEqual(['new_chat', 'existing_chat']);
    expect(saved(off)).toEqual({ type: 'app_advisor_prompt', prompt });
  });

  it.each([
    ['the default Bot', APP_ADVISOR_BOT_ID, {}],
    ['a custom Bot', customBot, { botId: customBot }],
  ])(
    'is saved for %s and read back the same, also as a workflow',
    (_label, botId, stored) => {
      const action = saved(applyAutomationFormBot(fresh(true), botId));
      expect(action).toEqual({
        type: 'app_advisor_prompt',
        ...stored,
        workEntryId: BOT_PRIMARY_SCOPE_ID,
        prompt,
      });
      if (action?.type !== 'app_advisor_prompt') throw new Error('no action');
      expect(getAutomationChatRunMode(action)).toBe('primary_chat');
      expect(getAutomationExistingChatTarget(action)).toBeUndefined();
      const { pipeline, inputs } = chatAutomationToPipeline(
        activity({ action }),
      );
      expect(inputs).toEqual({ bot_id: botId, task_id: BOT_PRIMARY_SCOPE_ID });
      expect(ownedPipelineToChatAction(pipeline, inputs, () => false)).toEqual(
        action,
      );
      const reopened = activityToFormState(activity({ action }));
      expect(automationFormChatRunMode(reopened)).toBe('primary_chat');
      expect(automationFormChatTarget(reopened)).toBeUndefined();
      expect(botRunInModes(false, reopened)[0]).toBe('primary_chat');
      expect(saved(reopened)).toEqual(action);
    },
  );

  it('reads as Primary chat, not an unlisted task, in a converted workflow', () => {
    expect(
      pipelineTaskEntries(
        withBotPrimaryTaskChoice([{ id: 'entry-1', name: 'Weekly review' }]),
        { value: BOT_PRIMARY_SCOPE_ID, required: true },
      )?.map((entry) => entry.label),
    ).toEqual(['Primary chat', 'Weekly review']);
  });
});

registerPlanImportNoticeSuite();
registerFileTabFillSuite();
registerGuestSignInSuite();
registerFailedShareSaveSuite();
registerMessageBoxSendsSuite();
registerPinnedPromptRedrawSuite();
registerStopShortcutOpenPanelSuite();
registerPromptMentionProblemGolden();
registerMovedSavedPromptsSuite();
registerOneHomeEntryPerSendSuite();
registerFirstChatMessageSuite();
registerSharedChatDraftSuite();
registerManagedDelegationUnavailableSuite();
registerJiraSettingsSuite();
registerToolApprovalFileNameSuite();
registerSubagentStopQueueSuite();
registerCreateTaskIssueSearchSuite();
registerPastedIssueLinkSuite();
registerNewTaskSignInSuite();
registerLinkedIssueChoicesSuite();
registerRefusedItemSaveSuite();
