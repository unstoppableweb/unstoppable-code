import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const GOLDEN_BUNDLED_PIPELINE_ID = 'bundled-golden-review';

export const GOLDEN_BUNDLED_PIPELINE_YAML = [
  'pipeline:',
  '  name: Golden bundled review',
  '  description: Bundled golden fixture',
  '  icon: "🔎"',
  '  on:',
  '    dispatch:',
  '      inputs:',
  '        focus:',
  '          type: string',
  '          default: all',
  '  scope: [directory, worktree]',
  '  jobs:',
  '    review:',
  '      name: Review',
  '      steps:',
  '        - id: say',
  '          name: Say',
  '          run: echo "bundled review $FOCUS"',
  '          env:',
  '            FOCUS: ${{ inputs.focus }}',
  '',
].join('\n');

export const GOLDEN_USER_PIPELINE_YAML = [
  'pipeline:',
  '  name: Golden user pipeline',
  '  description: User golden fixture',
  '  on:',
  '    dispatch:',
  '      inputs:',
  '        greeting:',
  '          type: string',
  '          required: true',
  '    plan_ready: {}',
  '  jobs:',
  '    build:',
  '      name: Build',
  '      steps:',
  '        - id: greet',
  '          name: Greet',
  '          run: echo "$GREETING"',
  '          env:',
  '            GREETING: ${{ inputs.greeting }}',
  '    report:',
  '      name: Report',
  '      needs: [build]',
  '      steps:',
  '        - id: done',
  '          name: Done',
  '          run: echo done',
  '',
].join('\n');

export const GOLDEN_PROJECT_PIPELINE_YAML = [
  'pipeline:',
  '  name: Golden project pipeline',
  '  description: Project golden fixture',
  '  on: dispatch',
  '  scope: [worktree]',
  '  jobs:',
  '    check:',
  '      name: Check',
  '      steps:',
  '        - id: lint',
  '          name: Lint',
  '          run: echo lint',
  '',
].join('\n');

export const GOLDEN_BUNDLED_ACTION_ID = 'golden-echo';

const GOLDEN_BUNDLED_ACTION_YAML = [
  'name: Golden echo',
  'description: Echo a message and record it as an output.',
  'inputs:',
  '  message:',
  '    description: Message to echo.',
  '    default: hello',
  'runs:',
  '  using: composite',
  '  steps:',
  '    - id: echo',
  '      run: |',
  '        echo "$INPUT_MESSAGE"',
  '        echo "echoed=$INPUT_MESSAGE" >> "$CANOPY_OUTPUT"',
  '',
].join('\n');

export const GOLDEN_NO_JOBS_YAML = [
  'pipeline:',
  '  name: Golden empty',
  '  on: dispatch',
  '  jobs: {}',
  '',
].join('\n');

export function writeGoldenBundledResources(root: string): string {
  const pipelinesDir = join(root, 'pipelines');
  mkdirSync(pipelinesDir, { recursive: true });
  const actionDir = join(root, 'actions', GOLDEN_BUNDLED_ACTION_ID);
  mkdirSync(actionDir, { recursive: true });
  writeFileSync(join(actionDir, 'action.yml'), GOLDEN_BUNDLED_ACTION_YAML);
  writeFileSync(
    join(pipelinesDir, 'golden-review.yaml'),
    GOLDEN_BUNDLED_PIPELINE_YAML,
  );
  writeFileSync(
    join(pipelinesDir, 'index.json'),
    `${JSON.stringify(
      {
        pipelines: [
          {
            id: GOLDEN_BUNDLED_PIPELINE_ID,
            name: 'Golden bundled review',
            filename: 'golden-review.yaml',
            description: 'Bundled golden fixture',
            icon: '🔎',
            createdAt: '2026-10-01T00:00:00.000Z',
            updatedAt: '2026-10-02T00:00:00.000Z',
            triggerTypes: ['dispatch'],
            scopes: ['directory', 'worktree'],
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  return root;
}

export interface GoldenReplacement {
  value: string;
  token: string;
}

const ISO_TIMESTAMP =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g;
const UTC_TIMESTAMP = /\b\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\b/g;
const UUID =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

export function normalizeGoldenText(
  text: string,
  replacements: readonly GoldenReplacement[],
): string {
  let result = text.replace(/\r\n/g, '\n');
  const ordered = [...replacements]
    .filter((entry) => entry.value.length > 0)
    .sort((a, b) => b.value.length - a.value.length);
  for (const { value, token } of ordered) {
    result = result.split(value).join(token);
    const posix = value.split('\\').join('/');
    if (posix !== value) result = result.split(posix).join(token);
  }
  return result
    .replace(/<([a-z-]+)>\\/g, '<$1>/')
    .replace(ISO_TIMESTAMP, '<timestamp>')
    .replace(UTC_TIMESTAMP, '<timestamp>')
    .replace(UUID, '<uuid>');
}

export function normalizeGoldenValue(
  value: unknown,
  replacements: readonly GoldenReplacement[],
): unknown {
  const normalized: unknown = JSON.parse(
    JSON.stringify(value, (_key, entry: unknown) =>
      typeof entry === 'string'
        ? normalizeGoldenText(entry, replacements)
        : entry,
    ),
  );
  return normalized;
}
