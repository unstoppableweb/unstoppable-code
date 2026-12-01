import type { ConnectionPolicy } from '@/lib/oauth-server/contract';
import type { ToolDefinition } from './types';

function sortedNames(names: readonly string[]): string[] {
  return [...names].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

/** Guidance for a Tasks connection, using its currently listed tools. */
export function buildTasksInstructions(
  tools: readonly ToolDefinition[],
  policy: ConnectionPolicy,
): string {
  const managedAllowed = policy.hosts.managed;
  const connectedAllowed =
    policy.hosts.connected.mode === 'all' ||
    policy.hosts.connected.remoteIds.length > 0;
  const managedOnly = managedAllowed
    ? sortedNames(
        tools
          .filter(
            (tool) =>
              tool.hostSupport !== null &&
              tool.hostSupport.managed &&
              !tool.hostSupport.connected,
          )
          .map((tool) => tool.name),
      )
    : [];
  const connectedOnly = connectedAllowed
    ? sortedNames(
        tools
          .filter(
            (tool) =>
              tool.hostSupport !== null &&
              tool.hostSupport.connected &&
              !tool.hostSupport.managed,
          )
          .map((tool) => tool.name),
      )
    : [];

  const paragraphs = [
    'Tasks run on hosts. Call host_list first to see the hosts available to you. Pass a host ID in the host argument of every tool except host_list and connection_get.',
    'A task is one worktree in a code project or one Work Entry in a cowork project. A chat is one conversation within a task. Use taskId for task tools and both taskId and chatId for chat tools. Each chat belongs to its task, and IDs are scoped to a host.',
    'task_get returns the task summary and its first 50 chats. Use task_chat_list to page through chats. task_chat_get returns one chat and its queue; task_chat_messages reads its messages.',
    'To find tasks that are working or need you, call task_list with activity ["active", "blocked"]. Use host "all" to check every host in one call; hosts in the result names any host that could not be read. activity is applied before paging. Each row has activity, with the agent, background, watcher and scheduled aspects that explain it, and activeChats, the chats that make it active or blocked. lifecycle only says whether a task is open (active) or archived.',
    'For task_create, provide chat with a prompt to create the first chat and send that prompt. Omit chat to create an empty task.',
    'task_chat_send uses queue by default: it starts a turn when the chat is idle and waits in the queue when work is active. steer tries to add the message to the active turn; if steering is refused, the message stays queued and the result includes steerRefusal. interrupt stops the active turn and runs the new message next.',
    'task_chat_queue_update acts on a queuedMessageId. Its action can be steer, interrupt, cancel or edit; edit requires text.',
    'task_wait and task_chat_wait can wait for change, idle or agent_idle for up to 25 seconds. task_chat_wait can also take afterTurnId. Check changed and timedOut in the result. A missing activity aspect means it was not reported, not that it is idle.',
    'task_create takes an optional from field. from starts the task from a branch, a pull request, a base branch, or a base pull request. Omit from to use the default start. A project with no repository accepts only the default from. A connected host accepts only the default and base_branch kinds, and refuses the others with capability_missing. task_create_ref_list lists the branches and pull requests a project can start from. Pass the exact target value it returns as from.target. On a connected computer, task_create_ref_list lists branches only; start from one with from.kind base_branch.',
    "task_update changes a task's title, group, hidden state, or base branch. Give at least one field. task_update applies the fields in this order: title, group, hidden, then base branch. task_update reports whether each field applied. A failed field does not undo an applied field. Changing the base branch always asks you to confirm first.",
    "project_group_list lists a project's groups and how many tasks are in each.",
    "task_chat_update changes one chat's settings, such as its model or thinking level, without sending a message. Give at least one setting. task_chat_update reports whether each setting applied. task_chat_plugins_list lists a chat's available plugins and which plugins are selected.",
    'usage_limits_get gets the last reported limits for connected provider accounts, including multi-account proxy accounts. It does not refresh limits or include AI credits or wallet balances. Check completeness; partial results can include source errors.',
    'model_list accepts an optional projectId. A host-only request works when the accessible cached public catalogs are equivalent. If it returns project_scope_required, retry with projectId; do not assume projectId is always required.',
    'On task_create, task_chat_create, task_chat_send, and task_chat_update, giving providerType also requires giving model.',
    'A pull request target can always be a bare number, such as 123 or #123. A host that cannot report its own repository accepts only that bare form. Some hosts also accept the fuller owner/repository#number form or a pull request URL. Call host_get to check which forms a host supports.',
  ];
  const hostDetails: string[] = [];
  hostDetails.push(
    'Call host_list to get the exact host IDs available to you. Always pass that exact ID in host for every host-scoped tool; never construct or guess one.',
  );
  hostDetails.push('A host ID does not change.');
  hostDetails.push(
    "host_list shows each host's OS and status. Call host_get to see which tools each host supports.",
  );
  paragraphs.push(hostDetails.join(' '));

  if (managedOnly.length > 0) {
    paragraphs.push(
      `These tools run only on a managed host, never on a connected host:\n${managedOnly.join(', ')}.`,
    );
  }
  if (connectedOnly.length > 0) {
    paragraphs.push(
      `These tools never run on a managed host, only on a connected host:\n${connectedOnly.join(', ')}.`,
    );
  }
  const footer = [
    'Every other tool is listed for every host, but a host can still refuse one input with capability_missing when it cannot act on that input yet. Check the result before retrying.',
  ];
  if (managedAllowed) {
    footer.push(
      'On a managed host, project_create and model_list need an organizationId. Task tools use the task’s organization. project_list and task_list accept organizationId as a filter.',
    );
  }
  footer.push(
    'A host can be offline. If a tool returns host_offline, call host_get later and try again when the host is online.',
  );
  paragraphs.push(footer.join('\n'));
  return paragraphs.join('\n\n');
}
