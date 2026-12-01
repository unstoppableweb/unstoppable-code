/**
 * Shell commands (CAN-5985) on the Portal relay: each operation submits the
 * Portal command it names, with the payload and navigation target exactly as
 * the shell sent them before the operation existed, through the same browser
 * command submission (`submitBrowserPortalCommand`) and its confirmation
 * waits. The receipt is that submission's response, unchanged.
 */
import {
  SHELL_COMMAND_REMOTE_CONTROL_TYPES,
  SHELL_QUERY_REMOTE_CONTROL_TYPES,
  type CommandMap,
  type QueryMap,
  type ShellCommandArgs,
  type ShellCommandName,
  type ShellCommandReceipt,
  type ShellQueryName,
} from '@canopy/app-core';
import type { RemoteControlCommandType } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlCommandRequest } from './remote-shell-commands';

export type RemoteControlShellCommandSender = (
  request: RemoteControlCommandRequest,
) => Promise<ShellCommandReceipt>;

type ShellQueryHandlers = {
  [K in ShellQueryName]: (
    args: QueryMap[K]['args'],
  ) => Promise<QueryMap[K]['result']>;
};
type ShellCommandHandlers = {
  [K in ShellCommandName]: (
    args: CommandMap[K]['args'],
  ) => Promise<CommandMap[K]['result']>;
};

/** The Portal request a shell operation submits. */
export function remoteControlShellRequest(
  type: RemoteControlCommandType,
  args: ShellCommandArgs<unknown>,
): RemoteControlCommandRequest {
  return args.target === undefined
    ? { type, payload: args.payload }
    : { type, target: { ...args.target }, payload: args.payload };
}

export function createRemoteControlShellCommandHandlers(
  send: RemoteControlShellCommandSender,
): {
  readonly queries: ShellQueryHandlers;
  readonly commands: ShellCommandHandlers;
} {
  return buildShellCommandHandlers(
    (name) => (args) =>
      send(
        remoteControlShellRequest(
          SHELL_COMMAND_REMOTE_CONTROL_TYPES[name],
          args,
        ),
      ),
    (name) => (args) =>
      send(
        remoteControlShellRequest(SHELL_QUERY_REMOTE_CONTROL_TYPES[name], args),
      ),
  );
}

/** Builds every shell operation's handler from one per-name factory. */
export function buildShellCommandHandlers(
  command: <K extends ShellCommandName>(
    name: K,
  ) => (args: CommandMap[K]['args']) => Promise<ShellCommandReceipt>,
  query: <K extends ShellQueryName>(
    name: K,
  ) => (args: QueryMap[K]['args']) => Promise<ShellCommandReceipt>,
): {
  readonly queries: ShellQueryHandlers;
  readonly commands: ShellCommandHandlers;
} {
  return {
    queries: {
      'editor.fileMentions': query('editor.fileMentions'),
      'editor.slashCommands': query('editor.slashCommands'),
      'editor.invocables': query('editor.invocables'),
      'editor.pluginCatalog': query('editor.pluginCatalog'),
      'pipeline.get': query('pipeline.get'),
      'pipeline.executions': query('pipeline.executions'),
      'pipeline.execution': query('pipeline.execution'),
      'workEntries.archived': query('workEntries.archived'),
    },
    commands: {
      'chat.send': command('chat.send'),
      'chat.cancel': command('chat.cancel'),
      'chat.cancelTurn': command('chat.cancelTurn'),
      'chat.createTab': command('chat.createTab'),
      'chat.closeTab': command('chat.closeTab'),
      'chat.setModel': command('chat.setModel'),
      'chat.setThinkingLevel': command('chat.setThinkingLevel'),
      'chat.setPlanMode': command('chat.setPlanMode'),
      'chat.setFastMode': command('chat.setFastMode'),
      'chat.setPluginSelections': command('chat.setPluginSelections'),
      'chat.answerQuestion': command('chat.answerQuestion'),
      'chat.dismissQuestion': command('chat.dismissQuestion'),
      'chat.markRead': command('chat.markRead'),
      'chat.setUnread': command('chat.setUnread'),
      'standaloneChat.send': command('standaloneChat.send'),
      'standaloneChat.create': command('standaloneChat.create'),
      'standaloneChat.archive': command('standaloneChat.archive'),
      'standaloneChat.cancel': command('standaloneChat.cancel'),
      'standaloneChat.setModel': command('standaloneChat.setModel'),
      'standaloneChat.setPluginSelections': command(
        'standaloneChat.setPluginSelections',
      ),
      'appAdvisor.send': command('appAdvisor.send'),
      'appAdvisor.cancel': command('appAdvisor.cancel'),
      'appAdvisor.setModel': command('appAdvisor.setModel'),
      'appAdvisor.createTab': command('appAdvisor.createTab'),
      'appAdvisor.answerQuestion': command('appAdvisor.answerQuestion'),
      'appAdvisor.dismissQuestion': command('appAdvisor.dismissQuestion'),
      'editor.resolveInvocable': command('editor.resolveInvocable'),
      'pipeline.resume': command('pipeline.resume'),
      'pipeline.retry': command('pipeline.retry'),
      'pipeline.rerun': command('pipeline.rerun'),
      'pipeline.requestLog': command('pipeline.requestLog'),
      'pipeline.installCurated': command('pipeline.installCurated'),
      'script.requestLog': command('script.requestLog'),
      'hook.pause': command('hook.pause'),
      'hook.resume': command('hook.resume'),
      'plan.delete': command('plan.delete'),
      'summary.refresh': command('summary.refresh'),
      'watcher.delete': command('watcher.delete'),
    },
  };
}
