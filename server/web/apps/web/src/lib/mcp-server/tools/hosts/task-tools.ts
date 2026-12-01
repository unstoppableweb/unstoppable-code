import { taskChatPluginsList } from './task-chat-plugins-list';
import { taskChatUpdate } from './task-chat-update';
import { taskCreateRefList } from './task-create-ref-list';
import { projectGroupList } from './project-group-list';
import { taskUpdate } from './task-update';
import type { ToolDefinition } from '../../types';
import { taskCreate } from './task-create';
import { taskDelete } from './task-delete';
import { taskDiffGet } from './task-diff-get';
import { taskGet } from './task-get';
import { taskList } from './task-list';
import { taskWait } from './task-wait';
import { taskPullRequestGet } from './task-pull-request-get';
import { taskChatArchive } from './task-chat-archive';
import { taskChatCancel } from './task-chat-cancel';
import { taskChatCreate } from './task-chat-create';
import { taskChatGet } from './task-chat-get';
import { taskChatList } from './task-chat-list';
import { taskChatMessages } from './task-chat-messages';
import { taskChatQueueUpdate } from './task-chat-queue-update';
import { taskChatRespond } from './task-chat-respond';
import { taskChatSend } from './task-chat-send';
import { taskChatWait } from './task-chat-wait';
import { taskHookList } from './task-hook-list';
import { taskHookPauseSet } from './task-hook-pause-set';

/** Callable task and chat tools for the selected host. */
export const HOST_TASK_TOOLS: readonly ToolDefinition[] = [
  taskList,
  taskGet,
  taskWait,
  taskCreate,
  taskUpdate,
  projectGroupList,
  taskCreateRefList,
  taskDelete,
  taskDiffGet,
  taskPullRequestGet,
  taskChatList,
  taskChatGet,
  taskChatCreate,
  taskChatUpdate,
  taskChatPluginsList,
  taskChatSend,
  taskChatQueueUpdate,
  taskChatMessages,
  taskChatWait,
  taskChatCancel,
  taskChatRespond,
  taskChatArchive,
  taskHookList,
  taskHookPauseSet,
];
