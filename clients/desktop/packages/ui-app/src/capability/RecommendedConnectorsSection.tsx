import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type JSX,
} from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type {
  CatalogRecommendedConnectorsListResult,
  RecommendedConnectorScopeEntry,
} from '@canopy/protocol/canopy-core';
import {
  CustomizeRowFailureStatus,
  type CustomizeRowSplitAction,
  ErrorBanner,
  type McpServerLogoProps,
} from '@canopy/ui-shared/components';
import { recordSurfacedError } from '@canopy/ui-shared/lib';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { summarizeUseHere, type McpNeedsYouHost } from './McpNeedsYouSection';
import { recommendedScopeKey } from './mcp-needs-you-model';
import {
  recommendedConnectorsToConnect,
  useRecommendedConnectorsRead,
  type RecommendedConnectorToConnect,
} from './recommended-connector-cues';
import { cachedRecommendedConnectors } from './recommended-connectors-read-cache';
import {
  RecommendedConnectorsBand,
  RecommendedConnectorsSetAside,
  RecommendedConnectorTile,
  type RecommendedConnectorEntryFor,
} from './RecommendedConnectorTile';

/** The DOM id the sidebar's Customize dot scrolls to. */
export const RECOMMENDED_CONNECTORS_SECTION_ID = 'customize-recommended';

export interface RecommendedConnectorsSectionProps {
  /**
   * The host's connect actions (the same ones Needs you uses). Without one,
   * rows say they can't be connected here and keep Not now.
   */
  readonly host?: McpNeedsYouHost;
  /** Kept mounted but out of view, such as while a search is active. */
  readonly hidden?: boolean;
  /**
   * Scroll into view once the read lands (the sidebar dot's click). While
   * `hidden`, the request waits for the section to show.
   */
  readonly reveal?: boolean;
  /** Called once a `reveal` is spent: scrolled to, or nothing to list. */
  readonly onRevealSettled?: () => void;
  readonly McpServerLogoComponent?: ComponentType<McpServerLogoProps>;
  /** The connector's own catalog entry, whose page the card opens. */
  readonly entryFor?: RecommendedConnectorEntryFor;
}

const EMPTY_FILTER = {};

const BAND_ID = 'customize-section-recommended';

const UNAVAILABLE = 'You can’t connect this here yet.';

/** A row's failure, on its status line with Try again. */
const FAILURES = {
  dismiss: {
    label: 'Couldn’t set aside',
    reason: 'Couldn’t set this connector aside. Try again.',
  },
  connect: {
    label: 'Couldn’t open',
    reason: 'Couldn’t open this connector. Try again.',
  },
  undo: {
    label: 'Couldn’t undo',
    reason: 'Couldn’t undo Not now. Try again.',
  },
} as const;

/** The scopes the member set aside, with only those scopes, as on MCP servers. */
function recommendedConnectorsSetAside(
  read: CatalogRecommendedConnectorsListResult,
): RecommendedConnectorToConnect[] {
  return read.items.flatMap((item) => {
    const scopes = item.scopes.filter((scope) => scope.dismissed);
    return scopes.length === 0 ? [] : [{ ...item, scopes }];
  });
}

/** `read` with `serverKey`'s `scopes` set aside, or no longer. */
function withDismissal(
  read: CatalogRecommendedConnectorsListResult,
  serverKey: string,
  scopes: readonly RecommendedConnectorScopeEntry[],
  dismissed: boolean,
): CatalogRecommendedConnectorsListResult {
  const keys = new Set(scopes.map(recommendedScopeKey));
  return {
    ...read,
    items: read.items.map((item) =>
      item.serverKey !== serverKey
        ? item
        : {
            ...item,
            scopes: item.scopes.map((scope) =>
              keys.has(recommendedScopeKey(scope))
                ? { ...scope, dismissed }
                : scope,
            ),
          },
    ),
  };
}

/**
 * Customize's "Recommended by <organization>" (CAN-9875): every connector an
 * organization recommends that the member hasn't connected, at the top of
 * All, with Connect and Not now. Lists exactly what the sidebar's Customize
 * dot counts (`recommendedConnectorsToConnect`), from the same read, so the
 * dot never shows with nothing here to act on.
 */
export function RecommendedConnectorsSection(
  props: RecommendedConnectorsSectionProps,
): JSX.Element | null {
  const client = useOptionalCanopyClient();
  const supported = client?.capabilities.recommendedConnectors === true;
  const { reveal = false, onRevealSettled } = props;
  // Nothing to reveal where the host reads no recommendations.
  useEffect(() => {
    if (reveal && !supported) onRevealSettled?.();
  }, [reveal, supported, onRevealSettled]);
  return supported ? <RecommendedConnectorsConnected {...props} /> : null;
}

function RecommendedConnectorsConnected({
  host,
  hidden = false,
  reveal = false,
  onRevealSettled,
  McpServerLogoComponent,
  entryFor,
}: RecommendedConnectorsSectionProps): JSX.Element | null {
  const client = useOptionalCanopyClient();
  const port = client?.recommendedConnectors;
  // Reads with `list`: Not now writes for the account this read binds.
  const { value: read, settled } = useRecommendedConnectorsRead(
    EMPTY_FILTER,
    undefined,
    { forWrites: true },
  );
  // A Not now or Undo drops the read (the port says it changed) until the
  // next one lands. Meanwhile the read it started from stays, with what it
  // saved applied, so the list doesn't blink.
  const [held, setHeld] = useState<{
    readonly from: CatalogRecommendedConnectorsListResult;
    readonly value: CatalogRecommendedConnectorsListResult;
  } | null>(null);
  // Until this section's own read lands, or if it fails, what the sidebar's
  // dot last read: the dot shows exactly when this lists a card (CAN-10195).
  // Not now waits for the section's own read, which binds its account.
  const cueRead =
    read === null && held === null && port !== undefined
      ? cachedRecommendedConnectors(port, 'peek', EMPTY_FILTER)
      : null;
  const shown = read ?? held?.value ?? cueRead;
  const items = useMemo(
    () => (shown !== null ? recommendedConnectorsToConnect(shown) : null),
    [shown],
  );
  const setAside = useMemo(
    () => (shown !== null ? recommendedConnectorsSetAside(shown) : []),
    [shown],
  );
  const [pending, setPending] = useState<string | null>(null);
  // Once a Not now has finished, a newer read replaces the rows it held, and
  // a failed one drops them, as it does the dot. While it runs, one read can
  // land between two scopes' writes, and the next write drops it again: the
  // held rows bridge that.
  useEffect(() => {
    if (
      pending === null &&
      held !== null &&
      (read === null ? settled : read !== held.from)
    )
      setHeld(null);
  }, [read, settled, held, pending]);
  const [failed, setFailed] = useState<{
    readonly serverKey: string;
    readonly action: keyof typeof FAILURES;
  } | null>(null);
  const fail = (serverKey: string, action: keyof typeof FAILURES): void => {
    setFailed({ serverKey, action });
    recordSurfacedError({
      chokePoint: 'notice',
      surface: 'inline',
      identifier: 'recommended-connectors',
      text: FAILURES[action].reason,
      textIsSensitive: false,
    });
  };
  // One idempotency key per Not now intent, reused by its retry until it lands.
  const intents = useRef(new Map<string, string>());
  // A Connect opening, so a second click doesn't open it twice.
  const connecting = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const sectionRef = useRef<HTMLDivElement | null>(null);
  const listed = items !== null && items.length > 0;
  // A failed read settles the reveal too, so a later read doesn't scroll.
  const answered = items !== null || settled;
  useLayoutEffect(() => {
    // Hidden rows keep the request. A cleared search still reaches the list
    // one render late, so even the click that clears it arrives hidden.
    if (!reveal || !answered || (listed && hidden)) return;
    const target = listed ? sectionRef.current : null;
    const spend = (): void => {
      target?.scrollIntoView?.({ block: 'start' });
      target?.focus({ preventScroll: true });
      onRevealSettled?.();
    };
    // The host can still hide the whole page, as desktop does until the
    // docked Orchestrator closes. Nothing scrolls then, so wait for a box.
    if (
      target === null ||
      target.getClientRects().length > 0 ||
      typeof ResizeObserver === 'undefined'
    ) {
      spend();
      return;
    }
    const observer = new ResizeObserver(() => {
      if (target.getClientRects().length === 0) return;
      observer.disconnect();
      spend();
    });
    observer.observe(target);
    return (): void => observer.disconnect();
  }, [reveal, answered, listed, hidden, onRevealSettled]);

  const finished = host?.connectFinish?.result ?? null;
  if (
    items === null ||
    (items.length === 0 && setAside.length === 0 && finished === null)
  )
    return null;

  /** Not now (`dismissed`) or its Undo, for every scope `item` lists. */
  const changeDismissal = async (
    item: RecommendedConnectorToConnect,
    dismissed: boolean,
  ): Promise<void> => {
    if (!port || read === null || pending !== null) return;
    setPending(item.serverKey);
    setFailed(null);
    if (dismissed) host?.connectFinish?.stop(item.serverKey);
    setHeld({ from: read, value: read });
    try {
      for (const scope of item.scopes) {
        const intent = `${item.serverKey}:${recommendedScopeKey(scope)}:${String(dismissed)}`;
        let idempotencyKey = intents.current.get(intent);
        if (idempotencyKey === undefined) {
          idempotencyKey = crypto.randomUUID();
          intents.current.set(intent, idempotencyKey);
        }
        await port.dismiss({
          scope:
            scope.kind === 'project'
              ? { kind: 'project', projectId: scope.projectId }
              : { kind: 'organization', organizationId: scope.organizationId },
          serverKey: item.serverKey,
          dismissed,
          idempotencyKey,
        });
        intents.current.delete(intent);
      }
      host?.onRecommendationsChanged?.();
      if (mounted.current)
        setHeld((current) =>
          current === null
            ? null
            : {
                ...current,
                value: withDismissal(
                  current.value,
                  item.serverKey,
                  item.scopes,
                  dismissed,
                ),
              },
        );
    } catch {
      // The rows stay (from the read, or the held ones until it lands), with
      // the failure under this one.
      if (mounted.current) fail(item.serverKey, dismissed ? 'dismiss' : 'undo');
    } finally {
      if (mounted.current) setPending(null);
    }
  };

  const connect = async (
    item: RecommendedConnectorToConnect,
  ): Promise<void> => {
    if (!host || connecting.current) return;
    connecting.current = true;
    setFailed(null);
    // A desktop-only connector gets no account connection to finish, as in
    // Needs you; any other Connect's sign-in can finish the setup.
    if (!item.desktopOnly)
      host.connectFinish?.begin({
        serverKey: item.serverKey,
        name: item.name,
        scopes: item.scopes,
      });
    try {
      const opened = await host.openConnect(
        item.serverKey,
        item.desktopOnly
          ? { isCurrent: (): boolean => mounted.current }
          : undefined,
      );
      if (opened === false && mounted.current) fail(item.serverKey, 'connect');
    } finally {
      connecting.current = false;
    }
  };

  // Log in and Review act on an account the host itself lists. The server can
  // know one the host's list doesn't have yet; the row offers Connect then,
  // which opens the connector instead of doing nothing.
  const hostAccounts = host?.accounts === 'unknown' ? null : host?.accounts;
  const hostListsAccount = (connectionId: string): boolean =>
    hostAccounts?.some((account) => account.connectionId === connectionId) ===
    true;

  const renderRow = (item: RecommendedConnectorToConnect): JSX.Element => {
    const canConnect =
      host !== undefined &&
      host.canConnect?.(item.serverKey, item.desktopOnly) !== false;
    // The catalog loaded without this connector, or no host can connect it.
    const unavailable =
      host === undefined || (!canConnect && host.connectorsLoaded === true);
    const rowFailure =
      failed?.serverKey === item.serverKey && failed.action !== 'undo'
        ? failed
        : null;
    // An account the server says needs signing in again: Log in to it rather
    // than connect another, as Needs you does.
    const expired = item.accounts.find(
      (account) =>
        account.state === 'needsSignIn' &&
        hostListsAccount(account.connectionId),
    );
    const signIn =
      expired !== undefined &&
      host !== undefined &&
      host.canSignIn?.(expired.connectionId) !== false
        ? expired
        : null;
    // Every account of it is turned off: Review opens one rather than
    // connecting another, as in Needs you.
    const turnedOff = item.accounts.every(
      (account) => account.state === 'disabled',
    )
      ? item.accounts.find((account) => hostListsAccount(account.connectionId))
      : undefined;
    const entry = entryFor?.(item.serverKey);
    const main: Omit<CustomizeRowSplitAction, 'busy'> =
      turnedOff !== undefined && host !== undefined
        ? {
            label: 'Review',
            accessibleName: `Review ${item.name}`,
            disabled: pending !== null,
            onPrimary: (): void =>
              host.openAccount(item.serverKey, turnedOff.connectionId),
            primaryTestId: 'recommended-connector-review',
          }
        : signIn !== null
          ? {
              label: 'Log in',
              accessibleName: `Log in to ${item.name}`,
              tone: 'sign-in',
              disabled: pending !== null,
              onPrimary: (): void => host?.signIn(signIn.connectionId),
              primaryTestId: 'recommended-connector-log-in',
            }
          : unavailable
            ? {
                // Nothing to run: the button opens the menu with Not now.
                label: 'Unavailable',
                accessibleName: `${item.name} is unavailable`,
                tone: 'unavailable',
                reason: UNAVAILABLE,
                primaryTestId: 'recommended-connector-unavailable',
              }
            : {
                label: 'Connect',
                accessibleName: `Connect ${item.name}`,
                tone: 'add',
                disabled: pending !== null || !canConnect,
                onPrimary: (): void => {
                  void connect(item);
                },
                primaryTestId: 'recommended-connector-connect',
              };
    const busy = pending === item.serverKey;
    return (
      <RecommendedConnectorTile
        sectionId="recommended"
        serverKey={item.serverKey}
        name={item.name}
        logoUrl={item.logoUrl}
        desktopOnly={item.desktopOnly}
        scopes={item.scopes}
        entry={entry}
        McpServerLogoComponent={McpServerLogoComponent}
        testId="recommended-connector-row"
        menuTestId={`customize-row-menu-recommended:${item.serverKey}`}
        status={
          rowFailure !== null || unavailable ? (
            <CustomizeRowFailureStatus
              entryId={`recommended:${item.serverKey}`}
              name={item.name}
              failure={
                rowFailure !== null
                  ? {
                      ...FAILURES[rowFailure.action],
                      tone: 'attention',
                      retry: (): void => {
                        void (rowFailure.action === 'dismiss'
                          ? changeDismissal(item, true)
                          : connect(item));
                      },
                    }
                  : {
                      label: UNAVAILABLE,
                      reason: UNAVAILABLE,
                      tone: 'attention',
                    }
              }
            />
          ) : undefined
        }
        action={busy ? { ...main, busy, label: 'Saving…' } : main}
        menuItems={[
          {
            id: 'not-now',
            label: 'Not now',
            // Held rows can't be set aside again until the re-read lands.
            disabled: pending !== null || read === null,
            onSelect: (): void => {
              void changeDismissal(item, true);
            },
          },
        ]}
      />
    );
  };

  // Set aside: the same cards with Undo, as on MCP servers.
  const renderSetAside = (item: RecommendedConnectorToConnect): JSX.Element => {
    const undoFailed =
      failed?.serverKey === item.serverKey && failed.action === 'undo';
    return (
      <RecommendedConnectorTile
        sectionId="recommended-set-aside"
        serverKey={item.serverKey}
        name={item.name}
        logoUrl={item.logoUrl}
        desktopOnly={item.desktopOnly}
        scopes={item.scopes}
        entry={entryFor?.(item.serverKey)}
        McpServerLogoComponent={McpServerLogoComponent}
        testId="recommended-connector-set-aside-row"
        menuTestId={`customize-row-menu-recommended-set-aside:${item.serverKey}`}
        status={
          undoFailed ? (
            <CustomizeRowFailureStatus
              entryId={`recommended-set-aside:${item.serverKey}`}
              name={item.name}
              failure={{
                ...FAILURES.undo,
                tone: 'attention',
                retry: (): void => {
                  void changeDismissal(item, false);
                },
              }}
            />
          ) : undefined
        }
        action={{
          label: pending === item.serverKey ? 'Saving…' : 'Undo',
          accessibleName: `Undo Not now for ${item.name}`,
          // Held rows can't change again until the re-read lands.
          disabled: pending !== null || read === null,
          busy: pending === item.serverKey,
          onPrimary: (): void => {
            void changeDismissal(item, false);
          },
          primaryTestId: 'recommended-connector-undo',
        }}
        menuItems={[]}
      />
    );
  };

  return (
    <div
      ref={sectionRef}
      id={RECOMMENDED_CONNECTORS_SECTION_ID}
      tabIndex={-1}
      role="group"
      data-testid="recommended-connectors"
      aria-labelledby={`${BAND_ID}-heading`}
      hidden={hidden}
      // The margin keeps the heading clear of desktop's pinned title bar.
      className="scroll-mt-12 outline-none"
    >
      <RecommendedConnectorsBand
        domId={BAND_ID}
        sectionId="recommended"
        owners={items.length > 0 ? items : setAside}
        count={items.length}
        description="Connect these with your own account to use them in your chats."
        items={items.map((item) => ({ ...item, id: item.serverKey }))}
        renderTile={renderRow}
      >
        {finished &&
          (finished.result ? (
            <p role="status" className="pt-3 text-xs fg-secondary text-pretty">
              <span className={REPLAY_BLOCK_CLASS}>{finished.name}</span>{' '}
              {summarizeUseHere(finished.result)}
            </p>
          ) : (
            <div className="pt-3">
              <ErrorBanner
                errorSource="recommended-connectors"
                error="Couldn’t turn this connector on. Open MCP servers to try again."
              />
            </div>
          ))}
        <RecommendedConnectorsSetAside
          sectionId="recommended-set-aside"
          testId="recommended-connectors-set-aside"
          items={setAside.map((item) => ({ ...item, id: item.serverKey }))}
          renderTile={renderSetAside}
        />
      </RecommendedConnectorsBand>
    </div>
  );
}
