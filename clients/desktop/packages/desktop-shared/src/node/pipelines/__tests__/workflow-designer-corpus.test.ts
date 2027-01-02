import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Job, Pipeline } from '@canopy/pipeline-interop/document';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import { serializePipelineDocument } from '@canopy/pipeline-interop/serialize-pipeline';
import {
  projectWorkflowStack,
  workflowStackEditableKeys,
  type WorkflowStackNode,
} from '@canopy/pipeline-interop/workflow-designer';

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
          .replace(/\{\{BRAND_[A-Z_]+\}\}/g, 'BRAND'),
      ),
    })),
);

function draw(nodes: readonly WorkflowStackNode[]): string {
  return nodes
    .map((node): string => {
      switch (node.kind) {
        case 'step':
          return `${node.jobId}.${String(node.stepIndex)}`;
        case 'empty-job':
          return node.jobId;
        case 'parallel':
          return `(${node.columns.map(({ nodes }) => draw(nodes)).join(' | ')})`;
        case 'paths':
          return `<${node.paths.map(({ nodes }) => draw(nodes)).join(' | ')}>`;
        case 'unsupported': {
          const layers = node.layers.map((layer) =>
            layer
              .map(
                ({ nodes, cycle, editable }) =>
                  `${draw(nodes)}${cycle ? '*' : ''}${editable ? '' : '!'}`,
              )
              .join(' & '),
          );
          return `${node.reason}[${layers.join(' > ')}]`;
        }
      }
    })
    .join(' > ');
}

const flow = (jobs: Record<string, Job>): Pipeline => ({
  name: 'Fixture',
  on: 'dispatch',
  jobs,
});
const job = (
  needs?: string | string[],
  condition?: string,
  extra: Partial<Job> = {},
): Job => ({
  ...(needs === undefined ? {} : { needs }),
  ...(condition === undefined ? {} : { if: condition }),
  steps: [{ run: 'echo' }],
  ...extra,
});
const drawn = (jobs: Record<string, Job>): string =>
  draw(projectWorkflowStack(flow(jobs)).nodes);
const written = (body: string): Pipeline =>
  parsePipelineText(
    `pipeline:\n  name: Hand\n  on: dispatch\n  jobs:\n${body}`,
  );

const decide = job(undefined, undefined, {
  outputs: { route: '${{ steps.pick.outputs.route }}' },
  steps: [
    {
      id: 'pick',
      uses: 'builtin/router',
      with: { text: 'x', routes: '["Fix","Ship"]' },
    },
  ],
});
const fix = job('decide', "needs.decide.outputs.route == 'Fix'");
const ship = job('decide', "needs.decide.outputs.route == 'Ship'");

describe('drawing a workflow as a stack of cards', () => {
  it('shows every job and step of each shipped workflow once, and changes nothing', () => {
    expect(shipped.length).toBeGreaterThanOrEqual(30);
    for (const { name, pipeline } of shipped) {
      const before = serializePipelineDocument(pipeline);
      const shown = draw(projectWorkflowStack(pipeline).nodes)
        .split(/[^\w.-]+/)
        .filter((card) => /\.\d+$/.test(card));
      expect([name, serializePipelineDocument(pipeline)]).toEqual([
        name,
        before,
      ]);
      expect([name, shown.sort()]).toEqual([
        name,
        Object.entries(pipeline.jobs)
          .flatMap(([jobId, { steps }]) =>
            steps.map((_, index) => `${jobId}.${String(index)}`),
          )
          .sort(),
      ]);
    }
  });

  it.each<[string, Record<string, Job>, string]>([
    [
      'branches that rejoin side by side',
      {
        setup: job(),
        build: job('setup'),
        test: job('setup'),
        end: job(['build', 'test']),
      },
      'setup.0 > (build.0 | test.0) > end.0',
    ],
    [
      'a repeated need once',
      {
        setup: job(),
        build: job(['setup', 'setup']),
        test: job(['setup', 'setup']),
        end: job(['build', 'build', 'test', 'test']),
      },
      'setup.0 > (build.0 | test.0) > end.0',
    ],
    [
      'branches that never rejoin as a group',
      { setup: job(), lint: job('setup'), test: job('setup') },
      'setup.0 > graph[lint.0 & test.0]',
    ],
    [
      'branches with two followers as a group',
      {
        setup: job(),
        build: job('setup'),
        test: job('setup'),
        deploy: job(['build', 'test']),
        notify: job(['build', 'test']),
      },
      'setup.0 > graph[build.0 & test.0 > deploy.0 & notify.0]',
    ],
    [
      'an irregular graph in the order it runs',
      {
        gather: job(),
        context: job('gather'),
        claude: job(['gather', 'context'], 'inputs.claude == true', {
          steps: [{ run: 'review' }, { run: 'validate' }],
        }),
        codex: job('context'),
        end: job(['claude', 'codex', 'gather'], 'always()'),
      },
      'gather.0 > graph[context.0 > claude.0 > claude.1 & codex.0 > end.0]',
    ],
    [
      'jobs that wait for each other as a cycle, after what enters it',
      {
        start: job(),
        a: job(['start', 'b']),
        b: job('a'),
        c: job('b'),
      },
      'invalid[start.0 > a.0* & b.0* > c.0]',
    ],
    [
      'jobs a choice selects as a group',
      { decide, fix, ship, report: job(['fix', 'ship'], 'always()') },
      'decide.0 > graph[fix.0 & ship.0 > report.0]',
    ],
    [
      'what follows a selected job with it',
      { decide, fix, verify: job('fix') },
      'decide.0 > condition[fix.0 > verify.0]',
    ],
    [
      'a need that still decides whether a job runs',
      {
        decide,
        fix,
        ship,
        report: job(['fix', 'ship'], 'always()'),
        publish: job(['report', 'fix']),
      },
      'decide.0 > graph[fix.0 & ship.0 > report.0 > publish.0]',
    ],
    [
      'a job that runs after a failure apart from the chain',
      {
        setup: job(),
        build: job('setup'),
        recover: job(['setup', 'build'], 'failure()'),
      },
      'setup.0 > graph[build.0 > recover.0]',
    ],
    [
      'branches whose conditions it cannot show as a group',
      {
        start: job(),
        left: job('start', "inputs.a == 'x' && inputs.b == 'y'"),
        right: job('start'),
        end: job(['left', 'right']),
      },
      'start.0 > graph[left.0 & right.0 > end.0]',
    ],
  ])('shows %s', (_case, jobs, expected) => {
    expect(drawn(jobs)).toBe(expected);
  });

  it.each([
    ["inputs.name == 'it\\'s'", 'one.0'],
    ["inputs.f == 'a\\'.true'", 'one.0'],
    ['inputs.file == "report.true.json"', 'one.0'],
    ['', 'one.0'],
    ["inputs.name == 'open\\'", 'condition[one.0]'],
    ['${{ inputs.go }}', 'condition[one.0]'],
    ['inputs.threshold == -1', 'condition[one.0]'],
    ['inputs.true == 1', 'condition[one.0]'],
  ])(
    'shows a job as a card only when the runner accepts its condition: %s',
    (condition, expected) => {
      expect(drawn({ one: job(undefined, condition) })).toBe(expected);
    },
  );

  it('shows conditions as written, and none for an empty one', () => {
    const [group] = projectWorkflowStack(
      flow({
        one: job(undefined, '${{ inputs.go }}', {
          steps: [{ run: 'echo', if: '${{ inputs.step }}' }],
        }),
      }),
    ).nodes;
    expect(group).toMatchObject({
      layers: [
        [
          {
            condition: '${{ inputs.go }}',
            nodes: [{ condition: '${{ inputs.step }}' }],
          },
        ],
      ],
    });
    const [off, on] = projectWorkflowStack(
      written(`    off:
      if: false
      steps:
        - run: echo off
          if: true
    on:
      needs: off
      if:
      steps:
        - run: echo on
          if:
`),
    ).nodes;
    expect(off).toMatchObject({ jobCondition: 'false', condition: 'true' });
    expect(on).not.toHaveProperty('condition');
    expect(on).not.toHaveProperty('jobCondition');
    const wrapped = job(undefined, undefined, {
      steps: [{ run: 'echo', if: '${{ true }}' }],
    });
    expect(drawn({ one: wrapped })).toBe('condition[one.0]');
  });

  it.each([
    ['steps that are a mapping', 'steps: {}'],
    ['steps that are text', 'steps: echo'],
    ['no steps', 'steps:'],
    ['an empty step', 'steps: [null]'],
    ['an action that is not text', 'steps: [{ uses: 123 }]'],
    ['an action left empty', 'steps: [{ uses: }]'],
    ['a step name that is not text', 'steps: [{ name: { a: b }, run: echo }]'],
    ['a name that is not text', 'name: [Deploy]\n      steps: [{ run: echo }]'],
    ...['constructor', '__proto__', 'toString'].map((need) => [
      `a need on a missing job ${need}`,
      `needs: ${need}\n      steps: [{ run: echo }]`,
    ]),
  ])('shows a job with %s for reading only', (_case, body) => {
    const stack = projectWorkflowStack(written(`    one:\n      ${body}\n`));
    expect(stack.nodes).toMatchObject([
      {
        kind: 'unsupported',
        reason: 'invalid',
        jobIds: ['one'],
        jobNames: ['one'],
      },
    ]);
  });

  it('lets you edit each card it can read, also inside a group', () => {
    const keys = (pipeline: Pipeline): string[] => [
      ...workflowStackEditableKeys(projectWorkflowStack(pipeline)),
    ];
    expect(keys(flow({ decide, fix, verify: job('fix') }))).toEqual([
      'step:decide:0',
      'job:decide',
      'job:fix',
      'step:fix:0',
      'job:verify',
      'step:verify:0',
    ]);
    expect(
      keys(
        written(`    setup:
      steps: [{ run: setup }]
    lint:
      needs: setup
      steps: [{ uses: 123 }]
    test:
      needs: setup
      steps: [{ run: test }]
`),
      ),
    ).toEqual(['step:setup:0', 'job:setup', 'job:test', 'step:test:0']);
  });

  it.each<[string, Record<string, Job>]>([
    [
      'jobs',
      Object.fromEntries(
        Array.from({ length: 401 }, (_, index) => [
          `job_${String(index)}`,
          job(index > 0 ? `job_${String(index - 1)}` : undefined),
        ]),
      ),
    ],
    [
      'steps',
      {
        many: { steps: Array.from({ length: 4001 }, () => ({ run: 'echo' })) },
      },
    ],
    [
      'outputs',
      {
        many: {
          ...decide,
          outputs: Object.fromEntries(
            Array.from({ length: 4001 }, (_, index) => [
              `out_${String(index)}`,
              '${{ steps.pick.outputs.route }}',
            ]),
          ),
        },
      },
    ],
  ])('shows a workflow with too many %s for reading only', (_case, jobs) => {
    expect(projectWorkflowStack(flow(jobs)).nodes).toMatchObject([
      { kind: 'unsupported', reason: 'size' },
    ]);
  });

  it('reads a very long broken condition without freezing the window', () => {
    const started = performance.now();
    const condition = `inputs.name == '${"\\'".repeat(50_000)}`;
    expect(drawn({ one: job(undefined, condition) })).toBe('condition[one.0]');
    expect(performance.now() - started).toBeLessThan(500);
  });
});
