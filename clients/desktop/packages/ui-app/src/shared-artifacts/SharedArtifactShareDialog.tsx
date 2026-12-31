'use client';

import type { JSX, RefObject } from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  SharedArtifactKind,
  SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';
import type {
  SharedArtifactShareHost,
  SharedArtifactViewer,
} from './shared-artifacts-host';
import { SharedArtifactSharePanel } from './SharedArtifactSharePanel';

/**
 * What a host is about to share as an artifact (CAN-8018): a source locator
 * the host resolves, the title to publish under, and its kind. Never bytes.
 */
export interface SharedArtifactDraft {
  readonly source: SharedArtifactSource;
  readonly title: string;
  readonly kind: SharedArtifactKind;
}

/**
 * The dialog's subject: an artifact, or a draft that has none yet. An
 * artifact opened from a source carries that `draft` too, which offers
 * "Update artifact".
 */
export type SharedArtifactShareSubject =
  | { readonly artifact: SharedArtifact; readonly draft?: SharedArtifactDraft }
  | { readonly artifact: null; readonly draft: SharedArtifactDraft };

/**
 * The artifact share controls: share panel v2 (CAN-8226), the only share
 * UI since CAN-8228. Every control follows the server's `permissions`.
 *
 * On a draft (CAN-8018) the same panel creates the artifact on the first
 * audience picked: a team or organization calls `create` with that
 * audience, and anyone with the link creates it public under
 * `publicLinkOrganizationId` in org work, or private with the link turned
 * on in Personal work. The host then passes the returned artifact back
 * (`onArtifact`), and the panel carries on as it does for an artifact.
 */
export interface SharedArtifactShareDialogProps {
  readonly subject: SharedArtifactShareSubject;
  readonly client: SharedArtifactsClient;
  readonly share: SharedArtifactShareHost;
  readonly absoluteUrl: (path: string) => string;
  readonly copyText: (text: string) => Promise<boolean>;
  readonly onArtifact: (artifact: SharedArtifact) => void;
  /**
   * The loaded artifact is stale: load it again. `notice` is the failure
   * that found out, which the host passes back as `notice` so it stays on
   * screen after the reload.
   */
  readonly onReload: (notice?: string) => void;
  readonly onUnshared: () => void;
  readonly onClose: () => void;
  /** A failure from before the last reload, shown above the options. */
  readonly notice?: string | null;
  /**
   * The organization that owns a draft's public link: the org work's
   * organization (CAN-8225, from {@link sharedArtifactWorkOrganizationId}),
   * or null for Personal work.
   */
  readonly publicLinkOrganizationId?: string | null;
  /**
   * The context that owns the work the share started from, when the host
   * knows it; the selected navigation context otherwise. The audiences follow
   * it, as the public link's owner does.
   */
  readonly workContext?: WorkspaceContext;
  /** The window the request came from; pop-outs open the dialog there. */
  readonly ownerDocument?: Document;
  /** The Share button the panel anchors to. */
  readonly anchorRef?: RefObject<HTMLElement | null>;
  /** Who is looking, for the owner row. */
  readonly viewer?: SharedArtifactViewer;
  /** Opens the artifact's page, for Open. */
  readonly openArtifact?: (artifactId: string) => void;
}

/** The artifact share controls, as the General access panel. */
export function SharedArtifactShareDialog(
  props: SharedArtifactShareDialogProps,
): JSX.Element {
  const { subject } = props;
  return (
    <SharedArtifactSharePanel
      artifact={subject.artifact}
      {...(subject.draft === undefined ? {} : { draft: subject.draft })}
      client={props.client}
      share={props.share}
      {...(props.viewer === undefined ? {} : { viewer: props.viewer })}
      absoluteUrl={props.absoluteUrl}
      copyText={props.copyText}
      {...(props.openArtifact === undefined
        ? {}
        : { openArtifact: props.openArtifact })}
      onArtifact={props.onArtifact}
      onReload={props.onReload}
      onUnshared={props.onUnshared}
      onClose={props.onClose}
      notice={props.notice ?? null}
      publicLinkOrganizationId={props.publicLinkOrganizationId ?? null}
      {...(props.workContext === undefined
        ? {}
        : { workContext: props.workContext })}
      {...(props.anchorRef === undefined ? {} : { anchorRef: props.anchorRef })}
      {...(props.ownerDocument === undefined
        ? {}
        : { ownerDocument: props.ownerDocument })}
    />
  );
}
