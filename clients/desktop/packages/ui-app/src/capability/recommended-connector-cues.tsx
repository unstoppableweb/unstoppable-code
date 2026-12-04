import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { CatalogRecommendedConnectorsListResult } from '@canopy/protocol/canopy-core';
import type { RecommendedConnectorsClient } from '@canopy/app-core/client';

/** The filter `catalog.recommendedConnectors.list` takes. */
type RecommendedConnectorsFilter = NonNullable<
  Parameters<RecommendedConnectorsClient['list']>[0]
>;
import { Button, Dot } from '@canopy/ui-shared/components';

/** The MCP refs a chat's selections hold. */
interface SelectedMcpRefs {
  readonly mcpServerRefs?: readonly { readonly serverId: string }[];
}

/**
 * How many recommendations still need the member in a chat (CAN-8460 phase
 * 05a): an item with a scope that isn't set aside, which the chat's current
 * selections don't turn on (no ref of that server). `organizationsOnly`
 * counts organization scopes alone, for a host whose chats aren't tracked
 * projects (web's cloud workspaces).
 */
export function recommendedConnectorsNeedingAttention(
  read: CatalogRecommendedConnectorsListResult,
  selections: SelectedMcpRefs | null | undefined,
  options: { readonly organizationsOnly?: boolean } = {},
): number {
  return recommendedConnectorsNeedingAttentionItems(read, selections, options)
    .length;
}

/** The recommendations `recommendedConnectorsNeedingAttention` counts. */
export function recommendedConnectorsNeedingAttentionItems(
  read: CatalogRecommendedConnectorsListResult,
  selections: SelectedMcpRefs | null | undefined,
  options: { readonly organizationsOnly?: boolean } = {},
): CatalogRecommendedConnectorsListResult['items'] {
  const selected = new Set(
    (selections?.mcpServerRefs ?? []).map((ref) => ref.serverId),
  );
  return read.items.filter(
    (item) =>
      !selected.has(item.serverKey) &&
      // Earlier desktop builds wrote `account:<connectionId>` refs, which
      // chats still resolve to that account: one of these turns it on too.
      !item.accounts.some((account) =>
        selected.has(`account:${account.connectionId}`),
      ) &&
      item.scopes.some(
        (scope) =>
          !scope.dismissed &&
          (options.organizationsOnly !== true || scope.kind === 'organization'),
      ),
  );
}

/**
 * Whether some recommendation still needs a connection: a scope that isn't
 * set aside and no connected account of the server. The sidebar's cue, which
 * holds no per-project selections.
 */
export function recommendedConnectorsNeedConnecting(
  read: CatalogRecommendedConnectorsListResult,
): boolean {
  return read.items.some(
    (item) =>
      !item.hasUsableAccount && item.scopes.some((scope) => !scope.dismissed),
  );
}

/**
 * The member's recommendations for `params`, through the client's port;
 * null while unread, unsupported, or after a failed read (no cue then).
 * Read again when the window regains focus and when `refresh` changes.
 * `params` null reads nothing.
 */
export function useRecommendedConnectorCues(
  params: RecommendedConnectorsFilter | null,
  refresh: unknown = undefined,
): CatalogRecommendedConnectorsListResult | null {
  const client = useOptionalCanopyClient();
  const port =
    client?.capabilities.recommendedConnectors === true
      ? client.recommendedConnectors
      : undefined;
  const key = params === null ? null : JSON.stringify(params);
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const [read, setRead] = useState<{
    readonly key: string;
    readonly port: object;
    readonly version: number;
    readonly value: CatalogRecommendedConnectorsListResult;
  } | null>(null);
  // Bumped when the client says a read may answer differently (an account
  // change, a Not now, Undo or Use here): what was shown is dropped at once.
  const [version, setVersion] = useState(0);
  useEffect(
    () => port?.onChange?.(() => setVersion((count) => count + 1)),
    [port],
  );
  const [focus, setFocus] = useState(0);
  const onFocus = useCallback((): void => setFocus((count) => count + 1), []);
  useEffect(() => {
    window.addEventListener('focus', onFocus);
    return (): void => window.removeEventListener('focus', onFocus);
  }, [onFocus]);
  const latest = useRef(0);
  useEffect(() => {
    const listParams = paramsRef.current;
    if (port === undefined || key === null || listParams === null) return;
    const seq = ++latest.current;
    void (port.peek ? port.peek(listParams) : port.list(listParams)).then(
      (value) => {
        if (seq === latest.current) setRead({ key, port, version, value });
      },
      () => {
        if (seq === latest.current) setRead(null);
      },
    );
  }, [port, key, focus, refresh, version]);
  return read !== null &&
    read.key === key &&
    read.port === port &&
    read.version === version
    ? read.value
    : null;
}

/** The plural noun the picker row counts. */
function tools(count: number): string {
  return count === 1
    ? '1 recommended tool isn’t'
    : `${count} recommended tools aren’t`;
}

/**
 * The picker's top row while recommendations need the member: "N
 * recommended tools aren't on" with Review, which opens Customize › MCP
 * servers. Renders nothing at zero.
 */
export function RecommendedConnectorsCueRow({
  count,
  onReview,
  disabled = false,
}: {
  readonly count: number;
  readonly onReview: () => void;
  /** While the picker saves: Review would close it before the save settles. */
  readonly disabled?: boolean;
}): JSX.Element | null {
  if (count <= 0) return null;
  return (
    <div
      data-testid="recommended-connectors-cue"
      className="flex items-center gap-2 py-2 text-xs fg-secondary"
    >
      <Dot tone="attention" />
      <span className="min-w-0 flex-1 text-pretty">{tools(count)} on</span>
      <Button
        variant="ghost"
        size="compact"
        onClick={onReview}
        disabled={disabled}
      >
        Review
      </Button>
    </div>
  );
}
