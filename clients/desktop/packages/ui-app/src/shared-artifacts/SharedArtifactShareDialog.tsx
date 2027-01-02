'use client';

import type { JSX, RefObject } from 'react';
import type { SharedArtifactsClient } from '@canopy/app-core';
import type { AnySharedArtifact } from '@canopy/protocol/canopy-core';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  SharedArtifactKind,
  SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';
import type {
  SharedArtifactShareHost,
  SharedArtifactViewer,
} from './shared-artifacts-host';
import type { LiveArtifactLocalStatus } from './live-artifact-share-state';
import type { LiveArtifactAccessDraft } from './shared-artifact-access';
import { SharedArtifactSharePanel } from './SharedArtifactSharePanel';

export interface SharedArtifactDraft {
  readonly source: SharedArtifactSource;
  readonly title: string;
  readonly kind: SharedArtifactKind;
}

export type SharedArtifactShareSubject =
  | {
      readonly artifact: AnySharedArtifact;
      readonly draft?: SharedArtifactDraft;
    }
  | { readonly artifact: null; readonly draft: SharedArtifactDraft }
  | { readonly artifact: null; readonly liveDraft: LiveArtifactAccessDraft };

export interface SharedArtifactShareDialogProps {
  readonly subject: SharedArtifactShareSubject;
  readonly client: SharedArtifactsClient;
  readonly share: SharedArtifactShareHost;
  readonly absoluteUrl: (path: string) => string;
  readonly copyText: (text: string) => Promise<boolean>;
  readonly onArtifact: (artifact: AnySharedArtifact) => void;
  readonly onReload: (notice?: string) => void;
  readonly onUnshared: () => void;
  readonly onClose: () => void;
  readonly notice?: string | null;
  readonly publicLinkOrganizationId?: string | null;
  readonly workContext?: WorkspaceContext;
  readonly ownerDocument?: Document;
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly viewer?: SharedArtifactViewer;
  readonly openArtifact?: (artifactId: string) => void;
  readonly liveStatus?: LiveArtifactLocalStatus | null;
  readonly onChanging?: (changing: boolean) => void;
}

export function SharedArtifactShareDialog(
  props: SharedArtifactShareDialogProps,
): JSX.Element {
  const { subject } = props;
  return (
    <SharedArtifactSharePanel
      artifact={subject.artifact}
      {...('draft' in subject && subject.draft !== undefined
        ? { draft: subject.draft }
        : {})}
      {...('liveDraft' in subject ? { liveDraft: subject.liveDraft } : {})}
      {...(props.liveStatus === undefined
        ? {}
        : { liveStatus: props.liveStatus })}
      client={props.client}
      share={props.share}
      {...(props.viewer === undefined ? {} : { viewer: props.viewer })}
      absoluteUrl={props.absoluteUrl}
      copyText={props.copyText}
      {...(props.openArtifact === undefined
        ? {}
        : { openArtifact: props.openArtifact })}
      onArtifact={props.onArtifact}
      {...(props.onChanging === undefined
        ? {}
        : { onChanging: props.onChanging })}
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
