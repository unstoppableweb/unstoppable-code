import { useState, type JSX, type ReactNode } from 'react';
import {
  Badge,
  Heading,
  Surface,
  TextInput,
} from '@canopy/ui-shared/components';
import {
  CognitionIcon,
  PipelineIcon,
  PlayIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  AskAnAgentSetup,
  WorkflowDesigner,
  WorkflowDetailsPanel,
  WorkflowStepSettings,
  WorkflowTriggerPanel,
  type AskAnAgentHarness,
  type WorkflowStepConditionModel,
  type WorkflowStepInputs,
  type WorkflowStepInputValue,
  type WorkflowDetailsTab,
  type WorkflowDesignerEditing,
  type WorkflowDesignerTriggerCard,
  type WorkflowDesignerNode,
  type WorkflowDesignerSelection,
  type WorkflowDesignerGroupJob,
} from '@canopy/ui-app/workflows';

const noop = (): void => undefined;

const EDITING: WorkflowDesignerEditing = {
  onInsertStep: noop,
  onRemoveStep: noop,
  onMoveStep: noop,
  onAddFirstStep: noop,
  onAddPath: noop,
  onRemovePath: noop,
  onRemoveSplit: noop,
};

const step = (
  jobId: string,
  stepIndex: number,
  fields: Omit<
    Extract<WorkflowDesignerNode, { kind: 'step' }>,
    'kind' | 'key' | 'jobId' | 'stepIndex' | 'script'
  > & { readonly script?: boolean },
): WorkflowDesignerNode => ({
  kind: 'step',
  key: `step:${jobId}:${String(stepIndex)}`,
  jobId,
  stepIndex,
  ...fields,
  script: fields.script ?? false,
});

/** A typical workflow: a chain, a parallel group, then a router. */
const TYPICAL: readonly WorkflowDesignerNode[] = [
  step('gather', 0, {
    name: 'Read the changes',
    uses: 'builtin/git-workspace-details',
  }),
  {
    kind: 'parallel',
    key: 'parallel:checks,review',
    columns: [
      {
        key: 'column:checks',
        label: 'Checks',
        jobIds: ['checks'],
        nodes: [
          step('checks', 0, {
            name: 'Run the tests',
            script: true,
            jobCondition: 'inputs.run_tests == true',
          }),
        ],
      },
      {
        key: 'column:review',
        label: 'Review',
        jobIds: ['review'],
        nodes: [
          step('review', 0, {
            name: 'Review the diff',
            uses: 'builtin/agent-prompt',
          }),
        ],
      },
    ],
  },
  step('decide', 0, {
    name: 'Ready to ship?',
    uses: 'builtin/router',
    split: true,
  }),
  {
    kind: 'paths',
    key: 'paths:decide',
    jobId: 'decide',
    routerStepIndex: 0,
    missingInput: false,
    paths: [
      {
        key: 'path:ship',
        label: 'Ship',
        jobId: 'ship',
        nodes: [
          step('ship', 0, { name: 'Merge the change', script: true }),
          step('ship', 1, { name: 'Tell the team', uses: 'builtin/notify' }),
        ],
      },
      {
        key: 'path:fix',
        label: 'Fix',
        jobId: 'fix',
        nodes: [
          step('fix', 0, {
            name: 'Address the review',
            uses: 'builtin/agent-prompt',
          }),
        ],
      },
    ],
  },
];

/** A new split: empty paths, and a router with nothing to decide on yet. */
const NEW_SPLIT: readonly WorkflowDesignerNode[] = [
  step('triage', 0, { name: 'Read the request', script: true }),
  step('triage', 1, {
    name: 'Split into paths',
    uses: 'builtin/router',
    split: true,
  }),
  {
    kind: 'paths',
    key: 'paths:triage',
    jobId: 'triage',
    routerStepIndex: 1,
    missingInput: true,
    paths: ['Path 1', 'Path 2', 'Path 3', 'Path 4'].map((label, index) => ({
      key: `path:p${String(index)}`,
      label,
      jobId: `p${String(index)}`,
      nodes: [
        {
          kind: 'empty-job',
          key: `job:p${String(index)}`,
          jobId: `p${String(index)}`,
          name: label,
        },
      ],
    })),
  },
];

/** Edge states: long text, unknown actions, an empty job, a wide group. */
const EDGES: readonly WorkflowDesignerNode[] = [
  step('long', 0, {
    name: 'Summarize every open pull request in the repository and post a digest to the team channel each morning',
    uses: 'builtin/agent-prompt',
    condition: "always() && inputs.mode != 'quiet'",
  }),
  step('custom', 0, { uses: 'acme/deploy-preview' }),
  step('unnamed', 0, { uses: 'builtin/notify' }),
  {
    kind: 'empty-job',
    key: 'job:later',
    jobId: 'later',
    name: 'Follow up',
  },
  {
    kind: 'parallel',
    key: 'parallel:reviewers',
    columns: ['Security', 'Style', 'Tests', 'Docs', 'Performance'].map(
      (label) => ({
        key: `column:${label}`,
        label,
        jobIds: [label.toLowerCase()],
        nodes: [
          step(label.toLowerCase(), 0, {
            name: `${label} review`,
            uses: 'builtin/agent-prompt',
          }),
        ],
      }),
    ),
  },
];

/** A read-only group's job with one step per name. */
function groupJob(
  jobId: string,
  name: string,
  after: readonly string[],
  steps: readonly string[],
  extra: Partial<WorkflowDesignerGroupJob> = {},
): WorkflowDesignerGroupJob {
  return {
    jobId,
    editable: !extra.unreadableSteps,
    name,
    after,
    nodes: steps.map((step, stepIndex) => ({
      kind: 'step',
      key: `step:${jobId}:${String(stepIndex)}`,
      jobId,
      stepIndex,
      name: step,
      script: true,
    })),
    ...extra,
  };
}

const UNSUPPORTED: readonly WorkflowDesignerNode[] = [
  {
    kind: 'unsupported',
    key: 'unsupported:matrix',
    jobIds: ['matrix'],
    jobNames: ['Test every platform'],
    reason: 'matrix',
    layers: [
      [
        groupJob('matrix', 'Test every platform', [], ['Run the tests'], {
          matrix: true,
        }),
      ],
    ],
  },
  {
    kind: 'unsupported',
    key: 'unsupported:condition',
    jobIds: ['gated'],
    jobNames: ['Plan from a new task'],
    reason: 'condition',
    layers: [
      [
        groupJob('gated', 'Plan from a new task', [], ['Write the plan'], {
          condition: "inputs.mode == 'plan' || inputs.force",
        }),
      ],
    ],
  },
  {
    kind: 'unsupported',
    key: 'unsupported:graph',
    jobIds: ['a', 'b', 'c', 'd'],
    jobNames: ['Repo compliance', 'Security review', 'Synthesize', 'Publish'],
    reason: 'graph',
    layers: [
      [
        groupJob('a', 'Repo compliance', ['Gather details'], ['Review']),
        groupJob('b', 'Security review', ['Gather details'], ['Review']),
      ],
      [
        groupJob(
          'c',
          'Synthesize',
          ['Repo compliance', 'Security review', 'Gather details'],
          ['Prepare', 'Aggregate'],
        ),
      ],
      [groupJob('d', 'Publish', ['Synthesize', 'Gather details'], ['Post'])],
    ],
  },
  {
    kind: 'unsupported',
    key: 'unsupported:invalid',
    jobIds: ['x', 'y'],
    jobNames: ['Build', 'Package'],
    reason: 'invalid',
    layers: [
      [groupJob('x', 'Build', ['Package'], ['Compile'])],
      [
        groupJob('y', 'Package', ['Build'], [], {
          unreadableSteps: true,
        }),
      ],
    ],
  },
  {
    kind: 'unsupported',
    key: 'unsupported:size',
    jobIds: ['huge'],
    jobNames: ['Release train'],
    reason: 'size',
    layers: [],
  },
];

const TRIGGER: WorkflowDesignerTriggerCard = {
  title: 'Run · New task',
  detail: '2 schedules',
  selected: false,
  onSelect: noop,
  onDismiss: noop,
  stepEntries: new Map([['step:review:0', 'new-task']]),
};

function Specimen({
  title,
  nodes,
  selection = { type: 'none' },
  editable = false,
  notice,
  trigger,
}: {
  readonly title: string;
  readonly nodes: readonly WorkflowDesignerNode[];
  readonly selection?: WorkflowDesignerSelection;
  readonly editable?: boolean;
  readonly notice?: string;
  readonly trigger?: WorkflowDesignerTriggerCard;
}): JSX.Element {
  return (
    <section className="flex flex-col gap-2">
      <Heading level={3} variant="label">
        {title}
      </Heading>
      <WorkflowDesigner
        stack={{ nodes }}
        selection={selection}
        onSelectStep={noop}
        onSelectJob={noop}
        onClearSelection={noop}
        onEditInYaml={noop}
        {...(editable ? { editing: EDITING } : {})}
        {...(notice !== undefined
          ? { notice: { message: notice, onDismiss: noop } }
          : {})}
        {...(trigger ? { trigger } : {})}
      />
    </section>
  );
}

/** One details panel at the Designer's 384 px, in a fixed-height frame. */
function PanelSpecimen({
  title,
  children,
}: {
  readonly title: string;
  readonly children: (
    tab: WorkflowDetailsTab,
    setTab: (tab: WorkflowDetailsTab) => void,
  ) => ReactNode;
}): JSX.Element {
  const [tab, setTab] = useState<WorkflowDetailsTab>('setup');
  return (
    <section className="flex flex-col gap-2">
      <Heading level={3} variant="label">
        {title}
      </Heading>
      <div className="flex h-96 w-96">
        <Surface variant="outline" className="min-w-0 flex-1 overflow-hidden">
          {children(tab, setTab)}
        </Surface>
      </div>
    </section>
  );
}

const FIELDS = (count: number): JSX.Element => (
  <>
    {Array.from({ length: count }, (_, index) => (
      <TextInput
        key={index}
        aria-label={`Field ${String(index + 1)}`}
        defaultValue={`Value ${String(index + 1)}`}
      />
    ))}
  </>
);

/** The details panel shell in each state (CAN-7836). */
function DetailsPanelSpecimens(): JSX.Element {
  return (
    <div className="flex flex-wrap gap-6">
      <PanelSpecimen title="Details panel: step with both tabs">
        {(tab, setTab) => (
          <WorkflowDetailsPanel
            label="Step 3"
            eyebrow="3. Ask an agent"
            title="Summarize the week"
            icon={<CognitionIcon size="sm" aria-hidden="true" />}
            setup={FIELDS(3)}
            settings={FIELDS(2)}
            tab={tab}
            onTabChange={setTab}
            menuItems={[
              {
                id: 'remove',
                label: 'Remove step',
                testId: 'lab-details-panel-remove',
                icon: <TrashIcon size="sm" aria-hidden="true" />,
                destructive: true,
                onSelect: noop,
              },
            ]}
            onClose={noop}
          />
        )}
      </PanelSpecimen>
      <PanelSpecimen title="Details panel: one tab, long title, scrolling">
        {(tab, setTab) => (
          <WorkflowDetailsPanel
            label="Job"
            eyebrow="Job settings"
            title="Compare the refined plan to the implementation and fill every gap it finds"
            icon={<PipelineIcon size="sm" aria-hidden="true" />}
            settings={FIELDS(9)}
            tab={tab}
            onTabChange={setTab}
            onClose={noop}
          />
        )}
      </PanelSpecimen>
      <PanelSpecimen title="Details panel: always open, nothing to close">
        {(tab, setTab) => (
          <WorkflowDetailsPanel
            label="Trigger"
            eyebrow="Trigger"
            title="Every weekday at 9:00 AM"
            icon={<PlayIcon size="sm" aria-hidden="true" />}
            setup={FIELDS(1)}
            tab={tab}
            onTabChange={setTab}
          />
        )}
      </PanelSpecimen>
    </div>
  );
}

/** One Settings tab, as a step's panel shows it. */
function SettingsSpecimen({
  title,
  condition,
  error = null,
  readonly = false,
}: {
  readonly title: string;
  readonly condition: WorkflowStepConditionModel;
  readonly error?: string | null;
  readonly readonly?: boolean;
}): JSX.Element {
  return (
    <section className="flex w-96 flex-col gap-2">
      <Heading level={3} variant="label">
        {title}
      </Heading>
      <WorkflowStepSettings
        name="Summarize the week"
        onNameChange={noop}
        id="summarize"
        onIdChange={() => null}
        condition={condition}
        onConditionChange={() => error}
        timeout="5"
        onTimeoutChange={noop}
        continueOnError={false}
        onContinueOnErrorChange={noop}
        job={FIELDS(2)}
        more={FIELDS(1)}
        readonly={readonly}
      />
    </section>
  );
}

/** The step Settings tab in each state (CAN-7836 phase 02). */
function StepSettingsSpecimens(): JSX.Element {
  return (
    <div className="flex flex-wrap gap-6">
      <SettingsSpecimen
        title="Settings: no condition"
        condition={{ entries: null, rest: { kind: 'none' }, restText: '' }}
      />
      <SettingsSpecimen
        title="Settings: a rule"
        condition={{
          entries: null,
          rest: {
            kind: 'rule',
            rule: {
              value: 'inputs.providers',
              operator: 'is',
              literal: 'Claude only',
            },
          },
          restText: "inputs.providers == 'Claude only'",
        }}
      />
      <SettingsSpecimen
        title="Settings: entries and a condition kept as text"
        condition={{
          entries: {
            offered: ['approved-plan', 'new-task'],
            selected: ['new-task'],
          },
          rest: {
            kind: 'text',
            text: "steps.check.outputs.count != '0' && steps.check.outputs.count != ''",
          },
          restText:
            "steps.check.outputs.count != '0' && steps.check.outputs.count != ''",
        }}
      />
      <SettingsSpecimen
        title="Settings: read-only"
        readonly
        condition={{
          entries: { offered: ['run', 'new-task'], selected: null },
          rest: { kind: 'none' },
          restText: '',
        }}
      />
    </div>
  );
}

/** One Ask an agent Setup, live over its own inputs. */
function AskAnAgentSpecimen({
  title,
  initial,
  harness = 'claude',
  readonly = false,
}: {
  readonly title: string;
  readonly initial: WorkflowStepInputs;
  readonly harness?: AskAnAgentHarness;
  readonly readonly?: boolean;
}): JSX.Element {
  const [inputs, setInputs] =
    useState<Record<string, WorkflowStepInputValue>>(initial);
  return (
    <section className="flex w-96 flex-col gap-2">
      <Heading level={3} variant="label">
        {title}
      </Heading>
      <AskAnAgentSetup
        inputs={inputs}
        onInputsChange={setInputs}
        harnessOf={() => harness}
        renderModelPicker={({ model }) => (
          // The lab has no model catalog: the host's picker stands here.
          <Badge tone="neutral">{model ?? 'Default model'}</Badge>
        )}
        thinkingLevels={['off', 'low', 'medium', 'high', 'max']}
        moreInputs={FIELDS(1)}
        moreInputsCount={1}
        action={FIELDS(2)}
        readonly={readonly}
      />
    </section>
  );
}

/** Ask an agent Setup in each state (CAN-7836 phase 03). */
function AskAnAgentSetupSpecimens(): JSX.Element {
  return (
    <div className="flex flex-wrap gap-6">
      <AskAnAgentSpecimen
        title="Ask an agent: a prompt, read only"
        initial={{
          prompt: 'Summarize this week’s merged pull requests.',
          permission_preset: 'read_only',
          thinking_effort: 'high',
        }}
      />
      <AskAnAgentSpecimen
        title="Ask an agent: a Fields response"
        initial={{
          prompt: 'Did the plan change? Say which parts.',
          model: 'claude-sonnet',
          permission_preset: 'read_only',
          structured_output_schema:
            '{"type":"object","additionalProperties":false,"properties":{"madeUpdates":{"type":"boolean"},"summary":{"type":"string"}},"required":["madeUpdates"]}',
          max_turns: 20,
        }}
      />
      <AskAnAgentSpecimen
        title="Ask an agent: a prompt file and a model from inputs"
        harness="unknown"
        initial={{
          prompt_file: '${{ steps.prepare.outputs.prompt_file }}',
          model: '${{ fromJson(inputs.providers).model }}',
          permission_preset: 'plan',
          system_prompt: 'Keep the plan short.',
        }}
      />
      <AskAnAgentSpecimen
        title="Ask an agent: No tools on a Codex model"
        harness="codex"
        initial={{
          prompt: 'Answer from the prompt alone.',
          model: 'gpt-codex',
          permission_preset: 'none',
        }}
      />
      <AskAnAgentSpecimen
        title="Ask an agent: a schema kept as written"
        initial={{
          prompt: 'Review the diff.',
          structured_output_schema: '${{ env.REVIEW_SCHEMA }}',
          fast_mode: true,
        }}
      />
      <AskAnAgentSpecimen
        title="Ask an agent: read-only"
        readonly
        initial={{
          prompt: 'Summarize the week.',
          permission_preset: 'dangerous_all',
        }}
      />
    </div>
  );
}

/** The workflow designer's stack in each state (CAN-4224). */
export function WorkflowDesignerSpecimen(): JSX.Element {
  return (
    <div className="flex flex-col gap-8">
      <Specimen title="Typical workflow" nodes={TYPICAL} />
      <Specimen
        title="Selected card"
        nodes={TYPICAL}
        selection={{ type: 'step', jobId: 'review', stepIndex: 0 }}
      />
      <Specimen
        title="Long text, unknown action, empty job, wide group"
        nodes={EDGES}
      />
      <Specimen title="Shapes shown read-only" nodes={UNSUPPORTED} />
      <Specimen title="Empty workflow" nodes={[]} />
      <Specimen
        title="Editable: add, move and remove"
        nodes={TYPICAL}
        editable
      />
      <Specimen
        title="Editable: a refused edit"
        nodes={TYPICAL}
        editable
        notice="Can’t remove this step: “Review the diff” reads it. Edit it in YAML instead."
      />
      <Specimen title="Editable: empty workflow" nodes={[]} editable />
      <Specimen
        title="Editable: a new split with four paths"
        nodes={NEW_SPLIT}
        editable
      />
      <Specimen
        title="Trigger card, and a step only a new task runs"
        nodes={TYPICAL}
        trigger={TRIGGER}
      />
      <Specimen
        title="Trigger card of a new workflow"
        nodes={[]}
        editable
        trigger={{
          ...TRIGGER,
          title: 'Choose a trigger',
          detail: undefined,
          stepEntries: new Map(),
        }}
      />
      <DetailsPanelSpecimens />
      <StepSettingsSpecimens />
      <AskAnAgentSetupSpecimens />
      <section className="flex max-w-sm flex-col gap-2">
        <Heading level={3} variant="label">
          Trigger panel
        </Heading>
        <WorkflowTriggerPanel
          entries={['run', 'new-task']}
          onToggleEntry={noop}
          entryError="“Draft Task-Ready Plan” runs only from New task, so New task stays on. Edit it in YAML instead."
          fromWorkflow
          schedules={[
            { key: 'a', summary: 'Weekdays at 9:00 AM', enabled: true },
            {
              key: 'b',
              summary: 'Every Monday at 8:00 AM',
              name: 'Weekly digest',
              enabled: false,
            },
          ]}
          onEditSchedule={noop}
          onAddSchedule={noop}
          scheduleNotice="Your schedule opens after you save the workflow."
        />
      </section>
    </div>
  );
}
