import type { RemoteControlChatMessage } from '../remote-control/shell';

export const RUNS_API_VERSION = 3;

export const RUN_SHARE_SCOPES = ['private', 'team', 'organization'] as const;
export type RunShareScope = (typeof RUN_SHARE_SCOPES)[number];

export interface SharedRunMetadata {
  externalId: string;
  teamId?: string;
  teamName?: string;
  organizationId?: string;
  organizationName?: string;
  shareScope: RunShareScope;
  sharedAt: string;
  commentRevision?: number;
  unreadCommentCount?: number;
}

export const MAX_SHARED_RUN_DIFF_BYTES = 5 * 1024 * 1024;

export const MAX_SHARED_RUN_CLIENT_ID_LENGTH = 128;

export const MAX_SHARED_RUN_TITLE_LENGTH = 256;

export const MAX_SHARED_RUN_SUMMARY_BYTES = 32 * 1024;

export const MAX_SHARED_RUN_COMMENT_THREADS = 1000;

export const MAX_SHARED_RUN_COMMENTS_PER_THREAD = 500;

export const MAX_SHARED_RUN_COMMENT_BODY_LENGTH = 16_384;

export const MAX_SHARED_RUN_COMMENT_ANCHOR_MESSAGE_ID_LENGTH = 512;

export type SharedRunCommentAnchor =
  | { kind: 'run' }
  | { kind: 'message'; messageId: string };

export type SharedRunCommentAnchorState = 'matched' | 'orphaned';

export type SharedRunCommentThreadStatus = 'open' | 'resolved';

export interface SharedRunCommentAuthor {
  userId: string;
  displayName: string | null;
  image: string | null;
}

export interface SharedRunComment {
  id: string;
  author: SharedRunCommentAuthor;
  body: string;
  createdAt: string;
}

export interface SharedRunCommentThread {
  id: string;
  status: SharedRunCommentThreadStatus;
  anchor: SharedRunCommentAnchor;
  anchorState: SharedRunCommentAnchorState;
  createdAt: string;
  comments: SharedRunComment[];
}

export interface SharedRunCommentCreateRequest {
  body: string;
  anchor?: SharedRunCommentAnchor;
}

export interface SharedRunCommentReplyRequest {
  body: string;
}

export interface SharedRunCommentStatusRequest {
  status: SharedRunCommentThreadStatus;
}

export interface SharedRunRollup {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  totalCostUsd: number;
  toolUseCount: number;
  turnCount: number;
  durationMs?: number;
  provider: string;
  model?: string;
  status: string;
}

export interface SharedRunCreateRequest {
  clientLocalRunId: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  clientChatId: string;
  shareScope: RunShareScope;
  teamId?: string;
  organizationId?: string;
  preserveExistingOwner?: boolean;
  title: string;
  summary: string;
  rollup: SharedRunRollup;
  diff: string;
  turnRangeStartClientTurnId?: string;
  turnRangeEndClientTurnId?: string;
}

export interface SharedRunAuthor {
  name: string;
  image: string | null;
  userId: string | null;
}

export interface SharedRunRef {
  externalId: string;
  shareScope: RunShareScope;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface SharedRunSummary {
  id: string;
  title: string;
  shareScope: RunShareScope;
  status: string;
  provider: string;
  model: string | null;
  turnCount: number;
  toolUseCount: number;
  totalCostUsd: number | null;
  durationMs: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface SharedRunTranscriptTurn {
  text: string;
  startedAt: string;
  rollup: SharedRunTurnRollup;
}

export interface SharedRunTurnRollup {
  status: string;
  provider: string;
  model: string | null;
  label: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  totalCostUsd: number | null;
  toolUseCount: number;
  durationMs: number | null;
}

export interface SharedRunPlan {
  externalId: string;
  clientPlanId: string;
  title: string;
  content: string;
  reviewStatus: string;
  planVersion?: number;
  summary?: string;
  createdAt: string;
}

export interface SharedRunDetail extends SharedRunRef {
  clientChatId: string;
  summary: string;
  transcript: SharedRunTranscriptTurn[];
  messages: RemoteControlChatMessage[];
  diff: string;
  rollup: SharedRunRollup;
  author: SharedRunAuthor;
  organizationId: string | null;
  plans: SharedRunPlan[];
  commentThreads: SharedRunCommentThread[];
  commentRevision: number;
  viewerUserId: string | null;
}

export type SharedRunViewer = SharedRunDetail;

export const SHARED_RUN_COMMENTS_VIEW = 'comments';

export const SHARED_RUN_COMMENT_ANCHOR_PREVIEW_LENGTH = 256;

export interface SharedRunCommentsView {
  messages: { messageId: string; text: string }[];
  commentThreads: SharedRunCommentThread[];
  commentRevision: number;
  viewerUserId: string | null;
  author: Pick<SharedRunAuthor, 'userId'>;
}

export function sharedRunCommentAnchorPreview(text: string): string {
  let preview = '';
  let gap = false;
  for (const char of text) {
    if (/\s/.test(char)) {
      gap = preview.length > 0;
      continue;
    }
    const next = gap ? ` ${char}` : char;
    if (preview.length + next.length > SHARED_RUN_COMMENT_ANCHOR_PREVIEW_LENGTH)
      break;
    preview += next;
    gap = false;
  }
  return preview;
}

export interface SharedRunUnshareResult {
  unshared: boolean;
  externalId: string;
}

export const SHARED_RUN_PACKAGE_VERSION = 2;

export interface SharedRunPackage {
  packageVersion: number;
  generatedAt: string;
  run: SharedRunDetail;
}
