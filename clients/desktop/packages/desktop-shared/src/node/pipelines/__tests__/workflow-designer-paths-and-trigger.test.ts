import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { evaluateCondition } from '@canopy/execution-engine/node/pipelines/executor/expression-evaluator';
import { buildExpressionContext } from '@canopy/execution-engine/node/pipelines/executor/execution-context';
import { parseRouterRoutes } from '@canopy/execution-engine/builtin-actions/_lib/host-helper-model';
import {
  getTriggerInputDefs,
  getTriggerTypes,
  type Job,
  type Pipeline,
  type Step,
} from '@canopy/pipeline-interop/document';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import {
  projectWorkflowStack,
  type WorkflowStackNode,
  type WorkflowStackPaths,
} from '@canopy/pipeline-interop/workflow-designer';
import {
  insertWorkflowStep,
  removeWorkflowStep,
  setWorkflowStepId,
  type WorkflowDesignerEditResult,
} from '@canopy/pipeline-interop/workflow-designer-edits';
import {
  readWorkflowRouterInput,
  readWorkflowSplit,
  setWorkflowRouterInput,
  workflowRouterReadsFile,
} from '@canopy/pipeline-interop/workflow-designer-split';
import {
  addWorkflowPath,
  canSplitWorkflowJob,
  removeWorkflowPath,
  removeWorkflowSplit,
  renameWorkflowPath,
  splitWorkflowJob,
} from '@canopy/pipeline-interop/workflow-designer-split-edits';
import {
  projectWorkflowTrigger,
  readWorkflowAsksFor,
  runContextRoots,
  setManualEntries,
  setWorkflowAsksFor,
  WORKFLOW_MANUAL_ENTRIES,
  type WorkflowTriggerEditResult,
} from '@canopy/pipeline-interop/workflow-designer-trigger';
import type { PipelineTrigger } from '@canopy/pipeline-interop';

type EditResult = WorkflowDesignerEditResult | WorkflowTriggerEditResult;

const ROOT = resolve(__dirname, '../../../../../..');
const shipped = [
  'packages/desktop-shared/resources/pipelines',
  'example-pipelines',
].flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => ({
      name,
      pipeline: parsePipelineText(
        readFileSync(join(ROOT, dir, name), 'utf8')
          .replaceAll('{{BRAND_EXPRESSION_ROOT}}', 'canopy')
          .replaceAll('{{BRAND_REPORT_ACTION_ID}}', 'pipeline-report')
          .replaceAll('{{BRAND_OUTPUT_VARIABLE_NAME}}', 'brandOutput')
          .replace(/\{\{BRAND_[A-Z_]+\}\}/g, 'BRAND'),
      ),
    })),
);

const refusal = (result: EditResult): unknown =>
  result.ok ? 'ok' : result.refusal;
const kind = (result: EditResult): string =>
  result.ok ? 'ok' : result.refusal.kind;
function applied(result: EditResult): Pipeline {
  if (!result.ok) throw new Error(`refused: ${result.refusal.kind}`);
  return result.pipeline;
}

const flow = (
  jobs: Record<string, Job>,
  on: Pipeline['on'] = 'dispatch',
): { name: string; on: PipelineTrigger; jobs: Record<string, Job> } => ({
  name: 'Fixture',
  on,
  jobs,
});
const echo = (id: string, extra: Partial<Step> = {}): Step => ({
  id,
  run: `echo ${id}`,
  ...extra,
});

function pathsIn(nodes: readonly WorkflowStackNode[]): WorkflowStackPaths[] {
  return nodes.flatMap((node) => {
    if (node.kind === 'paths') return [node];
    if (node.kind === 'parallel')
      return node.columns.flatMap((column) => pathsIn(column.nodes));
    return [];
  });
}
const drawn = (pipeline: Pipeline): WorkflowStackPaths[] =>
  pathsIn(projectWorkflowStack(pipeline).nodes);
const labels = (pipeline: Pipeline): string[] =>
  drawn(pipeline).flatMap((split) => split.paths.map((path) => path.label));
function jobsShown(nodes: readonly WorkflowStackNode[]): string[] {
  const shown = nodes.flatMap((node): string[] => {
    if (node.kind === 'unsupported') return [...node.jobIds];
    if (node.kind === 'parallel')
      return node.columns.flatMap((column) => jobsShown(column.nodes));
    if (node.kind === 'paths')
      return node.paths.flatMap((path) => jobsShown(path.nodes));
    return [node.jobId];
  });
  return [...new Set(shown)].sort();
}

const plain = flow({ build: { steps: [echo('a'), echo('b')] } });
const split = applied(splitWorkflowJob(plain, 'build'));
const three = applied(addWorkflowPath(split, 'build'));
const withStep = (
  pipeline: Pipeline,
  jobId: string,
  index: number,
  step: Step,
): Pipeline => applied(insertWorkflowStep(pipeline, jobId, index, step));
function changed(edit: (jobs: Record<string, Job>) => void): Pipeline {
  const draft = structuredClone(three);
  edit(draft.jobs);
  return draft;
}
const reads = (reader: object): object => ({ kind: 'reads', reader });

describe('splitting a workflow into paths', () => {
  it('works on every shipped workflow, and removing the split restores it', () => {
    let splits = 0;
    for (const { name, pipeline } of shipped)
      for (const jobId of Object.keys(pipeline.jobs)) {
        if (!canSplitWorkflowJob(pipeline, jobId)) continue;
        splits += 1;
        const after = applied(splitWorkflowJob(pipeline, jobId));
        expect([name, jobId, labels(after)]).toEqual([
          name,
          jobId,
          ['Path 1', 'Path 2'],
        ]);
        expect(jobsShown(projectWorkflowStack(after).nodes)).toEqual(
          Object.keys(after.jobs).sort(),
        );
        const kept: unknown = expect.anything();
        expect(after.jobs).toMatchObject({
          ...pipeline.jobs,
          [jobId]: kept,
        });
        expect(applied(removeWorkflowSplit(after, jobId))).toEqual(pipeline);
      }
    expect(splits).toBeGreaterThan(0);
  });

  it('is offered only on a plain job that nothing follows', () => {
    const filled = withStep(split, 'path', 0, echo('p'));
    const cases: [Pipeline, string][] = [
      [
        flow({
          first: { steps: [echo('a')] },
          second: { needs: ['first'], steps: [echo('b')] },
        }),
        'first',
      ],
      [
        flow({
          grid: {
            strategy: { matrix: { os: ['a', 'b'] } },
            steps: [echo('m')],
          },
        }),
        'grid',
      ],
      [split, 'path'],
      [filled, 'path'],
      ...['true', 'false', 'null'].map((name): [Pipeline, string] => [
        flow({ [name]: { steps: [echo('a')] } }),
        name,
      ]),
    ];
    for (const [pipeline, jobId] of cases) {
      expect([jobId, canSplitWorkflowJob(pipeline, jobId)]).toEqual([
        jobId,
        false,
      ]);
      expect(kind(splitWorkflowJob(pipeline, jobId))).toBe('not-editable');
    }
  });

  it('runs only the chosen path, and none after a failure', () => {
    const { build, path } = split.jobs;
    const router = build?.steps[2];
    expect(router).toEqual({
      id: 'split',
      name: 'Split into paths',
      uses: 'builtin/router',
      with: { text: '', routes: '["Path 1","Path 2"]' },
    });
    expect(parseRouterRoutes(String(router?.with?.routes))).toEqual([
      'Path 1',
      'Path 2',
    ]);
    expect(build?.outputs).toEqual({
      route: '${{ steps.split.outputs.route }}',
    });
    expect(path).toMatchObject({ needs: ['build'], steps: [] });
    const runs = (jobId: string, route: string, result = 'success'): boolean =>
      evaluateCondition(
        String(split.jobs[jobId]?.if),
        buildExpressionContext({
          needs: { build: { result, outputs: { route } } },
        }),
        {
          success: () => result === 'success',
          failure: () => result === 'failure',
        },
      );
    expect([
      runs('path', 'Path 1'),
      runs('path_2', 'Path 1'),
      runs('path_2', 'Path 2'),
      runs('path', ''),
      runs('path', 'Path 1', 'failure'),
    ]).toEqual([true, false, true, false, false]);
  });

  it('keeps names that are already taken', () => {
    const taken = flow({
      build: {
        steps: [echo('split')],
        outputs: { route: 'kept', route_2: 'kept too' },
      },
    });
    const after = applied(splitWorkflowJob(taken, 'build'));
    expect(after.jobs.build?.outputs).toEqual({
      route: 'kept',
      route_2: 'kept too',
      route_3: '${{ steps.split_2.outputs.route }}',
    });
    expect(applied(removeWorkflowSplit(after, 'build'))).toEqual(taken);
  });

  it.each([
    ['', 'empty'],
    ['  ', 'empty'],
    [' Urgent', 'characters'],
    ["it's", 'characters'],
    ['a"b', 'characters'],
    ['a\\b', 'characters'],
    ['a\nb', 'characters'],
    ['${{ 1 }}', 'characters'],
    ['Needs  review', 'characters'],
    ['Needs\u00a0review', 'characters'],
    ['path 2', 'duplicate'],
    ['x'.repeat(61), 'too-long'],
  ])('refuses to name a path %j', (label, problem) => {
    expect(refusal(renameWorkflowPath(split, 'build', 'path', label))).toEqual({
      kind: 'path-label',
      problem,
    });
  });

  it('renames, adds and removes paths, and can keep one as what follows', () => {
    const renamed = applied(
      renameWorkflowPath(split, 'build', 'path', 'Needs review'),
    );
    expect(renamed.jobs.build?.steps[2]?.with?.routes).toBe(
      '["Needs review","Path 2"]',
    );
    expect(renamed.jobs.path).toEqual({
      name: 'Needs review',
      needs: ['build'],
      if: "success() && needs.build.outputs.route == 'Needs review'",
      steps: [],
    });
    expect(labels(renamed)).toEqual(['Needs review', 'Path 2']);

    expect(kind(removeWorkflowPath(split, 'build', 'path'))).toBe(
      'too-few-paths',
    );
    expect(labels(three)).toEqual(['Path 1', 'Path 2', 'Path 3']);
    const two = applied(removeWorkflowPath(three, 'build', 'path'));
    expect(two.jobs.path).toBeUndefined();
    expect(labels(applied(addWorkflowPath(two, 'build')))).toEqual([
      'Path 2',
      'Path 3',
      'Path 4',
    ]);

    const filled = withStep(split, 'path_2', 0, echo('p'));
    expect(
      applied(removeWorkflowSplit(filled, 'build', 'path_2')).jobs,
    ).toEqual({
      ...plain.jobs,
      path_2: { name: 'Path 2', needs: ['build'], steps: [echo('p')] },
    });
  });

  it.each<[string, (jobs: Record<string, Job>) => void]>([
    [
      'something follows the paths',
      (jobs): void => {
        jobs.join = { needs: ['path'], if: 'always()', steps: [echo('j')] };
      },
    ],
    [
      'something else follows the job',
      (jobs): void => {
        jobs.after = { needs: ['build'], if: 'always()', steps: [echo('x')] };
      },
    ],
    [
      'a path runs on another condition',
      (jobs): void => {
        jobs.path = {
          ...jobs.path,
          steps: [],
          if: "needs.build.outputs.route == 'Path 1'",
        };
      },
    ],
    [
      'a path holds a condition it cannot show',
      (jobs): void => {
        jobs.path_2 = {
          ...jobs.path_2,
          steps: [echo('k', { if: '${{ always() }}' })],
        };
      },
    ],
    ...[
      'Path 1, Path 2, Path 3',
      '["Path 1","Path 2"]',
      '["${{ 1 }}","Path 2","Path 3"]',
    ].map((routes): [string, (jobs: Record<string, Job>) => void] => [
      `the routes are ${routes}`,
      (jobs): void => {
        const router = jobs.build?.steps[2];
        if (router) router.with = { ...router.with, routes };
        if (routes.includes('$') && jobs.path)
          jobs.path.if = "success() && needs.build.outputs.route == '${{ 1 }}'";
      },
    ]),
    [
      'the split may not run',
      (jobs): void => {
        const router = jobs.build?.steps[2];
        if (router) router.if = 'false';
      },
    ],
  ])('leaves a split alone when %s', (_case, edit) => {
    const pipeline = changed(edit);
    expect(drawn(pipeline)).toEqual([]);
    expect(jobsShown(projectWorkflowStack(pipeline).nodes)).toEqual(
      Object.keys(pipeline.jobs).sort(),
    );
    for (const result of [
      addWorkflowPath(pipeline, 'build'),
      removeWorkflowPath(pipeline, 'build', 'path_2'),
      renameWorkflowPath(pipeline, 'build', 'path', 'Renamed'),
      removeWorkflowSplit(pipeline, 'build'),
    ])
      expect(kind(result)).toBe('not-editable');
  });

  it('refuses a change that something reading the choice would miss', () => {
    const rename = (pipeline: Pipeline, path = 'path_3'): unknown =>
      refusal(renameWorkflowPath(pipeline, 'build', path, 'Urgent'));
    const remove = (pipeline: Pipeline, path = 'path_3'): unknown =>
      refusal(removeWorkflowPath(pipeline, 'build', path));
    const undo = (pipeline: Pipeline, keep?: string): unknown =>
      refusal(removeWorkflowSplit(pipeline, 'build', keep));

    const after = withStep(
      three,
      'build',
      3,
      echo('after', { if: "steps.split.outputs.route == 'Path 3'" }),
    );
    const byStep = reads({ kind: 'step', stepIndex: 3, id: 'after' });
    for (const result of [rename(after), remove(after), undo(after)])
      expect(result).toEqual(byStep);
    expect(kind(removeWorkflowStep(split, 'build', 2))).toBe('reads');
    expect(kind(setWorkflowStepId(split, 'build', 2, 'other'))).toBe('reads');

    const inPath = withStep(
      three,
      'path',
      0,
      echo('p', { if: "needs.build.outputs.route == 'Path 3'" }),
    );
    const byPath = reads({ kind: 'path', label: 'Path 1' });
    for (const result of [rename(inPath), remove(inPath), undo(inPath, 'path')])
      expect(result).toEqual(byPath);
    for (const result of [
      remove(inPath, 'path'),
      undo(inPath),
      undo(inPath, 'path_2'),
    ])
      expect(result).toBe('ok');

    const published = changed((jobs) => {
      if (jobs.build?.outputs)
        jobs.build.outputs.urgent =
          "${{ steps.split.outputs.route == 'Path 3' }}";
    });
    const byOutput = reads({ kind: 'output', key: 'urgent' });
    for (const result of [rename(published), remove(published)])
      expect(result).toEqual(byOutput);

    const multiline = changed((jobs) => {
      if (jobs.path)
        jobs.path.continue_on_error =
          "${{ needs.build.outputs.route ==\n 'Path 1' }}";
    });
    expect(undo(multiline, 'path')).toEqual(byPath);

    const bound: Pipeline = {
      ...withStep(three, 'path_2', 0, echo('push')),
      dependencies: [
        {
          id: 'github',
          kind: 'connector',
          connector: 'github',
          steps: [' push '],
        },
      ],
    };
    const byDependency = reads({ kind: 'dependency', id: 'github' });
    expect(remove(bound, 'path_2')).toEqual(byDependency);
    expect(undo(bound)).toEqual(byDependency);
    expect([undo(bound, 'path_2'), remove(bound, 'path')]).toEqual([
      'ok',
      'ok',
    ]);
  });

  it('stops at the size it can still draw', () => {
    const chain = (length: number): Pipeline =>
      flow(
        Object.fromEntries(
          Array.from({ length }, (_, n) => [
            `j${String(n)}`,
            {
              ...(n > 0 ? { needs: [`j${String(n - 1)}`] } : {}),
              steps: [echo('s')],
            },
          ]),
        ),
      );
    expect(canSplitWorkflowJob(chain(399), 'j398')).toBe(true);
    expect(kind(splitWorkflowJob(chain(399), 'j398'))).toBe('too-large');
    const full = applied(
      addWorkflowPath(applied(splitWorkflowJob(chain(397), 'j396')), 'j396'),
    );
    expect(Object.keys(full.jobs)).toHaveLength(400);
    expect(kind(addWorkflowPath(full, 'j396'))).toBe('too-large');
  });

  it('warns until the split has something to decide on, and edits only the field you change', () => {
    expect(drawn(split)[0]?.missingInput).toBe(true);
    const router = split.jobs.build?.steps[2];
    if (!router) throw new Error('no router');
    let step = router;
    for (const [key, value] of [
      ['text', '${{ inputs.request }}'],
      ['criteria', 'Bugs go first.'],
      ['model', 'sonnet'],
      ['system_prompt', 'Prefer the shortest path.'],
    ] as const) {
      const next = setWorkflowRouterInput(step, key, value);
      expect(next).toEqual({ ...step, with: { ...step.with, [key]: value } });
      expect(readWorkflowRouterInput(next, key)).toEqual({
        kind: 'text',
        text: value,
      });
      expect(setWorkflowRouterInput(next, key, value)).toBe(next);
      step = next;
    }
    const decided = structuredClone(split);
    decided.jobs.build?.steps.splice(2, 1, step);
    expect(drawn(decided)[0]?.missingInput).toBe(false);
    const cleared = setWorkflowRouterInput(
      setWorkflowRouterInput(step, 'model', undefined),
      'system_prompt',
      '',
    );
    expect(cleared.with?.model).toBeUndefined();
    expect(cleared.with?.system_prompt).toBeUndefined();
    expect(cleared.with?.routes).toBe(router.with?.routes);
    expect(readWorkflowRouterInput(cleared, 'model').kind).toBe('unset');

    const typed: Step = {
      uses: 'builtin/router',
      with: { text: 5, model: '${{ inputs.model }}', routes: 'a,b' },
    };
    expect(readWorkflowRouterInput(typed, 'text')).toEqual({
      kind: 'text',
      text: '5',
    });
    expect(setWorkflowRouterInput(typed, 'text', '5')).toBe(typed);
    expect(readWorkflowRouterInput(typed, 'model').kind).toBe('held');
    expect(
      [' ', 'in.txt'].map((text_file) =>
        workflowRouterReadsFile({ ...typed, with: { text_file } }),
      ),
    ).toEqual([false, true]);
    expect(readWorkflowSplit(split, 'build')?.outputKey).toBe('route');
  });
});

describe('choosing what starts a workflow', () => {
  const options = { scheduled: false, expressionRoots: ['canopy'] };
  const TYPES = {
    run: 'dispatch',
    'approved-plan': 'plan_ready',
    'new-task': 'task_ready',
  } as const;

  const REFUSED = {
    'create-task-implementation-plan.yaml': {
      run: 'entry-data',
      'approved-plan': 'entry-data',
    },
    'implementation-autopilot.yaml': {
      run: 'entry-read',
      'approved-plan': 'entry-inputs',
      'new-task': 'entry-used',
    },
    'refine-plan.yaml': { run: 'entry-data', 'new-task': 'entry-data' },
  };

  it('reads every shipped workflow, and writes back only what changed', () => {
    let toggles = 0;
    for (const { name, pipeline } of shipped) {
      const trigger = projectWorkflowTrigger(pipeline, ['canopy']);
      const set = (entries: typeof trigger.entries): EditResult =>
        setManualEntries(pipeline, entries, options);
      expect(applied(set(trigger.entries))).toBe(pipeline);
      const asks = readWorkflowAsksFor(pipeline);
      if (asks.kind === 'shared')
        expect(setWorkflowAsksFor(pipeline, 'all', asks.inputs)).toBe(pipeline);
      if (asks.kind === 'per-entry')
        for (const { entry, inputs } of asks.lists)
          expect(setWorkflowAsksFor(pipeline, entry, inputs)).toBe(pipeline);
      for (const entry of WORKFLOW_MANUAL_ENTRIES) {
        const has = trigger.entries.includes(entry);
        const wanted = WORKFLOW_MANUAL_ENTRIES.filter((other) =>
          other === entry ? !has : trigger.entries.includes(other),
        );
        const result = set(wanted);
        const refusal: unknown =
          wanted.length === 0 && !trigger.fromWorkflow
            ? 'no-entry'
            : Reflect.get(Object(Reflect.get(REFUSED, name)), entry);
        expect([name, entry, result.ok ? undefined : kind(result)]).toEqual([
          name,
          entry,
          refusal,
        ]);
        if (!result.ok) continue;
        toggles += 1;
        const { on, ...rest } = result.pipeline;
        expect({ ...rest, on: pipeline.on }).toEqual(pipeline);
        const after = projectWorkflowTrigger(result.pipeline, ['canopy']);
        expect(after.entries).toEqual(wanted);
        expect(after.fromWorkflow).toBe(trigger.fromWorkflow);
        for (const other of trigger.entries)
          if (other !== entry)
            expect(getTriggerInputDefs(on, TYPES[other])).toEqual(
              getTriggerInputDefs(pipeline.on, TYPES[other]),
            );
      }
    }
    expect(toggles).toBeGreaterThan(0);
  });

  it('knows which steps of Implementation Autopilot belong to one way of starting it', () => {
    const autopilot = shipped.find(({ name }) =>
      name.endsWith('implementation-autopilot.yaml'),
    )?.pipeline;
    if (!autopilot) throw new Error('no autopilot');
    const trigger = projectWorkflowTrigger(autopilot, ['canopy']);
    expect(trigger.entries).toEqual(['approved-plan', 'new-task']);
    expect([...trigger.stepEntries]).toEqual([
      ['step:prepare_plan:0', 'new-task'],
      ['step:prepare_plan:1', 'new-task'],
    ]);
    const where = { jobId: 'prepare_plan' };
    for (const [entries, expected] of [
      [
        ['approved-plan'],
        {
          kind: 'entry-used',
          entry: 'new-task',
          ...where,
          stepIndex: 0,
          name: 'Draft Task-Ready Plan',
        },
      ],
      [['new-task'], { kind: 'entry-inputs', entry: 'approved-plan' }],
      [
        ['run', 'approved-plan', 'new-task'],
        {
          kind: 'entry-read',
          entry: 'run',
          ...where,
          stepIndex: 2,
          name: 'Resolve Active Plan Path',
        },
      ],
    ] as const)
      expect(refusal(setManualEntries(autopilot, entries, options))).toEqual(
        expected,
      );
  });

  it('keeps one way to start, and Run while a schedule or webhook needs it', () => {
    const refused = (
      entries: Parameters<typeof setManualEntries>[1],
      extra = {},
    ): unknown =>
      refusal(setManualEntries(plain, entries, { ...options, ...extra }));
    expect(refused([])).toEqual({ kind: 'no-entry' });
    expect(refused(['new-task'], { scheduled: true })).toEqual({
      kind: 'scheduled',
    });
    expect(refused(['new-task'], { hooked: true })).toEqual({ kind: 'hooked' });
    const loading = { startersKnown: false };
    expect(refused(['new-task'], loading)).toEqual({
      kind: 'starters-unknown',
    });
    expect(refused(['run', 'new-task'], loading)).toBe('ok');
    expect(applied(setManualEntries(plain, ['new-task'], options)).on).toBe(
      'task_ready',
    );
    expect(
      getTriggerTypes(
        applied(setManualEntries(plain, ['run', 'new-task'], options)).on,
      ),
    ).not.toContain('workflow');
    const workflow = { inputs: { topic: { type: 'string' as const } } };
    expect(
      applied(
        setManualEntries(
          { ...plain, on: { dispatch: {}, workflow } },
          [],
          options,
        ),
      ).on,
    ).toEqual({ workflow });
  });

  it.each<[string, string, unknown]>([
    [
      'canopy.event_name == "task_ready"',
      'used by New task',
      { kind: 'entry-used', entry: 'new-task' },
    ],
    [
      "canopy.event_name != 'dispatch'",
      'not something it can follow',
      { kind: 'entry-read' },
    ],
    [
      "canopy['event_name'] != 'dispatch'",
      'not something it can follow',
      { kind: 'entry-read' },
    ],
    ["env.event_name == 'x'", 'about something else', 'ok'],
    ["inputs.event_name == 'x'", 'about something else', 'ok'],
    ["inputs.mode == 'event_name'", 'about something else', 'ok'],
  ])(
    'turning New task off respects a condition %s (%s)',
    (condition, _meaning, expected) => {
      const on = { dispatch: {}, task_ready: {} };
      const byStep = flow(
        { build: { steps: [echo('t', { name: 'Named', if: condition })] } },
        on,
      );
      const byJob = flow(
        {
          first: { steps: [echo('a')] },
          build: {
            name: 'Named',
            needs: ['first'],
            if: condition,
            steps: [echo('t')],
          },
        },
        on,
      );
      const where = { jobId: 'build', name: 'Named' };
      for (const [pipeline, at] of [
        [byStep, { stepIndex: 0 }],
        [byJob, {}],
      ] as const) {
        const result = refusal(setManualEntries(pipeline, ['run'], options));
        if (expected === 'ok') expect(result).toBe('ok');
        else
          expect(result).toMatchObject({
            ...Object(expected),
            ...where,
            ...at,
          });
      }
      const used = condition.includes('"task_ready"');
      expect([
        ...projectWorkflowTrigger(byStep, ['canopy']).stepEntries,
      ]).toEqual(used ? [['step:build:0', 'new-task']] : []);
      expect([...projectWorkflowTrigger(byJob, ['canopy']).jobEntries]).toEqual(
        used ? [['build', 'new-task']] : [],
      );
    },
  );

  it('recognises the run details under every name the runner gives them', () => {
    const context = buildExpressionContext({});
    const roots = runContextRoots(BRAND.internalName);
    expect(roots).toContain('canopy');
    for (const root of roots) expect(context[root]).toBe(context.canopy);
    expect(runContextRoots('acme-labs')).toEqual([
      'canopy',
      'acme-labs',
      'acmeLabs',
    ]);
  });

  it('shows one list of questions until the ways to start differ', () => {
    const ticket = {
      ticket: { type: 'string' as const, description: 'Ticket' },
    };
    const more = { ...ticket, urgent: { type: 'boolean' as const } };
    const two: Pipeline = {
      ...plain,
      on: { dispatch: { inputs: ticket }, plan_ready: { inputs: ticket } },
    };
    const entries = ['run', 'approved-plan'];
    expect(readWorkflowAsksFor(two)).toEqual({
      kind: 'shared',
      entries,
      inputs: ticket,
    });
    const both = setWorkflowAsksFor(two, 'all', more);
    expect(both).toEqual({
      ...two,
      on: { dispatch: { inputs: more }, plan_ready: { inputs: more } },
    });
    expect(
      readWorkflowAsksFor(setWorkflowAsksFor(two, 'approved-plan', undefined)),
    ).toEqual({
      kind: 'per-entry',
      lists: [
        { entry: 'run', inputs: ticket },
        { entry: 'approved-plan', inputs: undefined },
      ],
    });
    expect(
      readWorkflowAsksFor(Object.assign({ ...plain }, { inputs: ticket })),
    ).toEqual({ kind: 'held' });
  });
});
