import type { ToolDefinition } from '../types';
import { workFeedEntryGet, workFeedSearch } from './work/feed-tools';
import {
  workSharedContainerGet,
  workSharedContainersList,
} from './work/container-tools';
import { workPlansList } from './work/plans-list';
import { workCommentsList, workPlanGet, workRunGet } from './work/read-tools';
import { workCommentCreate, workCommentResolve } from './work/comment-writes';

export const WORK_TOOLS: readonly ToolDefinition[] = [
  workFeedSearch,
  workFeedEntryGet,
  workPlansList,
  workPlanGet,
  workRunGet,
  workCommentsList,
  workCommentCreate,
  workCommentResolve,
  workSharedContainersList,
  workSharedContainerGet,
];
