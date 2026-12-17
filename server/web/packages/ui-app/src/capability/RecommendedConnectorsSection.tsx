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
import {
  CustomizeRowFailureStatus,
  type CustomizeRowSplitAction,
  ErrorBanner,
  type McpServerLogoProps,
} from '@canopy/ui-shared/components';
import { recordSurfacedError } from '@canopy/ui-shared/lib';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { summarizeUseHere, type McpNeedsYouHost } from './mcp-needs-you-host';
import {
  recommendedConnectorsOpen,
  useRecommendedConnectorsRead,
  type RecommendedConnectorToConnect,
} from './recommended-connector-cues';
import { cachedRecommendedConnectors } from './recommended-connectors-read-cache';
import {
  RecommendedConnectorsBand,
  RecommendedConnectorTile,
  type RecommendedConnectorEntryFor,
} from './RecommendedConnectorTile';

/** The DOM id the sidebar's Customize dot scrolls to. */
export const RECOMMENDED_CONNECTORS_SECTION_ID = 'customize-recommended';

export interface RecommendedConnectorsSectionProps {
  /**
   * The host's connect actions (the same ones Needs you uses). Without one,
   * rows say they can't be connected here.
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
  connect: {
    label: 'Couldn’t open',
    reason: 'Couldn’t open this connector. Try again.',
  },
} as const;

/**
 * Customize's "Recommended by <organization>" (CAN-9875): every connector an
 * organization recommends that the member hasn't connected, each with
 * Connect, as Customize's Recommended tab. It lists what the tab counts
 * (`recommendedConnectorsOpen`), from the same read.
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
  const { value: read, settled } = useRecommendedConnectorsRead(EMPTY_FILTER);
  // Until this section's own read lands, or if it fails, what the sidebar's
  // dot last read.
  const cueRead =
    read === null && port !== undefined
      ? cachedRecommendedConnectors(port, 'peek', EMPTY_FILTER)
      : null;
  const shown = read ?? cueRead;
  const items = useMemo(
    () => (shown !== null ? recommendedConnectorsOpen(shown) : null),
    [shown],
  );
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
  if (items === null || (items.length === 0 && finished === null)) return null;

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
    const rowFailure = failed?.serverKey === item.serverKey ? failed : null;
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
    const main: CustomizeRowSplitAction =
      turnedOff !== undefined && host !== undefined
        ? {
            label: 'Review',
            accessibleName: `Review ${item.name}`,
            onPrimary: (): void =>
              host.openAccount(item.serverKey, turnedOff.connectionId),
            primaryTestId: 'recommended-connector-review',
          }
        : signIn !== null
          ? {
              label: 'Log in',
              accessibleName: `Log in to ${item.name}`,
              tone: 'sign-in',
              onPrimary: (): void => host?.signIn(signIn.connectionId),
              primaryTestId: 'recommended-connector-log-in',
            }
          : unavailable
            ? {
                // Nothing to run: the control is off, with why on hover.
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
                disabled: !canConnect,
                onPrimary: (): void => {
                  void connect(item);
                },
                primaryTestId: 'recommended-connector-connect',
              };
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
                        void connect(item);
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
        action={main}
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
        owners={items}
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
      </RecommendedConnectorsBand>
    </div>
  );
}
