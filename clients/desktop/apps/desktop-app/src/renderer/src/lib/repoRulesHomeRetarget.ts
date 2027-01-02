import type { AppAdvisorRepoRulesModalSource } from '@canopy/desktop-shared/types';
import type { RepoRulesStatus } from '@canopy/protocol/repo-rules';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { getHomeScope } from '@/components/home/homeScope';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

const RETARGETING_SOURCES: ReadonlySet<AppAdvisorRepoRulesModalSource> =
  new Set<AppAdvisorRepoRulesModalSource>([
    'first-run-import',
    'import-results',
  ]);

export interface RepoRulesReviewOrigin {
  readonly source: AppAdvisorRepoRulesModalSource;
  readonly accountEpoch: number;
  readonly contextRevision: number;
  readonly contextKey: string;
  readonly selectionGeneration: number;
}

export function captureRepoRulesReviewOrigin(
  source: AppAdvisorRepoRulesModalSource,
): RepoRulesReviewOrigin {
  const context = useWorkspaceContextStore.getState();
  return {
    source,
    accountEpoch: context.accountEpoch,
    contextRevision: context.state.revision,
    contextKey: serializeWorkspaceContext(context.state.context),
    selectionGeneration:
      useHomeComposerStore.getState().workspaceSelectionGeneration,
  };
}

export interface RetargetComposerState {
  readonly text: string;
  readonly fileReferences: readonly unknown[];
  readonly attachments: readonly unknown[];
  readonly pendingAttachmentImportIds: readonly unknown[];
  readonly scheduledSendDraft: { readonly runAt: string } | null;
  readonly isSending: boolean;
  readonly workspaceSelectionExplicit: boolean;
}

export function isHomeComposerRetargetable(
  composer: RetargetComposerState,
): boolean {
  return (
    composer.text.trim() === '' &&
    composer.fileReferences.length === 0 &&
    composer.attachments.length === 0 &&
    composer.pendingAttachmentImportIds.length === 0 &&
    composer.scheduledSendDraft === null &&
    !composer.isSending &&
    !composer.workspaceSelectionExplicit
  );
}

function isOriginCurrent(origin: RepoRulesReviewOrigin): boolean {
  const context = useWorkspaceContextStore.getState();
  return (
    context.accountEpoch === origin.accountEpoch &&
    context.state.revision === origin.contextRevision &&
    serializeWorkspaceContext(context.state.context) === origin.contextKey &&
    useHomeComposerStore.getState().workspaceSelectionGeneration ===
      origin.selectionGeneration
  );
}

function isWorkspaceAvailable(workspaceId: string): boolean {
  const project = useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === workspaceId);
  return (
    project !== undefined &&
    project.type !== 'cowork' &&
    getHomeScope().isInScope(workspaceId)
  );
}

export function retargetHomeAfterRepoRulesApplied(
  origin: RepoRulesReviewOrigin,
  result: { readonly workspaceId: string; readonly status: RepoRulesStatus },
): boolean {
  if (!RETARGETING_SOURCES.has(origin.source)) return false;
  if (!result.status.enabled) return false;
  if (!isOriginCurrent(origin)) return false;
  const composer = useHomeComposerStore.getState();
  if (!isHomeComposerRetargetable(composer)) return false;
  if (!isWorkspaceAvailable(result.workspaceId)) return false;
  if (composer.workspaceId === result.workspaceId) {
    composer.advanceWorkspaceSelectionGeneration();
    return false;
  }
  composer.selectWorkspace(result.workspaceId, {
    explicit: false,
    keepBotTarget: true,
  });
  return true;
}
