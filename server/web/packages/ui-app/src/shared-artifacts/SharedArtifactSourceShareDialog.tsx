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
import type {
  AnySharedArtifact,
  SharedArtifact,
} from '@canopy/protocol/canopy-core';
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

export function sharedArtifactDraftTitle(title: string): string {
  const trimmed = title
    .trim()
    .slice(0, MAX_SHARED_ARTIFACT_TITLE_LENGTH)
    .trim();
  return trimmed === '' ? SHARED_ARTIFACT_COPY.defaultTitle : trimmed;
}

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
      readonly pageTitle: string | null;
    };

function lookupPageTitle(
  client: SharedArtifactsClient,
  source: SharedArtifactSource,
  kind: SharedArtifactKind | undefined,
): Promise<string | null> {
  if (client.pageTitle === undefined || (kind !== 'html' && kind !== 'site'))
    return Promise.resolve(null);
  return client.pageTitle(source).catch(() => null);
}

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
  readonly titleSuggested?: boolean;
  readonly workContext?: WorkspaceContext;
  readonly onClose: () => void;
  readonly onOpened?: () => void;
  readonly onShareChanged?: () => void;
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
  }, [attempt, client, kind, source, titleSuggested, usable]);

  useEffect(() => {
    if (phase.type !== 'ready' || openedRef.current) return;
    openedRef.current = true;
    onOpened?.();
  }, [onOpened, phase.type]);

  const onShareChangedRef = useRef(onShareChanged);
  onShareChangedRef.current = onShareChanged;
  const onArtifact = useCallback(
    (answered: AnySharedArtifact): void => {
      if (answered.kind === 'live') return;
      const artifact: SharedArtifact = answered;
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
