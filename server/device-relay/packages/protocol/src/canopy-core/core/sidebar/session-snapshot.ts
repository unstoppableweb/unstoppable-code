import { z } from 'zod';
import { BackgroundServiceStatusSchema } from '../../../remote-control/shell/background-service';
import { W5RecoveryStatusSchema } from '../../../remote-control/shell/w5-recovery';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CoreWorkspaceRecordsWorkspaceIdSchema } from '../workspaceRecords/registry';
import { SidebarGroupSchema } from './groups';

// Only these selectors cross IPC. The rest of the facts come from main's
// authenticated peer. Row references are offsets in this one read, never
// capabilities, persistent handles or indices into another request.
const id = z.string().min(1).max(512);
const selector = id.regex(/^[a-z0-9][a-z0-9-]*$/);
const row = z.int().min(0).max(99_999);
const text = z.string().max(65536);
const time = z.string().max(128);
const flag = z.boolean().optional();
const count = z.int().nonnegative().optional();

export const SessionSnapshotArgsSchema = z.strictObject({
  workspaceLocalId: CoreWorkspaceRecordsWorkspaceIdSchema.optional(),
  worktreeLocalId: selector.optional(),
  standaloneChatLocalId: selector.optional(),
  includeChatSummaries: flag,
  compactChats: flag,
  noticesOnly: flag,
});
const workspace = z.strictObject({
  localId: id,
  name: text,
  type: z.enum(['single-repo', 'multi-repo', 'cowork']),
  hidden: flag,
  placeholderProjectId: id.optional(),
});
const pair = z.strictObject({ workspaceLocalId: id, worktreeLocalId: id });
const worktree = z.strictObject({
  workspaceLocalId: id,
  localId: id,
  branch: text,
  hidden: flag,
  pipelineStatus: z
    .enum(['running', 'unseen', 'unseen-failure', 'paused'])
    .optional(),
  terminalStatus: z.enum(['running', 'unseen', 'unseen-failure']).optional(),
  scriptStatus: z.literal('running').optional(),
  hookStatus: z.literal('running').optional(),
  isRunningRun: flag,
});
const activityFields = {
  isStreaming: flag,
  lastActivityAt: time.optional(),
  backgroundTasks: count,
  awaitingApproval: flag,
  hasUnread: flag,
};
const chatFields = {
  localId: id,
  title: text,
  turnActive: flag,
  lastMessageAt: time.optional(),
  backgroundTasks: count,
  awaitingApproval: flag,
  hasUnread: flag,
};
const summary = z.strictObject({
  ...chatFields,
  scope: z.enum(['worktree', 'standalone', 'app_advisor']),
  chatId: id,
  workspaceLocalId: id.optional(),
  worktreeLocalId: id.optional(),
  backgroundDelegations: count,
  codexPersistentAvailable: z.literal(true).optional(),
});
const standalone = z.strictObject({
  ...chatFields,
  projectLocalId: id,
  workEntryId: id.optional(),
  archived: flag,
  runningTurnId: id.optional(),
});
const chats = z.strictObject({
  activity: z.array(pair.extend(activityFields)).max(100000),
  summaries: z
    .array(
      z.strictObject({ target: pair, summaries: z.array(summary).max(100000) }),
    )
    .max(100000),
  standalone: z.array(standalone).max(100000),
});
const catalog = z.strictObject({
  models: z
    .array(
      z.strictObject({
        id,
        label: text,
        available: z.boolean(),
        kind: z.enum(['model', 'agent']),
        provider: z.enum([
          'claude',
          'codex',
          'ollama',
          'cursor',
          'opencode',
          'copilot',
          'antigravity',
          'unknown',
        ]),
        codexPersistentAvailable: flag,
      }),
    )
    .max(10000),
  availability: z.strictObject({
    claude: flag,
    codex: flag,
    ollama: flag,
    cursor: flag,
    copilot: flag,
    antigravity: flag,
    opencode: flag,
  }),
});
const shared = {
  catalog: catalog.optional(),
  appAdvisorItemGroups: z
    .array(
      SidebarGroupSchema.extend({
        name: text,
        emptyAnchorId: id.optional(),
        memberIds: z.array(id).max(100000),
        keepWhenEmpty: flag,
        labelHidden: flag,
      }),
    )
    .max(10000)
    .optional(),
  w5Recovery: W5RecoveryStatusSchema.optional(),
  backgroundService: BackgroundServiceStatusSchema.optional(),
};
export const SessionSnapshotParamsSchema = z
  .strictObject({
    args: SessionSnapshotArgsSchema.omit({ noticesOnly: true }),
    workspaces: z.array(workspace).max(100000),
    worktrees: z.array(worktree).max(100000),
    chats,
    ...shared,
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  })
  .refine(
    (value) =>
      value.chats.summaries.reduce(
        (total, batch) => total + batch.summaries.length,
        0,
      ) <= 100000,
  );

const revision = z.int().nonnegative();
export const SessionSnapshotResultSchema = z.strictObject({
  revision,
  compactChats: z.boolean(),
  workspaces: z.array(workspace.extend({ row })).max(100000),
  worktrees: z.array(worktree.extend({ row, ...activityFields })).max(100000),
  chatSummaries: z.array(summary.extend({ row, batch: row })).max(100000),
  standaloneChats: z.array(standalone.extend({ row })).max(100000),
  ...shared,
});
export type SessionSnapshotParams = z.output<
  typeof SessionSnapshotParamsSchema
>;
export type SessionSnapshotResult = z.output<
  typeof SessionSnapshotResultSchema
>;
export const SESSION_SNAPSHOT_GRANT = 'core.sidebar.session.relay';
const common = {
  plane: 'core',
  domain: 'sidebar',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  requiredGrants: [SESSION_SNAPSHOT_GRANT],
  error: inherentOperationErrorSchema(['core.sidebar.session.unavailable']),
} as const;
export const CORE_SESSION_SNAPSHOT_QUERIES = defineCanopyQueryRegistry('core', {
  'core.sidebar.session.snapshot': defineCanopyQuery({
    ...common,
    params: SessionSnapshotParamsSchema,
    result: SessionSnapshotResultSchema,
  }),
});
export const CORE_SESSION_SNAPSHOT_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.sidebar.session.invalidate': defineCanopyInstruction({
      ...common,
      params: z.strictObject({
        _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ type: z.literal('stale'), revision }),
    }),
  });
