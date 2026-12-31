import type {
  PublicationCommentListResult,
  PublicationCommentMutationResult,
  SharedRunCommentState,
} from '@canopy/protocol/canopy-core';
import type { AgentJson } from '../../response';
import type { AgentActionCatalogEntry } from '../../catalog/types';
import {
  agentActionFingerprint,
  agentActionIdempotencyKey,
  agentActionResult,
  missingScopeResponse,
  portErrorResponse,
} from '../../action-support';
import {
  defineAgentActionFamily,
  type AgentActionCall,
  type AgentActionDispatchOutput,
  type AgentActionFamily,
  type AgentActionFamilyJsonSchema,
} from '../../surface/family';
import {
  SHARED_RUN_COMMENT_ACTION_TYPES,
  sharedRunCommentActionSchema,
  type SharedRunCommentWrite,
} from './actions';

export {
  SHARED_RUN_COMMENT_ACTION_TYPES,
  sharedRunCommentActionSchema,
  type SharedRunCommentAction,
  type SharedRunCommentWrite,
} from './actions';

export interface SharedRunCommentChat {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface AgentSharedRunCommentsPort<H> {
  list(
    chat: SharedRunCommentChat,
    call: AgentActionCall<H>,
  ): Promise<PublicationCommentListResult>;
  write(
    chat: SharedRunCommentChat,
    request: SharedRunCommentWrite,
    idempotencyKey: string,
    call: AgentActionCall<H>,
  ): Promise<PublicationCommentMutationResult>;
}

export function createSharedRunCommentsActionFamily<H>(options: {
  port: AgentSharedRunCommentsPort<H>;
}): AgentActionFamily<H> {
  return defineAgentActionFamily({
    id: 'shared-run-comments',
    types: SHARED_RUN_COMMENT_ACTION_TYPES,
    actionSchema: sharedRunCommentActionSchema,
    supportedTypes: () => SHARED_RUN_COMMENT_ACTION_TYPES,
    catalog: sharedRunCommentActionCatalog,
    dispatchJsonSchema: sharedRunCommentDispatchJsonSchema,
    dispatch: async (action, call): Promise<AgentActionDispatchOutput> => {
      if (!call.scope) return missingScopeResponse(call, action.type);
      const chat = {
        projectId: call.scope.workspaceId,
        worktreeId: call.scope.worktreeId,
        chatId: call.scope.chatId,
      };
      try {
        const result =
          action.type === 'shared_run.comment.list'
            ? await options.port.list(chat, call)
            : await options.port.write(
                chat,
                action,
                writeKey(action, call),
                call,
              );
        const bounded =
          action.type === 'shared_run.comment.list'
            ? action.threadId === undefined
              ? withinBudget(result)
              : oneThread(result, action.threadId)
            : withinBudget(
                result,
                action.type === 'shared_run.comment.create'
                  ? createdThread(result.comments, action.body)
                  : action.threadId,
              );
        return agentActionResult(call, action.type, bounded, [
          'body',
          'anchorText',
          'messageId',
          'displayName',
          'image',
        ]);
      } catch (error) {
        return portErrorResponse(call, action.type, error);
      }
    },
  });
}

export const SHARED_RUN_COMMENT_RESULT_BUDGET = 100_000;

type CommentResult =
  | PublicationCommentListResult
  | PublicationCommentMutationResult;
type CommentThread = SharedRunCommentState['commentThreads'][number];

const size = (value: unknown): number => JSON.stringify(value).length;

const stub = (
  thread: CommentThread,
): { id: string; status: string; commentCount: number } => ({
  id: thread.id,
  status: thread.status,
  commentCount: thread.comments.length,
});

function newestComments(
  thread: CommentThread,
  budget: number,
): { thread: CommentThread; omitted: number } {
  let left = budget - size({ ...thread, comments: [] });
  const comments: CommentThread['comments'] = [];
  for (const comment of [...thread.comments].reverse()) {
    const cost = size(comment) + (comments.length > 0 ? 1 : 0);
    if (cost > left) break;
    left -= cost;
    comments.unshift(comment);
  }
  return {
    thread: { ...thread, comments },
    omitted: thread.comments.length - comments.length,
  };
}

function createdThread(
  state: SharedRunCommentState | null,
  body: string,
): string | undefined {
  return [...(state?.commentThreads ?? [])]
    .reverse()
    .find((thread) => thread.comments[0]?.body === body)?.id;
}

function withinBudget(result: CommentResult, keep?: string): AgentJson {
  const state: SharedRunCommentState | null = result.comments;
  if (!state) return { ...result };
  let room =
    SHARED_RUN_COMMENT_RESULT_BUDGET - size(state.commentThreads.map(stub));
  const kept = new Map<string, CommentThread>();
  const unlisted = new Set<string>();
  let omittedCommentCount = 0;
  const written = state.commentThreads.find((thread) => thread.id === keep);
  const floor = written
    ? size({ ...written, comments: written.comments.slice(-1) }) -
      size(stub(written))
    : 0;
  for (const thread of state.commentThreads) {
    if (room >= floor) break;
    if (thread === written) continue;
    room += size(stub(thread)) + 1;
    unlisted.add(thread.id);
  }
  if (written) {
    const trimmed = newestComments(written, room + size(stub(written)));
    room -= size(trimmed.thread) - size(stub(written));
    kept.set(written.id, trimmed.thread);
    omittedCommentCount = trimmed.omitted;
  }
  for (const thread of [...state.commentThreads].reverse()) {
    const extra = size(thread) - size(stub(thread));
    if (kept.has(thread.id) || unlisted.has(thread.id) || extra > room)
      continue;
    room -= extra;
    kept.set(thread.id, thread);
  }
  const omittedThreads = state.commentThreads
    .filter((thread) => !kept.has(thread.id) && !unlisted.has(thread.id))
    .map(stub);
  return {
    ...result,
    comments: {
      ...state,
      commentThreads: state.commentThreads.flatMap((thread) => {
        const shown = kept.get(thread.id);
        return shown ? [shown] : [];
      }),
    },
    ...(omittedThreads.length > 0 ? { omittedThreads } : {}),
    ...(omittedCommentCount > 0 ? { omittedCommentCount } : {}),
    ...(unlisted.size > 0 ? { omittedThreadCount: unlisted.size } : {}),
  };
}

function oneThread(result: CommentResult, threadId: string): AgentJson {
  const state: SharedRunCommentState | null = result.comments;
  if (!state) return { ...result };
  const thread = state.commentThreads.find((each) => each.id === threadId);
  if (!thread) return { ...result, comments: { ...state, commentThreads: [] } };
  const trimmed = newestComments(thread, SHARED_RUN_COMMENT_RESULT_BUDGET);
  return {
    ...result,
    comments: { ...state, commentThreads: [trimmed.thread] },
    ...(trimmed.omitted > 0 ? { omittedCommentCount: trimmed.omitted } : {}),
  };
}

function writeKey<H>(
  action: SharedRunCommentWrite,
  call: AgentActionCall<H>,
): string {
  const keyed = call.toolUseIdStable ? { ...call, turnKey: 'any-turn' } : call;
  return `${agentActionIdempotencyKey(action.type, keyed, action)}:${agentActionFingerprint(action)}`;
}

const SHARED_RUN_KEYWORDS = [
  'shared run',
  'share',
  'comment',
  'comments',
  'thread',
  'feedback',
  'review',
];

const WRITE_NOTES = [
  "Writes go through this chat's approval check, as every tool does: its mode and its saved and session rules apply, so a Full Access chat posts without asking and an Ask chat shows a card. With no chat window open the write waits or is refused, as any tool's would. A declined or denied write answers authorization_conflict: this call sent nothing, but an earlier attempt of the same call may already have posted, so list the comments before posting again with a new call.",
  'Posts as the signed-in person. Anyone the run is shared with can read it.',
  'invalid_target: this chat is not shared, or its shared run takes no comments. Nothing was posted.',
  'quota_exceeded: the run or thread holds the most comments allowed. Do not retry.',
  'surface_unavailable with retryable false: the request was sent and may have posted. List the comments (shared_run.comment.list with the threadId for a reply or update) before trying again.',
  "The result is the run's comment state, within the same 100,000-character budget as shared_run.comment.list. It always includes the thread written, with at least its newest comment, and with its newest comments when it alone is too big (omittedCommentCount says how many older ones were left out).",
];

export function sharedRunCommentActionCatalog(): readonly AgentActionCatalogEntry[] {
  return [
    {
      type: 'shared_run.comment.list',
      category: 'sharing',
      summary:
        "Read the comment threads on this chat's shared run: each thread's status, anchor and comments, and the revision the person last saw. comments is null when the chat is not shared.",
      fields: [
        {
          name: 'threadId',
          type: 'string',
          required: false,
          description:
            'Only this thread, from an earlier list: its newest comments within the budget.',
        },
      ],
      example: { type: 'shared_run.comment.list' },
      keywords: [...SHARED_RUN_KEYWORDS, 'list', 'read', 'unread'],
      notes: [
        "Only the calling chat's own shared run. A thread's anchorState orphaned means the message it named is gone.",
        'A result carries at most 100,000 characters of threads, newest first, in order. omittedThreads lists each thread that did not fit (id, status, commentCount); read one with threadId. When even that list would pass the budget, its oldest entries are left out and omittedThreadCount says how many. The comments panel shows them all.',
        'With threadId, the result holds only that thread, or none when the run has no such thread. A thread over the budget keeps its newest comments; omittedCommentCount says how many older ones did not fit.',
      ],
    },
    {
      type: 'shared_run.comment.create',
      category: 'sharing',
      summary:
        "Start a comment thread on this chat's shared run, on the whole run or on one transcript message.",
      fields: [
        {
          name: 'body',
          type: 'string',
          required: true,
          description:
            'The comment, at most 16,384 characters, with a non-whitespace character.',
        },
        {
          name: 'anchor',
          type: 'object',
          required: false,
          description:
            '{ kind: "run" } (the default) or { kind: "message", messageId } for one transcript message.',
        },
      ],
      example: {
        type: 'shared_run.comment.create',
        body: 'The fix is in; please re-check the last step.',
      },
      keywords: [...SHARED_RUN_KEYWORDS, 'create', 'post', 'start thread'],
      notes: WRITE_NOTES,
    },
    {
      type: 'shared_run.comment.reply',
      category: 'sharing',
      summary: "Reply to a comment thread on this chat's shared run.",
      fields: [
        {
          name: 'threadId',
          type: 'string',
          required: true,
          description: 'The thread id from shared_run.comment.list.',
        },
        {
          name: 'body',
          type: 'string',
          required: true,
          description:
            'The reply, at most 16,384 characters, with a non-whitespace character.',
        },
      ],
      example: {
        type: 'shared_run.comment.reply',
        threadId: 'web:3f2a9c1e-0b7d-4e55-9a51-6c1d2e3f4a5b',
        body: 'Done in the latest turn.',
      },
      keywords: [...SHARED_RUN_KEYWORDS, 'reply', 'respond', 'answer'],
      notes: WRITE_NOTES,
    },
    {
      type: 'shared_run.comment.update',
      category: 'sharing',
      summary: "Resolve or reopen a comment thread on this chat's shared run.",
      fields: [
        {
          name: 'threadId',
          type: 'string',
          required: true,
          description: 'The thread id from shared_run.comment.list.',
        },
        {
          name: 'status',
          type: 'string',
          required: true,
          description: 'open or resolved.',
        },
      ],
      example: {
        type: 'shared_run.comment.update',
        threadId: 'web:3f2a9c1e-0b7d-4e55-9a51-6c1d2e3f4a5b',
        status: 'resolved',
      },
      keywords: [...SHARED_RUN_KEYWORDS, 'resolve', 'reopen', 'status'],
      notes: WRITE_NOTES,
    },
  ];
}

const BODY: AgentActionFamilyJsonSchema['properties'][string] = {
  type: 'string',
  maxLength: 16_384,
  pattern: '\\S',
};

export const sharedRunCommentDispatchJsonSchema: AgentActionFamilyJsonSchema = {
  properties: {
    body: BODY,
    anchor: {
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: {
        kind: { type: 'string', enum: ['run', 'message'] },
        messageId: { type: 'string', minLength: 1, maxLength: 512 },
      },
    },
    threadId: {
      type: 'string',
      minLength: 1,
      maxLength: 128,
      pattern: '^[A-Za-z0-9:_-]+$',
    },
    status: { type: 'string', enum: ['open', 'resolved'] },
  },
  allOf: [
    {
      if: { properties: { type: { const: 'shared_run.comment.create' } } },
      then: { required: ['body'] },
    },
    {
      if: { properties: { type: { const: 'shared_run.comment.reply' } } },
      then: { required: ['threadId', 'body'] },
    },
    {
      if: { properties: { type: { const: 'shared_run.comment.update' } } },
      then: { required: ['threadId', 'status'] },
    },
  ],
};
