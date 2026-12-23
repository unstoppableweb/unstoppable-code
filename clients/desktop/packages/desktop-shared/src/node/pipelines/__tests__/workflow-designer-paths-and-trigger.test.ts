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
  type WorkflowRouterField,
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
  type WorkflowManualEntry,
  type WorkflowTriggerEditResult,
} from '@canopy/pipeline-interop/workflow-designer-trigger';
import {
  setTriggerInputDefs,
  setTriggerTypes,
} from '@canopy/execution-engine/types/pipeline';

const ROOT = resolve(__dirname, '../../../../../..');
const CORPUS_DIRS = [
  'packages/desktop-shared/resources/pipelines',
  'example-pipelines',
];

function renderBrandTokens(text: string): string {
  return text
    .replaceAll('{{BRAND_EXPRESSION_ROOT}}', 'canopy')
    .replaceAll('{{BRAND_REPORT_ACTION_ID}}', 'pipeline-report')
    .replaceAll('{{BRAND_OUTPUT_VARIABLE_NAME}}', 'brandOutput')
    .replace(/\{\{BRAND_[A-Z_]+\}\}/g, 'BRAND');
}

const corpus = CORPUS_DIRS.flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => ({
      file: `${dir}/${name}`,
      pipeline: parsePipelineText(
        renderBrandTokens(readFileSync(join(ROOT, dir, name), 'utf8')),
      ),
    })),
);

type EditResult = WorkflowDesignerEditResult | WorkflowTriggerEditResult;

const kind = (result: EditResult): string =>
  result.ok ? 'ok' : result.refusal.kind;

function applied(result: EditResult): Pipeline {
  if (!result.ok) throw new Error(`refused: ${result.refusal.kind}`);
  return result.pipeline;
}

function pathsNodes(nodes: readonly WorkflowStackNode[]): WorkflowStackPaths[] {
  return nodes.flatMap((node) => {
    if (node.kind === 'paths') return [node];
    if (node.kind === 'parallel')
      return node.columns.flatMap((column) => pathsNodes(column.nodes));
    return [];
  });
}

/** Every job the stack shows, by where it shows it. */
function shownJobs(nodes: readonly WorkflowStackNode[]): string[] {
  return [
    ...new Set(
      nodes.flatMap((node): string[] => {
        switch (node.kind) {
          case 'step':
          case 'empty-job':
            return [node.jobId];
          case 'unsupported':
            return [...node.jobIds];
          case 'parallel':
            return node.columns.flatMap((column) => shownJobs(column.nodes));
          case 'paths':
            return node.paths.flatMap((path) => shownJobs(path.nodes));
        }
      }),
    ),
  ];
}

function onlyPaths(pipeline: Pipeline): WorkflowStackPaths {
  const [paths, ...more] = pathsNodes(projectWorkflowStack(pipeline).nodes);
  if (!paths || more.length > 0) throw new Error('expected one split');
  return paths;
}

function single(steps: Step[], extra: Partial<Job> = {}): Pipeline {
  return {
    name: 'Split',
    on: 'dispatch',
    jobs: { build: { steps, ...extra } },
  };
}

const twoSteps = single([
  { id: 'a', run: 'echo a' },
  { id: 'b', run: 'echo b' },
]);

/** Whether a path's guard lets its job run, as the executor decides it. */
function runs(
  pipeline: Pipeline,
  pathJobId: string,
  needs: Record<string, { result: string; outputs: Record<string, string> }>,
): boolean {
  const condition = pipeline.jobs[pathJobId]?.if;
  if (typeof condition !== 'string') throw new Error('no guard');
  const results = Object.values(needs).map((need) => need.result);
  return evaluateCondition(condition, buildExpressionContext({ needs }), {
    success: () => results.every((result) => result === 'success'),
    failure: () => results.includes('failure'),
  });
}

describe('workflow designer splits into paths (CAN-4224)', () => {
  it.each(corpus.map(({ file, pipeline }) => [file, pipeline] as const))(
    '%s: every offered split draws two paths, shows every job once, and Remove split undoes it',
    (_file, pipeline) => {
      for (const jobId of Object.keys(pipeline.jobs)) {
        if (!canSplitWorkflowJob(pipeline, jobId)) continue;
        const split = applied(splitWorkflowJob(pipeline, jobId));
        const paths = onlyPaths(split);
        expect(paths.jobId).toBe(jobId);
        expect(paths.paths.map((path) => path.label)).toEqual([
          'Path 1',
          'Path 2',
        ]);
        const shown = shownJobs(projectWorkflowStack(split).nodes).sort();
        expect(shown).toEqual(Object.keys(split.jobs).sort());
        // Nothing else changed: only `jobId` and the new paths differ.
        for (const [otherId, other] of Object.entries(pipeline.jobs))
          if (otherId !== jobId) expect(split.jobs[otherId]).toBe(other);
        expect(applied(removeWorkflowSplit(split, jobId))).toEqual(pipeline);
      }
    },
  );

  it('offers a split only after a job nothing needs', () => {
    const chain: Pipeline = {
      name: 'Chain',
      on: 'dispatch',
      jobs: {
        first: { steps: [{ id: 'a', run: 'echo a' }] },
        second: { needs: ['first'], steps: [{ id: 'b', run: 'echo b' }] },
      },
    };
    expect(canSplitWorkflowJob(chain, 'first')).toBe(false);
    expect(canSplitWorkflowJob(chain, 'second')).toBe(true);
    expect(kind(splitWorkflowJob(chain, 'first'))).toBe('not-editable');
    // A matrix job is read-only, so it is never split.
    const matrix = single([{ run: 'echo m' }], {
      strategy: { matrix: { os: ['a', 'b'] } },
    });
    expect(canSplitWorkflowJob(matrix, 'build')).toBe(false);
  });

  it('writes the shape the executor runs, and runs only the chosen path', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    const build = split.jobs.build;
    const router = build?.steps[2];
    expect(router).toEqual({
      id: 'split',
      name: 'Split into paths',
      uses: 'builtin/router',
      with: { text: '', routes: '["Path 1","Path 2"]' },
    });
    expect(build?.outputs).toEqual({
      route: '${{ steps.split.outputs.route }}',
    });
    expect(split.jobs.path).toEqual({
      name: 'Path 1',
      needs: ['build'],
      if: "success() && needs.build.outputs.route == 'Path 1'",
      steps: [],
    });
    expect(split.jobs.path_2?.if).toBe(
      "success() && needs.build.outputs.route == 'Path 2'",
    );
    // The router's own parser reads the routes the paths are guarded by.
    const routes = router?.with?.routes;
    expect(parseRouterRoutes(typeof routes === 'string' ? routes : '')).toEqual(
      ['Path 1', 'Path 2'],
    );
    const chose = (
      route: string,
      result = 'success',
    ): Record<string, { result: string; outputs: Record<string, string> }> => ({
      build: { result, outputs: { route } },
    });
    expect(runs(split, 'path', chose('Path 1'))).toBe(true);
    expect(runs(split, 'path_2', chose('Path 1'))).toBe(false);
    expect(runs(split, 'path_2', chose('Path 2'))).toBe(true);
    expect(runs(split, 'path', chose(''))).toBe(false);
    // A failed router job runs no path, whatever route it wrote.
    expect(runs(split, 'path', chose('Path 1', 'failure'))).toBe(false);
  });

  it('never overwrites an output or a step ID, and picks free names', () => {
    const solo = single([{ id: 'split', run: 'echo s' }], {
      outputs: { route: 'kept', route_2: 'kept too' },
    });
    const split = applied(splitWorkflowJob(solo, 'build'));
    expect(split.jobs.build?.outputs).toEqual({
      route: 'kept',
      route_2: 'kept too',
      route_3: '${{ steps.split_2.outputs.route }}',
    });
    expect(readWorkflowSplit(split, 'build')?.outputKey).toBe('route_3');
    expect(applied(removeWorkflowSplit(split, 'build'))).toEqual(solo);
  });

  it('draws paths only for the exact shape, and nothing after them', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    expect(pathsNodes(projectWorkflowStack(split).nodes)).toHaveLength(1);
    const variants: ((draft: Pipeline) => void)[] = [
      // A join after the paths could read a path that was removed.
      (draft) => {
        draft.jobs.join = {
          needs: ['path', 'path_2'],
          if: 'always()',
          steps: [{ run: 'echo join' }],
        };
      },
      // A later job's own condition could run it whatever the route.
      (draft) => {
        draft.jobs.after = {
          needs: ['build'],
          if: 'always()',
          steps: [{ run: 'echo after' }],
        };
      },
      // Without success(), a failed router job could still run a path.
      (draft) => {
        const path = draft.jobs.path;
        if (path) path.if = "needs.build.outputs.route == 'Path 1'";
      },
      (draft) => {
        const router = draft.jobs.build?.steps[2];
        if (router?.with) router.with.routes = 'Path 1, Path 2';
      },
      (draft) => {
        const router = draft.jobs.build?.steps[2];
        if (router?.with) router.with.routes = '["Path 1","Path 2","Path 3"]';
      },
      (draft) => {
        const router = draft.jobs.build?.steps[2];
        if (router) router.if = 'false';
      },
    ];
    for (const change of variants) {
      const draft = structuredClone(split);
      change(draft);
      expect(pathsNodes(projectWorkflowStack(draft).nodes)).toEqual([]);
      expect(shownJobs(projectWorkflowStack(draft).nodes).sort()).toEqual(
        Object.keys(draft.jobs).sort(),
      );
      expect(kind(addWorkflowPath(draft, 'build'))).toBe('not-editable');
      expect(kind(removeWorkflowSplit(draft, 'build'))).toBe('not-editable');
    }
  });

  it('keeps path labels unique, non-empty and safe to quote', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    const rename = (label: string): WorkflowDesignerEditResult =>
      renameWorkflowPath(split, 'build', 'path', label);
    for (const [label, problem] of [
      ['', 'empty'],
      ['  ', 'empty'],
      [' Urgent', 'characters'],
      ["it's", 'characters'],
      ['a"b', 'characters'],
      ['a\\b', 'characters'],
      ['a\nb', 'characters'],
      ['path 2', 'duplicate'],
      ['x'.repeat(61), 'too-long'],
    ] as const) {
      const result = rename(label);
      expect(result.ok ? null : result.refusal).toEqual({
        kind: 'path-label',
        problem,
      });
    }
    const renamed = applied(rename('Urgent'));
    expect(renamed.jobs.build?.steps[2]?.with?.routes).toBe(
      '["Urgent","Path 2"]',
    );
    expect(renamed.jobs.path).toEqual({
      name: 'Urgent',
      needs: ['build'],
      if: "success() && needs.build.outputs.route == 'Urgent'",
      steps: [],
    });
    expect(onlyPaths(renamed).paths.map((path) => path.label)).toEqual([
      'Urgent',
      'Path 2',
    ]);
  });

  it('adds and removes paths, keeping two or more', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    expect(kind(removeWorkflowPath(split, 'build', 'path'))).toBe(
      'too-few-paths',
    );
    const three = applied(addWorkflowPath(split, 'build'));
    expect(onlyPaths(three).paths.map((path) => path.label)).toEqual([
      'Path 1',
      'Path 2',
      'Path 3',
    ]);
    expect(three.jobs.path_3?.if).toBe(
      "success() && needs.build.outputs.route == 'Path 3'",
    );
    const two = applied(removeWorkflowPath(three, 'build', 'path'));
    expect(two.jobs.path).toBeUndefined();
    expect(onlyPaths(two).paths.map((path) => path.label)).toEqual([
      'Path 2',
      'Path 3',
    ]);
    // A new path never reuses a label a path has.
    expect(
      onlyPaths(applied(addWorkflowPath(two, 'build'))).paths.map(
        (path) => path.label,
      ),
    ).toEqual(['Path 2', 'Path 3', 'Path 4']);
  });

  it('removes a split, or keeps one path as the steps that follow', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    const filled = applied(
      insertWorkflowStep(split, 'path_2', 0, { id: 'p', run: 'echo p' }),
    );
    expect(onlyPaths(filled).paths[1]?.nodes).toHaveLength(1);
    const kept = applied(removeWorkflowSplit(filled, 'build', 'path_2'));
    expect(kept.jobs).toEqual({
      build: twoSteps.jobs.build,
      path_2: {
        name: 'Path 2',
        needs: ['build'],
        steps: [{ id: 'p', run: 'echo p' }],
      },
    });
    expect(pathsNodes(projectWorkflowStack(kept).nodes)).toEqual([]);
  });

  it('refuses edits that would leave a read of the router dangling', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    const reading = applied(
      insertWorkflowStep(split, 'build', 3, {
        id: 'after',
        run: 'echo ${{ steps.split.outputs.reasoning }}',
      }),
    );
    expect(onlyPaths(reading).routerStepIndex).toBe(2);
    expect(kind(removeWorkflowSplit(reading, 'build'))).toBe('reads');
    // The router's own step edits are refused: its output reads it.
    expect(kind(removeWorkflowStep(split, 'build', 2))).toBe('reads');
    expect(kind(setWorkflowStepId(split, 'build', 2, 'other'))).toBe('reads');
  });

  it('edits a split only where the stack draws its paths', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    const three = applied(addWorkflowPath(split, 'build'));
    // A path the stack can't show as cards: the whole split is read-only.
    const hidden = structuredClone(three);
    hidden.jobs.path_2 = {
      ...hidden.jobs.path_2,
      steps: [{ if: '${{ always() }}', run: 'echo kept' }],
    };
    expect(readWorkflowSplit(hidden, 'build')).not.toBeNull();
    expect(pathsNodes(projectWorkflowStack(hidden).nodes)).toEqual([]);
    expect(kind(addWorkflowPath(hidden, 'build'))).toBe('not-editable');
    expect(kind(removeWorkflowPath(hidden, 'build', 'path_2'))).toBe(
      'not-editable',
    );
    expect(kind(removeWorkflowSplit(hidden, 'build'))).toBe('not-editable');
    expect(kind(renameWorkflowPath(hidden, 'build', 'path', 'Renamed'))).toBe(
      'not-editable',
    );
  });

  it('never splits inside a path, or a job named like a literal', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    expect(canSplitWorkflowJob(split, 'path')).toBe(false);
    const filled = applied(
      insertWorkflowStep(split, 'path', 0, { id: 'p', run: 'echo p' }),
    );
    expect(canSplitWorkflowJob(filled, 'path')).toBe(false);
    expect(kind(splitWorkflowJob(filled, 'path'))).toBe('not-editable');
    for (const literal of ['true', 'false', 'null']) {
      const named: Pipeline = {
        name: 'Literal',
        on: 'dispatch',
        jobs: { [literal]: { steps: [{ id: 'a', run: 'echo a' }] } },
      };
      expect(canSplitWorkflowJob(named, literal)).toBe(false);
    }
  });

  it('refuses a label whose spaces the router would collapse', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    for (const label of ['Needs  review', 'Needs\u00a0review']) {
      const renamed = renameWorkflowPath(split, 'build', 'path', label);
      expect(renamed.ok ? null : renamed.refusal).toEqual({
        kind: 'path-label',
        problem: 'characters',
      });
    }
    expect(
      kind(renameWorkflowPath(split, 'build', 'path', 'Needs review')),
    ).toBe('ok');
  });

  it('refuses a split or path the stack could no longer draw', () => {
    const chain = (length: number): Pipeline => ({
      name: 'Chain',
      on: 'dispatch',
      jobs: Object.fromEntries(
        Array.from({ length }, (_, n) => [
          `j${String(n)}`,
          {
            ...(n > 0 ? { needs: [`j${String(n - 1)}`] } : {}),
            steps: [{ run: `echo ${String(n)}` }],
          },
        ]),
      ),
    });
    // The stack projects up to 400 jobs; a split's two paths would make 401.
    const full = chain(399);
    expect(canSplitWorkflowJob(full, 'j398')).toBe(true);
    expect(kind(splitWorkflowJob(full, 'j398'))).toBe('too-large');
    const room = applied(splitWorkflowJob(chain(397), 'j396'));
    const atLimit = applied(addWorkflowPath(room, 'j396'));
    expect(Object.keys(atLimit.jobs)).toHaveLength(400);
    expect(kind(addWorkflowPath(atLimit, 'j396'))).toBe('too-large');
  });

  it('refuses a label the router would evaluate', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    const renamed = renameWorkflowPath(split, 'build', 'path', '${{ 1 }}');
    expect(renamed.ok ? null : renamed.refusal).toEqual({
      kind: 'path-label',
      problem: 'characters',
    });
    const evaluated = structuredClone(split);
    const router = evaluated.jobs.build?.steps[2];
    if (router?.with) router.with.routes = '["${{ 1 }}","Path 2"]';
    const first = evaluated.jobs.path;
    if (first)
      first.if = "success() && needs.build.outputs.route == '${{ 1 }}'";
    expect(readWorkflowSplit(evaluated, 'build')).toBeNull();
  });

  it('keeps a path only when nothing in it reads the removed route', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    const reading = applied(
      insertWorkflowStep(split, 'path', 0, {
        id: 'p',
        run: 'echo ${{ needs.build.outputs.route }}',
      }),
    );
    const kept = removeWorkflowSplit(reading, 'build', 'path');
    expect(kept.ok ? null : kept.refusal).toEqual({
      kind: 'reads',
      reader: { kind: 'path', label: 'Path 1' },
    });
    // Its own guard goes with the split, and the other path keeps.
    expect(kind(removeWorkflowSplit(reading, 'build', 'path_2'))).toBe('ok');
    expect(kind(removeWorkflowSplit(reading, 'build'))).toBe('ok');
  });

  it('refuses a rename that an expression comparing the route would miss', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    const inPath = applied(
      insertWorkflowStep(split, 'path_2', 0, {
        id: 'p',
        if: "needs.build.outputs.route == 'Path 2'",
        run: 'echo p',
      }),
    );
    const renamed = renameWorkflowPath(inPath, 'build', 'path', 'Urgent');
    expect(renamed.ok ? null : renamed.refusal).toEqual({
      kind: 'reads',
      reader: { kind: 'path', label: 'Path 2' },
    });
    const afterRouter = applied(
      insertWorkflowStep(split, 'build', 3, {
        id: 'after',
        run: 'echo ${{ steps.split.outputs.route }}',
      }),
    );
    expect(
      kind(renameWorkflowPath(afterRouter, 'build', 'path', 'Urgent')),
    ).toBe('reads');
    // A step before the router can't read its choice.
    const before = applied(
      insertWorkflowStep(split, 'build', 0, {
        id: 'first',
        run: 'echo ${{ steps.a.outputs.x }}',
      }),
    );
    expect(kind(renameWorkflowPath(before, 'build', 'path', 'Urgent'))).toBe(
      'ok',
    );
  });

  it('refuses removing a path that a route comparison names', () => {
    const three = applied(
      addWorkflowPath(applied(splitWorkflowJob(twoSteps, 'build')), 'build'),
    );
    const compared = applied(
      insertWorkflowStep(three, 'build', 3, {
        id: 'after',
        if: "steps.split.outputs.route == 'Path 3'",
        run: 'echo three',
      }),
    );
    const removed = removeWorkflowPath(compared, 'build', 'path_3');
    expect(removed.ok ? null : removed.refusal).toEqual({
      kind: 'reads',
      reader: { kind: 'step', stepIndex: 3, id: 'after' },
    });
    // A kept path that reads the route blocks it; the removed path's own
    // reads go with it.
    const inPath = (target: string): Pipeline =>
      applied(
        insertWorkflowStep(three, target, 0, {
          id: 'p',
          if: "needs.build.outputs.route == 'Path 3'",
          run: 'echo p',
        }),
      );
    expect(kind(removeWorkflowPath(inPath('path'), 'build', 'path_3'))).toBe(
      'reads',
    );
    expect(kind(removeWorkflowPath(inPath('path_3'), 'build', 'path_3'))).toBe(
      'ok',
    );
  });

  it('refuses a rename or removal that a job output comparing the route would miss', () => {
    const three = applied(
      addWorkflowPath(applied(splitWorkflowJob(twoSteps, 'build')), 'build'),
    );
    const build = three.jobs.build;
    if (!build) throw new Error('no build');
    const published: Pipeline = {
      ...three,
      jobs: {
        ...three.jobs,
        build: {
          ...build,
          outputs: {
            ...build.outputs,
            urgent: "${{ steps.split.outputs.route == 'Path 3' }}",
          },
        },
      },
    };
    const output = { kind: 'reads', reader: { kind: 'output', key: 'urgent' } };
    const renamed = renameWorkflowPath(published, 'build', 'path_3', 'Later');
    expect(renamed.ok ? null : renamed.refusal).toEqual(output);
    const removed = removeWorkflowPath(published, 'build', 'path_3');
    expect(removed.ok ? null : removed.refusal).toEqual(output);
  });

  it('counts a read of the route that spans lines', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    const filled = applied(
      insertWorkflowStep(split, 'path', 0, { id: 'p', run: 'echo p' }),
    );
    const job = filled.jobs.path;
    if (!job) throw new Error('no path');
    const multiline: Pipeline = {
      ...filled,
      jobs: {
        ...filled.jobs,
        path: {
          ...job,
          continue_on_error: "${{ needs.build.outputs.route ==\n 'Path 1' }}",
        },
      },
    };
    expect(kind(removeWorkflowSplit(multiline, 'build', 'path'))).toBe('reads');
  });

  it('refuses removing a path whose step a dependency names', () => {
    const three = applied(
      addWorkflowPath(applied(splitWorkflowJob(twoSteps, 'build')), 'build'),
    );
    const bound: Pipeline = {
      ...applied(
        insertWorkflowStep(three, 'path_2', 0, { id: 'push', run: 'echo p' }),
      ),
      dependencies: [
        {
          id: 'github',
          kind: 'connector',
          connector: 'github',
          steps: [' push '],
        },
      ],
    };
    const removed = removeWorkflowPath(bound, 'build', 'path_2');
    expect(removed.ok ? null : removed.refusal).toEqual({
      kind: 'reads',
      reader: { kind: 'dependency', id: 'github' },
    });
    expect(kind(removeWorkflowSplit(bound, 'build'))).toBe('reads');
    expect(kind(removeWorkflowSplit(bound, 'build', 'path_2'))).toBe('ok');
    expect(kind(removeWorkflowPath(bound, 'build', 'path'))).toBe('ok');
  });

  it('flags a router with nothing to decide on, never one that never runs', () => {
    const split = applied(splitWorkflowJob(twoSteps, 'build'));
    expect(onlyPaths(split).missingInput).toBe(true);
    const decided = structuredClone(split);
    const decidedRouter = decided.jobs.build?.steps[2];
    if (decidedRouter?.with) decidedRouter.with.text = '${{ inputs.request }}';
    expect(onlyPaths(decided).missingInput).toBe(false);
    // A router with `if: false` is no split the designer draws, and the flag
    // is only drawn on a split, never a save error.
    const never = structuredClone(split);
    const neverRouter = never.jobs.build?.steps[2];
    if (neverRouter) neverRouter.if = 'false';
    expect(pathsNodes(projectWorkflowStack(never).nodes)).toEqual([]);
  });
});

describe('Split Setup writes only the router inputs it owns (CAN-7836 phase 06)', () => {
  const FIELDS: readonly WorkflowRouterField[] = [
    'text',
    'criteria',
    'model',
    'system_prompt',
  ];
  // The corpus has no splits of its own: every job the Designer can split,
  // split as it splits one, and filled in as a person would.
  const routers = corpus.flatMap(({ file, pipeline }) =>
    Object.keys(pipeline.jobs).flatMap((jobId) => {
      if (!canSplitWorkflowJob(pipeline, jobId)) return [];
      const split = splitWorkflowJob(pipeline, jobId);
      if (!split.ok) return [];
      const found = readWorkflowSplit(split.pipeline, jobId);
      const router =
        found === null
          ? undefined
          : split.pipeline.jobs[jobId]?.steps[found.routerStepIndex];
      if (router === undefined) return [];
      const filled: Step = {
        ...router,
        with: {
          ...router.with,
          text: '${{ steps.a.outputs.result }}',
          criteria: 'Bugs go first.',
        },
      };
      return [
        { where: `${file} ${jobId}`, step: router },
        { where: `${file} ${jobId} filled`, step: filled },
      ];
    }),
  );

  it('finds routers in the corpus', () => {
    expect(routers.length).toBeGreaterThan(0);
  });

  it('writes nothing when each field is set to what it shows', () => {
    for (const { where, step } of routers)
      for (const key of FIELDS) {
        const value = readWorkflowRouterInput(step, key);
        const same =
          value.kind === 'text'
            ? setWorkflowRouterInput(step, key, value.text)
            : value.kind === 'unset'
              ? setWorkflowRouterInput(step, key, undefined)
              : step;
        expect({ where, key, same: same === step }).toEqual({
          where,
          key,
          same: true,
        });
      }
  });

  it('model and guidance write only `model` and `system_prompt`', () => {
    for (const { where, step } of routers) {
      const withModel = setWorkflowRouterInput(step, 'model', 'sonnet');
      const guided = setWorkflowRouterInput(
        withModel,
        'system_prompt',
        'Prefer the shortest path.',
      );
      const others = (input: Step['with']): [string, unknown][] =>
        Object.entries(input ?? {}).filter(
          ([key]) => key !== 'model' && key !== 'system_prompt',
        );
      expect({ where, rest: others(guided.with) }).toEqual({
        where,
        rest: others(step.with),
      });
      expect({
        where,
        model: guided.with?.model,
        system_prompt: guided.with?.system_prompt,
      }).toEqual({
        where,
        model: 'sonnet',
        system_prompt: 'Prefer the shortest path.',
      });
      // Every other step field, routes and ID included, is untouched.
      expect({ where, step: { ...guided, with: undefined } }).toEqual({
        where,
        step: { ...step, with: undefined },
      });
      // Clearing them removes only those keys, so the action's defaults apply.
      const cleared = setWorkflowRouterInput(
        setWorkflowRouterInput(guided, 'model', undefined),
        'system_prompt',
        '',
      );
      expect({ where, model: cleared.with?.model }).toEqual({
        where,
        model: undefined,
      });
      expect(cleared.with?.system_prompt).toBeUndefined();
      expect(cleared.with?.routes).toEqual(step.with?.routes);
    }
  });

  it('reads values as the executor passes them, and holds what a field can’t show', () => {
    const step: Step = {
      uses: 'builtin/router',
      with: { text: 5, model: '${{ inputs.model }}', routes: 'a,b' },
    };
    expect(readWorkflowRouterInput(step, 'text')).toEqual({
      kind: 'text',
      text: '5',
    });
    expect(readWorkflowRouterInput(step, 'model').kind).toBe('held');
    expect(setWorkflowRouterInput(step, 'text', '5')).toBe(step);
    expect(
      workflowRouterReadsFile({
        uses: 'builtin/router',
        with: { text_file: ' ' },
      }),
    ).toBe(false);
    expect(
      workflowRouterReadsFile({
        uses: 'builtin/router',
        with: { text_file: 'in.txt' },
      }),
    ).toBe(true);
  });
});

// The corpus golden renders the brand's expression root as `canopy`, the
// name the executor also always registers the run context under.
const ROOTS = ['canopy'];

/** `on:` as the executor reads it: its types, and each type's inputs. */
function triggerMeaning(pipeline: Pipeline): unknown {
  return getTriggerTypes(pipeline.on)
    .slice()
    .sort()
    .map((type) => [type, getTriggerInputDefs(pipeline.on, type) ?? null]);
}

const TYPE_OF = {
  run: 'dispatch',
  'approved-plan': 'plan_ready',
  'new-task': 'task_ready',
} as const;

const autopilot = corpus.find(({ file }) =>
  file.endsWith('implementation-autopilot.yaml'),
)?.pipeline;

describe('workflow designer trigger card (CAN-4224)', () => {
  it('reads entries under exactly the roots the executor registers', () => {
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

  it('keeps the moved trigger helpers at their old import path', () => {
    expect(setTriggerTypes('dispatch', ['dispatch', 'task_ready'])).toEqual({
      dispatch: {},
      task_ready: {},
    });
    expect(
      setTriggerInputDefs('dispatch', 'dispatch', {
        topic: { type: 'string' },
      }),
    ).toEqual({ dispatch: { inputs: { topic: { type: 'string' } } } });
  });

  it.each(corpus.map(({ file, pipeline }) => [file, pipeline] as const))(
    '%s: setting the entries it has changes nothing, and each toggle round-trips on:',
    (_file, pipeline) => {
      const trigger = projectWorkflowTrigger(pipeline, ROOTS);
      const options = { scheduled: false, expressionRoots: ROOTS };
      expect(
        applied(setManualEntries(pipeline, trigger.entries, options)),
      ).toBe(pipeline);
      for (const entry of WORKFLOW_MANUAL_ENTRIES) {
        const has = trigger.entries.includes(entry);
        const toggled = has
          ? trigger.entries.filter((other) => other !== entry)
          : [...trigger.entries, entry];
        const once = setManualEntries(pipeline, toggled, options);
        if (!once.ok && !has) {
          // Turning an entry on is refused only for a step that reads event
          // data, or how the run started, which that entry wouldn't give it
          // (CAN-7836).
          expect(trigger.entryData.length).toBeGreaterThan(0);
          expect(['entry-data', 'entry-read']).toContain(once.refusal.kind);
          continue;
        }
        if (!once.ok) {
          // Turning an entry off is refused only for a cause the pipeline
          // shows.
          const usedBy = [
            ...trigger.stepEntries.values(),
            ...trigger.jobEntries.values(),
          ].includes(entry);
          const inputs = Object.keys(
            getTriggerInputDefs(pipeline.on, TYPE_OF[entry]) ?? {},
          ).length;
          const expected =
            toggled.length === 0 && !trigger.fromWorkflow
              ? 'no-entry'
              : trigger.entryReaders.length > 0
                ? 'entry-read'
                : usedBy
                  ? 'entry-used'
                  : inputs > 0
                    ? 'entry-inputs'
                    : 'none';
          expect(once.refusal.kind).toBe(expected);
          continue;
        }
        // The toggle took: exactly the asked entries, in the card's order.
        expect(projectWorkflowTrigger(once.pipeline, ROOTS).entries).toEqual(
          WORKFLOW_MANUAL_ENTRIES.filter((other) => toggled.includes(other)),
        );
        // Only `on:` changes, and `workflow` stays as it was.
        for (const key of Object.keys(pipeline))
          if (key !== 'on')
            expect(once.pipeline[key as keyof Pipeline]).toBe(
              pipeline[key as keyof Pipeline],
            );
        expect(projectWorkflowTrigger(once.pipeline, ROOTS).fromWorkflow).toBe(
          trigger.fromWorkflow,
        );
        const back = applied(
          setManualEntries(once.pipeline, trigger.entries, options),
        );
        expect(triggerMeaning(back)).toEqual(triggerMeaning(pipeline));
      }
    },
  );

  it("annotates autopilot's two task-only steps, and guards their entry", () => {
    if (!autopilot) throw new Error('no autopilot');
    const trigger = projectWorkflowTrigger(autopilot, ROOTS);
    expect(trigger.entries).toEqual(['approved-plan', 'new-task']);
    expect([...trigger.stepEntries]).toEqual([
      ['step:prepare_plan:0', 'new-task'],
      ['step:prepare_plan:1', 'new-task'],
    ]);
    const steps = autopilot.jobs.prepare_plan?.steps;
    expect(steps?.[0]?.id).toBe('create_task_ready_plan');
    expect(steps?.[1]?.id).toBe('publish_task_ready_plan');
    // A root the executor doesn't register reads nothing.
    expect(projectWorkflowTrigger(autopilot, ['other']).stepEntries.size).toBe(
      0,
    );
    const off = setManualEntries(autopilot, ['approved-plan'], {
      scheduled: false,
      expressionRoots: ROOTS,
    });
    expect(off.ok ? null : off.refusal).toEqual({
      kind: 'entry-used',
      entry: 'new-task',
      jobId: 'prepare_plan',
      stepIndex: 0,
      name: 'Draft Task-Ready Plan',
    });
    // Turning off an entry with inputs would delete them.
    const noPlan = setManualEntries(autopilot, ['new-task'], {
      scheduled: false,
      expressionRoots: ROOTS,
    });
    expect(noPlan.ok ? null : noPlan.refusal).toEqual({
      kind: 'entry-inputs',
      entry: 'approved-plan',
    });
    // Adding Run is refused: “Resolve Active Plan Path” picks its plan by
    // how the run started, and throws for a run started any other way.
    const run = setManualEntries(
      autopilot,
      ['run', 'approved-plan', 'new-task'],
      {
        scheduled: false,
        expressionRoots: ROOTS,
      },
    );
    expect(run.ok ? null : run.refusal).toEqual({
      kind: 'entry-read',
      entry: 'run',
      jobId: 'prepare_plan',
      stepIndex: 2,
      name: 'Resolve Active Plan Path',
    });
  });

  it('keeps one entry, keeps Run while schedules start it, and never writes workflow', () => {
    const plain: Pipeline = {
      name: 'Plain',
      on: 'dispatch',
      jobs: { build: { steps: [{ run: 'echo b' }] } },
    };
    const options = { scheduled: false, expressionRoots: ROOTS };
    const none = setManualEntries(plain, [], options);
    expect(none.ok ? null : none.refusal).toEqual({ kind: 'no-entry' });
    const scheduled = setManualEntries(plain, ['new-task'], {
      scheduled: true,
      expressionRoots: ROOTS,
    });
    const hooked = setManualEntries(plain, ['new-task'], {
      scheduled: false,
      hooked: true,
      expressionRoots: ROOTS,
    });
    expect(hooked.ok ? null : hooked.refusal).toEqual({ kind: 'hooked' });
    // Until schedules and hooks load, nothing shows that Run isn't needed.
    const loading = setManualEntries(plain, ['new-task'], {
      scheduled: false,
      startersKnown: false,
      expressionRoots: ROOTS,
    });
    expect(loading.ok ? null : loading.refusal).toEqual({
      kind: 'starters-unknown',
    });
    expect(
      setManualEntries(plain, ['run', 'new-task'], {
        scheduled: false,
        startersKnown: false,
        expressionRoots: ROOTS,
      }).ok,
    ).toBe(true);
    expect(scheduled.ok ? null : scheduled.refusal).toEqual({
      kind: 'scheduled',
    });
    expect(applied(setManualEntries(plain, ['new-task'], options)).on).toBe(
      'task_ready',
    );
    // A workflow entry keeps the workflow startable, and is never removed.
    const fromWorkflow: Pipeline = {
      ...plain,
      on: { dispatch: {}, workflow: { inputs: { topic: { type: 'string' } } } },
    };
    const onlyWorkflow = applied(setManualEntries(fromWorkflow, [], options));
    expect(onlyWorkflow.on).toEqual({
      workflow: { inputs: { topic: { type: 'string' } } },
    });
    const entries: WorkflowManualEntry[] = ['run', 'new-task'];
    expect(
      getTriggerTypes(applied(setManualEntries(plain, entries, options)).on),
    ).not.toContain('workflow');
  });

  it('reads either quote, and refuses entry changes a condition it cannot read may need', () => {
    const quoted: Pipeline = {
      name: 'Quoted',
      on: { dispatch: {}, task_ready: {} },
      jobs: {
        build: {
          steps: [
            {
              name: 'Task only',
              if: 'canopy.event_name == "task_ready"',
              run: 'echo t',
            },
            { name: 'Always', run: 'echo a' },
          ],
        },
      },
    };
    const options = { scheduled: false, expressionRoots: ROOTS };
    expect([...projectWorkflowTrigger(quoted, ROOTS).stepEntries]).toEqual([
      ['step:build:0', 'new-task'],
    ]);
    const off = setManualEntries(quoted, ['run'], options);
    expect(off.ok ? null : off.refusal).toEqual({
      kind: 'entry-used',
      entry: 'new-task',
      jobId: 'build',
      stepIndex: 0,
      name: 'Task only',
    });
    const other: Pipeline = {
      ...quoted,
      jobs: {
        build: {
          steps: [
            {
              name: 'Not a plan',
              if: "canopy.event_name != 'plan_ready'",
              run: 'echo n',
            },
          ],
        },
      },
    };
    const read = setManualEntries(other, ['new-task'], options);
    expect(read.ok ? null : read.refusal).toEqual({
      kind: 'entry-read',
      entry: 'run',
      jobId: 'build',
      stepIndex: 0,
      name: 'Not a plan',
    });
    // Other roots, inputs and string literals don't read the run entry.
    for (const condition of [
      "env.event_name == 'x'",
      "inputs.event_name == 'x'",
      "inputs.mode == 'event_name'",
    ]) {
      const unrelated: Pipeline = {
        ...quoted,
        jobs: {
          build: { steps: [{ name: 'Other', if: condition, run: 'echo o' }] },
        },
      };
      expect(projectWorkflowTrigger(unrelated, ROOTS).entryReaders).toEqual([]);
      expect(setManualEntries(unrelated, ['run'], options).ok).toBe(true);
    }
    const bracket: Pipeline = {
      ...quoted,
      jobs: {
        build: {
          steps: [
            { name: 'B', if: "canopy['event_name'] != 'dispatch'", run: 'b' },
          ],
        },
      },
    };
    expect(kind(setManualEntries(bracket, ['run'], options))).toBe(
      'entry-read',
    );
    // Nor does one turn on: the card can't tell which entries such a
    // condition keeps a step off (CAN-7836).
    expect(
      kind(
        setManualEntries(other, ['run', 'approved-plan', 'new-task'], options),
      ),
    ).toBe('entry-read');
  });

  it('reads a job that runs for one entry only, and guards it', () => {
    const gated: Pipeline = {
      name: 'Gated',
      on: { dispatch: {}, plan_ready: {} },
      jobs: {
        build: { steps: [{ run: 'echo b' }] },
        plan: {
          name: 'Use the plan',
          needs: ['build'],
          if: "canopy.event_name == 'plan_ready'",
          steps: [{ run: 'echo p' }],
        },
      },
    };
    const trigger = projectWorkflowTrigger(gated, ROOTS);
    expect([...trigger.jobEntries]).toEqual([['plan', 'approved-plan']]);
    const off = setManualEntries(gated, ['run'], {
      scheduled: false,
      expressionRoots: ROOTS,
    });
    expect(off.ok ? null : off.refusal).toEqual({
      kind: 'entry-used',
      entry: 'approved-plan',
      jobId: 'plan',
      name: 'Use the plan',
    });
  });
});

describe('Trigger Setup: Asks for (CAN-7836 phase 07)', () => {
  const ticket = { ticket: { type: 'string' as const, description: 'Ticket' } };
  const two: Pipeline = {
    name: 'p',
    on: { dispatch: { inputs: ticket }, plan_ready: { inputs: ticket } },
    jobs: { a: { steps: [{ run: 'echo hi' }] } },
  };

  it('reads equal lists as one, and writes it to every entry alike', () => {
    expect(readWorkflowAsksFor(two)).toEqual({
      kind: 'shared',
      entries: ['run', 'approved-plan'],
      inputs: ticket,
    });
    // Written back as read: nothing changes.
    expect(setWorkflowAsksFor(two, 'all', ticket)).toBe(two);
    const more = { ...ticket, urgent: { type: 'boolean' as const } };
    const written = setWorkflowAsksFor(two, 'all', more);
    expect(getTriggerInputDefs(written.on, 'dispatch')).toEqual(more);
    expect(getTriggerInputDefs(written.on, 'plan_ready')).toEqual(more);
    expect(readWorkflowAsksFor(written)).toEqual({
      kind: 'shared',
      entries: ['run', 'approved-plan'],
      inputs: more,
    });
    expect(getTriggerTypes(written.on)).toEqual(getTriggerTypes(two.on));
    expect({ ...written, on: two.on }).toEqual(two);
  });

  it('keeps differing lists per entry, and writes one entry alone', () => {
    const split = setWorkflowAsksFor(two, 'approved-plan', undefined);
    expect(readWorkflowAsksFor(split)).toEqual({
      kind: 'per-entry',
      lists: [
        { entry: 'run', inputs: ticket },
        { entry: 'approved-plan', inputs: undefined },
      ],
    });
    expect(getTriggerInputDefs(split.on, 'dispatch')).toEqual(ticket);
    expect(getTriggerTypes(split.on)).toEqual(getTriggerTypes(two.on));
  });

  it('holds Run’s top-level inputs, which an on: list would replace', () => {
    // Top-level `inputs` predate `on:` inputs; the type no longer names them.
    const topLevel: Pipeline = Object.assign(
      {
        name: 'p',
        on: 'dispatch' as const,
        jobs: { a: { steps: [{ run: 'echo hi' }] } },
      },
      { inputs: ticket },
    );
    expect(readWorkflowAsksFor(topLevel)).toEqual({ kind: 'held' });
  });

  it('reads every corpus workflow, and writes each list back unchanged', () => {
    for (const { pipeline } of corpus) {
      const asks = readWorkflowAsksFor(pipeline);
      if (asks.kind === 'shared')
        expect(setWorkflowAsksFor(pipeline, 'all', asks.inputs)).toBe(pipeline);
      if (asks.kind === 'per-entry')
        for (const list of asks.lists)
          expect(setWorkflowAsksFor(pipeline, list.entry, list.inputs)).toBe(
            pipeline,
          );
    }
  });
});
