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
