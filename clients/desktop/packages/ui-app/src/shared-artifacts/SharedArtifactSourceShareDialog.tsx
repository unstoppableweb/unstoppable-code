'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import {
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
  sharedArtifactKindForFileName,
  type SharedArtifactKind,
  type SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { ConfirmDialog } from '@canopy/ui-shared/components';
import { useResourceContext } from '../capability/ResourceContext';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import { sharedArtifactPublishFailureCopy } from './shared-artifact-failure-copy';
import { sharedArtifactWorkOrganizationId } from './shared-artifact-view-model';
import type { SharedArtifactsHost } from './shared-artifacts-host';
import { publishSharedArtifactSourceAccess } from './shared-artifact-source-access';
import {
  SharedArtifactShareDialog,
  type SharedArtifactDraft,
} from './SharedArtifactShareDialog';

/** The title to publish under: trimmed, bounded, never empty. */
export function sharedArtifactDraftTitle(title: string): string {
  const trimmed = title
    .trim()
    .slice(0, MAX_SHARED_ARTIFACT_TITLE_LENGTH)
    .trim();
  return trimmed === '' ? SHARED_ARTIFACT_COPY.defaultTitle : trimmed;
}

/**
 * A source's kind: a chat visual is HTML, a folder is a site (CAN-8079), and
 * a file follows its extension.
 */
export function sharedArtifactSourceKind(
  source: SharedArtifactSource,
): SharedArtifactKind | undefined {
  if (source.type === 'chatVisual') return 'html';
  if (source.type === 'workspaceFolder') return 'site';
  return sharedArtifactKindForFileName(source.relativePath);
}

type Phase =
  | { readonly type: 'loading' }
  | { readonly type: 'failed'; readonly message: string }
  | {
      readonly type: 'ready';
      readonly artifact: SharedArtifact | null;
      /** The page's `<title>` for a new HTML or site artifact (CAN-8219). */
      readonly pageTitle: string | null;
    };

/**
 * The page title a new artifact defaults to, or null. Only HTML files and
 * sites have one, and a failed read keeps the requested title rather than
 * blocking the share.
 */
function lookupPageTitle(
  client: SharedArtifactsClient,
  source: SharedArtifactSource,
  kind: SharedArtifactKind | undefined,
): Promise<string | null> {
  if (client.pageTitle === undefined || (kind !== 'html' && kind !== 'site'))
    return Promise.resolve(null);
  return client.pageTitle(source).catch(() => null);
}

/**
 * The source's earlier artifact and, only when there is none and the
 * requested title isn't a suggestion that wins, the page title a new
 * artifact defaults to; a revision keeps the artifact's own title.
 */
async function withPageTitle(
  client: SharedArtifactsClient,
  artifactLookup: Promise<SharedArtifact | null>,
  source: SharedArtifactSource,
  kind: SharedArtifactKind | undefined,
  keepTitle: boolean,
): Promise<{
  readonly artifact: SharedArtifact | null;
  readonly pageTitle: string | null;
}> {
  const artifact = await artifactLookup;
  return {
    artifact,
    pageTitle:
      artifact === null && !keepTitle
        ? await lookupPageTitle(client, source, kind)
        : null,
  };
}

/**
 * Opens sharing for a source (CAN-8018, docs/shared-artifacts.md "Source
 * index"). Asks the host for the artifact it last published from the
 * source, then opens the share dialog on that artifact (with "Update
 * artifact") or on a draft. A failed lookup shows an error with a retry and
 * never falls through to the draft, which would publish a duplicate.
 */
export function SharedArtifactSourceShareDialog({
  host,
  source,
  title,
  workContext,
  onClose,
  onOpened,
  onShareChanged,
  titleSuggested = false,
  anchorRef,
  ownerDocument,
}: {
  readonly host: SharedArtifactsHost;
  readonly source: SharedArtifactSource;
  readonly title: string;
  /**
   * `title` was suggested for this share (an agent's `sharing.open_dialog`,
   * CAN-8230), so a new artifact takes it over the page's `<title>`.
   */
  readonly titleSuggested?: boolean;
  /**
   * The context that owns the work `source` is in (CAN-8225): the host's
   * fact about its project. Undefined when the host doesn't know it; the
   * selected navigation context then decides.
   */
  readonly workContext?: WorkspaceContext;
  readonly onClose: () => void;
  /** Called once the share dialog itself (not the lookup) is shown. */
  readonly onOpened?: () => void;
  /**
   * Called each time the person changes the share here (CAN-8230): an
   * artifact created, its access, title or content changed, or sharing
   * stopped. Stopping reports after `onClose`, in the same call.
   */
  readonly onShareChanged?: () => void;
  /** Share panel v2: the Share button the panel anchors to. */
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly ownerDocument?: Document;
}): JSX.Element | null {
  const client = host.client;
  const shareHost = host.share;
  const resourceContext = useResourceContext();
  const publicLinkOrganizationId = sharedArtifactWorkOrganizationId(
    workContext,
    resourceContext.context,
    resourceContext.personalOrganizationId,
  );
  const kind = sharedArtifactSourceKind(source);
  const usable =
    host.capabilities.create &&
    client !== null &&
    shareHost !== undefined &&
    client.findBySource !== undefined &&
    client.create !== undefined &&
    client.revise !== undefined &&
    kind !== undefined;
  const [phase, setPhase] = useState<Phase>(
    usable
      ? { type: 'loading' }
      : { type: 'failed', message: SHARED_ARTIFACT_COPY.sharingUnavailable },
  );
  const [attempt, setAttempt] = useState(0);
  // The failure that triggered the last reload, kept on screen after it.
  const [notice, setNotice] = useState<string | null>(null);
  const openedRef = useRef(false);

  useEffect(() => {
    if (!usable || client === null || client.findBySource === undefined)
      return undefined;
    let active = true;
    setPhase({ type: 'loading' });
    withPageTitle(
      client,
      client.findBySource(source),
      source,
      kind,
      titleSuggested,
    ).then(
      ({ artifact, pageTitle }) => {
        if (!active) return;
        // Fresh from the source index: every Share button on it shows it.
        publishSharedArtifactSourceAccess(client, source, artifact);
        setPhase({ type: 'ready', artifact, pageTitle });
      },
      (error: unknown) => {
        if (!active) return;
        setPhase({
          type: 'failed',
          message: sharedArtifactPublishFailureCopy(
            error,
            SHARED_ARTIFACT_COPY.lookupFailed,
          ),
        });
      },
    );
    return (): void => {
      active = false;
    };
    // `source` is the request's own value, so this runs once per request
    // and again on each retry.
  }, [attempt, client, kind, source, titleSuggested, usable]);

  useEffect(() => {
    if (phase.type !== 'ready' || openedRef.current) return;
    openedRef.current = true;
    onOpened?.();
  }, [onOpened, phase.type]);

  const onShareChangedRef = useRef(onShareChanged);
  onShareChangedRef.current = onShareChanged;
  const onArtifact = useCallback(
    (artifact: SharedArtifact): void => {
      setNotice(null);
      if (client !== null)
        publishSharedArtifactSourceAccess(client, source, artifact);
      onShareChangedRef.current?.();
      setPhase((current) => ({
        type: 'ready',
        artifact,
        pageTitle: current.type === 'ready' ? current.pageTitle : null,
      }));
    },
    [client, source],
  );
  // Called right after `onClose`, in the same call, once sharing stopped.
  const onUnshared = useCallback((): void => {
    if (client !== null)
      publishSharedArtifactSourceAccess(client, source, null);
    onShareChangedRef.current?.();
  }, [client, source]);
  const reload = useCallback((next?: string): void => {
    setNotice(next ?? null);
    setAttempt((n) => n + 1);
  }, []);

  if (phase.type === 'loading')
    return (
      <ConfirmDialog
        title={SHARED_ARTIFACT_COPY.lookupTitle}
        message={SHARED_ARTIFACT_COPY.lookupLoading}
        confirmLabel={SHARED_ARTIFACT_COPY.lookupRetry}
        busyLabel={SHARED_ARTIFACT_COPY.lookupRetry}
        busy
        onConfirm={(): void => undefined}
        onCancel={onClose}
        dataTestId="shared-artifact-lookup-loading"
        {...(ownerDocument === undefined ? {} : { ownerDocument })}
      />
    );

  if (
    phase.type === 'failed' ||
    !usable ||
    client === null ||
    shareHost === undefined ||
    kind === undefined
  ) {
    const message =
      phase.type === 'failed'
        ? phase.message
        : SHARED_ARTIFACT_COPY.sharingUnavailable;
    return (
      <ConfirmDialog
        title={SHARED_ARTIFACT_COPY.lookupTitle}
        message={message}
        confirmLabel={SHARED_ARTIFACT_COPY.lookupRetry}
        confirmDisabled={!usable}
        onConfirm={(): void => reload()}
        onCancel={onClose}
        dataTestId="shared-artifact-lookup-failed"
        confirmTestId="shared-artifact-lookup-retry"
        {...(ownerDocument === undefined ? {} : { ownerDocument })}
      />
    );
  }

  const draft: SharedArtifactDraft = {
    source,
    // A revision keeps the artifact's own title; the draft's is for a new
    // artifact, from the page's `<title>` when it has one.
    title: sharedArtifactDraftTitle(phase.pageTitle ?? title),
    kind,
  };
  return (
    <SharedArtifactShareDialog
      subject={
        phase.artifact === null
          ? { artifact: null, draft }
          : { artifact: phase.artifact, draft }
      }
      client={client}
      share={shareHost}
      absoluteUrl={host.absoluteUrl}
      copyText={host.copyText}
      onArtifact={onArtifact}
      onReload={reload}
      notice={notice}
      publicLinkOrganizationId={publicLinkOrganizationId}
      {...(workContext === undefined ? {} : { workContext })}
      onUnshared={onUnshared}
      onClose={onClose}
      viewer={host.viewer}
      openArtifact={host.openArtifact}
      {...(anchorRef === undefined ? {} : { anchorRef })}
      {...(ownerDocument === undefined ? {} : { ownerDocument })}
    />
  );
}
