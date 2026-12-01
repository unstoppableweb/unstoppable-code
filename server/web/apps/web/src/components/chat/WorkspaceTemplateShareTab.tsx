'use client';

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  WORKSPACE_LABEL,
  WORKSPACE_TEMPLATE_SHARE_AUDIENCES,
  WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER,
  type WorkspaceTemplateShareAudience,
} from '@canopy/protocol';
import {
  Button,
  CopyLinkButton,
  ShareAudienceLabel,
  type SelectableShareAudience,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import {
  SHARE_PANEL_COPY,
  type ShareResourceAccount,
  type ShareResourceExistingShare,
  type ShareResourceOutcome,
  type ShareResourceScope,
  type ShareResourceShareInput,
  type ShareTargetSummary,
  type ShareToast,
} from '@canopy/ui-app/sharing';
import { WebShareResourceDialog as ShareResourceDialog } from '@/components/team/web-share-resource-dialog';
import type { ComputerProjectSource } from '@/components/team/browser-upgrade-port';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { listShareTargets, loadOrganizationAccess } from '@/lib/share-targets';
import { shareToastInput } from '@/components/remote-control/notifications/remote-control-toast-context';
import { useRemoteControlToastStore } from '@/components/remote-control/notifications/remote-control-toast-context';

/**
 * Share tab for the cloud workspace settings dialog: publish this workspace's
 * *setup* as a project template others can open and start from.
 *
 * The tab is the same small surface every shared resource gets: who it is
 * shared with, Copy link, and Share. Sharing itself happens in the common
 * {@link ShareResourceDialog}, the share panel, which also offers Publish
 * update and Stop sharing. The Plugins tab already shows what is configured, so this tab never
 * enumerates the contents; it names an excluded category only when one
 * actually applies.
 */

interface WorkspaceTemplateShareState {
  readonly externalId: string;
  readonly sharePath: string;
  readonly pinnedContentHash: string | null;
  readonly upToDate: boolean;
  readonly audience: SelectableShareAudience;
  readonly owner: { readonly id: string; readonly name: string } | null;
  readonly omitted: {
    readonly mcpServers: boolean;
    readonly unresolvedRefs: readonly string[];
  };
}

export interface WorkspaceTemplateShareTabProps {
  readonly workspaceExternalId: string;
  readonly draft: {
    readonly name: string;
    readonly description: string | null;
    readonly color: string | null;
    readonly defaultAgentInstructions: string | null;
    readonly defaultPluginSelections: RemoteControlChatTabPluginSelections | null;
  };
  readonly draftIsPersisted: boolean;
  /** The share dialog's team flow brings this computer's Personal projects. */
  readonly computerProjects?: ComputerProjectSource | null;
}

const SHARE_SCOPES: readonly ShareResourceScope[] = [
  'team',
  'organization',
  'public',
];

/**
 * The dialog gates on the sharing account's capabilities. Here that account
 * is the signed-in browser session, which can always publish its own project.
 */
const SHARE_CAPABILITY = 'workspace-templates-v1';
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** `PUBLIC` when the route does not say: every share it publishes is public. */
function parseAudience(value: unknown): SelectableShareAudience {
  const audience = WORKSPACE_TEMPLATE_SHARE_AUDIENCES.find(
    (candidate) => candidate === value,
  );
  if (audience === 'TEAM') return 'team';
  if (audience === 'ORGANIZATION') return 'organization';
  return 'public';
}

function parseShare(value: unknown): WorkspaceTemplateShareState | null {
  if (!isRecord(value) || !isRecord(value.share)) return null;
  const share = value.share;
  if (
    typeof share.externalId !== 'string' ||
    typeof share.sharePath !== 'string'
  ) {
    return null;
  }
  const omitted = isRecord(share.omitted) ? share.omitted : {};
  const owner = isRecord(share.owner) ? share.owner : {};
  return {
    externalId: share.externalId,
    sharePath: share.sharePath,
    pinnedContentHash:
      typeof share.pinnedContentHash === 'string'
        ? share.pinnedContentHash
        : null,
    upToDate: share.upToDate === true,
    audience: parseAudience(share.audience),
    owner:
      typeof owner.id === 'string' && typeof owner.name === 'string'
        ? { id: owner.id, name: owner.name }
        : null,
    omitted: {
      mcpServers: omitted.mcpServers === true,
      unresolvedRefs: Array.isArray(omitted.unresolvedRefs)
        ? omitted.unresolvedRefs.filter(
            (ref): ref is string => typeof ref === 'string',
          )
        : [],
    },
  };
}

/** The route's own `{ error }` text, for Copy details only; never rendered. */
async function serverReason(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (isRecord(body) && typeof body.error === 'string' && body.error.trim()) {
      return body.error;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const SHARE_CHECK_ERROR = 'Couldn’t check this share link.';

/** The error a failed publish throws. Settings never show the route's own text. */
function publishError(fallback: string): Error {
  return new Error(fallback);
}

function wireAudience(
  scope: ShareResourceScope,
): WorkspaceTemplateShareAudience {
  if (scope === 'team') return 'TEAM';
  if (scope === 'organization') return 'ORGANIZATION';
  return 'PUBLIC';
}

function shareUrlFor(sharePath: string): string {
  return `${typeof window === 'undefined' ? '' : window.location.origin}${sharePath}`;
}

function openInNewTab(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function WorkspaceTemplateShareTab({
  workspaceExternalId,
  draft,
  draftIsPersisted,
  computerProjects,
}: WorkspaceTemplateShareTabProps): JSX.Element {
  const endpoint = `/cloud/workspaces/${encodeURIComponent(
    workspaceExternalId,
  )}/template-share`;
  const [share, setShare] = useState<WorkspaceTemplateShareState | null>(null);
  // Starts true so the first paint is the checking state; the effect below
  // only ever clears it, keeping the load out of the render path.
  const [loading, setLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [error, setError] = useState<{
    readonly message: string;
    readonly details?: string;
  } | null>(null);
  const [publishedDraft, setPublishedDraft] = useState<{
    workspaceExternalId: string;
    signature: string;
  } | null>(null);
  const draftSignature = JSON.stringify(draft);
  // Share toasts (a removed link, a pending delivery) go to the page's one
  // notification stack, which the chat page lends the settings dialog, so
  // they share it with the standing-condition card instead of a second stack
  // in the same corner (CAN-6361).
  const toastStore = useRemoteControlToastStore();
  const notify = useCallback(
    (toast: ShareToast): void => {
      toastStore.add(shareToastInput(toast));
    },
    [toastStore],
  );

  useEffect(() => {
    let cancelled = false;
    void fetchBackendUrl(endpoint, { cache: 'no-store' })
      .then(async (response) => {
        if (cancelled) return;
        if (!response.ok) {
          const details = await serverReason(response);
          setError(
            details === undefined
              ? { message: SHARE_CHECK_ERROR }
              : { message: SHARE_CHECK_ERROR, details },
          );
          return;
        }
        setShare(parseShare(await response.json()));
      })
      .catch(() => {
        if (!cancelled) setError({ message: SHARE_CHECK_ERROR });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [endpoint]);

  const publish = useCallback(
    async (input: ShareResourceShareInput): Promise<ShareResourceOutcome> => {
      const response = await fetchBackendUrl(endpoint, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          draft,
          audience: wireAudience(input.scope),
          ...(input.teamId ? { teamId: input.teamId } : {}),
          ...(input.organizationId
            ? { organizationId: input.organizationId }
            : {}),
        }),
      });
      if (!response.ok) {
        throw publishError(
          `Couldn’t share this ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER}.`,
        );
      }
      const published = parseShare(await response.json());
      if (published === null) {
        throw new Error(
          `Couldn’t share this ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER}.`,
        );
      }
      setError(null);
      setShare(published);
      setPublishedDraft({ workspaceExternalId, signature: draftSignature });
      return { shareUrl: shareUrlFor(published.sharePath) };
    },
    [draft, draftSignature, endpoint, workspaceExternalId],
  );

  const revoke = useCallback(async (): Promise<void> => {
    const response = await fetchBackendUrl(endpoint, {
      method: 'DELETE',
      cache: 'no-store',
    });
    if (!response.ok) {
      // Our sentence only: settings never show the route's own text.
      throw new Error(
        `Couldn’t stop sharing this ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER}.`,
      );
    }
    setError(null);
    setShare(null);
  }, [endpoint]);

  const listTeams = useCallback(
    (query: string): Promise<readonly ShareTargetSummary[]> =>
      listShareTargets('teams', query),
    [],
  );
  const listOrganizations = useCallback(
    (query: string): Promise<readonly ShareTargetSummary[]> =>
      listShareTargets('organizations', query),
    [],
  );
  const loadAccount = useCallback(async (): Promise<ShareResourceAccount> => {
    // The access read lists the same organizations; only when it fails does
    // membership come from the plain list.
    const [teams, organizationAccess] = await Promise.all([
      listTeams(''),
      loadOrganizationAccess(),
    ]);
    const organizationCount =
      organizationAccess?.length ?? (await listOrganizations('')).length;
    return {
      connected: true,
      capabilities: [SHARE_CAPABILITY, 'teams-v1', 'organizations-v1'],
      hasTeam: teams.length > 0,
      hasOrganization: organizationCount > 0,
      ...(organizationAccess !== undefined ? { organizationAccess } : {}),
    };
  }, [listOrganizations, listTeams]);

  const shareUrl = share === null ? '' : shareUrlFor(share.sharePath);
  const shareUpToDate =
    share?.upToDate === true &&
    (draftIsPersisted ||
      (publishedDraft?.workspaceExternalId === workspaceExternalId &&
        publishedDraft.signature === draftSignature));
  const existingShare = useMemo((): ShareResourceExistingShare | undefined => {
    if (share === null) return undefined;
    return {
      audience: share.audience,
      ...(share.owner && share.audience !== 'public'
        ? {
            target: share.owner,
            targetAudience: share.audience,
          }
        : {}),
      // The shared copy is pinned to the setup it was published from.
      unpublishedChanges: !shareUpToDate,
      link: {
        url: shareUrl,
        kind: share.audience === 'public' ? 'public' : 'scoped',
      },
    };
  }, [share, shareUpToDate, shareUrl]);

  return (
    <div
      className="flex flex-col gap-3"
      data-testid="cloud-workspace-settings-share"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <span className="text-s font-medium fg-primary">
            {`Share ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER}`}
          </span>
          <span className="text-xs fg-secondary">
            {`You can share this ${WORKSPACE_LABEL.toLowerCase()}'s setup with others: its name, instructions, plugins, and skills. Chats and files stay private.`}
          </span>
        </div>
        <Button
          variant="secondary"
          size="md"
          disabled={loading}
          onClick={(): void => setDialogOpen(true)}
          data-testid="cloud-workspace-settings-share-open"
        >
          Share
        </Button>
      </div>

      {loading ? (
        <p className="text-xs fg-secondary" role="status">
          {`Checking this ${WORKSPACE_LABEL.toLowerCase()}'s share link…`}
        </p>
      ) : share === null ? null : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <ShareAudienceLabel
              audience={share.audience}
              teamName={share.audience === 'team' ? share.owner?.name : null}
              dataTestId="cloud-workspace-settings-share-audience"
            />
            <CopyLinkButton
              url={shareUrl}
              dataTestId="cloud-workspace-settings-share-copy"
            />
          </div>
          {!shareUpToDate && (
            <p
              className="text-xs fg-secondary"
              data-testid="cloud-workspace-settings-share-stale"
            >
              {`This ${WORKSPACE_LABEL.toLowerCase()} changed since you last shared it. Share again to update it.`}
            </p>
          )}
        </div>
      )}

      {share !== null &&
        (share.omitted.mcpServers ||
          share.omitted.unresolvedRefs.length > 0) && (
          <p
            className="text-xs fg-secondary"
            data-testid="cloud-workspace-settings-share-omitted"
          >
            {share.omitted.mcpServers && share.omitted.unresolvedRefs.length > 0
              ? 'MCP servers and unavailable items aren’t included.'
              : share.omitted.mcpServers
                ? 'MCP servers aren’t included.'
                : 'Some unavailable items aren’t included.'}
          </p>
        )}

      <ErrorBanner
        errorSource="cloud-workspace-settings-share-error"
        className=""
        error={error?.message}
        details={error?.details}
        testId="cloud-workspace-settings-share-error"
      />

      {dialogOpen && (
        <ShareResourceDialog
          resourceNoun={WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER}
          testIdPrefix="share-project-template"
          requiredCapability={SHARE_CAPABILITY}
          scopes={SHARE_SCOPES}
          landing="marketplace"
          subtitle={draft.name}
          existingShare={existingShare}
          loadAccount={loadAccount}
          listTeams={listTeams}
          listOrganizations={listOrganizations}
          share={publish}
          {...(existingShare === undefined
            ? {}
            : {
                stopSharing: {
                  body: SHARE_PANEL_COPY.stopSharingBody(
                    WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER,
                  ),
                  onStop: revoke,
                },
              })}
          openLink={openInNewTab}
          copyText={copyToClipboard}
          notify={notify}
          computerProjects={computerProjects}
          onClose={(): void => setDialogOpen(false)}
        />
      )}
      {/* Fixed-position, so it stays visible over the settings dialog. */}
    </div>
  );
}
