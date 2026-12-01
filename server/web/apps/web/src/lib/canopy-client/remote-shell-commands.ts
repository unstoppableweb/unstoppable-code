/**
 * The shell command bus on a paired computer (CAN-5985).
 *
 * Shell code still speaks Portal command requests (`onSendCommand`), the same
 * vocabulary cloud chats serve. For a paired computer, every request with a
 * shell operation is sent as that operation on the computer's `CanopyClient`,
 * whichever transport serves it: the Portal client relays the same Portal
 * command, the direct client maps it onto the computer's IPC channels. No code
 * here knows which transport it is talking to.
 *
 * Requests without a shell operation (session lifecycle such as
 * `portal.state.request`, and commands whose `CanopyClient` operation predates
 * receipts) stay on the session's own command path.
 */
import {
  SHELL_COMMAND_REMOTE_CONTROL_TYPES,
  SHELL_QUERY_REMOTE_CONTROL_TYPES,
  type CanopyClient,
  type CommandMap,
  type CommandName,
  type QueryMap,
  type ShellCommandName,
  type ShellCommandReceipt,
  type ShellCommandTarget,
  type ShellQueryName,
} from '@canopy/app-core';

/** A shell command request in the Portal command vocabulary. */
export interface RemoteControlCommandRequest {
  readonly type: string;
  readonly target?: Record<string, string | undefined>;
  readonly payload: unknown;
}

/** Fields a payload must carry before it is sent as an operation. */
interface PayloadShape {
  readonly strings?: readonly string[];
  readonly booleans?: readonly string[];
}

interface ShellArgs {
  readonly payload: unknown;
  readonly target?: ShellCommandTarget;
}

const SETTER: PayloadShape = { strings: ['projectId', 'worktreeId', 'chatId'] };
/** Forwarded as sent; a client without a mapping refuses it. */
const ANY: PayloadShape = {};

const COMMAND_SHAPES: { readonly [K in ShellCommandName]: PayloadShape } = {
  'chat.send': { strings: ['projectId', 'worktreeId', 'text'] },
  // A first-message withdrawal names only its chat; the target carries the
  // worktree.
  'chat.cancel': { strings: ['chatId'] },
  'chat.cancelTurn': { strings: [...(SETTER.strings ?? []), 'turnId'] },
  'chat.createTab': SETTER,
  'chat.closeTab': SETTER,
  'chat.setModel': SETTER,
  'chat.setThinkingLevel': {
    strings: [...(SETTER.strings ?? []), 'thinkingLevel'],
  },
  'chat.setPlanMode': { ...SETTER, booleans: ['planMode'] },
  'chat.setFastMode': { ...SETTER, booleans: ['fastMode'] },
  'chat.setPluginSelections': SETTER,
  'chat.answerQuestion': {
    strings: [...(SETTER.strings ?? []), 'requestId'],
  },
  'chat.dismissQuestion': {
    strings: [...(SETTER.strings ?? []), 'requestId'],
  },
  'chat.markRead': { strings: ['chatId', 'scope'] },
  'chat.setUnread': { strings: ['chatId', 'scope'], booleans: ['unread'] },
  'standaloneChat.send': { strings: ['chatId', 'message'] },
  'standaloneChat.create': { strings: ['projectLocalId', 'chatId'] },
  'standaloneChat.archive': {
    strings: ['chatId', 'projectLocalId', 'workEntryId'],
  },
  'standaloneChat.cancel': { strings: ['chatId'] },
  'standaloneChat.setModel': { strings: ['chatId', 'model'] },
  'standaloneChat.setPluginSelections': { strings: ['chatId'] },
  'appAdvisor.send': ANY,
  'appAdvisor.cancel': ANY,
  'appAdvisor.setModel': ANY,
  'appAdvisor.createTab': ANY,
  'appAdvisor.answerQuestion': ANY,
  'appAdvisor.dismissQuestion': ANY,
  'editor.resolveInvocable': ANY,
  'pipeline.resume': ANY,
  'pipeline.retry': ANY,
  'pipeline.rerun': ANY,
  'pipeline.requestLog': ANY,
  'pipeline.installCurated': ANY,
  'script.requestLog': ANY,
  'hook.pause': ANY,
  'hook.resume': ANY,
  'plan.delete': ANY,
  'summary.refresh': ANY,
  'watcher.delete': ANY,
};

const QUERY_SHAPES: { readonly [K in ShellQueryName]: PayloadShape } = {
  'editor.fileMentions': { strings: ['projectId', 'worktreeId'] },
  'editor.slashCommands': ANY,
  'editor.invocables': ANY,
  'editor.pluginCatalog': { strings: ['projectId'] },
  'pipeline.get': ANY,
  'pipeline.executions': ANY,
  'pipeline.execution': ANY,
  'workEntries.archived': { strings: ['projectLocalId'] },
};

function hasShape(payload: unknown, shape: PayloadShape): boolean {
  if (typeof payload !== 'object' || payload === null) return false;
  const field = (key: string): unknown => Reflect.get(payload, key);
  return (
    (shape.strings ?? []).every((key) => typeof field(key) === 'string') &&
    (shape.booleans ?? []).every((key) => typeof field(key) === 'boolean')
  );
}

function isCommandArgs<K extends CommandName>(
  args: ShellArgs,
  shape: PayloadShape,
): args is CommandMap[K]['args'] & ShellArgs {
  return hasShape(args.payload, shape);
}

function isQueryArgs<K extends ShellQueryName>(
  args: ShellArgs,
  shape: PayloadShape,
): args is QueryMap[K]['args'] & ShellArgs {
  return hasShape(args.payload, shape);
}

function argsOf(request: RemoteControlCommandRequest): ShellArgs {
  return request.target === undefined
    ? { payload: request.payload }
    : { payload: request.payload, target: request.target };
}

const COMMAND_BY_REMOTE_CONTROL_TYPE: ReadonlyMap<string, ShellCommandName> =
  new Map(
    Object.entries(SHELL_COMMAND_REMOTE_CONTROL_TYPES).flatMap(
      ([name, type]) => (isShellCommandName(name) ? [[type, name]] : []),
    ),
  );
const QUERY_BY_REMOTE_CONTROL_TYPE: ReadonlyMap<string, ShellQueryName> =
  new Map(
    Object.entries(SHELL_QUERY_REMOTE_CONTROL_TYPES).flatMap(([name, type]) =>
      isShellQueryName(name) ? [[type, name]] : [],
    ),
  );

function isShellCommandName(name: string): name is ShellCommandName {
  return name in SHELL_COMMAND_REMOTE_CONTROL_TYPES;
}

function isShellQueryName(name: string): name is ShellQueryName {
  return name in SHELL_QUERY_REMOTE_CONTROL_TYPES;
}

function sendCommand<K extends ShellCommandName>(
  client: CanopyClient,
  name: K,
  args: ShellArgs,
): Promise<CommandMap[K]['result']> | null {
  if (!isCommandArgs<K>(args, COMMAND_SHAPES[name])) return null;
  return client.command(name, args);
}

function sendQuery<K extends ShellQueryName>(
  client: CanopyClient,
  name: K,
  args: ShellArgs,
): Promise<QueryMap[K]['result']> | null {
  if (!isQueryArgs<K>(args, QUERY_SHAPES[name])) return null;
  return client.query(name, args);
}

function isOperationArgs<K extends CommandName>(
  payload: unknown,
  shape: PayloadShape,
): payload is CommandMap[K]['args'] {
  return hasShape(payload, shape);
}

/** A receipt for an operation that answers without one. */
function operationReceipt(
  result: Record<string, unknown> = {},
): ShellCommandReceipt {
  return {
    commandId: crypto.randomUUID(),
    queuedWhileReconnecting: false,
    ok: true,
    result: { ok: true, ...result },
  };
}

async function runOperation<K extends CommandName>(
  client: CanopyClient,
  name: K,
  payload: CommandMap[K]['args'],
): Promise<ShellCommandReceipt> {
  await client.command(name, payload);
  return operationReceipt();
}

function operation<K extends CommandName>(
  client: CanopyClient,
  name: K,
  payload: unknown,
  shape: PayloadShape,
): Promise<ShellCommandReceipt> | null {
  if (!isOperationArgs<K>(payload, shape)) return null;
  return runOperation(client, name, payload);
}

const QUEUE_ENTRY: PayloadShape = {
  strings: ['projectId', 'worktreeId', 'chatId', 'entryId'],
};

/**
 * Shell requests whose `CanopyClient` operation existed before shell
 * receipts (queue and activity actions), for a session whose transport has
 * no Portal command path of its own. The operation runs on the computer and
 * its outcome becomes a receipt; a request this cannot map returns `null`.
 * The Portal session keeps these on its own command path, unchanged.
 */
export function dispatchReceiptlessRemoteCommand(
  client: CanopyClient,
  request: RemoteControlCommandRequest,
): Promise<ShellCommandReceipt> | null {
  const { payload } = request;
  switch (request.type) {
    case 'portal.chat.queue.cancel':
      return operation(client, 'chat.queue.cancel', payload, QUEUE_ENTRY);
    case 'portal.chat.queue.edit':
      return operation(client, 'chat.queue.edit', payload, {
        strings: [...(QUEUE_ENTRY.strings ?? []), 'text'],
      });
    case 'portal.chat.queue.force':
      return operation(client, 'chat.queue.force', payload, QUEUE_ENTRY);
    case 'portal.chat.queue.steer':
      return operation(client, 'chat.queue.steer', payload, QUEUE_ENTRY);
    case 'portal.chat.queue.set_edit_lock':
      return operation(client, 'chat.queue.set_edit_lock', payload, {
        ...QUEUE_ENTRY,
        booleans: ['locked'],
      });
    case 'portal.chat.input_delivery':
      return operation(client, 'chat.inputDelivery', payload, {
        strings: ['projectId', 'worktreeId', 'chatId', 'rowId', 'action'],
      });
    case 'portal.worktree.archive': {
      // The computer's answer rides on the receipt (CAN-7438), so the
      // refusal readers read it as they read Portal's streamed result.
      if (
        !isOperationArgs<'worktree.archive'>(payload, {
          strings: ['workspaceId', 'worktreeId'],
        })
      )
        return null;
      return client
        .command('worktree.archive', payload)
        .then((answer) =>
          operationReceipt(
            typeof answer === 'object' && answer !== null ? { ...answer } : {},
          ),
        );
    }
    case 'portal.worktree.update':
      return operation(client, 'worktree.update', payload, {
        strings: ['workspaceId', 'worktreeId'],
      });
    case 'portal.worktree.reorder':
      return operation(client, 'worktree.reorder', payload, {
        strings: ['workspaceId', 'activeWorktreeId', 'overWorktreeId'],
      });
    case 'portal.workspace.reorder':
      return operation(client, 'workspace.reorder', payload, {
        strings: ['activeWorkspaceId', 'overWorkspaceId'],
      });
    case 'portal.script.run':
      return operation(client, 'script.run', payload, {
        strings: ['target', 'scriptName'],
      });
    case 'portal.script.cancel':
      return operation(client, 'script.cancel', payload, {
        strings: ['projectId', 'worktreeId', 'scriptKey'],
      });
    case 'portal.hook.run':
      return operation(client, 'hook.run', payload, {
        strings: ['target', 'triggerName'],
      });
    case 'portal.hook.cancel':
      return operation(client, 'hook.cancel', payload, {
        strings: ['projectId', 'worktreeId', 'hookKey'],
      });
    case 'portal.plan.update':
      return operation(client, 'plan.update', payload, {
        strings: ['projectId', 'worktreeId', 'planId'],
      });
    case 'portal.pipeline.run':
      return operation(client, 'pipeline.run', payload, {
        strings: ['pipelineId'],
      });
    case 'portal.pipeline.cancel':
      return operation(client, 'pipeline.cancel', payload, {
        strings: ['executionId'],
      });
    case 'portal.workspace.set_section_order':
      return operation(client, 'activity.setSectionOrder', payload, {
        strings: ['workspaceLocalId'],
      });
    case 'portal.worktree.create': {
      if (
        !isOperationArgs<'worktree.create'>(payload, {
          strings: ['workspaceId'],
        })
      )
        return null;
      return client.command('worktree.create', payload).then((created) =>
        created.status === 'completed'
          ? operationReceipt({
              id: created.worktreeId,
              ...(created.branchName === undefined
                ? {}
                : { branchName: created.branchName }),
            })
          : operationReceipt(),
      );
    }
    default:
      return null;
  }
}

/**
 * Send a shell request as the computer's `CanopyClient` operation, or `null`
 * when it has none (or its payload lacks the operation's routing fields), so
 * the caller keeps it on the session's own command path.
 */
export function dispatchRemoteShellCommand(
  client: CanopyClient,
  request: RemoteControlCommandRequest,
): Promise<ShellCommandReceipt> | null {
  const command = COMMAND_BY_REMOTE_CONTROL_TYPE.get(request.type);
  if (command !== undefined)
    return sendCommand(client, command, argsOf(request));
  const query = QUERY_BY_REMOTE_CONTROL_TYPE.get(request.type);
  if (query !== undefined) return sendQuery(client, query, argsOf(request));
  return null;
}
