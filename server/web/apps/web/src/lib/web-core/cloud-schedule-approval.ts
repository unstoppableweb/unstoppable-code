import * as yaml from 'js-yaml';

/**
 * Why a timed fire of a live shared definition that declares `workflow`
 * without `dispatch` is skipped: no person on the schedule's side approved
 * that content, and any editor of the share can change it (CAN-5782). A
 * pinned snapshot, uploaded from content a person saved, still runs.
 */
export const CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW =
  'core.pipeline.unapprovedWorkflowTrigger';
export const CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE =
  "This schedule runs a shared workflow that only has a Workflow trigger, so it can't run on a schedule. Install the workflow, then schedule the installed copy.";

/** Whether a definition's triggers make it a `workflow`-only one. */
export function declaresWorkflowOnly(triggerTypes: readonly string[]): boolean {
  return (
    triggerTypes.includes('workflow') && !triggerTypes.includes('dispatch')
  );
}

/**
 * The trigger types a definition document declares, read from its `on`
 * key alone, so a document whose jobs don't parse still answers (CAN-5782);
 * null when the document doesn't read as YAML or JSON at all.
 */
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

/**
 * Whether a definition is `workflow`-only, from its analyzed triggers, or
 * from its raw `on` key when its analysis found errors (jobs that don't
 * parse leave the analyzed triggers empty).
 */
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
