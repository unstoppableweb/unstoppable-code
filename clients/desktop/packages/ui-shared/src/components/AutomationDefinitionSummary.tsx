import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { CodeBlock } from '../primitives/CodeBlock';
import { Stack } from '../primitives/Stack';
import type { JSX } from 'react';
import {
  impliedTargetContexts,
  intersectTargetContexts,
  type AutomationPipelineTargetKind,
  type SharedAutomationAction,
  type SharedAutomationDocument,
  type TargetContext,
} from '@canopy/protocol/automations';
import type { ShareablePluginRef } from '@canopy/protocol';
import type { PipelineDistributionMode } from '@canopy/protocol/pipelines';
import {
  CHAT_LABEL,
  ORCHESTRATOR_LABEL,
  WORKTREE_UNIT_LABEL,
} from '@canopy/protocol';
import {
  AUTOMATION_PACKAGE_BUNDLED_NOTE,
  AUTOMATION_PACKAGE_DEPENDENCIES_EXCLUDED_NOTE,
  AUTOMATION_PACKAGE_DEPENDENCIES_INCLUDED_NOTE,
  AUTOMATION_PACKAGE_NOT_BUNDLED_NOTE,
} from '../lib/pipeline-package-display';
import { Badge } from '../primitives/Badge';
import { Heading } from '../primitives/Heading';
import { Surface } from '../primitives/Surface';

export interface AutomationDefinitionSummaryProps {
  automation: SharedAutomationDocument;
  distributionMode?: PipelineDistributionMode;
  resolvedTargetContexts?: readonly TargetContext[];
  botsOn?: boolean;
}

const INSTALLER_BOT_LABEL = 'the installer’s default Bot';

const TARGET_CONTEXT_LABELS: Record<TargetContext, string> = {
  cowork: `a ${CHAT_LABEL} project`,
  worktree: 'a code project',
  app_advisor: ORCHESTRATOR_LABEL,
};

export function formatAutomationTargetContexts(
  contexts: readonly TargetContext[],
  botName?: string,
): string {
  return contexts
    .map((context) =>
      context === 'app_advisor' && botName !== undefined
        ? botName
        : TARGET_CONTEXT_LABELS[context],
    )
    .join(' or ');
}

export const AUTOMATION_TARGET_UNVERIFIED_NOTE =
  'The workflow’s own requirements are checked when you install, and may narrow these choices.';
export const AUTOMATION_TARGET_NONE_LABEL =
  'This scheduled workflow has no compatible place to run.';

export interface AutomationTargetRequirementDisplay {
  contexts: TargetContext[];
  verified: boolean;
}

export function describeAutomationTargetRequirement(
  automation: SharedAutomationDocument,
  resolvedTargetContexts?: readonly TargetContext[],
): AutomationTargetRequirementDisplay {
  const implied = impliedTargetContexts(automation.action.type);
  const declared = intersectTargetContexts(
    implied,
    automation.targetRequirement?.contexts ?? implied,
  );
  if (automation.action.type !== 'worktree_pipeline') {
    return { contexts: declared, verified: true };
  }
  return resolvedTargetContexts === undefined
    ? { contexts: declared, verified: false }
    : {
        contexts: intersectTargetContexts(declared, resolvedTargetContexts),
        verified: true,
      };
}

const PIPELINE_DESTINATION_LABELS: Record<
  AutomationPipelineTargetKind,
  string
> = {
  global: 'Runs with no project.',
  new_worktree: `Creates a new ${WORKTREE_UNIT_LABEL.toLowerCase()} each run.`,
  task: 'Runs in an existing task.',
  project: 'Runs in the project folder.',
};

export function automationPipelineDestinationLabel(
  action: SharedAutomationAction,
): string | undefined {
  if (action.type !== 'worktree_pipeline') return undefined;
  const { kind } = action.target;
  return kind === 'workspace' ? undefined : PIPELINE_DESTINATION_LABELS[kind];
}

export function AutomationTargetRequirementLine({
  automation,
  resolvedTargetContexts,
  botsOn = false,
}: {
  automation: SharedAutomationDocument;
  resolvedTargetContexts?: readonly TargetContext[];
  botsOn?: boolean;
}): JSX.Element {
  const destination = automationPipelineDestinationLabel(automation.action);
  if (destination !== undefined)
    return (
      <div data-testid="automation-summary-runs-in">
        <p
          className="text-xs fg-secondary"
          data-testid="automation-summary-destination"
        >
          {destination}
        </p>
      </div>
    );
  const display = describeAutomationTargetRequirement(
    automation,
    resolvedTargetContexts,
  );
  return (
    <AutomationTargetContextsLine
      contexts={display.contexts}
      verified={display.verified}
      botsOn={botsOn}
    />
  );
}

export function AutomationTargetContextsLine({
  contexts,
  verified,
  botName,
  botsOn = false,
}: {
  contexts: readonly TargetContext[];
  verified: boolean;
  botName?: string;
  botsOn?: boolean;
}): JSX.Element {
  return (
    <Stack gap="tight" data-testid="automation-summary-runs-in">
      <p className="text-xs fg-secondary">
        {contexts.length === 0 ? (
          AUTOMATION_TARGET_NONE_LABEL
        ) : (
          <>
            Runs in{' '}
            <span
              className={botName === undefined ? undefined : REPLAY_MASK_CLASS}
            >
              {formatAutomationTargetContexts(
                contexts,
                botName ?? (botsOn ? INSTALLER_BOT_LABEL : undefined),
              )}
            </span>
          </>
        )}
      </p>
      {!verified && (
        <p
          className="text-xs fg-secondary"
          data-testid="automation-summary-runs-in-unverified"
        >
          {AUTOMATION_TARGET_UNVERIFIED_NOTE}
        </p>
      )}
    </Stack>
  );
}

function pluginLabel(ref: ShareablePluginRef): string {
  return ref.type === 'skill' ? ref.skill_name : ref.plugin_name;
}

function actionLabel(action: SharedAutomationAction, botsOn: boolean): string {
  switch (action.type) {
    case 'app_advisor_prompt':
      return botsOn
        ? `Sends a prompt to ${INSTALLER_BOT_LABEL}`
        : `Sends a prompt to ${ORCHESTRATOR_LABEL}`;
    case 'standalone_prompt':
      return `Sends a prompt in a ${CHAT_LABEL} project the installer picks`;
    case 'worktree_prompt':
      return 'Sends a prompt in a project the installer picks';
    case 'worktree_pipeline':
      if (action.pipeline.source === 'unresolved') {
        return action.pipeline.name
          ? `Runs a workflow you choose (the author used "${action.pipeline.name}")`
          : 'Runs a workflow you choose';
      }
      if (action.pipeline.name) {
        return `Runs the ${action.pipeline.name} workflow`;
      }
      switch (action.pipeline.source) {
        case 'bundled':
          return 'Runs a workflow';
        case 'curated':
          return 'Runs a curated workflow';
        case 'inline':
        case 'packaged':
          return 'Runs the workflow included in this share';
        default:
          return 'Runs a shared workflow';
      }
  }
}

function pipelineBundlingNote(action: SharedAutomationAction): string | null {
  if (action.type !== 'worktree_pipeline') return null;
  switch (action.pipeline.source) {
    case 'inline':
    case 'packaged':
      return AUTOMATION_PACKAGE_BUNDLED_NOTE;
    case 'shared':
      return AUTOMATION_PACKAGE_NOT_BUNDLED_NOTE;
    default:
      return null;
  }
}

function packagedPipelineNames(action: SharedAutomationAction): string[] {
  if (action.type === 'worktree_pipeline') return [];
  const dependencies = Array.isArray(action.pipelineDependencies)
    ? action.pipelineDependencies
    : [];
  return dependencies.map(
    (dependency) => dependency.pipeline.name ?? dependency.key,
  );
}

export function AutomationDefinitionSummary({
  automation,
  distributionMode,
  resolvedTargetContexts,
  botsOn = false,
}: AutomationDefinitionSummaryProps): JSX.Element {
  const { action } = automation;
  const plugins = action.type === 'worktree_pipeline' ? [] : action.plugins;
  const inputKeys = action.type === 'worktree_pipeline' ? action.inputKeys : [];
  const prompt = action.type === 'worktree_pipeline' ? null : action.prompt;
  const bundlingNote = pipelineBundlingNote(action);
  const pipelineNames = packagedPipelineNames(action);
  const hasNeeds =
    plugins.length > 0 ||
    pipelineNames.length > 0 ||
    inputKeys.length > 0 ||
    automation.hasRunCondition;

  return (
    <Stack gap="section" data-testid="automation-definition-summary">
      <Stack as="section" gap="inline" data-testid="automation-summary-action">
        <Heading level={2} variant="title">
          What it does
        </Heading>
        <Surface variant="base" corner="16" padding="default">
          <div className="flex flex-col gap-3 text-s">
            <Stack gap="tight">
              <p className="font-medium">{actionLabel(action, botsOn)}</p>
              <div>
                <AutomationTargetRequirementLine
                  automation={automation}
                  botsOn={botsOn}
                  {...(resolvedTargetContexts !== undefined
                    ? { resolvedTargetContexts }
                    : {})}
                />
              </div>
              {action.type === 'worktree_prompt' && action.planMode && (
                <p className="text-xs fg-secondary">Starts in plan mode.</p>
              )}
              {bundlingNote !== null && (
                <p
                  className="text-xs fg-secondary"
                  data-testid="automation-summary-pipeline-bundling"
                >
                  {bundlingNote}
                </p>
              )}
            </Stack>
            {prompt !== null && (
              <CodeBlock
                variant="bare"
                size="s"
                wrap="words"
                tone="inherit"
                replay="inherit"
                font="sans"
                overflow="visible"
              >
                {prompt || 'No prompt text.'}
              </CodeBlock>
            )}
          </div>
        </Surface>
      </Stack>

      {hasNeeds && (
        <Stack as="section" gap="inline" data-testid="automation-summary-needs">
          <Heading level={2} variant="title">
            What it needs
          </Heading>
          <Surface variant="base" corner="16" padding="default">
            <div className="flex flex-col gap-3 text-s">
              {plugins.length > 0 && (
                <Stack gap="tight">
                  <p className="text-xs font-medium fg-secondary">Plugins</p>
                  <Stack as="ul" gap="tight">
                    {plugins.map((ref): JSX.Element => (
                      <li key={JSON.stringify(ref)}>{pluginLabel(ref)}</li>
                    ))}
                  </Stack>
                </Stack>
              )}
              {pipelineNames.length > 0 && (
                <Stack gap="tight" data-testid="automation-summary-pipelines">
                  <p className="text-xs font-medium fg-secondary">
                    Pipelines included
                  </p>
                  <Stack as="ul" gap="tight">
                    {pipelineNames.map((name, index): JSX.Element => (
                      <li key={`${String(index)}:${name}`}>{name}</li>
                    ))}
                  </Stack>
                </Stack>
              )}
              {inputKeys.length > 0 && (
                <Stack gap="tight">
                  <p className="text-xs font-medium fg-secondary">
                    Inputs you provide at install
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {inputKeys.map((key): JSX.Element => (
                      <Badge key={key}>{key}</Badge>
                    ))}
                  </div>
                </Stack>
              )}
              {automation.hasRunCondition && (
                <p
                  className="text-xs fg-secondary"
                  data-testid="automation-summary-run-condition"
                >
                  {automation.runCondition
                    ? 'The author gated this with a run condition you can review when installing.'
                    : 'The author gated this with a run condition; the command stays on their machine.'}
                </p>
              )}
              {distributionMode !== undefined && (
                <p
                  className="text-xs fg-secondary"
                  data-testid="automation-summary-distribution"
                >
                  {distributionMode === 'package'
                    ? AUTOMATION_PACKAGE_DEPENDENCIES_INCLUDED_NOTE
                    : AUTOMATION_PACKAGE_DEPENDENCIES_EXCLUDED_NOTE}
                </p>
              )}
            </div>
          </Surface>
        </Stack>
      )}
    </Stack>
  );
}
