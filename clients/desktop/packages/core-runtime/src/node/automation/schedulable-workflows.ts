import {
  NO_SCHEDULABLE_WORKFLOWS_MESSAGES,
  SCHEDULABLE_WORKFLOW_NAME_MAX,
  SCHEDULABLE_WORKFLOWS_MAX,
  SCHEDULABLE_WORKFLOWS_MAX_BYTES,
  ServedSchedulableWorkflowSchema,
  type AutomationManageNeedsDesktopReason,
  type NoSchedulableWorkflowsReason,
  type ServedSchedulableWorkflow,
  type ServedSchedulableWorkflowInput,
  type ServedSchedulableWorkflows,
} from '@canopy/protocol/automations/schedule-manage';
import type { PipelineDefinitionStore } from '../pipeline/store';
import type { AutomationManageWorkflows } from './manage';

export type CreateRefusedFor = AutomationManageNeedsDesktopReason | 'refused';

export interface StoredWorkflow {
  readonly id: string;
  readonly name: string;
}

export interface SchedulableProjects {
  readonly ids: readonly string[];
  readonly refusals: ReadonlySet<CreateRefusedFor>;
}

export interface SchedulableWorkflowPorts {
  readonly library: () => readonly StoredWorkflow[] | null;
  readonly own: (ids: readonly string[]) => Promise<AutomationManageWorkflows>;
  readonly installed: (id: string) => Promise<boolean>;
  readonly computerRefusal: () => Promise<CreateRefusedFor | null>;
  readonly projects: () => Promise<SchedulableProjects>;
  readonly readAhead: (ids: readonly string[]) => void;
  readonly workflowRefusal: (
    id: string,
    target: 'computer' | 'task',
  ) => Promise<CreateRefusedFor | null>;
  readonly inputs: (
    id: string,
  ) => readonly ServedSchedulableWorkflowInput[] | null;
  readonly organizationNeedsApp: boolean;
  readonly signal: AbortSignal;
  readonly warn: (what: string, error: unknown) => void;
}

const READ_AHEAD_BATCH = 25;

const NONE_PRIORITY = [
  'organization',
  'needs_task',
  'unsupported',
  'unreadable',
] as const satisfies readonly NoSchedulableWorkflowsReason[];

export function noSchedulableWorkflows(
  reason: NoSchedulableWorkflowsReason,
): ServedSchedulableWorkflows {
  return {
    workflows: [],
    taskProjectIds: [],
    none: { reason, message: NO_SCHEDULABLE_WORKFLOWS_MESSAGES[reason] },
  };
}

export function storedWorkflowLibrary(
  store: Pick<
    PipelineDefinitionStore,
    'listStoredPipelines' | 'readStoredPipelineIndexStatus'
  >,
): readonly StoredWorkflow[] | null {
  const status = store.readStoredPipelineIndexStatus();
  const listed = store.listStoredPipelines();
  if (!listed.success || !listed.data) return null;
  const rows = listed.data.flatMap(({ id, name, source }) =>
    source === 'user' ? [{ id, name }] : [],
  );
  return rows.length === 0 && status !== 'ok' && status !== 'missing'
    ? null
    : rows;
}

export async function listSchedulableWorkflows(
  ports: SchedulableWorkflowPorts,
): Promise<ServedSchedulableWorkflows> {
  const { signal, organizationNeedsApp } = ports;
  const library = ports.library();
  if (library === null) return noSchedulableWorkflows('unreadable');
  const { own, undecided } = await ports.own(library.map(({ id }) => id));
  const candidates = library.filter(({ id }) => own.has(id));
  if (candidates.length === 0) {
    if (!undecided) return noSchedulableWorkflows('no_workflows');
    for (const { id } of library)
      if (await ports.installed(id))
        return noSchedulableWorkflows('unsupported');
    return noSchedulableWorkflows('unreadable');
  }

  const [computer, projects] = await Promise.all([
    ports.computerRefusal(),
    ports.projects(),
  ]);

  const reasonFor = (
    refusal: CreateRefusedFor,
  ): NoSchedulableWorkflowsReason => {
    if (refusal === 'unreadable') return 'unreadable';
    return refusal === 'organization' && organizationNeedsApp
      ? 'organization'
      : 'unsupported';
  };
  const noProjectReason = (): NoSchedulableWorkflowsReason => {
    if (organizationNeedsApp && projects.refusals.has('organization'))
      return 'organization';
    return projects.refusals.has('unreadable') ? 'unreadable' : 'needs_task';
  };

  const reasons = new Set<NoSchedulableWorkflowsReason>();
  const workflows: ServedSchedulableWorkflow[] = [];
  let bytes = 0;
  let truncated = false;

  const targetsOf = async (id: string): Promise<('computer' | 'task')[]> => {
    const onComputer = await ports.workflowRefusal(id, 'computer');
    const inTask = await ports.workflowRefusal(id, 'task');
    const targets: ('computer' | 'task')[] = [];
    if (onComputer !== null) reasons.add(reasonFor(onComputer));
    else if (computer !== null) reasons.add(reasonFor(computer));
    else targets.push('computer');
    if (inTask !== null) reasons.add(reasonFor(inTask));
    else if (projects.ids.length === 0) reasons.add(noProjectReason());
    else targets.push('task');
    return targets;
  };

  for (const [index, { id, name }] of candidates.entries()) {
    signal.throwIfAborted();
    if (index % READ_AHEAD_BATCH === 0)
      ports.readAhead(
        candidates
          .slice(index, index + READ_AHEAD_BATCH)
          .map((candidate) => candidate.id),
      );
    try {
      const targets = await targetsOf(id);
      if (targets.length === 0) continue;
      const inputs = ports.inputs(id);
      if (inputs === null) {
        reasons.add('unreadable');
        continue;
      }
      const row = ServedSchedulableWorkflowSchema.safeParse({
        id,
        name: (name.trim() || id).slice(0, SCHEDULABLE_WORKFLOW_NAME_MAX),
        targets,
        inputs,
      });
      const size = row.success
        ? Buffer.byteLength(JSON.stringify(row.data))
        : Infinity;
      if (!row.success || size > SCHEDULABLE_WORKFLOWS_MAX_BYTES) {
        truncated = true;
        reasons.add('unsupported');
        continue;
      }
      if (
        workflows.length === SCHEDULABLE_WORKFLOWS_MAX ||
        bytes + size > SCHEDULABLE_WORKFLOWS_MAX_BYTES
      ) {
        truncated = true;
        break;
      }
      bytes += size;
      workflows.push(row.data);
    } catch (error) {
      signal.throwIfAborted();
      ports.warn('Schedulable workflow read failed', error);
      reasons.add('unreadable');
    }
  }

  if (workflows.length === 0)
    return noSchedulableWorkflows(
      NONE_PRIORITY.find((reason) => reasons.has(reason)) ?? 'unsupported',
    );
  return {
    workflows,
    taskProjectIds: workflows.some(({ targets }) => targets.includes('task'))
      ? [...projects.ids]
      : [],
    ...(truncated && { truncated: true }),
  };
}
