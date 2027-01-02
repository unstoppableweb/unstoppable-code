import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Job, Pipeline, Step } from '@canopy/pipeline-interop/document';
import { assignStepIds } from '@canopy/pipeline-interop/normalize-pipeline';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import {
  projectWorkflowStack,
  workflowStackEditableKeys,
} from '@canopy/pipeline-interop/workflow-designer';
import {
  dependencyStepIds,
  insertWorkflowStep,
  moveWorkflowStep,
  newWorkflowStepId,
  removeWorkflowStep,
  setWorkflowStepId,
  type WorkflowDesignerEditResult,
} from '@canopy/pipeline-interop/workflow-designer-edits';
import { workflowJobStructure } from '@canopy/pipeline-interop/workflow-designer-job-edits';
import { splitWorkflowJob } from '@canopy/pipeline-interop/workflow-designer-split-edits';

const ROOT = resolve(__dirname, '../../../../../..');
const shipped = [
  'packages/desktop-shared/resources/pipelines',
  'example-pipelines',
].flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) =>
      parsePipelineText(
        readFileSync(join(ROOT, dir, name), 'utf8')
          .replaceAll('{{BRAND_EXPRESSION_ROOT}}', 'canopy')
          .replace(/\{\{BRAND_[A-Z_]+\}\}/g, 'BRAND'),
      ),
    ),
);

type Edit = (pipeline: Pipeline) => WorkflowDesignerEditResult;
const remove =
  (index: number): Edit =>
  (pipeline) =>
    removeWorkflowStep(pipeline, 'build', index);
const move =
  (from: number, to: number): Edit =>
  (pipeline) =>
    moveWorkflowStep(pipeline, 'build', from, to);
const rename =
  (index: number, id?: string): Edit =>
  (pipeline) =>
    setWorkflowStepId(pipeline, 'build', index, id);
const add =
  (index: number, id = 'new'): Edit =>
  (pipeline) =>
    insertWorkflowStep(pipeline, 'build', index, { id, run: 'echo new' });

const flow = (jobs: Record<string, Job>): Pipeline => ({
  name: 'Fixture',
  on: 'dispatch',
  jobs,
});
const build = (steps: Step[], outputs?: Record<string, string>): Pipeline =>
  flow({ build: { steps, ...(outputs ? { outputs } : {}) } });
const echo = (id: string, extra: Partial<Step> = {}): Step => ({
  id,
  run: `echo ${id}`,
  ...extra,
});
const [a, b, c] = ['a', 'b', 'c'].map((id) => echo(id));
const usesA = echo('b', { run: 'echo ${{ steps.a.outputs.x }}' });
const publishes = (id: string): Record<string, string> => ({
  result: `\${{ steps.${id}.outputs.r }}`,
});
const byStep = (stepIndex: number, id: string): object => ({
  kind: 'step',
  stepIndex,
  id,
});
const byOutput = { kind: 'output', key: 'result' };
const manifest = (steps: string[]): Pipeline => ({
  ...build([a, b]),
  dependencies: [
    { id: 'github', kind: 'connector', connector: 'github', steps },
  ],
});
const send = (literal: boolean): Pipeline =>
  build([
    a,
    {
      id: 'send',
      uses: 'builtin/send-agent-message',
      with: {
        text: 'Ask ${{ steps.a.outputs.x }}',
        ...(literal ? { literal_text: true } : {}),
      },
    },
  ]);

describe('editing steps in the workflow designer', () => {
  it('never changes what a step of a shipped workflow reads', () => {
    const wiring = (steps: readonly Step[], job: Job): unknown[] => {
      const ids = assignStepIds(job.steps, 'job').map(({ id }) => id);
      const read = (value: unknown, at: number): unknown[] =>
        [
          ...JSON.stringify(value ?? null).matchAll(
            /\bsteps\s*(?:\.\s*([A-Za-z_]\w*)|\[\s*\\?'([^'\\]*))/g,
          ),
        ].map((match) => {
          const from = ids.indexOf(match[1] ?? match[2] ?? '');
          return from < 0 ? null : [steps[from], from < at];
        });
      return [
        read(job.outputs, Infinity),
        ...steps.map((step, at) => [step, read(step, at)]),
      ];
    };
    let edits = 0;
    for (const pipeline of shipped) {
      const before = JSON.stringify(pipeline);
      for (const key of workflowStackEditableKeys(
        projectWorkflowStack(pipeline),
      )) {
        const [, jobId = '', at] = /^step:(.+):(\d+)$/.exec(key) ?? [];
        const job = pipeline.jobs[jobId];
        if (!job) continue;
        const index = Number(at);
        const old = wiring(job.steps, job);
        const inserted = insertWorkflowStep(
          pipeline,
          jobId,
          index + 1,
          echo(newWorkflowStepId(pipeline, jobId, 'added')),
        );
        expect(inserted).toMatchObject({ ok: true });
        for (const [result, renamed] of [
          [removeWorkflowStep(pipeline, jobId, index), false],
          [moveWorkflowStep(pipeline, jobId, index, index - 1), false],
          [moveWorkflowStep(pipeline, jobId, index, index + 1), false],
          [inserted, false],
          [setWorkflowStepId(pipeline, jobId, index, 'renamed_step'), true],
        ] as const) {
          const after = result.ok ? result.pipeline.jobs[jobId] : undefined;
          if (!result.ok || !after) continue;
          edits += 1;
          const steps = after.steps.map((step, position) =>
            renamed && position === index ? (job.steps[index] ?? step) : step,
          );
          const kept = wiring(steps, after).filter(
            (_, row) =>
              row === 0 || job.steps.includes(steps[row - 1] ?? echo('')),
          );
          for (const row of kept) expect(old).toContainEqual(row);
          expect({ ...result.pipeline.jobs, [jobId]: job }).toEqual(
            pipeline.jobs,
          );
        }
      }
      expect(JSON.stringify(pipeline)).toBe(before);
    }
    expect(edits).toBeGreaterThan(100);
  });

  it.each<[string, Partial<Step>]>([
    ['a command', { run: 'echo ${{ steps.a.outputs.x }}' }],
    ['a bracketed name', { run: "${{ steps['a'].outputs.x }}" }],
    ['a condition on its outcome', { if: "steps.a.outcome == 'failure'" }],
    [
      'a condition on its conclusion',
      { if: "steps.a.conclusion == 'success'" },
    ],
    ['a working directory', { working_directory: '${{ steps.a.outputs.d }}' }],
    [
      'a target',
      { target: { scope: 'directory', path: '${{ steps.a.outputs.d }}' } },
    ],
    [
      'an input',
      { uses: 'builtin/notify', with: { title: '${{ steps.a.outputs.t }}' } },
    ],
    ['an environment variable', { env: { T: '${{ steps.a.outputs.t }}' } }],
  ])('keeps a step another one reads through %s', (_case, reader) => {
    const pipeline = build([a, echo('b', reader)]);
    const refused = { kind: 'reads', reader: byStep(1, 'b') };
    for (const edit of [remove(0), move(0, 1), rename(0, 'renamed')])
      expect(edit(pipeline)).toEqual({ ok: false, refusal: refused });
    expect(remove(1)(pipeline).ok).toBe(true);
  });

  it.each<[string, Pipeline, [Edit, string | object][]]>([
    [
      'what the job publishes, and the order that leads to it',
      build([a, b, c], publishes('a')),
      [
        [remove(0), { kind: 'reads', reader: byOutput }],
        [move(0, 1), { kind: 'order', reader: byOutput }],
        [move(1, 0), 'order'],
        [move(2, 1), 'ok'],
      ],
    ],
    [
      'the order of the steps before one that is read',
      build(
        [
          echo('one', { run: 'echo "MODE=1" >> "$GITHUB_ENV"' }),
          echo('two', { run: 'echo "MODE=2" >> "$GITHUB_ENV"' }),
          echo('p', { if: "env.MODE == '2'" }),
          echo('tail'),
        ],
        publishes('p'),
      ),
      [
        [move(0, 1), { kind: 'order', reader: byOutput }],
        [move(3, 2), 'order'],
      ],
    ],
    [
      'the steps a check on earlier results covers',
      build([a, b, echo('report', { if: 'failure()' }), c]),
      [
        [move(2, 1), { kind: 'outcomes', reader: byStep(2, 'report') }],
        [move(1, 3), 'outcomes'],
        [move(0, 1), 'outcomes'],
        [move(3, 2), 'outcomes'],
        [add(1), 'ok'],
      ],
    ],
    ...['cancelled()', 'success() || inputs.force'].map(
      (condition): [string, Pipeline, [Edit, string][]] => [
        `the steps ${condition} covers`,
        build([a, echo('check', { if: condition })]),
        [[move(1, 0), 'outcomes']],
      ],
    ),
    [
      'a read of a later step, which has not run yet',
      build([echo('early', { if: 'steps.late' }), b, echo('late')]),
      [
        [remove(2), { kind: 'reads', reader: byStep(0, 'early') }],
        [rename(2, 'later'), 'reads'],
        [move(2, 0), 'reads'],
        [move(2, 1), 'ok'],
      ],
    ],
    [
      'everything, for a step that reads all steps',
      build([a, b, echo('dump', { run: 'echo ${{ toJson(steps) }}' })]),
      [
        [remove(0), 'reads'],
        [move(0, 1), 'reads'],
        [add(3), 'reads'],
      ],
    ],
    [
      'everything, for a step that picks its step while running',
      build([
        a,
        echo('pick', { run: '${{ steps[inputs.which].outputs.x }}' }),
        c,
      ]),
      [
        [add(1), 'reads'],
        [remove(0), 'reads'],
        [remove(2), 'reads'],
      ],
    ],
    [
      'steps without a name, which are read by position',
      build([
        { run: 'echo zero' },
        { run: 'echo one' },
        echo('r', { run: 'echo ${{ steps.__auto_step_1.outputs.x }}' }),
      ]),
      [
        [remove(0), 'reads'],
        [move(0, 1), 'reads'],
        [rename(0, 'named'), 'reads'],
      ],
    ],
    [
      'a name whose removal would make another step answer to it',
      build([
        a,
        { run: 'echo one' },
        echo('r', { run: 'echo ${{ steps.__auto_step_0.outputs.x }}' }),
      ]),
      [[rename(0), 'reads']],
    ],
    [
      'a name nothing has yet',
      build([echo('b', { run: 'echo ${{ steps.ghost.outputs.x }}' })]),
      [[add(0, 'ghost'), 'reads']],
    ],
    [
      'steps a dependency names, however it is spaced',
      manifest([' a ']),
      [
        [
          remove(0),
          { kind: 'reads', reader: { kind: 'dependency', id: 'github' } },
        ],
        [rename(0, 'renamed'), 'reads'],
        [remove(1), 'ok'],
      ],
    ],
    [
      'names, which must be valid and unique',
      build([a, usesA]),
      [
        [rename(1, 'renamed'), 'ok'],
        [rename(1, 'a'), 'duplicate-id'],
        [rename(1, 'bad-id'), 'invalid-id'],
      ],
    ],
    ['a message template', send(false), [[remove(0), 'reads']]],
    ['but not a message sent as written', send(true), [[remove(0), 'ok']]],
    [
      'but not a template the runner would not fill in',
      build([
        a,
        echo('doc', {
          run: "cat <<'EOF'\n${{ steps.a.outputs.x\n  || 'none' }}\nEOF",
        }),
      ]),
      [[remove(0), 'ok']],
    ],
    [
      'but not job settings, which see no steps',
      flow({
        build: {
          if: "inputs.go == 'yes'",
          env: { NOTE: 'steps.a.outputs.x' },
          steps: [a, b],
        },
      }),
      [[remove(0), 'ok']],
    ],
  ])('keeps %s', (_case, pipeline, edits) => {
    for (const [index, [edit, expected]] of edits.entries()) {
      const result = edit(pipeline);
      const refusal = result.ok ? 'ok' : result.refusal;
      expect([
        index,
        typeof expected === 'string' && typeof refusal === 'object'
          ? refusal.kind
          : refusal,
      ]).toEqual([index, expected]);
    }
  });

  it('gives a new step a name that nothing uses or waits for', () => {
    const waits = build([echo('b', { run: '${{ steps.ghost.outputs.x }}' })]);
    expect(newWorkflowStepId(waits, 'build', 'ghost')).toBe('ghost_2');
    expect(newWorkflowStepId(manifest([' z ']), 'build', 'z')).toBe('z_2');
  });

  it('copes with workflows written by hand', () => {
    const parse = (body: string): Pipeline =>
      parsePipelineText(`pipeline:\n  name: Hand\n  on: dispatch\n${body}`);
    const aliased = parse(`  jobs:
    build:
      steps:
        - &echo
          run: echo \${{ steps.c.outputs.x }}
        - id: a
          run: echo a
        - *echo
        - id: c
          run: echo c
`);
    expect(move(3, 1)(aliased)).toMatchObject({ refusal: { kind: 'reads' } });
    expect(move(1, 0)(aliased).ok).toBe(true);

    const matrix = flow({
      build: { strategy: { matrix: { size: [1, 2] } }, steps: [a] },
    });
    expect([remove(0)(matrix).ok, add(0)(matrix).ok]).toEqual([true, true]);
    const unreadable = parse('  jobs:\n    build:\n      steps: {}\n');
    for (const result of [
      add(0)(unreadable),
      removeWorkflowStep(matrix, 'constructor', 0),
    ])
      expect(result).toMatchObject({ refusal: { kind: 'not-editable' } });

    const odd = build([a, b]);
    Reflect.set(odd, 'dependencies', [null]);
    expect(remove(1)(odd).ok).toBe(true);
    Reflect.set(odd, 'dependencies', {});
    expect(dependencyStepIds(odd)).toEqual([]);
  });
});

describe('changing which jobs a job waits for', () => {
  const both = ['build', 'lint'];
  const tag = '${{ needs.build.outputs.tag }}';
  const run = (text: string): Partial<Job> => ({ steps: [{ run: text }] });
  const base = {
    build: { outputs: { tag: 'v1' }, steps: [{ run: 'make' }] },
    lint: { steps: [{ run: 'lint' }] },
  };
  const readNeeds = (job: Partial<Job>): string[] => [
    ...workflowJobStructure(
      flow({
        ...base,
        job: { needs: both, steps: [{ run: 'x' }], ...job },
      }),
      'job',
    ).readNeeds,
  ];

  it.each<[string, Partial<Job>, string[]]>([
    ['a command that names one', run(`echo ${tag}`), ['build']],
    ['a command that reads them all', run('echo ${{ toJson(needs) }}'), both],
    ['a condition', { if: "needs['build'].result == 'success'" }, ['build']],
    ['a disguised name', { if: "needs['b\\uild'].result == 'x'" }, both],
    ['a setting that is called if', { env: { if: `'${tag}'` } }, ['build']],
    [
      'a template after literal text that looks like one',
      run(`cat <<'EOF'\nliteral \${{ it's\nEOF\necho "${tag}"`),
      ['build'],
    ],
    [
      'the same across lines',
      run(
        "cat <<'EOF'\nliteral ${{ it's\nEOF\necho ${{\n  needs.build.outputs.tag\n}}",
      ),
      ['build'],
    ],
    ['nothing, for quoted text', { if: "inputs.x == 'needs.build'" }, []],
    ['nothing, for an input named needs', { if: 'inputs.needs == true' }, []],
    [
      'nothing, for a message sent as written',
      {
        steps: [
          {
            uses: 'builtin/send-agent-message',
            with: { literal_text: true, text: `Use ${tag} as written.` },
          },
        ],
      },
      [],
    ],
    ['how they ended', { if: 'failure()' }, both],
    ['how one ended', { if: "failure('build')" }, both],
    ['that one failed', { if: '!success()' }, both],
    ['success or a choice', { if: 'success() && inputs.go || inputs.f' }, both],
    [
      'the same with a bracket in quotes',
      { if: "success() && inputs.needs['('] || inputs.force" },
      both,
    ],
    ['nothing, for plain success', { if: 'success() && inputs.go' }, []],
    [
      'nothing, for success and a choice',
      { if: 'success() && (inputs.go || inputs.force)' },
      [],
    ],
    [
      'nothing, for a choice inside a lookup',
      { if: 'success() && inputs.flags[inputs.a || inputs.b]' },
      [],
    ],
    ['nothing, for failure() in quotes', { if: "inputs.n == 'failure()'" }, []],
  ])('keeps the jobs read through %s', (_case, job, kept) => {
    expect(readNeeds(job)).toEqual(kept);
  });

  it('knows every job that waits on a job, and ignores a need that is no job', () => {
    const chain = flow({
      ...base,
      test: { needs: both, steps: [a] },
      ship: { needs: 'test', steps: [a] },
    });
    Reflect.set(chain.jobs.test ?? {}, 'needs', [...both, 7]);
    expect([...workflowJobStructure(chain, 'build').dependents].sort()).toEqual(
      ['ship', 'test'],
    );
    expect([...workflowJobStructure(chain, 'test').readNeeds]).toEqual([]);
  });

  it('leaves the paths of a split to the split', () => {
    const split = splitWorkflowJob(flow({ decide: { steps: [a] } }), 'decide');
    if (!split.ok) throw new Error('split refused');
    const { jobs } = split.pipeline;
    const guard = String(jobs.path?.if);
    const pipeline = flow({
      ...jobs,
      after: { needs: ['path'], steps: [b] },
      extra: {
        needs: ['decide'],
        if: `${guard} || inputs.force`,
        steps: [b],
      },
      ready: {
        needs: 'decide',
        if: "success() && needs.decide.outputs.ready == 'yes'",
        steps: [b],
      },
    });
    const paths = Object.keys(pipeline.jobs).filter(
      (jobId) => workflowJobStructure(pipeline, jobId).splitPath,
    );
    expect(paths).toEqual(['path', 'path_2']);
    expect(workflowJobStructure(pipeline, 'after').pathJobs.has('path')).toBe(
      true,
    );
  });

  it('reads a huge command without freezing the window', () => {
    const open = '${{ '.repeat(20_000);
    const started = performance.now();
    readNeeds({ steps: [{ run: open }, { run: `${open}}}` }] });
    expect(performance.now() - started).toBeLessThan(500);
  });
});
