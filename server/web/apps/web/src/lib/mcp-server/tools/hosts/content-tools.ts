import type { ToolDefinition } from '../../types';
import { fileList } from './file-list';
import { fileRead } from './file-read';
import { taskChatDeliverableGet } from './task-chat-deliverable-get';
import { taskChatDeliverableList } from './task-chat-deliverable-list';
import { planList } from './plan-list';
import { planGet } from './plan-get';
import { pipelineList } from './pipeline-list';
import { pipelineRun } from './pipeline-run';
import { pipelineRunCancel } from './pipeline-run-cancel';
import { pipelineRunGet } from './pipeline-run-get';

export const HOST_CONTENT_TOOLS: readonly ToolDefinition[] = [
  fileList,
  fileRead,
  taskChatDeliverableList,
  taskChatDeliverableGet,
  planList,
  planGet,
  pipelineList,
  pipelineRunGet,
  pipelineRun,
  pipelineRunCancel,
];
