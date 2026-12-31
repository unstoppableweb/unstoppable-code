import type {
  PipelinePackageEnvironmentRequirement,
  PipelinePackageResource,
} from '@canopy/protocol/pipelines';
import { SCHEDULED_WORKFLOW_ITEM_LABEL } from './workflow-labels';
import { MODEL_PRESET_LABEL } from './model-preset-labels';

export const PIPELINE_PACKAGE_INCLUDED_HEADING = 'Included dependencies';
export const PIPELINE_PACKAGE_SETUP_HEADING = 'Setup required';
export const PIPELINE_PACKAGE_PUBLISHER_SETUP_HEADING =
  'Recipient setup required';
export const PIPELINE_PACKAGE_NO_CREDENTIALS_NOTE =
  'Credentials and external runtimes are not included.';
export const PIPELINE_PACKAGE_PUBLISHER_NO_CREDENTIALS_NOTE =
  'Credentials and external runtimes are never included.';
export const PIPELINE_PACKAGE_DEFINITION_ONLY_WARNING =
  'This share contains the workflow definition only. Required dependencies are not included.';
export const PIPELINE_PACKAGE_EMPTY_DEPENDENCIES =
  'No dependency files are included.';
export const AUTOMATION_PACKAGE_DEFINITION_ONLY_WARNING =
  'This share contains the scheduled workflow definition only. Required dependencies are not included.';
export const AUTOMATION_PACKAGE_BUNDLED_NOTE =
  'The workflow definition travels with this share.';
export const AUTOMATION_PACKAGE_NOT_BUNDLED_NOTE =
  'The workflow definition is not included. You need access to the shared workflow it points to.';
export const AUTOMATION_PACKAGE_DEPENDENCIES_INCLUDED_NOTE =
  'Required dependencies are included in this share.';
export const AUTOMATION_PACKAGE_DEPENDENCIES_EXCLUDED_NOTE =
  'Required dependencies are not included in this share.';
export const PIPELINE_PACKAGE_NOT_INCLUDED_HEADING = 'Not included';
export const PIPELINE_PACKAGE_PUBLISHER_NOTE =
  'The publisher marked these as not commands, so they are not copied.';

const KIND_LABELS: Record<PipelinePackageResource['kind'], string> = {
  standalone_skill: 'Skill',
  plugin_skill: 'Skill',
  plugin_command: 'Command',
  plugin_agent: 'Agent',
  pipeline_action: 'Workflow action',
  child_pipeline: 'Child workflow',
  automation_pipeline: 'Workflow',
  file_asset: 'Files',
  pipeline_definition: 'Workflow',
  automation_definition: SCHEDULED_WORKFLOW_ITEM_LABEL,
  agent_definition: MODEL_PRESET_LABEL,
  hook_definition: 'Hook',
};

export function pipelinePackageKindLabel(
  kind: PipelinePackageResource['kind'],
): string {
  return KIND_LABELS[kind];
}

const REQUIREMENT_KIND_LABELS: Record<
  PipelinePackageEnvironmentRequirement['kind'],
  string
> = {
  connector: 'Connection',
  mcp: 'MCP server',
  model: 'Model',
  command: 'Command',
  runtime: 'Runtime',
};

export function pipelinePackageRequirementKindLabel(
  kind: PipelinePackageEnvironmentRequirement['kind'],
): string {
  return REQUIREMENT_KIND_LABELS[kind];
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB'] as const;

export function formatPipelinePackageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const rounded =
    unitIndex === 0 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${String(rounded)} ${BYTE_UNITS[unitIndex]}`;
}

export function formatPipelinePackageFileSummary(
  fileCount: number,
  totalBytes: number,
): string {
  const files = `${String(fileCount)} ${fileCount === 1 ? 'file' : 'files'}`;
  return `${files} · ${formatPipelinePackageBytes(totalBytes)}`;
}

const EXECUTABLE_FILES_SHOWN = 5;

export function formatPipelinePackageExecutableFiles(
  paths: readonly string[],
): string | null {
  if (paths.length === 0) return null;
  const shown = paths.slice(0, EXECUTABLE_FILES_SHOWN).join(', ');
  const hidden = paths.length - EXECUTABLE_FILES_SHOWN;
  return `Runnable scripts: ${shown}${
    hidden > 0 ? `, and ${String(hidden)} more` : ''
  }`;
}

export function formatPipelinePackageSteps(
  steps: ReadonlyArray<{ jobId: string; stepId: string }>,
): string {
  return steps.map((step) => `${step.jobId}.${step.stepId}`).join(', ');
}

export function formatPipelinePackageInstalledStatus(count: number): string {
  return `Installed with ${String(count)} ${
    count === 1 ? 'dependency' : 'dependencies'
  }.`;
}

export function formatPipelinePackageTransferLabel(
  completed: number,
  total: number,
): string {
  return `Installing ${String(completed)} of ${String(total)} ${
    total === 1 ? 'dependency' : 'dependencies'
  }…`;
}
