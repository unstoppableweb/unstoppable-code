'use client';

import { useEffect, useRef, useState, type JSX } from 'react';
import type { LiveArtifactServing } from '@canopy/app-core';
import type {
  LiveArtifactSource,
  LiveArtifactWorkspace,
} from '@canopy/protocol/shared-artifacts';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  MENU_GAP,
  Menu,
  ShareActionButton,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import {
  liveArtifactAppState,
  liveArtifactPagePort,
  readLiveArtifactPortState,
  useLiveArtifactRevision,
  type LiveArtifactPortState,
} from './live-artifact-share-state';
import { useSharedArtifactShareState } from './shared-artifact-people-presence';
import {
  LIVE_ARTIFACT_COPY,
  SHARED_ARTIFACT_COPY,
} from './shared-artifact-copy';
import { useSharedArtifactsHost } from './shared-artifacts-host';

export const LIVE_ARTIFACT_SHARE_TEST_ID = 'browser-share-live';

const LIVE_BUTTON_CHECK_MS = 10_000;

function servedSignature(served: readonly LiveArtifactServing[]): string {
  return served
    .map(
      (entry) =>
        `${entry.artifactId}:${entry.port}:${entry.connected}:${entry.offlineReason ?? ''}`,
    )
    .sort()
    .join(',');
}

export interface LiveArtifactSharePage {
  readonly url: string;
  readonly title: string;
  readonly workspace: LiveArtifactWorkspace;
}

export interface LiveArtifactShareRequest {
  readonly source: LiveArtifactSource;
  readonly title: string;
  readonly moveArtifactId?: string;
}

type ButtonState =
  | { readonly state: 'hidden' }
  | { readonly state: 'disabled'; readonly reason: string }
  | { readonly state: 'enabled' };

function liveShareButtonState(
  capabilities: {
    readonly create: boolean;
    readonly view: boolean;
    readonly live?: boolean;
  } | null,
  hasHandler: boolean,
): ButtonState {
  if (capabilities === null || !capabilities.view) return { state: 'hidden' };
  if (!capabilities.create)
    return { state: 'disabled', reason: SHARED_ARTIFACT_COPY.shareUnavailable };
  if (capabilities.live !== true || !hasHandler) return { state: 'hidden' };
  return { state: 'enabled' };
}

function workspaceKey(workspace: LiveArtifactWorkspace): string {
  return workspace.kind === 'project'
    ? `project\u0000${workspace.projectId}\u0000${workspace.taskId}`
    : `bot\u0000${workspace.botId}\u0000${workspace.taskId}`;
}

function pageTitle(page: LiveArtifactSharePage, port: number): string {
  const title = page.title.trim();
  return title === '' || liveArtifactPagePort(title) !== null
    ? LIVE_ARTIFACT_COPY.defaultTitle(port)
    : title;
}

export function LiveArtifactShareButton({
  page,
  isAppPort,
  onShare,
  dataTestId = LIVE_ARTIFACT_SHARE_TEST_ID,
}: {
  readonly page: LiveArtifactSharePage;
  readonly isAppPort?: (port: number) => boolean;
  readonly onShare?: (
    request: LiveArtifactShareRequest,
    anchor: HTMLElement | null,
  ) => void;
  readonly dataTestId?: string;
}): JSX.Element | null {
  const host = useSharedArtifactsHost();
  const control = liveShareButtonState(
    host === null ? null : host.capabilities,
    onShare !== undefined,
  );
  const live = host?.client?.live ?? null;
  const rawPort = liveArtifactPagePort(page.url);
  const port =
    rawPort !== null && isAppPort?.(rawPort) === true ? null : rawPort;
  const revision = useLiveArtifactRevision();
  const key =
    port === null ? null : `${workspaceKey(page.workspace)}\u0000${port}`;
  const [read, setRead] = useState<{
    readonly key: string;
    readonly state: LiveArtifactPortState;
  } | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [stale, setStale] = useState(0);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const signatureRef = useRef<string | null>(null);
  const enabled = control.state === 'enabled';

  useEffect(() => {
    if (!enabled || live === null || port === null || key === null)
      return undefined;
    let current = true;
    readLiveArtifactPortState(live, page.workspace, port).then(
      (state) => {
        if (current) setRead({ key, state });
      },
      () => {
        if (current) setRead({ key, state: { artifact: null, movable: [] } });
      },
    );
    return (): void => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, live, port, revision, stale]);

  const hasLink =
    read?.key === key &&
    (read.state.artifact !== null || read.state.movable.length > 0);
  useEffect(() => {
    const client = live;
    if (!enabled || !hasLink || client?.servedIn === undefined)
      return undefined;
    let active = true;
    let checking = false;
    signatureRef.current = null;
    const check = (): void => {
      if (checking) return;
      const request = client.servedIn?.(page.workspace);
      if (request === undefined) return;
      checking = true;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), LIVE_BUTTON_CHECK_MS);
      });
      Promise.race([request, timeout])
        .then((served) => {
          if (!active || served === null) return;
          const signature = servedSignature(served);
          if (
            signatureRef.current !== null &&
            signatureRef.current !== signature
          )
            setStale((n) => n + 1);
          signatureRef.current = signature;
        })
        .catch(() => undefined)
        .finally(() => {
          if (timer !== null) clearTimeout(timer);
          checking = false;
        });
    };
    check();
    const timer = setInterval(check, LIVE_BUTTON_CHECK_MS);
    return (): void => {
      active = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, hasLink, key, live]);

  const artifactShareState = useSharedArtifactShareState(
    read !== null && read.key === key ? read.state.artifact : null,
    host?.client?.people ?? null,
  );
  if (menuFor !== null && menuFor !== key) setMenuFor(null);
  if (control.state === 'hidden' || port === null || key === null) return null;
  const state = read?.key === key ? read.state : null;
  const movable = state?.movable ?? [];
  const menuOpen = menuFor === key && movable.length > 0;
  const source: LiveArtifactSource = {
    type: 'localPort',
    workspace: page.workspace,
    port,
  };
  const title = pageTitle(page, port);
  const share = (moveArtifactId?: string): void => {
    onShare?.(
      {
        source,
        title,
        ...(moveArtifactId === undefined ? {} : { moveArtifactId }),
      },
      anchorRef.current,
    );
  };
  const items: ActionMenuItem<string>[] = [
    {
      key: 'share',
      label: LIVE_ARTIFACT_COPY.shareThisApp,
      icon: null,
      testId: `${dataTestId}-share`,
      onSelect: (): void => share(),
    },
    ...movable.map(({ artifact, port: from }): ActionMenuItem<string> => ({
      key: artifact.id,
      label: LIVE_ARTIFACT_COPY.moveHere(artifact.title, from),
      icon: null,
      testId: `${dataTestId}-move-${artifact.id}`,
      onSelect: (): void => share(artifact.id),
    })),
  ];
  const accessState =
    state?.artifact === null || state === null ? undefined : artifactShareState;
  const offline =
    state !== null &&
    state.artifact !== null &&
    liveArtifactAppState(state.artifact, state.local) === 'offline';
  const shareState =
    accessState === undefined || !offline
      ? accessState
      : {
          ...accessState,
          label: LIVE_ARTIFACT_COPY.buttonOffline(accessState.label),
        };
  return (
    <>
      <ShareActionButton
        placement="toolbar"
        ariaLabel={LIVE_ARTIFACT_COPY.shareAction}
        buttonRef={anchorRef}
        {...(movable.length > 0
          ? { expanded: menuOpen, popup: 'menu' as const }
          : {})}
        {...(shareState === undefined ? {} : { shareState })}
        disabled={!enabled}
        {...(control.state === 'disabled'
          ? { disabledReason: control.reason }
          : {})}
        dataTestId={dataTestId}
        onClick={(): void => {
          if (!enabled) return;
          if (movable.length === 0) share();
          else setMenuFor(menuOpen ? null : key);
        }}
      />
      {movable.length > 0 && (
        <Menu
          open={menuOpen}
          onOpenChange={(open): void => setMenuFor(open ? key : null)}
          anchorRef={anchorRef}
          placement="bottom-right"
          gap={MENU_GAP}
          interaction="menu"
          aria-label={LIVE_ARTIFACT_COPY.moveMenuLabel}
        >
          <ActionMenuRowStyle>
            <ActionMenuItems
              items={items}
              onSelect={(item): void => {
                setMenuFor(null);
                item.onSelect?.();
              }}
            />
          </ActionMenuRowStyle>
        </Menu>
      )}
    </>
  );
}
