import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  pipelineOwnerHoldsProject,
  type FilesystemScopeResolver,
  type PipelineProjectOwners,
} from '@canopy/core-runtime/node';
import type { PipelineRunHostSteps } from '@canopy/core-runtime/node/pipeline/host';
import {
  isErrnoException,
  isRecord,
} from '@canopy/core-runtime/node/type-guards';
import {
  CORE_SIDEBAR_GROUP_READ_GRANT,
  CoreSidebarGroupAssignResultSchema,
  CoreSidebarGroupListResultSchema,
  type CanopyCallerDescriptor,
  type SidebarGroup,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import { findSidebarItemGroupByName } from '@canopy/protocol/sidebar';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import type { WorkAccount } from './resource-context-ports';
import {
  atomicWriteFile,
  readConfinedFileUtf8,
  readWorkspaceWorktreesFromDataRoot,
} from './telemetry-sync/data-root-readers';

const RECEIPT_FILE = 'group-step.json';
const RECEIPT_MAX_BYTES = 256 * 1024;
const BEFORE_APP_TIMEOUT_MS = 2_000;
const FINISHED_RECEIPT_RETRY_MS = [100, 400, 1_600] as const;

type Outputs = Record<string, string>;

interface Receipt {
  readonly version: 1;
  readonly requestId: string;
  readonly fingerprint: string;
  readonly groupIds: readonly string[];
  readonly outputs?: Outputs;
}

const REFUSED_REASONS: ReadonlyMap<string, string> = new Map([
  ['core.sidebar.groupLimitReached', 'group_limit_reached'],
  ['core.sidebar.itemNotGroupable', 'item_not_groupable'],
  ['core.sidebar.groupNotFound', 'group_not_found'],
]);

export interface DaemonGroupStepsOptions {
  readonly dataRoot: string;
  readonly authorityId: string;
  readonly dispatcher: () => Pick<CanopyDispatcher, 'instruction' | 'query'>;
  readonly resolveScope: FilesystemScopeResolver;
  readonly projectOwners: PipelineProjectOwners;
  readonly readAccount: () => Promise<WorkAccount>;
}

export type BindDaemonGroupSteps = () => Promise<
  PipelineRunHostSteps | undefined
>;

type MoveToGroup = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'move-to-group' }
>;

interface GroupMove {
  readonly requestId: string;
  readonly executionId: string;
  readonly owner: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly target: MoveToGroup['target'];
  readonly fingerprint: string;
}

function groupMoveOf({
  request,
  requestId,
  executionId,
  owner,
}: WorkerPipelineHostRequest): GroupMove | undefined {
  if (
    request.action !== 'move-to-group' ||
    request.task.kind !== 'project' ||
    owner === null
  )
    return undefined;
  const { projectId, taskId } = request.task;
  return {
    requestId,
    executionId,
    owner,
    projectId,
    taskId,
    target: request.target,
    fingerprint: sha256(stableStringify({ owner, request }) ?? ''),
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function notGrouped(reason: string): Outputs {
  return {
    group_id: '',
    group_name: '',
    group_created: 'false',
    grouped: 'false',
    not_grouped_reason: reason,
  };
}

function grouped(id: string, name: string, created: boolean): Outputs {
  return {
    group_id: id,
    group_name: name,
    group_created: String(created),
    grouped: 'true',
    not_grouped_reason: '',
  };
}

function finishedOutputs(
  { target, taskId }: GroupMove,
  groups: readonly SidebarGroup[],
  groupIdsBefore: readonly string[],
): Outputs | undefined {
  const holder = groups.find(({ memberIds }) => memberIds.includes(taskId));
  switch (target.kind) {
    case 'remove':
      return holder ? undefined : notGrouped('removed');
    case 'id':
      return holder?.id === target.groupId
        ? grouped(holder.id, holder.name, false)
        : undefined;
    case 'name':
      return holder && findSidebarItemGroupByName([holder], target.name)
        ? grouped(holder.id, holder.name, !groupIdsBefore.includes(holder.id))
        : undefined;
  }
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isOutputs(value: unknown): value is Outputs {
  return isRecord(value) && Object.values(value).every(isString);
}

function parseReceipt(text: string, move: GroupMove): Receipt {
  const value: unknown = JSON.parse(text);
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.requestId !== move.requestId ||
    value.fingerprint !== move.fingerprint ||
    !Array.isArray(value.groupIds) ||
    !value.groupIds.every(isString) ||
    (value.outputs !== undefined && !isOutputs(value.outputs))
  )
    throw new Error('This step’s saved record does not match it.');
  return {
    version: 1,
    requestId: move.requestId,
    fingerprint: move.fingerprint,
    groupIds: value.groupIds,
    ...(value.outputs !== undefined && { outputs: value.outputs }),
  };
}

export function createDaemonGroupSteps(
  options: DaemonGroupStepsOptions,
): BindDaemonGroupSteps {
  const { dataRoot } = options;
  const caller = (
    grant: CanopyCallerDescriptor['grants'][number],
  ): CanopyCallerDescriptor => ({
    principalId: 'core',
    clientInstanceId: 'core-daemon:pipeline-group-steps',
    authorityId: options.authorityId,
    interfaceKind: 'daemon',
    grants: [grant],
  });

  const listGroups = async (
    projectId: string,
    signal: AbortSignal,
  ): Promise<SidebarGroup[]> =>
    CoreSidebarGroupListResultSchema.parse(
      await options
        .dispatcher()
        .query(
          'core.sidebar.group.list',
          { scope: { workspaceId: projectId } },
          { caller: caller(CORE_SIDEBAR_GROUP_READ_GRANT), signal },
        ),
    ).groups;

  const receiptPath = ({ executionId, requestId }: GroupMove): string =>
    join(
      dataRoot,
      'pipeline-executions',
      executionId,
      'host',
      sha256(requestId),
      RECEIPT_FILE,
    );

  const readReceipt = async (move: GroupMove): Promise<Receipt | undefined> => {
    let text: string;
    try {
      text = await readConfinedFileUtf8(
        dataRoot,
        receiptPath(move),
        RECEIPT_MAX_BYTES,
      );
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
      throw error;
    }
    return parseReceipt(text, move);
  };

  const writeReceipt = (
    move: GroupMove,
    groupIds: readonly string[],
    outputs?: Outputs,
  ): Promise<void> => {
    const { requestId, fingerprint } = move;
    const receipt: Receipt = {
      version: 1,
      requestId,
      fingerprint,
      groupIds,
      ...(outputs && { outputs }),
    };
    return atomicWriteFile(receiptPath(move), JSON.stringify(receipt), {
      dataRoot,
      durable: true,
    });
  };

  const saveFinished = async (
    move: GroupMove,
    groupIds: readonly string[],
    outputs: Outputs,
    signal: AbortSignal,
  ): Promise<void> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await writeReceipt(move, groupIds, outputs);
        return;
      } catch (error) {
        const wait = FINISHED_RECEIPT_RETRY_MS[attempt];
        if (wait === undefined || signal.aborted) {
          process.stderr.write(
            `${JSON.stringify({
              level: 'warn',
              component: 'pipeline-group-steps',
              message:
                "Couldn't save the result of a workflow step that moves a task to a group. If the step is asked for again and the task isn't where it put it, the run pauses.",
              executionId: move.executionId,
              error:
                (isErrnoException(error) ? error.code : undefined) ?? 'unknown',
            })}\n`,
          );
          return;
        }
        await delay(wait, undefined, { signal }).catch(() => undefined);
      }
    }
  };

  const isAllowed = async (
    { owner, projectId, taskId }: GroupMove,
    startedBy: string | null,
  ): Promise<boolean> => {
    const { status, entry } = await options.readAccount();
    if (status !== 'ok' || (entry?.accountId ?? null) !== startedBy)
      return false;
    const context = parseWorkspaceContext(owner);
    if (
      context?.kind === 'organization' &&
      !entry?.organizations?.some(
        ({ id }) => id.toLowerCase() === context.organizationId.toLowerCase(),
      )
    )
      return false;
    if (
      !(await pipelineOwnerHoldsProject({
        workspaceId: projectId,
        owner,
        resolveScope: options.resolveScope,
        owners: options.projectOwners,
      }))
    )
      return false;
    const rows = await readWorkspaceWorktreesFromDataRoot(dataRoot, projectId);
    return rows.some(({ uuid }) => uuid === taskId);
  };

  const applyMove = async (
    { requestId, projectId, taskId, target }: GroupMove,
    signal: AbortSignal,
  ): Promise<Outputs | undefined> => {
    const scope = { workspaceId: projectId };
    const call = {
      caller: caller('core.sidebar.write'),
      metadata: { idempotencyKey: sha256(requestId) },
      signal,
    };
    try {
      if (target.kind === 'name') {
        const { group, created } = CoreSidebarGroupAssignResultSchema.parse(
          await options.dispatcher().instruction(
            'core.sidebar.group.assign',
            {
              scope,
              itemId: taskId,
              name: target.name,
              ...(target.color !== undefined && { color: target.color }),
            },
            call,
          ),
        );
        return grouped(group.id, group.name, created);
      }
      const groupId = target.kind === 'id' ? target.groupId : null;
      await options
        .dispatcher()
        .instruction(
          'core.sidebar.group.item.move',
          { scope, itemId: taskId, groupId },
          call,
        );
      if (groupId === null) return notGrouped('removed');
      const groups = await listGroups(projectId, signal).catch(() => []);
      const name = groups.find(({ id }) => id === groupId)?.name ?? '';
      return grouped(groupId, name, false);
    } catch (error) {
      const code =
        error instanceof CanopyOperationError ? error.payload.code : undefined;
      const reason = code === undefined ? undefined : REFUSED_REASONS.get(code);
      return reason === undefined ? undefined : notGrouped(reason);
    }
  };

  return async () => {
    const account = await options.readAccount();
    if (account.status !== 'ok') return undefined;
    const startedBy = account.entry?.accountId ?? null;
    const offered = new Set<string>();
    return {
      beforeApp: async (request, signal) => {
        const move = groupMoveOf(request);
        if (!move || (await readReceipt(move))) return;
        const groups = await listGroups(
          move.projectId,
          AbortSignal.any([signal, AbortSignal.timeout(BEFORE_APP_TIMEOUT_MS)]),
        );
        await writeReceipt(
          move,
          groups.map(({ id }) => id),
        );
        offered.add(move.requestId);
      },
      answer: async (request, { sentToApp }, signal) => {
        const move = groupMoveOf(request);
        if (!move) return undefined;
        const neverSent = offered.delete(move.requestId) && !sentToApp;
        const receipt = await readReceipt(move);
        if (receipt?.outputs)
          return { status: 'success', outputs: receipt.outputs };
        if (!receipt && sentToApp) return undefined;
        if (!(await isAllowed(move, startedBy))) return undefined;
        const groupIds =
          receipt?.groupIds ??
          (await listGroups(move.projectId, signal)).map(({ id }) => id);
        if (!receipt) await writeReceipt(move, groupIds);
        signal.throwIfAborted();
        const outputs =
          (!receipt || neverSent ? await applyMove(move, signal) : undefined) ??
          finishedOutputs(
            move,
            await listGroups(move.projectId, signal),
            groupIds,
          );
        if (!outputs) return undefined;
        await saveFinished(move, groupIds, outputs, signal);
        return { status: 'success', outputs };
      },
    };
  };
}
