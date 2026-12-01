import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Pipeline, Step } from '@canopy/execution-engine/types/pipeline';
import {
  parseMaxTurns,
  parsePermissionPreset,
  parseStructuredSchema,
  parseThinkingEffort,
  validateStructuredOutputInputs,
} from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';
import {
  initClaudeModels,
  initCodexModels,
} from '@canopy/execution-engine/model-catalog';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import {
  ASK_AN_AGENT_INPUTS,
  askAnAgentEditedInputs,
  askAnAgentFastModeSettable,
  ASK_AN_AGENT_REFUSALS,
  askAnAgentCollidingInputs,
  askAnAgentExposesInherited,
  askAnAgentInputCollisions,
  askAnAgentRunnerVariable,
  askAnAgentOptionalFieldsSettable,
  askAnAgentPromptCollides,
  askAnAgentPromptFileResolvesBlank,
  askAnAgentSchemaCheckedAtRun,
  isAskAnAgentPresetValue,
  askAnAgentMaxTurnsSettable,
  askAnAgentInputsProblem,
  clearAskAnAgentTools,
  keepInMoreInputs,
  mergeMoreInputs,
  narrowEditedInputs,
  moreInputsOf,
  readAskAnAgentFields,
  readAskAnAgentPromptFromFile,
  readAskAnAgentSetup,
  sameWorkflowStepInputs,
  setAskAnAgentModel,
  setAskAnAgentResponse,
  setAskAnAgentTools,
  setWorkflowStepInput,
  workflowSetupLayout,
  writeAskAnAgentFields,
  writeAskAnAgentPromptHere,
  type AskAnAgentEdit,
  type AskAnAgentHarness,
  type WorkflowStepInputs,
  type WorkflowStepInputValue,
} from '@canopy/ui-app/workflows';
import { designerAgentHarness } from '../renderer/src/lib/designerAgentHarness';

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

interface AgentStep {
  readonly name: string;
  readonly pipeline: Pipeline;
  readonly step: Step;
  readonly inputs: WorkflowStepInputs;
}

const agentSteps: AgentStep[] = CORPUS_DIRS.flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
    .flatMap((file) => {
      const pipeline = parsePipelineText(
        renderBrandTokens(readFileSync(join(ROOT, dir, file), 'utf8')),
      );
      return Object.entries(pipeline.jobs).flatMap(([jobId, job]) =>
        job.steps.flatMap((step, index) =>
          workflowSetupLayout(step.uses) === 'ask-an-agent'
            ? [
                {
                  name: `${dir}/${file} ${jobId}[${String(index)}]`,
                  pipeline,
                  step,
                  inputs: step.with ?? {},
                },
              ]
            : [],
        ),
      );
    }),
);

const CLAUDE_MODEL = 'golden-claude-model';
const CODEX_MODEL = 'golden-codex-model';

beforeAll(() => {
  initClaudeModels([{ id: CLAUDE_MODEL, label: 'Claude (golden)' }]);
  initCodexModels([{ id: CODEX_MODEL, label: 'Codex (golden)' }]);
});

/** The keys whose values differ between two input maps. */
function changedKeys(
  before: WorkflowStepInputs,
  after: WorkflowStepInputs,
): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => before[key] !== after[key]).sort();
}

function inputsOf(
  edit: AskAnAgentEdit,
): Record<string, WorkflowStepInputValue> {
  if (!edit.ok) throw new Error(`refused: ${edit.reason}`);
  return edit.inputs;
}

/** What the action's own parser says about a step's inputs. */
function parses(inputs: WorkflowStepInputs): void {
  const literal = (key: string): string | undefined => {
    const value = inputs[key];
    return value === undefined || String(value).includes('${{')
      ? undefined
      : String(value);
  };
  const preset = parsePermissionPreset(literal('permission_preset'));
  validateStructuredOutputInputs(
    preset,
    parseStructuredSchema(literal('structured_output_schema')),
  );
  parseThinkingEffort(literal('thinking_effort'));
  parseMaxTurns(literal('max_turns'));
}

describe('Workflow designer: Ask an agent Setup (CAN-7836 phase 03)', () => {
  it('finds the corpus Ask an agent steps', () => {
    expect(agentSteps.length).toBeGreaterThanOrEqual(10);
  });

  it('reads and writes back every corpus step unchanged', () => {
    for (const { name, pipeline, inputs } of agentSteps) {
      const setup = readAskAnAgentSetup(inputs);
      const edited = askAnAgentEditedInputs(inputs);
      const harness = designerAgentHarness(pipeline, inputs.model);
      // More inputs holds every other input, and writes back in place.
      const merged = mergeMoreInputs(
        inputs,
        edited,
        moreInputsOf(inputs, edited),
      );
      expect([
        name,
        merged !== null && sameWorkflowStepInputs(merged, inputs),
      ]).toEqual([name, true]);
      // Each control writing what it shows is a no-op.
      for (const key of edited)
        expect([
          name,
          key,
          sameWorkflowStepInputs(
            setWorkflowStepInput(inputs, key, inputs[key]),
            inputs,
          ),
        ]).toEqual([name, key, true]);
      if (setup.tools.kind === 'value')
        expect(
          sameWorkflowStepInputs(
            inputsOf(setAskAnAgentTools(inputs, setup.tools.value, harness)),
            inputs,
          ),
        ).toBe(true);
      if (setup.model.kind !== 'other')
        expect(
          sameWorkflowStepInputs(
            inputsOf(
              setAskAnAgentModel(
                inputs,
                setup.model.kind === 'value' ? setup.model.value : undefined,
                harness,
              ),
            ),
            inputs,
          ),
        ).toBe(true);
      const plan = inputs.permission_preset === 'plan';
      if (!plan || setup.response.kind === 'text')
        expect([
          name,
          sameWorkflowStepInputs(
            inputsOf(setAskAnAgentResponse(inputs, setup.response)),
            inputs,
          ),
        ]).toEqual([name, true]);
    }
  });

  it('keeps an expression or a value no control names in More inputs', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Summarize the plan.',
      model: '${{ fromJson(inputs.providers).model }}',
      thinking_effort: '${{ inputs.effort }}',
      permission_preset: 'readonly',
      max_turns: '12',
      fast_mode: 'yes',
      notes: 'kept',
    };
    const setup = readAskAnAgentSetup(inputs);
    expect(setup.model.kind).toBe('other');
    expect(setup.thinking.kind).toBe('other');
    expect(setup.tools.kind).toBe('other');
    expect(setup.maxTurns.kind).toBe('other');
    expect(setup.fastMode.kind).toBe('other');
    const edited = askAnAgentEditedInputs(inputs);
    expect(Object.keys(moreInputsOf(inputs, edited)).sort()).toEqual([
      'fast_mode',
      'max_turns',
      'model',
      'notes',
      'permission_preset',
      'thinking_effort',
    ]);
    // An expression model leaves the harness unknown.
    expect(designerAgentHarness({}, inputs.model)).toBe('unknown');
  });

  it('refuses a More inputs rename onto an input the layout edits', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Keep me.',
      notes: 'Also keep me.',
    };
    const edited = askAnAgentEditedInputs(inputs);
    // Renaming `notes` to `prompt` would drop one of the two values.
    expect(mergeMoreInputs(inputs, edited, { prompt: 'Also keep me.' })).toBe(
      null,
    );
    expect(
      mergeMoreInputs(inputs, edited, { renamed: 'Also keep me.' }),
    ).toEqual({ prompt: 'Keep me.', renamed: 'Also keep me.' });
  });

  it('reads presets as the runner does, trimmed, keeping their spelling', () => {
    const plan: WorkflowStepInputs = {
      prompt: 'Plan it.',
      permission_preset: ' plan ',
    };
    expect(readAskAnAgentSetup(plan).tools).toEqual({
      kind: 'value',
      value: 'plan',
    });
    expect(
      setAskAnAgentResponse(plan, {
        kind: 'fields',
        fields: [{ name: 'done', type: 'boolean', required: true }],
      }).ok,
    ).toBe(false);
    expect(inputsOf(setAskAnAgentTools(plan, 'plan', 'claude'))).toEqual(plan);
    const none: WorkflowStepInputs = {
      prompt: 'Answer.',
      permission_preset: ' none ',
    };
    expect(setAskAnAgentModel(none, CODEX_MODEL, 'codex').ok).toBe(false);
    // A preset set by an expression may be No tools when it runs.
    expect(
      setAskAnAgentModel(
        { prompt: 'Answer.', permission_preset: '${{ inputs.tools }}' },
        CODEX_MODEL,
        'codex',
      ).ok,
    ).toBe(false);
  });

  it('treats tools set by an expression as possibly Plan for fields', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: '${{ inputs.tools }}',
    };
    expect(
      setAskAnAgentResponse(inputs, {
        kind: 'fields',
        fields: [{ name: 'done', type: 'boolean', required: true }],
      }).ok,
    ).toBe(false);
    // A schema the step already has writes back unchanged.
    const withSchema: WorkflowStepInputs = {
      ...inputs,
      structured_output_schema: '${{ env.SCHEMA }}',
    };
    expect(
      inputsOf(
        setAskAnAgentResponse(withSchema, {
          kind: 'schema',
          text: '${{ env.SCHEMA }}',
        }),
      ),
    ).toEqual(withSchema);
  });

  it('keeps inputs More inputs held when the panel opened there', () => {
    const opened: WorkflowStepInputs = {
      prompt: 'Answer.',
      model: '${{ inputs.model }}',
    };
    const edited = askAnAgentEditedInputs(opened);
    const kept = new Set(ASK_AN_AGENT_INPUTS.filter((key) => !edited.has(key)));
    // Typing in More inputs takes the expression away for a moment.
    const typing: WorkflowStepInputs = { prompt: 'Answer.', model: '$' };
    expect(
      keepInMoreInputs(readAskAnAgentSetup(typing), typing, kept).model,
    ).toEqual({ kind: 'other', text: '$' });
    expect(
      mergeMoreInputs(typing, edited, { model: '${{ inputs.m }}' }),
    ).toEqual({ prompt: 'Answer.', model: '${{ inputs.m }}' });
  });

  it('keeps a response field’s key when only its type or required changes', () => {
    const schema =
      '{"type":"object","additionalProperties":false,"properties":{"summary ":{"type":"string"}},"required":["summary "]}';
    const inputs: WorkflowStepInputs = {
      prompt: 'Summarize.',
      structured_output_schema: schema,
    };
    const response = readAskAnAgentSetup(inputs).response;
    expect(response.kind).toBe('fields');
    if (response.kind !== 'fields') return;
    const next = inputsOf(
      setAskAnAgentResponse(inputs, {
        kind: 'fields',
        fields: response.fields.map((field) => ({ ...field, required: false })),
      }),
    );
    expect(String(next.structured_output_schema)).toContain('"summary "');
  });

  it('flags No tools only on harnesses that refuse it', () => {
    const none: WorkflowStepInputs = {
      prompt: 'Answer.',
      permission_preset: 'none',
    };
    // Cursor and other non-Codex harnesses run a No tools step.
    expect(setAskAnAgentModel(none, 'cursor:fast', 'other').ok).toBe(true);
    expect(setAskAnAgentModel(none, CODEX_MODEL, 'codex').ok).toBe(false);
  });

  it('checks coupled inputs More inputs changes', () => {
    const harnessOf = (
      model: WorkflowStepInputValue | undefined,
    ): AskAnAgentHarness => designerAgentHarness({}, model);
    const before: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: '${{ inputs.tools }}',
      structured_output_schema: '{"type":"object"}',
    };
    // Plan typed over an expression, next to a schema, is refused.
    expect(
      askAnAgentInputsProblem(
        before,
        { ...before, permission_preset: 'plan' },
        harnessOf,
      ),
    ).not.toBeNull();
    expect(
      askAnAgentInputsProblem(
        before,
        { ...before, permission_preset: 'read_only' },
        harnessOf,
      ),
    ).toBeNull();
    // An unrelated change leaves what the step already had alone.
    expect(
      askAnAgentInputsProblem(before, { ...before, notes: 'x' }, harnessOf),
    ).toBeNull();
    // No tools on a Codex model is refused.
    const none: WorkflowStepInputs = {
      prompt: 'Answer.',
      permission_preset: 'none',
      model: '${{ inputs.model }}',
    };
    expect(
      askAnAgentInputsProblem(none, { ...none, model: CODEX_MODEL }, harnessOf),
    ).not.toBeNull();
  });

  it('keeps an own __proto__ input when another input changes', () => {
    const inputs: WorkflowStepInputs = Object.fromEntries([
      ['prompt', 'Answer.'],
      ['__proto__', 'kept'],
    ]);
    const next = setWorkflowStepInput(inputs, 'prompt', 'Changed.');
    expect(Object.prototype.hasOwnProperty.call(next, '__proto__')).toBe(true);
    const edited = askAnAgentEditedInputs(inputs);
    const merged = mergeMoreInputs(
      inputs,
      edited,
      moreInputsOf(inputs, edited),
    );
    expect(
      merged !== null &&
        Object.prototype.hasOwnProperty.call(merged, '__proto__'),
    ).toBe(true);
  });

  it('clears tools back to the default and stores a typed model ID', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Answer.',
      permission_preset: 'read_only',
    };
    expect('permission_preset' in inputsOf(clearAskAnAgentTools(inputs))).toBe(
      false,
    );
    // A built-in alias typed as an ID is stored as written.
    expect(
      inputsOf(setAskAnAgentModel({ prompt: 'Answer.' }, '$cheap', 'unknown'))
        .model,
    ).toBe('$cheap');
  });

  it('round-trips fields with number-like names', () => {
    const fields = [
      { name: '2', type: 'string' as const, required: true },
      { name: '1', type: 'number' as const, required: true },
    ];
    const written = writeAskAnAgentFields(fields);
    expect(readAskAnAgentFields(written)).not.toBeNull();
    expect(
      readAskAnAgentSetup({ prompt: 'x', structured_output_schema: written })
        .response.kind,
    ).toBe('fields');
  });

  it('resolves built-in aliases first and never trips on prototype names', () => {
    // `$cheap` expands to `sonnet`, which this workflow declares as its own
    // alias: run preferences can replace it, so No tools isn't offered.
    const pipeline: Pick<Pipeline, 'model_aliases'> = {
      model_aliases: [
        { id: 'sonnet', name: 'Sonnet', defaults: { base: CLAUDE_MODEL } },
      ],
    };
    expect(designerAgentHarness(pipeline, '$cheap')).toBe('unknown');
    for (const id of ['constructor', 'toString', '__proto__'])
      expect(designerAgentHarness({}, id)).toBe('unknown');
  });

  it('keeps a large schema as text and a refused rename out of the draft', () => {
    const many = writeAskAnAgentFields(
      Array.from({ length: 201 }, (_, index) => ({
        name: `f${String(index)}`,
        type: 'string' as const,
        required: true,
      })),
    );
    expect(
      readAskAnAgentSetup({ prompt: 'x', structured_output_schema: many })
        .response.kind,
    ).toBe('schema');
    const two = writeAskAnAgentFields([
      { name: 'a', type: 'string', required: true },
      { name: 'b', type: 'string', required: true },
    ]);
    const inputs: WorkflowStepInputs = {
      prompt: 'x',
      structured_output_schema: two,
    };
    // Renaming `b` to `a` is refused whole; the stored keys don't change.
    expect(
      setAskAnAgentResponse(inputs, {
        kind: 'fields',
        fields: [
          { name: 'a', type: 'string', required: true },
          { name: 'a', type: 'string', required: true },
        ],
      }).ok,
    ).toBe(false);
  });

  it('edits a schema the step has while tools are an expression', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: '${{ inputs.tools }}',
      structured_output_schema: '{"type":"object"}',
    };
    expect(
      inputsOf(
        setAskAnAgentResponse(inputs, {
          kind: 'schema',
          text: '{"type":"object","properties":{}}',
        }),
      ).structured_output_schema,
    ).toBe('{"type":"object","properties":{}}');
  });

  it('hands an input a control wrote as an expression to More inputs', () => {
    const opened: WorkflowStepInputs = { prompt: 'Answer.', model: 'sonnet' };
    const edited = askAnAgentEditedInputs(opened);
    expect(edited.has('model')).toBe(true);
    const next = narrowEditedInputs(edited, {
      ...opened,
      model: '${{ inputs.model }}',
    });
    expect(next.has('model')).toBe(false);
    expect(Object.keys(moreInputsOf({ ...opened, model: 'x' }, next))).toEqual([
      'model',
    ]);
    // Nothing moves when every value is still one a control shows.
    expect(narrowEditedInputs(edited, opened)).toBe(edited);
  });

  it('caps response fields and keeps an overridden prompt with its control', () => {
    const fields = Array.from({ length: 201 }, (_, index) => ({
      name: `f${String(index)}`,
      type: 'string' as const,
      required: false,
    }));
    expect(
      setAskAnAgentResponse({ prompt: 'x' }, { kind: 'fields', fields }).ok,
    ).toBe(false);
    expect(
      setAskAnAgentResponse(
        { prompt: 'x' },
        { kind: 'fields', fields: fields.slice(0, 200) },
      ).ok,
    ).toBe(true);
    // A numeric inline prompt the agent won't read stays read-only above.
    const inputs: WorkflowStepInputs = { prompt: 42, prompt_file: 'p.md' };
    const edited = askAnAgentEditedInputs(inputs);
    expect(Object.keys(moreInputsOf(inputs, edited))).toEqual([]);
  });

  it('starts a raw schema, guards fast mode and malformed aliases', () => {
    const nested = '{"type":"object","properties":{"items":{"type":"array"}}}';
    expect(
      inputsOf(
        setAskAnAgentResponse(
          { prompt: 'x' },
          { kind: 'schema', text: nested },
        ),
      ).structured_output_schema,
    ).toBe(nested);
    expect(askAnAgentFastModeSettable('claude')).toBe(false);
    expect(askAnAgentFastModeSettable('codex')).toBe(true);
    for (const model_aliases of [{ reviewer: 'x' }, 'reviewer', [null, 3]])
      expect(
        designerAgentHarness(
          Object.fromEntries([['model_aliases', model_aliases]]),
          'reviewer',
        ),
      ).toBe('unknown');
  });

  it('keeps a stored schema when its box is cleared, and guards alias defaults', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: '${{ inputs.tools }}',
      structured_output_schema: '{"type":"object"}',
    };
    expect(
      setAskAnAgentResponse(inputs, { kind: 'schema', text: '  ' }).ok,
    ).toBe(false);
    for (const defaults of [null, 'sonnet', ['a']])
      expect(
        designerAgentHarness(
          Object.fromEntries([
            ['model_aliases', [{ id: 'reviewer', name: 'R', defaults }]],
          ]),
          'reviewer',
        ),
      ).toBe('unknown');
  });

  it('offers per-step fast mode only where the runner reads it', () => {
    expect(askAnAgentFastModeSettable('codex')).toBe(true);
    expect(askAnAgentFastModeSettable('other')).toBe(false);
  });

  it('ignores aliases whose defaults hold non-text fields', () => {
    for (const plugin_collection_id of [3, { id: 'x' }, ['x']])
      expect(
        designerAgentHarness(
          Object.fromEntries([
            [
              'model_aliases',
              [
                {
                  id: 'reviewer',
                  name: 'R',
                  defaults: { base: CLAUDE_MODEL, plugin_collection_id },
                },
              ],
            ],
          ]),
          'reviewer',
        ),
      ).toBe('unknown');
  });

  it('refuses a schema the runner can’t parse, keeping the stored one', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'x',
      structured_output_schema: '{"type":"object"}',
    };
    for (const text of [
      '{"type":',
      '[1, 2]',
      '"text"',
      '${{ env.REVIEW_SCHEMA',
      '${{ env.\nREVIEW_SCHEMA }}',
    ])
      expect(setAskAnAgentResponse(inputs, { kind: 'schema', text }).ok).toBe(
        false,
      );
    for (const text of [
      '${{ env.SCHEMA }}',
      '{"type":"object","properties":${{ env.RESPONSE_PROPERTIES }}}',
    ])
      expect(setAskAnAgentResponse(inputs, { kind: 'schema', text }).ok).toBe(
        true,
      );
  });

  it('accepts a schema template whose expressions supply object members', () => {
    const inputs: WorkflowStepInputs = { prompt: 'Review it.' };
    for (const text of [
      '{"type":"object","properties":{${{ env.RESPONSE_PROPERTIES }}}}',
      '{"type":${{ env.T }},"properties":{"a":{"type":"string"},${{ env.MORE }}}}',
      '{"type":"object"${{ env.EXTRA_SCHEMA_MEMBERS }}}',
      '{${{ env.LEADING_MEMBERS }} "type":"object"}',
    ])
      expect(setAskAnAgentResponse(inputs, { kind: 'schema', text }).ok).toBe(
        true,
      );
    // An expression may close what's open: the run checks it.
    expect(
      askAnAgentSchemaCheckedAtRun(
        '{"type":"object","properties":{${{ env.P }}',
      ),
    ).toBe(true);
    // An unfinished one is refused.
    expect(
      setAskAnAgentResponse(inputs, {
        kind: 'schema',
        text: '{"type":"object","properties":{${{ env.P',
      }).ok,
    ).toBe(false);
  });

  it('keeps every response field required on a Codex model', () => {
    const fields = [
      { name: 'a', type: 'string' as const, required: true },
      { name: 'b', type: 'string' as const, required: false },
    ];
    const inputs: WorkflowStepInputs = { prompt: 'Check it.' };
    expect(askAnAgentOptionalFieldsSettable('codex')).toBe(false);
    expect(askAnAgentOptionalFieldsSettable('claude')).toBe(true);
    expect(
      setAskAnAgentResponse(inputs, { kind: 'fields', fields }, 'codex').ok,
    ).toBe(false);
    const claude = inputsOf(
      setAskAnAgentResponse(inputs, { kind: 'fields', fields }, 'claude'),
    );
    // A step with an optional field can't move to Codex.
    expect(setAskAnAgentModel(claude, 'gpt', 'codex', 'claude').ok).toBe(false);
    // One already optional on Codex stays editable.
    expect(
      setAskAnAgentResponse(
        claude,
        {
          kind: 'fields',
          fields: [...fields, { name: 'c', type: 'string', required: true }],
        },
        'codex',
      ).ok,
    ).toBe(true);
    expect(
      askAnAgentInputsProblem(claude, { ...claude, model: 'gpt' }, (model) =>
        model === 'gpt' ? 'codex' : 'claude',
      ),
    ).toBe(ASK_AN_AGENT_REFUSALS.optionalFieldsCodex);
  });

  it('reads optional properties from the schema however it is written', () => {
    const optional: WorkflowStepInputs = {
      prompt: 'Check it.',
      structured_output_schema: JSON.stringify(
        {
          type: 'object',
          properties: { a: { type: 'string' }, b: { type: 'string' } },
          required: ['a'],
        },
        null,
        2,
      ),
    };
    expect(setAskAnAgentModel(optional, 'gpt', 'codex', 'claude').ok).toBe(
      false,
    );
    const nested: WorkflowStepInputs = {
      prompt: 'Check it.',
      structured_output_schema:
        '{ "type": "object", "properties": { "a": { "type": "object", "properties": { "x": { "type": "string" } } } }, "required": ["a"] }',
    };
    expect(setAskAnAgentModel(nested, 'gpt', 'codex', 'claude').ok).toBe(false);
    // Schema text typed on a Codex step can't add one either.
    expect(
      setAskAnAgentResponse(
        { prompt: 'Check it.' },
        {
          kind: 'schema',
          text: String(optional.structured_output_schema),
        },
        'codex',
      ).ok,
    ).toBe(false);
    // An expression schema is resolved only when the step runs.
    expect(
      setAskAnAgentModel(
        { prompt: 'Check it.', structured_output_schema: '${{ env.SCHEMA }}' },
        'gpt',
        'codex',
        'claude',
      ).ok,
    ).toBe(true);
  });

  it('leaves a schema with many expressions to the run, and stays fast', () => {
    const inputs: WorkflowStepInputs = { prompt: 'Check it.' };
    const members = Array.from(
      { length: 6 },
      (_, index) => `\${{ env.M${String(index)} }}`,
    ).join(',');
    const text = `{"type":"object","properties":{${members}}}`;
    expect(askAnAgentSchemaCheckedAtRun(text)).toBe(true);
    expect(setAskAnAgentResponse(inputs, { kind: 'schema', text }).ok).toBe(
      true,
    );
    // An unfinished one is still refused.
    expect(
      setAskAnAgentResponse(inputs, {
        kind: 'schema',
        text: `${text.slice(0, -2)} \${{ env.X`,
      }).ok,
    ).toBe(false);
    // Long unfinished text is refused at once.
    const slow = `{"a":${'${{ '.repeat(2000)}${' '.repeat(20000)}}`;
    const started = Date.now();
    expect(
      setAskAnAgentResponse(inputs, { kind: 'schema', text: slow }).ok,
    ).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('flags another input that reaches the runner as Tools', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: 'read_only',
      'permission-preset': 'dangerous_all',
    };
    expect(askAnAgentInputCollisions(inputs, 'permission_preset')).toEqual([
      'permission-preset',
    ]);
    expect(setAskAnAgentTools(inputs, 'plan', 'claude').ok).toBe(false);
    // More inputs can't add one.
    const clean: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: 'read_only',
    };
    expect(
      askAnAgentInputsProblem(
        clean,
        { ...clean, 'Permission Preset': 'dangerous_all' },
        () => 'claude',
      ),
    ).toBe(ASK_AN_AGENT_REFUSALS.inputCollision);
  });

  it('refuses moving an expression preset that may be none to Codex', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Check it.',
      model: '$fast',
      permission_preset: "${{ 'none' }}",
    };
    expect(setAskAnAgentModel(inputs, 'gpt', 'codex', 'unknown').ok).toBe(
      false,
    );
    const harnessOf = (
      model: WorkflowStepInputValue | undefined,
    ): AskAnAgentHarness => (model === 'gpt' ? 'codex' : 'unknown');
    expect(
      askAnAgentInputsProblem(inputs, { ...inputs, model: 'gpt' }, harnessOf),
    ).toBe(ASK_AN_AGENT_REFUSALS.noToolsModel);
    // One that resolves to a preset Codex runs is fine.
    const readOnly = { ...inputs, permission_preset: "${{ 'read_only' }}" };
    expect(setAskAnAgentModel(readOnly, 'gpt', 'codex', 'unknown').ok).toBe(
      true,
    );
  });

  it('resolves a quoted Plan preset next to a schema', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: '${{ inputs.tools }}',
      structured_output_schema: '{"type":"object"}',
    };
    const harnessOf = (): AskAnAgentHarness => 'claude';
    expect(
      askAnAgentInputsProblem(
        inputs,
        { ...inputs, permission_preset: "${{ 'plan' }}" },
        harnessOf,
      ),
    ).toBe(ASK_AN_AGENT_REFUSALS.fieldsWithPlan);
    // A quoted preset that works with a schema is fine.
    expect(
      askAnAgentInputsProblem(
        inputs,
        { ...inputs, permission_preset: "${{ 'read_only' }}" },
        harnessOf,
      ),
    ).toBeNull();
    // Spaces inside the quotes are trimmed, as the runner reads it.
    expect(
      askAnAgentInputsProblem(
        inputs,
        { ...inputs, permission_preset: "${{ ' plan ' }}" },
        harnessOf,
      ),
    ).toBe(ASK_AN_AGENT_REFUSALS.fieldsWithPlan);
    expect(
      setAskAnAgentModel(
        { prompt: 'Check it.', permission_preset: "${{ ' none ' }}" },
        'gpt',
        'codex',
        'claude',
      ).ok,
    ).toBe(false);
    // A schema can't be added under one.
    expect(
      setAskAnAgentResponse(
        { prompt: 'Check it.', permission_preset: "${{ 'plan' }}" },
        { kind: 'schema', text: '{"type":"object"}' },
      ).ok,
    ).toBe(false);
    expect(
      setAskAnAgentResponse(
        { prompt: 'Check it.', permission_preset: "${{ 'read_only' }}" },
        { kind: 'schema', text: '{"type":"object"}' },
      ).ok,
    ).toBe(true);
  });

  it('locks the prompt when another input reaches the runner as its file', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'old',
      'prompt-file': 'prompt.md',
    };
    expect(askAnAgentPromptCollides(inputs)).toBe(true);
    expect(writeAskAnAgentPromptHere(inputs, 'new').ok).toBe(false);
    expect(askAnAgentPromptCollides({ prompt: 'old' })).toBe(false);
  });

  it('accepts a template whose expression adds array entries', () => {
    const text =
      '{"type":"object","properties":{"a":{"type":"string"}},"required":["a"${{ env.MORE_REQUIRED }}]}';
    expect(
      setAskAnAgentResponse({ prompt: 'Check it.' }, { kind: 'schema', text })
        .ok,
    ).toBe(true);
  });

  it('leaves schema fragments to the run, and refuses Plan under another name', () => {
    const inputs: WorkflowStepInputs = { prompt: 'Check it.' };
    for (const text of [
      '${{ env.A }} ${{ env.B }}',
      '${{ env.OBJECT_START }} "more": {"type":"string"} ${{ env.OBJECT_END }}',
    ]) {
      expect(setAskAnAgentResponse(inputs, { kind: 'schema', text }).ok).toBe(
        true,
      );
      expect(askAnAgentSchemaCheckedAtRun(text)).toBe(true);
    }
    // Literal text is still checked here.
    expect(askAnAgentSchemaCheckedAtRun('{"type":"object"}')).toBe(false);
    expect(
      setAskAnAgentResponse(inputs, { kind: 'schema', text: '{"type":' }).ok,
    ).toBe(false);
    // Many unfinished expressions across lines are scanned at once.
    const many = '${{ a\n'.repeat(20000);
    const started = Date.now();
    expect(
      setAskAnAgentResponse(inputs, { kind: 'schema', text: many }).ok,
    ).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    const dashed: WorkflowStepInputs = {
      prompt: 'Check it.',
      'permission-preset': 'plan',
    };
    expect(
      setAskAnAgentResponse(dashed, {
        kind: 'schema',
        text: '{"type":"object"}',
      }).ok,
    ).toBe(false);
    expect(
      setAskAnAgentResponse(dashed, {
        kind: 'fields',
        fields: [{ name: 'a', type: 'string', required: true }],
      }).ok,
    ).toBe(false);
  });

  it('reads the schema and preset under every spelling the runner reads', () => {
    const upper: WorkflowStepInputs = {
      prompt: 'Check it.',
      STRUCTURED_OUTPUT_SCHEMA: '{"type":"object"}',
    };
    expect(setAskAnAgentTools(upper, 'plan', 'claude').ok).toBe(false);
    expect(
      askAnAgentInputsProblem(
        upper,
        { ...upper, permission_preset: 'plan' },
        () => 'claude',
      ),
    ).toBe(ASK_AN_AGENT_REFUSALS.fieldsWithPlan);
    // A preset under another spelling counts for No tools too.
    expect(
      setAskAnAgentModel(
        { prompt: 'Check it.', 'permission-preset': 'none' },
        'gpt',
        'codex',
        'claude',
      ).ok,
    ).toBe(false);
  });

  it('keeps a prompt file made only of expressions as a fallback', () => {
    expect(
      readAskAnAgentSetup({
        prompt_file: '${{ inputs.directory }} ${{ inputs.file }}',
        prompt: 'Fallback.',
      }).promptFileExpression,
    ).toBe(true);
    expect(
      readAskAnAgentSetup({
        prompt_file: 'prompts/${{ inputs.kind }}.md',
        prompt: 'Never read.',
      }).promptFileExpression,
    ).toBe(false);
  });

  it('names every input the runner may read instead of what Setup sets', () => {
    const dashed: WorkflowStepInputs = {
      prompt: 'Check it.',
      'structured-output-schema': '{"type":"object"}',
    };
    expect(askAnAgentCollidingInputs(dashed)).toEqual([
      'structured-output-schema',
    ]);
    expect(setAskAnAgentResponse(dashed, { kind: 'text' }).ok).toBe(false);
    // An INPUT_ value inherited from the environment counts too.
    expect(
      askAnAgentCollidingInputs({ prompt: 'Inline.' }, [
        'INPUT_PROMPT_FILE',
        'HOME',
      ]),
    ).toEqual(['INPUT_PROMPT_FILE']);
    expect(askAnAgentCollidingInputs({ prompt: 'Inline.' })).toEqual([]);
    // A trigger input reaches the runner as an INPUT_ variable too.
    expect(
      askAnAgentCollidingInputs({ prompt: 'Inline.' }, [
        askAnAgentRunnerVariable('prompt_file'),
      ]),
    ).toEqual(['INPUT_PROMPT_FILE']);
    // A step that sets the input itself overrides what it inherits.
    expect(
      askAnAgentCollidingInputs({ prompt: 'Inline.', model: 'm' }, [
        askAnAgentRunnerVariable('model'),
      ]),
    ).toEqual([]);
  });

  it('knows a prompt file that always resolves blank', () => {
    for (const text of [
      "${{ '' }}",
      '${{ null }}',
      '${{ (null) }}',
      "${{ ((' ')) }}",
      '${{ " " }} ${{ \'\' }}',
    ])
      expect(askAnAgentPromptFileResolvesBlank(text)).toBe(true);
    for (const text of [
      'prompt.md',
      '${{ inputs.prompt_file }}',
      "prompts/${{ '' }}.md",
    ])
      expect(askAnAgentPromptFileResolvesBlank(text)).toBe(false);
  });

  it('locks only on inherited inputs the runner can read', () => {
    // The action defaults these, so the step runner always sets them.
    expect(
      askAnAgentCollidingInputs({ prompt_file: 'p.md' }, [
        askAnAgentRunnerVariable('prompt'),
      ]),
    ).toEqual([]);
    expect(
      askAnAgentCollidingInputs({ prompt: 'x' }, [
        'INPUT_PERMISSION_PRESET',
        'INPUT_PERSIST_SESSION',
      ]),
    ).toEqual([]);
    // Writing the prompt here sets the file blank, which overrides an
    // inherited one; removing the file would expose it.
    const inputs: WorkflowStepInputs = {
      prompt: 'Inline.',
      prompt_file: '${{ inputs.prompt_file }}',
    };
    const here = inputsOf(writeAskAnAgentPromptHere(inputs));
    expect(
      askAnAgentExposesInherited(inputs, here, ['INPUT_PROMPT_FILE']),
    ).toBe(false);
    expect(
      askAnAgentExposesInherited(
        inputs,
        setWorkflowStepInput(inputs, 'prompt_file', undefined),
        ['INPUT_PROMPT_FILE'],
      ),
    ).toBe(true);
    // Codex takes its inputs from the step, not the environment.
    expect(
      askAnAgentCollidingInputs(
        { prompt: 'Inline.', model: 'gpt' },
        ['INPUT_PROMPT_FILE'],
        'codex',
      ),
    ).toEqual([]);
  });

  it('sets a Plan step’s schema blank, so none can be inherited', () => {
    expect(
      inputsOf(setAskAnAgentTools({ prompt: 'Plan it.' }, 'plan', 'claude')),
    ).toEqual({
      prompt: 'Plan it.',
      permission_preset: 'plan',
      structured_output_schema: '',
    });
  });

  it('sets the schema blank for Text, so none can be inherited', () => {
    expect(
      inputsOf(
        setAskAnAgentResponse(
          {
            prompt: 'Check it.',
            structured_output_schema: '{"type":"object"}',
          },
          { kind: 'text' },
        ),
      ),
    ).toEqual({ prompt: 'Check it.', structured_output_schema: '' });
  });

  it('takes a Tools preset only whole', () => {
    for (const text of ['none', 'plan', ' read_only ', '${{ inputs.tools }}'])
      expect(isAskAnAgentPresetValue(text)).toBe(true);
    for (const text of ['', 'p', 'pla', '${{ inputs.'])
      expect(isAskAnAgentPresetValue(text)).toBe(false);
  });

  it('offers a turn limit only where the runner reads it', () => {
    expect(askAnAgentMaxTurnsSettable('claude')).toBe(true);
    expect(askAnAgentMaxTurnsSettable('codex')).toBe(false);
    expect(askAnAgentMaxTurnsSettable('other')).toBe(false);
  });

  it('keeps a step editable in More inputs when it already had a conflict', () => {
    const harnessOf = (
      model: WorkflowStepInputValue | undefined,
    ): AskAnAgentHarness => designerAgentHarness({}, model);
    // The gsd-quick shape: an expression model and an expression preset.
    const gsd: WorkflowStepInputs = {
      prompt: 'Plan it.',
      model: '${{ inputs.model }}',
      permission_preset: '${{ inputs.permission_preset }}',
    };
    for (const after of [
      { ...gsd, model: '${{ inputs.other_model }}' },
      { ...gsd, permission_preset: '${{ inputs.tools }}' },
      { ...gsd, model: '$' },
    ])
      expect(askAnAgentInputsProblem(gsd, after, harnessOf)).toBeNull();
    // An expression preset already beside a schema can change.
    const withSchema: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: '${{ inputs.tools }}',
      structured_output_schema: '{"type":"object"}',
    };
    expect(
      askAnAgentInputsProblem(
        withSchema,
        { ...withSchema, permission_preset: '${{ inputs.other }}' },
        harnessOf,
      ),
    ).toBeNull();
    // A model change keeps the state too.
    expect(
      setAskAnAgentModel(gsd, 'not-a-known-model', 'unknown', 'unknown').ok,
    ).toBe(true);
  });

  it('keeps the inline fallback editable when the prompt file is an expression', () => {
    const inputs: WorkflowStepInputs = {
      prompt_file: '${{ inputs.prompt_file }}',
      prompt: 'Fallback.',
    };
    const setup = readAskAnAgentSetup(inputs);
    expect(setup.promptSource).toBe('file');
    expect(setup.promptFileExpression).toBe(true);
    // A path with fixed text around an expression always names a file.
    const templated: WorkflowStepInputs = {
      prompt_file: 'prompts/${{ inputs.kind }}.md',
      prompt: 'Never read.',
    };
    expect(readAskAnAgentSetup(templated).promptFileExpression).toBe(false);
    expect(askAnAgentEditedInputs(inputs).has('prompt')).toBe(true);
    expect(setWorkflowStepInput(inputs, 'prompt', 'New fallback.')).toEqual({
      prompt_file: '${{ inputs.prompt_file }}',
      prompt: 'New fallback.',
    });
  });

  it('reads a blank schema as none, so Plan stays available', () => {
    for (const blank of ['', '   ']) {
      const inputs: WorkflowStepInputs = {
        prompt: 'Plan it.',
        structured_output_schema: blank,
      };
      expect(readAskAnAgentSetup(inputs).response.kind).toBe('text');
      expect(inputsOf(setAskAnAgentTools(inputs, 'plan', 'claude'))).toEqual({
        ...inputs,
        permission_preset: 'plan',
      });
      expect(inputsOf(setAskAnAgentResponse(inputs, { kind: 'text' }))).toEqual(
        inputs,
      );
    }
  });

  it('treats a workflow model alias as unresolved for No tools', () => {
    const pipeline: Pick<Pipeline, 'model_aliases'> = {
      model_aliases: [
        { id: 'reviewer', name: 'Reviewer', defaults: { base: CLAUDE_MODEL } },
      ],
    };
    expect(designerAgentHarness(pipeline, 'reviewer')).toBe('unknown');
  });

  it('writes only the key each field owns', () => {
    for (const { name, inputs } of agentSteps) {
      const edited = askAnAgentEditedInputs(inputs);
      for (const key of ASK_AN_AGENT_INPUTS) {
        if (!edited.has(key) || key === 'prompt' || key === 'prompt_file')
          continue;
        const next = setWorkflowStepInput(inputs, key, 'changed');
        expect([name, changedKeys(inputs, next)]).toEqual([name, [key]]);
      }
      const response = setAskAnAgentResponse(inputs, {
        kind: 'fields',
        fields: [{ name: 'done', type: 'boolean', required: true }],
      });
      if (response.ok)
        expect([name, changedKeys(inputs, response.inputs)]).toEqual([
          name,
          ['structured_output_schema'],
        ]);
    }
  });

  it('reads a prompt file as the source and switches it in one edit', () => {
    const fileSteps = agentSteps.filter(
      ({ inputs }) => readAskAnAgentSetup(inputs).promptSource === 'file',
    );
    expect(fileSteps.length).toBeGreaterThan(0);
    for (const { name, inputs } of fileSteps) {
      // A file-only step keeps its file until a prompt is written here.
      if (String(inputs.prompt ?? '').trim() === '')
        expect([name, writeAskAnAgentPromptHere(inputs).ok]).toEqual([
          name,
          false,
        ]);
      const here = inputsOf(
        writeAskAnAgentPromptHere(inputs, 'Summarize the plan.'),
      );
      // The file is set blank, which reads the prompt here and overrides
      // any inherited one.
      expect([name, 'prompt' in here, here.prompt_file]).toEqual([
        name,
        true,
        '',
      ]);
      expect(readAskAnAgentSetup(here).promptSource).toBe('inline');
      const back = readAskAnAgentPromptFromFile(here, 'prompt.md');
      expect([name, 'prompt' in back, back.prompt_file]).toEqual([
        name,
        false,
        'prompt.md',
      ]);
      expect(readAskAnAgentSetup(back).promptSource).toBe('file');
    }
    // A blank file is read as no file, as the action reads it.
    expect(
      readAskAnAgentSetup({ prompt: 'Hi', prompt_file: '  ' }).promptSource,
    ).toBe('inline');
  });

  it('shows a schema as fields only when they write it back byte for byte', () => {
    const corpusFields = agentSteps.flatMap(({ inputs }) => {
      const response = readAskAnAgentSetup(inputs).response;
      return response.kind === 'fields' ? [{ inputs, response }] : [];
    });
    expect(corpusFields.length).toBeGreaterThan(0);
    for (const { inputs, response } of corpusFields) {
      expect(writeAskAnAgentFields(response.fields)).toBe(
        inputs.structured_output_schema,
      );
      expect(
        parseStructuredSchema(String(inputs.structured_output_schema)),
      ).toBeDefined();
    }
    const written = writeAskAnAgentFields([
      { name: 'plan', type: 'string', required: true },
      { name: 'score', type: 'integer', required: false },
    ]);
    expect(readAskAnAgentFields(written)).toEqual([
      { name: 'plan', type: 'string', required: true },
      { name: 'score', type: 'integer', required: false },
    ]);
    expect(parseStructuredSchema(written)).toEqual({
      type: 'object',
      additionalProperties: false,
      properties: { plan: { type: 'string' }, score: { type: 'integer' } },
      required: ['plan'],
    });
    // Anything else stays as written.
    for (const schema of [
      JSON.stringify(JSON.parse(written), null, 2),
      '{"type":"object","properties":{"plan":{"type":"string","description":"The plan"}}}',
      '{"type":"object","properties":{"items":{"type":"array"}}}',
      '${{ env.REVIEW_SCHEMA }}',
    ])
      expect(
        readAskAnAgentSetup({ prompt: 'x', structured_output_schema: schema })
          .response.kind,
      ).toBe('schema');
    // No rows keeps a schema with no fields (Text removes a schema) and
    // writes nothing on a step with none; a blank or repeated name is
    // refused.
    const empty = writeAskAnAgentFields([]);
    expect(
      inputsOf(
        setAskAnAgentResponse(
          { prompt: 'x', structured_output_schema: written },
          { kind: 'fields', fields: [] },
        ),
      ).structured_output_schema,
    ).toBe(empty);
    expect(
      inputsOf(
        setAskAnAgentResponse(
          { prompt: 'x', structured_output_schema: empty },
          { kind: 'fields', fields: [] },
        ),
      ),
    ).toEqual({ prompt: 'x', structured_output_schema: empty });
    expect(
      inputsOf(
        setAskAnAgentResponse({ prompt: 'x' }, { kind: 'fields', fields: [] }),
      ),
    ).toEqual({ prompt: 'x' });
    for (const fields of [
      [{ name: ' ', type: 'string' as const, required: true }],
      [
        { name: 'a', type: 'string' as const, required: true },
        { name: 'a', type: 'number' as const, required: false },
      ],
    ])
      expect(
        setAskAnAgentResponse({ prompt: 'x' }, { kind: 'fields', fields }).ok,
      ).toBe(false);
  });

  it('never combines Plan with a response schema', () => {
    const fields = {
      kind: 'fields' as const,
      fields: [{ name: 'done', type: 'boolean' as const, required: true }],
    };
    const plan: WorkflowStepInputs = {
      prompt: 'Plan it.',
      permission_preset: 'plan',
    };
    expect(setAskAnAgentResponse(plan, fields).ok).toBe(false);
    expect(
      setAskAnAgentResponse(plan, { kind: 'schema', text: '{"type":"object"}' })
        .ok,
    ).toBe(false);
    const withSchema = inputsOf(
      setAskAnAgentResponse({ prompt: 'Check it.' }, fields),
    );
    expect(setAskAnAgentTools(withSchema, 'plan', 'claude').ok).toBe(false);
    // Text clears the schema, after which Plan applies.
    const text = inputsOf(setAskAnAgentResponse(withSchema, { kind: 'text' }));
    const planned = inputsOf(setAskAnAgentTools(text, 'plan', 'claude'));
    expect(() => parses(planned)).not.toThrow();
  });

  it('offers No tools only on a model it knows runs on Claude', () => {
    const pipeline: Pick<Pipeline, 'model_aliases'> = {};
    expect(designerAgentHarness(pipeline, undefined)).toBe('claude');
    expect(designerAgentHarness(pipeline, CLAUDE_MODEL)).toBe('claude');
    expect(designerAgentHarness(pipeline, CODEX_MODEL)).toBe('codex');
    expect(designerAgentHarness(pipeline, 'not-a-known-model')).toBe('unknown');
    expect(designerAgentHarness(pipeline, '${{ inputs.model }}')).toBe(
      'unknown',
    );
    const inputs: WorkflowStepInputs = { prompt: 'Answer.' };
    expect(setAskAnAgentTools(inputs, 'none', 'claude').ok).toBe(true);
    expect(setAskAnAgentTools(inputs, 'none', 'codex').ok).toBe(false);
    expect(setAskAnAgentTools(inputs, 'none', 'unknown').ok).toBe(false);
    // A step set to No tools keeps a model that runs it.
    const none: WorkflowStepInputs = {
      prompt: 'Answer.',
      permission_preset: 'none',
    };
    expect(
      setAskAnAgentModel(
        none,
        CODEX_MODEL,
        designerAgentHarness(pipeline, CODEX_MODEL),
      ).ok,
    ).toBe(false);
    expect(
      setAskAnAgentModel(
        none,
        'not-a-known-model',
        designerAgentHarness(pipeline, 'not-a-known-model'),
      ).ok,
    ).toBe(false);
    expect(
      setAskAnAgentModel(
        none,
        CLAUDE_MODEL,
        designerAgentHarness(pipeline, CLAUDE_MODEL),
      ).ok,
    ).toBe(true);
  });

  it('writes nothing for a blank choice and removes nothing it did not set', () => {
    for (const { name, pipeline, inputs } of agentSteps) {
      const harness = designerAgentHarness(pipeline, inputs.model);
      if (inputs.model === undefined)
        expect([
          name,
          sameWorkflowStepInputs(
            inputsOf(setAskAnAgentModel(inputs, undefined, harness)),
            inputs,
          ),
        ]).toEqual([name, true]);
      for (const key of ASK_AN_AGENT_INPUTS)
        if (inputs[key] === undefined)
          expect(
            sameWorkflowStepInputs(
              setWorkflowStepInput(inputs, key, undefined),
              inputs,
            ),
          ).toBe(true);
    }
  });

  it('leaves every corpus step one the action parses after each edit', () => {
    for (const { name, pipeline, inputs } of agentSteps) {
      const harness = designerAgentHarness(pipeline, inputs.model);
      const edits: AskAnAgentEdit[] = [
        setAskAnAgentTools(inputs, 'read_only', harness),
        setAskAnAgentTools(inputs, 'plan', harness),
        setAskAnAgentResponse(inputs, { kind: 'text' }),
        setAskAnAgentResponse(inputs, {
          kind: 'fields',
          fields: [{ name: 'ok', type: 'boolean', required: true }],
        }),
        setAskAnAgentModel(inputs, CODEX_MODEL, 'codex'),
      ];
      for (const edit of edits)
        if (edit.ok)
          expect(() => {
            try {
              parses(edit.inputs);
            } catch (error) {
              throw new Error(`${name}: ${String(error)}`);
            }
          }).not.toThrow();
    }
  });
});
