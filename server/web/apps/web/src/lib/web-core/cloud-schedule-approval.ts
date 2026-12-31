import * as yaml from 'js-yaml';

export const CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW =
  'core.pipeline.unapprovedWorkflowTrigger';
export const CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE =
  "This schedule runs a shared workflow that only has a Workflow trigger, so it can't run on a schedule. Install the workflow, then schedule the installed copy.";

export function declaresWorkflowOnly(triggerTypes: readonly string[]): boolean {
  return (
    triggerTypes.includes('workflow') && !triggerTypes.includes('dispatch')
  );
}

export function rawDeclaredTriggerTypes(document: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = yaml.load(document, { schema: yaml.JSON_SCHEMA });
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const root: unknown =
    'pipeline' in parsed && parsed.pipeline !== null ? parsed.pipeline : parsed;
  if (root === null || typeof root !== 'object') return null;
  const on: unknown = 'on' in root ? root.on : undefined;
  if (on === undefined || on === null) return ['dispatch'];
  if (typeof on === 'string') return [on];
  if (Array.isArray(on))
    return on.filter((value): value is string => typeof value === 'string');
  return typeof on === 'object' ? Object.keys(on) : null;
}

export function definitionDeclaresWorkflowOnly(definition: {
  readonly triggerTypes: readonly string[];
  readonly document: string;
  readonly invalid: boolean;
}): boolean {
  if (declaresWorkflowOnly(definition.triggerTypes)) return true;
  if (!definition.invalid) return false;
  const raw = rawDeclaredTriggerTypes(definition.document);
  return raw !== null && declaresWorkflowOnly(raw);
}
