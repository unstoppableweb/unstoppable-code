import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  COWORK_HOME_WORKTREE_ID,
  type AppAdvisorAction,
  type AppAdvisorActionResponse,
} from '@canopy/desktop-shared/types';
import {
  BOT_SHARE_NEEDS_THIS_COMPUTER,
  sharingOpenDialogSchema,
  type SharingArtifactAgentTarget,
  type SharingArtifactResolvedTarget,
} from '@canopy/desktop-shared/lib/sharing-action-schema';
import { isVisualId } from '@canopy/agent-transcript/lib/visual-ref';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import {
  getSessionInterfaceToolRegistry,
  interfaceToolAudience,
} from '@canopy/desktop-shared/node/agent/interface-tool-binding';
import { presentAppAdvisorAction } from '../app-advisor/presentation-tools';
import { isPresentationDeferred } from '../app-advisor/presentation-held-back';
import { resolveRemoteControlChatAssetFileTarget } from '../services/files-service';
import { getWorkspaceType } from '../lib/workspace-registry';
import { findSharedArtifactVisual } from '../shared-artifacts/chat-visuals';
import { sharedArtifactsEnabled } from '../shared-artifacts/gate';
import { sharedArtifactDefaultTitle } from '../shared-artifacts/prepare';
import { confirmSharedArtifactSource } from '../shared-artifacts/worker-sources';
import { SharedArtifactHostedError } from '../shared-artifacts/hosted-client';
import { getAgentShareRegistry } from '../shared-artifacts/agent-shares';
import type { WorktreeActionRuntime } from './worktree-actions';

const SHARE_REQUESTED = 'Share dialog requested; the user confirms in the app.';
const BOT_SHARE_REQUESTED =
  'Share dialog requested for this Bot. The user chooses who can see it and confirms in the app; nothing is shared until they do.';
const ARTIFACT_SHARE_REQUESTED =
  'Share dialog requested. The user chooses who can see the artifact and confirms in the app; nothing is published until they do. If they share or stop sharing, the outcome and any link are posted to this chat.';

type ArtifactResolution =
  | { readonly ok: true; readonly target: SharingArtifactResolvedTarget }
  | { readonly ok: false; readonly message: string };

function refused(message: string): ArtifactResolution {
  return { ok: false, message };
}

/**
 * The worktree file root that holds `path`, by the files service's lookup,
 * and whether it is a folder. The root itself is returned with an empty
 * `relativePath` so a caller can refuse it by name (CAN-8079, R4).
 */
async function workspaceFileLocator(
  runtime: ArtifactSourceScope,
  path: string,
): Promise<
  | { fileRootLocalId: string; relativePath: string; isDirectory: boolean }
  | undefined
> {
  const candidate = isAbsolute(path) ? path : resolve(runtime.cwd, path);
  let candidateReal: string;
  try {
    candidateReal = await realpath(candidate);
  } catch {
    return undefined;
  }
  const scope = {
    projectId: runtime.projectId,
    worktreeId: runtime.worktreeId,
  };
  const root =
    (await resolveRemoteControlChatAssetFileTarget({
      ...scope,
      path: candidateReal,
    })) ??
    (await resolveRemoteControlChatAssetFileTarget({
      ...scope,
      path: candidate,
    }));
  if (!root) return undefined;
  const inside = relative(await realpath(root.absolutePath), candidateReal);
  const isDirectory = (await stat(candidateReal)).isDirectory();
  if (inside === '')
    return isDirectory
      ? { fileRootLocalId: root.repoId, relativePath: '', isDirectory }
      : undefined;
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    return undefined;
  return {
    fileRootLocalId: root.repoId,
    relativePath: inside.split(sep).join('/'),
    isDirectory,
  };
}

/** Why a folder can't be shared as a site, for the agent. */
function siteFolderRefusal(error: unknown): string {
  if (
    error instanceof SharedArtifactHostedError &&
    error.detail === 'entryMissing'
  )
    return 'That folder has no index.html at its top level. A site folder needs index.html; share a folder that has one, or a single file.';
  return 'That folder cannot be shared as a site. Share a folder from this workspace that has index.html at its top level.';
}

/**
 * CAN-8018: an agent's artifact target, resolved with the calling chat's
 * trusted scope, never with tool input. A visual must be one this chat
 * showed; a file must resolve inside this worktree's file roots and map to
 * a supported kind. Main stages, uploads and publishes nothing here.
 */
async function resolveArtifactTarget(
  target: SharingArtifactAgentTarget,
  runtime: WorktreeActionRuntime,
): Promise<ArtifactResolution> {
  // A chat driven from another computer, or a session with no person at
  // this computer's main window, has nobody to confirm the dialog.
  if (interfaceToolAudience(runtime.chatId) !== undefined)
    return refused(
      'Sharing as an artifact needs the person at this computer. Ask from a chat in the main app window on this computer.',
    );
  if (!(await sharedArtifactsEnabled()))
    return refused(
      'Sharing as an artifact is not available. The person must be signed in and have shared artifacts turned on.',
    );
  const resolved = await resolveArtifactAgentSource(target.source, runtime);
  if (!resolved.ok) return refused(resolved.message);
  // The agent's title (CAN-8230) is a suggestion the person can change; it
  // wins over the file name and the page's <title>.
  const suggested =
    target.title === undefined
      ? undefined
      : sharedArtifactDefaultTitle(target.title);
  return {
    ok: true,
    target: {
      kind: 'artifact',
      source: resolved.source,
      title: suggested ?? resolved.title,
      ...(suggested === undefined ? {} : { titleSuggested: true }),
    },
  };
}

/** The chat and workspace an agent's artifact source resolves in. */
export type ArtifactSourceScope = Pick<
  WorktreeActionRuntime,
  'projectId' | 'worktreeId' | 'chatId' | 'cwd' | 'pipelineExecutionId'
>;

/**
 * The scope a workspace file or folder source resolves in (CAN-10634). A
 * project-folder workflow run has no worktree, so its agent's calls borrow
 * the execution id as their worktree (`attemptRouteScope` in
 * pipeline-ledger.ts). In a Cowork project that folder is the project's home,
 * the scope the files service and the daemon's confined source reads both
 * accept; every other scope, a real work entry or worktree included, is its
 * own, so it still resolves only its own roots. A registered Cowork project
 * only: the legacy standalone-chat sentinel, which `isCoworkWorkspace` also
 * answers for, is no project folder.
 */
function workspaceSourceScope(
  runtime: ArtifactSourceScope,
): ArtifactSourceScope {
  return runtime.pipelineExecutionId !== undefined &&
    runtime.worktreeId === runtime.pipelineExecutionId &&
    getWorkspaceType(runtime.projectId) === 'cowork'
    ? { ...runtime, worktreeId: COWORK_HOME_WORKTREE_ID }
    : runtime;
}

export type ArtifactAgentSourceResolution =
  | {
      readonly ok: true;
      readonly source: SharedArtifactSource;
      readonly title: string;
    }
  | { readonly ok: false; readonly message: string };

/**
 * An agent's artifact source, resolved with the calling chat's trusted scope,
 * never with tool input (CAN-8018; shared with `shared_artifact.republish`,
 * CAN-8019, and `shared_artifact.publish`). A visual must be one this chat showed. A file path, absolute or
 * relative to the chat's directory, must resolve with symlinks followed
 * inside one of this worktree's file roots, and map to a supported kind; an
 * absolute or `..` path outside them, or a symlink that leaves them, is
 * refused. A path that resolves to a folder is a site folder (CAN-8079): it
 * needs a top-level `index.html` and can't be the root itself. Nothing is
 * read beyond the check; preparation then reads the file or pages confined
 * to the root or folder and inlines only files inside them.
 */
export async function resolveArtifactAgentSource(
  agentSource: SharingArtifactAgentTarget['source'],
  runtime: ArtifactSourceScope,
): Promise<ArtifactAgentSourceResolution> {
  const refusedSource = (message: string): ArtifactAgentSourceResolution => ({
    ok: false,
    message,
  });
  if (agentSource.type === 'visual') {
    const { visualId } = agentSource;
    if (!isVisualId(visualId))
      return refusedSource(
        'Use the visual id ShowVisual returned in this chat (vis_…).',
      );
    const found = await findSharedArtifactVisual(
      { projectId: runtime.projectId, worktreeId: runtime.worktreeId },
      runtime.chatId,
      { visualId },
    );
    if (!found)
      return refusedSource(
        'That visual is not in this chat. Share a visual this chat showed.',
      );
    const title = sharedArtifactDefaultTitle(found.reference.title);
    if (!title) return refusedSource('That visual cannot be shared.');
    return {
      ok: true,
      source: {
        type: 'chatVisual',
        projectId: runtime.projectId,
        worktreeId: runtime.worktreeId,
        chatId: runtime.chatId,
        messageId: found.messageId,
        toolUseId: found.toolUseId,
      },
      title,
    };
  }
  const scope = workspaceSourceScope(runtime);
  const locator = await workspaceFileLocator(scope, agentSource.path).catch(
    () => undefined,
  );
  if (!locator)
    return refusedSource(
      'That file is not inside this workspace. Share a file or folder from the current workspace.',
    );
  if (locator.isDirectory) {
    if (locator.relativePath === '')
      return refusedSource(
        "The workspace root can't be shared as a site. Put the site's pages in a folder inside the workspace and share that folder.",
      );
    const folderSource: Extract<
      SharedArtifactSource,
      { type: 'workspaceFolder' }
    > = {
      type: 'workspaceFolder',
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      fileRootLocalId: locator.fileRootLocalId,
      relativePath: locator.relativePath,
    };
    try {
      await confirmSharedArtifactSource(folderSource);
    } catch (error) {
      return refusedSource(siteFolderRefusal(error));
    }
    const folderTitle = sharedArtifactDefaultTitle(
      basename(locator.relativePath),
    );
    if (!folderTitle) return refusedSource('That folder cannot be shared.');
    return { ok: true, source: folderSource, title: folderTitle };
  }
  const source: Extract<SharedArtifactSource, { type: 'workspaceFile' }> = {
    type: 'workspaceFile',
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    fileRootLocalId: locator.fileRootLocalId,
    relativePath: locator.relativePath,
  };
  try {
    await confirmSharedArtifactSource(source);
  } catch {
    return refusedSource(
      'That file cannot be shared as an artifact. Share an HTML, Markdown, image (PNG, JPEG, GIF, WebP or SVG) or PDF file, or a folder with index.html, from this workspace.',
    );
  }
  const title = sharedArtifactDefaultTitle(basename(locator.relativePath));
  if (!title) return refusedSource('That file cannot be shared.');
  return { ok: true, source, title };
}

/**
 * CAN-5830: the share dialog is presentation, so it reaches the main window
 * only through its interface lease (`ui.app_advisor.present`), never through
 * a window accessor. A chat driven from another computer uses that
 * computer's interface lease; an artifact target refuses it instead.
 */
export async function openShareDialog(
  action: Extract<AppAdvisorAction, { type: 'sharing.open_dialog' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const requestId = randomUUID();
  const parsed = sharingOpenDialogSchema.safeParse(action);
  if (!parsed.success)
    return {
      requestId,
      ok: false,
      error: { code: 'invalid_target', message: 'Invalid sharing target.' },
    };
  // CAN-9548: a chat driven from another computer has nobody here to
  // confirm a Bot's share, and that window can neither read this computer's
  // Bots nor share them.
  if (
    parsed.data.target.kind === 'bot' &&
    interfaceToolAudience(runtime.chatId) !== undefined
  )
    return {
      requestId,
      ok: false,
      error: {
        code: 'surface_unavailable',
        message: BOT_SHARE_NEEDS_THIS_COMPUTER,
      },
    };
  let presented: Extract<AppAdvisorAction, { type: 'sharing.open_dialog' }> =
    parsed.data;
  // The agent share main waits on (CAN-8230): the window reports it once
  // the person changed the share, and main posts the outcome to this chat.
  let agentShareId: string | null = null;
  if (parsed.data.target.kind === 'artifact') {
    const resolution = await resolveArtifactTarget(parsed.data.target, runtime);
    if (!resolution.ok)
      return {
        requestId,
        ok: false,
        error: { code: 'invalid_target', message: resolution.message },
      };
    agentShareId = getAgentShareRegistry().register({
      destination: {
        projectId: runtime.projectId,
        worktreeId: runtime.worktreeId,
        chatId: runtime.chatId,
      },
      source: resolution.target.source,
      title: resolution.target.title,
    });
    presented = {
      type: 'sharing.open_dialog',
      target: { ...resolution.target, agentShareId },
    };
  }
  const dropAgentShare = (): void => {
    if (agentShareId !== null) getAgentShareRegistry().drop(agentShareId);
  };
  try {
    const response = await presentAppAdvisorAction({
      action: presented,
      requestId,
      destination: {
        projectId: runtime.projectId,
        worktreeId: runtime.worktreeId,
        chatId: runtime.chatId,
      },
      boundTools:
        getSessionInterfaceToolRegistry()?.availableFor(
          interfaceToolAudience(runtime.chatId),
        ) ?? [],
    });
    // CAN-10533: a dialog a turn the person didn't start asked for is held
    // back; nothing is shared, so the pending agent share goes too.
    const heldBack = isPresentationDeferred(response);
    if (!response.ok || heldBack) dropAgentShare();
    return response.ok && !heldBack
      ? {
          ...response,
          result: {
            message:
              presented.target.kind === 'artifact'
                ? ARTIFACT_SHARE_REQUESTED
                : presented.target.kind === 'bot'
                  ? BOT_SHARE_REQUESTED
                  : SHARE_REQUESTED,
          },
        }
      : response;
  } catch {
    dropAgentShare();
    return {
      requestId,
      ok: false,
      error: {
        code: 'execution_failed',
        message: 'Could not request sharing in the main app window.',
      },
    };
  }
}
