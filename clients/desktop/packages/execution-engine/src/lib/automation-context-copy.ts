import {
  normalizeResourceContextSubjectName,
  type ResourceContextDecision,
  type ResourceContextSubject,
} from './resource-context-policy';

export interface BackgroundContextMismatchDetails {
  targetName: string;
  targetContext: string;
  boundContext: string;
  projectMoved?: boolean;
}

export interface BackgroundExecutionDeniedMessageOptions {
  turnedOff?: boolean;
  mismatch?: BackgroundContextMismatchDetails;
  stillOn?: boolean;
  subject?: ResourceContextSubject;
}

export function backgroundExecutionRetryMessage(
  kind: 'run' | 'watcher' | 'watcher-setup',
): string {
  switch (kind) {
    case 'run':
      return "Couldn't check access to what this run uses. Try again in a moment.";
    case 'watcher':
      return "Couldn't check access to what this watcher uses. It'll try again.";
    case 'watcher-setup':
      return "Couldn't check access to what this watcher uses yet, so it wasn't set up. Try again in a moment.";
  }
}

export function backgroundExecutionDeniedMessage(
  reason: Extract<ResourceContextDecision, { allow: false }>['reason'],
  options: BackgroundExecutionDeniedMessageOptions = {},
): string {
  const { mismatch, subject, turnedOff, stillOn } = options;
  const subjectName = subject
    ? normalizeResourceContextSubjectName(subject.name)
    : undefined;
  if (reason === 'context-mismatch' && mismatch) {
    const next = `Turn it ${
      stillOn && !turnedOff ? 'off and on' : 'on'
    } again to run it in ${mismatch.targetContext}.`;
    if (mismatch.projectMoved) {
      return turnedOff
        ? `Turned off because ${mismatch.targetName} moved to ${mismatch.targetContext}, but this workflow still runs in ${mismatch.boundContext}. ${next}`
        : `${mismatch.targetName} moved to ${mismatch.targetContext}, but this workflow still runs in ${mismatch.boundContext}. ${next}`;
    }
    return turnedOff
      ? `Turned off because ${mismatch.targetName} is in ${mismatch.targetContext}, but this workflow was turned on in ${mismatch.boundContext}. ${next}`
      : `${mismatch.targetName} is in ${mismatch.targetContext}, but this workflow was turned on in ${mismatch.boundContext}. ${next}`;
  }
  const labels = {
    'context-mismatch':
      "This is in a different Personal or organization context than the one it was set up in, so it didn't run.",
    'access-removed': 'You no longer have access to something this uses.',
    'unknown-provenance': subjectName
      ? `Couldn't confirm where ${subjectName} came from, so it didn't run.`
      : "Couldn't confirm where something this uses came from, so it didn't run.",
    'missing-dependency': subjectName
      ? `${subjectName} is missing or unavailable, so this didn't run. Check the selected capabilities and choose it again.`
      : "Something this needs is missing, so it didn't run.",
    'unsupported-target': "Couldn't confirm where this runs, so it didn't run.",
    'plugin-catalog-newer':
      "The plugin catalog was written by a newer version of the app, so this didn't run. Update the app to run it.",
    'plugin-catalog-damaged':
      "The plugin catalog is damaged, so this didn't run.",
  };
  return turnedOff ? `${labels[reason]} It's been turned off.` : labels[reason];
}

export type AutomationContextRefusalAction = 'enable' | 'run' | 'save';

export interface AutomationContextRefusalInput {
  targetName: string;
  action: AutomationContextRefusalAction;
}

export function automationContextRefusalMessage(
  input: AutomationContextRefusalInput,
): string {
  const next =
    input.action === 'enable'
      ? 'turn this workflow on'
      : input.action === 'save'
        ? 'save this workflow again'
        : 'run this workflow again';
  return `${input.targetName} is in an organization you're not a member of. Ask for access, then ${next}.`;
}

export interface AutomationContextNoteInput {
  targetName: string;
  targetContext: string | null;
}

export function automationContextNoteMessage(
  input: AutomationContextNoteInput,
): string {
  return input.targetContext === null
    ? `${input.targetName} is in an organization you're not a member of. Ask for access to turn this workflow on or run it.`
    : `${input.targetName} is in ${input.targetContext}, so turning this workflow on runs it there.`;
}

export function automationRunsInMessage(contextLabel: string): string {
  return `Runs in ${contextLabel}`;
}

export function workspaceContextDisplayLabel(
  context:
    | { kind: 'personal' }
    | { kind: 'organization'; organizationId: string },
  organizations: readonly { id: string; name: string }[],
  unknownOrganizationLabel = 'your organization',
): string {
  if (context.kind === 'personal') return 'Personal';
  const name = organizations
    .find((organization) => organization.id === context.organizationId)
    ?.name.trim();
  return name && name.length > 0 ? name : unknownOrganizationLabel;
}
