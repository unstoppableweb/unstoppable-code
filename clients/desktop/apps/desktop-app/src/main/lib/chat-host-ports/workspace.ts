import {
  installWorkspacePort,
  type ChatWorktreeRow,
  type WorkspacePort,
  type WorktreeListAuthority,
} from '@canopy/core-runtime/node/chat/host/workspace';
import * as chatArchives from '../chat-archives';
import * as codeReviewAdmission from '../code-review-storage-admission';
import type * as coworkWorkEntries from '../cowork-work-entries';
import * as paths from '../paths';
import * as resolveWorktree from '../resolve-worktree';
import * as workspacePersistence from '../workspace-persistence';

// Each member looks the desktop export up on every call, so old-path
// jest.mock and jest.spyOn keep working after a consumer moves.
// `refreshWorkEntrySummaryStamp` stays a dynamic import so cowork-work-entries
// is never loaded eagerly when the workspace port installer loads.
export const workspacePort: WorkspacePort = {
  toArchivedChatSummary: (...args) =>
    chatArchives.toArchivedChatSummary(...args),
  readChatArchivesFileForIndex: (...args) =>
    chatArchives.readChatArchivesFileForIndex(...args),
  resolveChatTabsFilePath: (...args) =>
    resolveWorktree.resolveChatTabsFilePath(...args),
  resolveChatArchivesFilePath: (...args) =>
    resolveWorktree.resolveChatArchivesFilePath(...args),
  resolveChatJournalFilePath: (...args) =>
    resolveWorktree.resolveChatJournalFilePath(...args),
  getDataDir: () => paths.getDataDir(),
  getWorktreeDir: (...args) => paths.getWorktreeDir(...args),
  getWorktreeDataDir: (...args) => paths.getWorktreeDataDir(...args),
  isWorkspaceWorktreeRecentlyRemoved: (...args) =>
    workspacePersistence.isWorkspaceWorktreeRecentlyRemoved(...args),
  resolveRegisteredChatWorktree: (...args) =>
    resolveWorktree.resolveRegisteredChatWorktree(...args),
  noteCodeReviewNamespaceEffect: (...args) =>
    codeReviewAdmission.noteCodeReviewNamespaceEffect(...args),
  ensureCodeReviewNamespaceQualification: (...args) =>
    codeReviewAdmission.ensureCodeReviewNamespaceQualification(...args),
  // Destructured so the lazy import binds only this non-writer export
  // (CAN-4727's Work Entry writer-caller ratchet).
  refreshWorkEntrySummaryStamp: (...args) =>
    import('../cowork-work-entries').then(({ refreshWorkEntrySummaryStamp }) =>
      refreshWorkEntrySummaryStamp(...args),
    ),
  // Zero-copy pass-through of the host's W5 worktree rows (CAN-9199 Q1).
  readWorkspaceWorktreesDetailed: (...args) =>
    workspacePersistence.readWorkspaceWorktreesDetailed(...args),
};

installWorkspacePort(workspacePort);

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Port<Member extends keyof WorkspacePort> = WorkspacePort[Member];
type HostQualificationFailure = InstanceType<
  typeof codeReviewAdmission.CodeReviewNamespaceQualificationError
>;
type PortQualificationFailure = NonNullable<
  Awaited<ReturnType<Port<'ensureCodeReviewNamespaceQualification'>>>
>;
type HostRefreshWorkEntrySummaryStamp =
  typeof coworkWorkEntries.refreshWorkEntrySummaryStamp;
type HostWorktreeListResult = Awaited<
  ReturnType<typeof workspacePersistence.readWorkspaceWorktreesDetailed>
>;
type PortWorktreeListResult = Awaited<
  ReturnType<Port<'readWorkspaceWorktreesDetailed'>>
>;

// The port's structural types must stay aligned with the host originals.
export type WorkspacePortTypesMatchTheHost = [
  Same<Port<'getDataDir'>, typeof paths.getDataDir>,
  Same<Port<'getWorktreeDir'>, typeof paths.getWorktreeDir>,
  Same<Port<'getWorktreeDataDir'>, typeof paths.getWorktreeDataDir>,
  Same<
    Port<'isWorkspaceWorktreeRecentlyRemoved'>,
    typeof workspacePersistence.isWorkspaceWorktreeRecentlyRemoved
  >,
  Same<
    Port<'resolveRegisteredChatWorktree'>,
    typeof resolveWorktree.resolveRegisteredChatWorktree
  >,
  Same<
    Port<'noteCodeReviewNamespaceEffect'>,
    typeof codeReviewAdmission.noteCodeReviewNamespaceEffect
  >,
  Same<
    Parameters<Port<'ensureCodeReviewNamespaceQualification'>>,
    Parameters<
      typeof codeReviewAdmission.ensureCodeReviewNamespaceQualification
    >
  >,
  Awaited<
    ReturnType<
      typeof codeReviewAdmission.ensureCodeReviewNamespaceQualification
    >
  > extends Awaited<ReturnType<Port<'ensureCodeReviewNamespaceQualification'>>>
    ? true
    : false,
  Same<PortQualificationFailure['code'], HostQualificationFailure['code']>,
  Same<PortQualificationFailure['reason'], HostQualificationFailure['reason']>,
  Same<
    Parameters<Port<'refreshWorkEntrySummaryStamp'>>,
    Parameters<HostRefreshWorkEntrySummaryStamp>
  >,
  Same<
    ReturnType<Port<'refreshWorkEntrySummaryStamp'>>,
    ReturnType<HostRefreshWorkEntrySummaryStamp>
  >,
  Same<
    Parameters<Port<'readWorkspaceWorktreesDetailed'>>,
    Parameters<typeof workspacePersistence.readWorkspaceWorktreesDetailed>
  >,
  HostWorktreeListResult extends PortWorktreeListResult ? true : false,
  Same<WorktreeListAuthority, workspacePersistence.WorktreeListAuthority>,
  Same<
    ChatWorktreeRow,
    Pick<
      HostWorktreeListResult['worktrees'][number],
      'uuid' | 'storageKey' | 'createdAt'
    >
  >,
] extends true[]
  ? true
  : never;
export const workspacePortTypesMatchTheHost: WorkspacePortTypesMatchTheHost = true;
