import {
  parseRemoteControlCommandType,
  type RemoteControlCommandType,
  type RemoteControlWorkEntryUpdatePayload,
  type RemoteControlWorktreeUpdatePayload,
} from '@canopy/protocol/remote-control/shell';
import {
  findSidebarItemGroupByName,
  readProjectedSidebarItemGroups,
  SIDEBAR_ITEM_GROUP_COLORS,
  SIDEBAR_ITEM_GROUP_LIMIT,
  type SidebarItemGroup,
  type SidebarItemGroupColor,
} from '@canopy/protocol/sidebar';
import { taskUpdateFieldOrder } from '@canopy/protocol/portable-tasks';
import { readCloudWriteReceiptProgress } from '../../cloud-write-receipts';
import type {
  HostTaskUpdateInput,
  HostTaskUpdateResult,
} from '../../host-wire/task-chat';
import type { ResolvedRemote } from '../../remotes/types';
import { type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  isRecord,
  releasePendingClaim,
  remoteStepFailure,
  runConnectedWriteCommandStep,
  verifyConnectedCommandEnvelope,
  type ConnectedCommandEnvelopeSnapshot,
} from './create-support';
import { readDirectHost } from './direct-reads';
import { openDirectSession } from './target';

export { taskUpdateFieldOrder };

export type TaskUpdateInputFields = Pick<
  HostTaskUpdateInput,
  'title' | 'group' | 'hidden' | 'baseBranch'
>;

export type TaskUpdateFieldOperation =
  | {
      field: 'title';
      value: Exclude<TaskUpdateInputFields['title'], undefined>;
    }
  | {
      field: 'group';
      value: Exclude<TaskUpdateInputFields['group'], undefined>;
    }
  | {
      field: 'hidden';
      value: Exclude<TaskUpdateInputFields['hidden'], undefined>;
    }
  | {
      field: 'baseBranch';
      value: Exclude<TaskUpdateInputFields['baseBranch'], undefined>;
    };

export type TaskUpdateFieldOutcomes = NonNullable<
  HostTaskUpdateResult['fields']
>;

export type TaskUpdateFieldApplyResult<TFailure = ToolError> = {
  fields: TaskUpdateFieldOutcomes;
  failure?: TFailure;
  /**
   * A step was refused with no reply: an older computer refuses a channel or
   * command field it doesn't know with `remote_channel_unavailable`. The
   * computer refuses a disallowed argument the same way, so this holds only
   * while the web checks the same `hostedInvocationAllowed` before sending.
   */
  hostOutdated?: true;
};

type TaskKind = 'worktree' | 'work_entry';
type TaskUpdateFieldName = (typeof taskUpdateFieldOrder)[number];
type ConnectedFieldCommand = {
  type: RemoteControlCommandType;
  target: {
    workspaceLocalId: string;
    worktreeLocalId?: string;
    workEntryLocalId?: string;
  };
  payload:
    | RemoteControlWorktreeUpdatePayload
    | RemoteControlWorkEntryUpdatePayload
    | GroupMovePayload
    | GroupCreatePayload;
};
type GroupMovePayload = {
  scope: { workspaceLocalId: string };
  itemId: string;
  groupId: string | null;
};
type GroupCreatePayload = {
  scope: { workspaceLocalId: string };
  itemId: string;
  name: string;
  color?: SidebarItemGroupColor;
};
/** A group field's command, or a definite field failure with nothing sent. */
type GroupCommandResolution =
  | { kind: 'command'; command: ConnectedFieldCommand }
  | { kind: 'failed' }
  | { kind: 'unknown' };

export type ApplyConnectedTaskUpdateFieldsInput = {
  context: ServerAuthorizedToolContext;
  remote: ResolvedRemote;
  kind: TaskKind;
  localWorkspaceId: string;
  localTaskId: string;
  taskId: string;
  receiptId: string;
  toolName: string;
  operationKey: string;
  claimToken: string;
  stepKeyPrefix: string;
  input: TaskUpdateInputFields;
  /** One deadline shared across all task-create field writes. */
  deadline?: Date;
};

function operationFor(
  field: TaskUpdateFieldName,
  input: TaskUpdateInputFields,
): TaskUpdateFieldOperation | null {
  switch (field) {
    case 'title':
      return input.title === undefined ? null : { field, value: input.title };
    case 'group':
      return input.group === undefined ? null : { field, value: input.group };
    case 'hidden':
      return input.hidden === undefined ? null : { field, value: input.hidden };
    case 'baseBranch':
      return input.baseBranch === undefined
        ? null
        : { field, value: input.baseBranch };
  }
}

function groupColor(value: string | undefined): SidebarItemGroupColor | null {
  if (value === undefined) return null;
  return (
    SIDEBAR_ITEM_GROUP_COLORS.find((candidate) => candidate === value) ?? null
  );
}

function commandFor(
  operation: TaskUpdateFieldOperation,
  kind: TaskKind,
  localWorkspaceId: string,
  localTaskId: string,
): ConnectedFieldCommand | null {
  const target = { workspaceLocalId: localWorkspaceId };
  const itemScope = { workspaceLocalId: localWorkspaceId };
  switch (operation.field) {
    case 'title':
      return kind === 'worktree'
        ? {
            type: 'portal.worktree.update',
            target: { ...target, worktreeLocalId: localTaskId },
            payload: {
              workspaceId: localWorkspaceId,
              worktreeId: localTaskId,
              label: operation.value,
            },
          }
        : {
            type: 'portal.work_entry.update',
            target: { ...target, workEntryLocalId: localTaskId },
            payload: {
              projectLocalId: localWorkspaceId,
              entryId: localTaskId,
              title: operation.value,
            },
          };
    case 'group':
      // Named groups resolve against a live snapshot first; see
      // `resolveGroupCommand`. Only leaving a group maps directly.
      // `ungroup` removes an entire group. `move_item` with a null group
      // preserves other members and removes only this task's membership.
      return operation.value === null
        ? {
            type: 'portal.sidebar.item_groups.move_item',
            target,
            payload: {
              scope: itemScope,
              itemId: localTaskId,
              groupId: null,
            },
          }
        : null;
    case 'hidden':
      return kind === 'worktree'
        ? {
            type: 'portal.worktree.update',
            target: { ...target, worktreeLocalId: localTaskId },
            payload: {
              workspaceId: localWorkspaceId,
              worktreeId: localTaskId,
              hidden: operation.value,
            },
          }
        : null;
    case 'baseBranch':
      return kind === 'worktree'
        ? {
            type: 'portal.worktree.update',
            target: { ...target, worktreeLocalId: localTaskId },
            payload: {
              workspaceId: localWorkspaceId,
              worktreeId: localTaskId,
              trackedBaseBranch: operation.value,
            },
          }
        : null;
  }
}

const GROUP_MOVE_TYPE: RemoteControlCommandType =
  'portal.sidebar.item_groups.move_item';
const GROUP_CREATE_TYPE: RemoteControlCommandType =
  'portal.sidebar.item_groups.create';
/** Portal's single-call assignment; saved receipts may still name it. */
const LEGACY_ASSIGN_NAMED_TYPE: RemoteControlCommandType =
  'portal.sidebar.item_groups.assign_named';

function groupMoveCommand(
  localWorkspaceId: string,
  localTaskId: string,
  groupId: string,
): ConnectedFieldCommand {
  return {
    type: GROUP_MOVE_TYPE,
    target: { workspaceLocalId: localWorkspaceId },
    payload: {
      scope: { workspaceLocalId: localWorkspaceId },
      itemId: localTaskId,
      groupId,
    },
  };
}

function groupCreateCommand(
  localWorkspaceId: string,
  localTaskId: string,
  name: string,
  color: SidebarItemGroupColor | null,
): ConnectedFieldCommand {
  return {
    type: GROUP_CREATE_TYPE,
    target: { workspaceLocalId: localWorkspaceId },
    payload: {
      scope: { workspaceLocalId: localWorkspaceId },
      itemId: localTaskId,
      name,
      ...(color === null ? {} : { color }),
    },
  };
}

/** The saved envelope of one step, if this receipt already recorded it. */
async function savedStepEnvelope(
  input: ApplyConnectedTaskUpdateFieldsInput,
  stepKey: string,
): Promise<ConnectedCommandEnvelopeSnapshot | null> {
  const progress = await readCloudWriteReceiptProgress(input.context, {
    toolName: input.toolName,
    operationKey: input.operationKey,
    claimToken: input.claimToken,
  });
  if (
    !isRecord(progress) ||
    !isRecord(progress.connectedCommandEnvelopes) ||
    !isRecord(progress.connectedCommandEnvelopes.steps)
  )
    return null;
  const saved = progress.connectedCommandEnvelopes.steps[stepKey];
  if (!isRecord(saved) || typeof saved.payloadSha256 !== 'string') return null;
  const type = parseRemoteControlCommandType(saved.type);
  if (type === null) return null;
  return {
    type,
    ...(Object.prototype.hasOwnProperty.call(saved, 'target')
      ? { target: saved.target }
      : {}),
    payloadSha256: saved.payloadSha256,
  };
}

/**
 * The workspace's sidebar groups from a fresh `session.snapshot`, in snapshot
 * order; `null` when the read fails or carries no readable `itemGroups`.
 */
async function readWorkspaceGroups(
  remote: ResolvedRemote,
  localWorkspaceId: string,
): Promise<SidebarItemGroup[] | null> {
  const read = await readDirectHost(
    () => openDirectSession(remote),
    (session) =>
      session.client.query('session.snapshot', {
        workspaceLocalId: localWorkspaceId,
      }),
  );
  if (!read.ok) return null;
  const workspace = read.value.workspaces.find(
    (candidate) => candidate.localId === localWorkspaceId,
  );
  if (workspace === undefined || !Array.isArray(workspace.itemGroups))
    return null;
  return readProjectedSidebarItemGroups(workspace.itemGroups);
}

/**
 * Decision 3 (CAN-7445): assign a named group with `move_item` when a group
 * of that name exists (case- and whitespace-insensitive, first in snapshot
 * order), or `create`, which takes the task, when none does. Not atomic: two
 * different calls at the same moment can create two groups of the same name.
 *
 * A retry replays the step this receipt already saved, so a retry after
 * `create` never switches to `move_item` because the new group now exists.
 */
async function resolveGroupCommand(
  input: ApplyConnectedTaskUpdateFieldsInput,
  value: { name: string; color?: string },
  stepKey: string,
): Promise<GroupCommandResolution> {
  const name = value.name.trim();
  const color = groupColor(value.color);
  if (name.length === 0 || (value.color !== undefined && color === null))
    return { kind: 'failed' };
  const create = groupCreateCommand(
    input.localWorkspaceId,
    input.localTaskId,
    name,
    color,
  );
  const saved = await savedStepEnvelope(input, stepKey);
  if (saved?.type === LEGACY_ASSIGN_NAMED_TYPE) {
    // A Portal-era receipt: replay its exact envelope, which the direct path
    // refuses before anything is sent.
    return {
      kind: 'command',
      command: {
        type: LEGACY_ASSIGN_NAMED_TYPE,
        target: { workspaceLocalId: input.localWorkspaceId },
        payload: {
          scope: { workspaceLocalId: input.localWorkspaceId },
          itemId: input.localTaskId,
          name: value.name,
          ...(color === null ? {} : { color }),
        },
      },
    };
  }
  if (saved !== null && saved.type !== GROUP_MOVE_TYPE) {
    // A saved `create` replays as recorded; the step verifies the envelope.
    return { kind: 'command', command: create };
  }
  const groups = await readWorkspaceGroups(
    input.remote,
    input.localWorkspaceId,
  );
  if (saved !== null) {
    const match = (groups ?? [])
      .map((group) =>
        groupMoveCommand(input.localWorkspaceId, input.localTaskId, group.id),
      )
      .find((command) =>
        verifyConnectedCommandEnvelope(saved, {
          type: command.type,
          target: command.target,
          payload: command.payload,
        }),
      );
    return match === undefined
      ? { kind: 'unknown' }
      : { kind: 'command', command: match };
  }
  if (groups === null) return { kind: 'failed' };
  const existing = findSidebarItemGroupByName(groups, name);
  if (existing !== undefined) {
    return {
      kind: 'command',
      command: groupMoveCommand(
        input.localWorkspaceId,
        input.localTaskId,
        existing.id,
      ),
    };
  }
  if (groups.length >= SIDEBAR_ITEM_GROUP_LIMIT) return { kind: 'failed' };
  return { kind: 'command', command: create };
}

function commandSucceeded(response: unknown): boolean {
  if (!isRecord(response)) return true;
  return (
    response.success !== false &&
    response.ok !== false &&
    response.refusal === undefined &&
    response.groupError === undefined
  );
}

/**
 * Applies requested task fields in contract order with direct write steps.
 * Each command's exact envelope is saved before dispatch by
 * `runConnectedWriteCommandStep`; definite field failures do not stop later
 * fields, while an uncertain pending command pauses the sequence.
 */
export async function applyConnectedTaskUpdateFields(
  input: ApplyConnectedTaskUpdateFieldsInput,
): Promise<TaskUpdateFieldApplyResult> {
  const fields: TaskUpdateFieldOutcomes = {};
  let hostOutdated = false;
  for (const field of taskUpdateFieldOrder) {
    const operation = operationFor(field, input.input);
    if (operation === null) continue;
    const stepKey = `${input.stepKeyPrefix}-${operation.field}`;
    let command: ConnectedFieldCommand | null;
    if (operation.field === 'group' && operation.value !== null) {
      const resolution = await resolveGroupCommand(
        input,
        operation.value,
        stepKey,
      );
      if (resolution.kind === 'unknown') {
        const unknown = {
          kind: 'pending' as const,
          commandId: '',
          attempt: 0,
          delivered: true,
          outcomeUnknown: true as const,
        };
        await releasePendingClaim(
          input.context,
          {
            toolName: input.toolName,
            operationKey: input.operationKey,
            claimToken: input.claimToken,
          },
          unknown,
        );
        return {
          fields,
          failure: remoteStepFailure(unknown, input.receiptId, input.taskId),
        };
      }
      command = resolution.kind === 'command' ? resolution.command : null;
    } else {
      command = commandFor(
        operation,
        input.kind,
        input.localWorkspaceId,
        input.localTaskId,
      );
    }
    if (command === null) {
      fields[operation.field] = 'failed';
      continue;
    }
    const result = await runConnectedWriteCommandStep(
      input.context,
      input.remote,
      {
        toolName: input.toolName,
        operationKey: input.operationKey,
        claimToken: input.claimToken,
        stepKey,
        type: command.type,
        target: command.target,
        payload: command.payload,
        ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
      },
    );
    if (result.kind === 'pending') {
      await releasePendingClaim(
        input.context,
        {
          toolName: input.toolName,
          operationKey: input.operationKey,
          claimToken: input.claimToken,
        },
        result,
      );
      return {
        fields,
        failure: remoteStepFailure(result, input.receiptId, input.taskId),
      };
    }
    if (
      result.kind === 'failed' &&
      result.delivered &&
      result.response === null
    ) {
      hostOutdated = true;
    }
    fields[operation.field] =
      result.kind === 'completed' && commandSucceeded(result.response)
        ? 'applied'
        : 'failed';
  }
  return hostOutdated ? { fields, hostOutdated: true } : { fields };
}
