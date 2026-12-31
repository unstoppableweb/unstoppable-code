import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type {
  CatalogRecommendedConnectorsListResult,
  RecommendedConnectorScopeEntry,
} from '@canopy/protocol/canopy-core';
import type { RecommendedConnectorsClient } from '@canopy/app-core/client';
import {
  cachedRecommendedConnectors,
  keepRecommendedConnectors,
  recommendedConnectorsReadGeneration,
} from './recommended-connectors-read-cache';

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

/** A recommendation the member still has to connect, as Customize lists it. */
export type RecommendedConnectorToConnect =
  CatalogRecommendedConnectorsListResult['items'][number];

/**
 * The recommendations that still need a connection: no connected account of
 * the server and a scope that isn't set aside, each with only those scopes.
 * The one rule behind both the sidebar's Customize dot and Customize's
 * "Recommended by" section (CAN-9875), so the dot never shows with nothing
 * there to act on.
 */
export function recommendedConnectorsToConnect(
  read: CatalogRecommendedConnectorsListResult,
): RecommendedConnectorToConnect[] {
  return read.items.flatMap((item) => {
    if (item.hasUsableAccount) return [];
    const scopes = item.scopes.filter((scope) => !scope.dismissed);
    return scopes.length === 0 ? [] : [{ ...item, scopes }];
  });
}

/**
 * Every recommendation still waiting for a connection, as Customize's
 * Recommended tab lists and counts them. A scope set aside earlier counts
 * too: the tab offers no way to set one aside, or to bring one back.
 */
export function recommendedConnectorsOpen(
  read: CatalogRecommendedConnectorsListResult,
): RecommendedConnectorToConnect[] {
  return read.items.filter(
    (item) => !item.hasUsableAccount && item.scopes.length > 0,
  );
}

/**
 * Who recommends `items`: the organization's name when they all come from one
 * organization whose name the read carries, otherwise null with whether more
 * than one organization is involved.
 */
export function recommendedConnectorsOwner(
  items: readonly {
    readonly scopes: readonly RecommendedConnectorScopeEntry[];
  }[],
): { readonly name: string | null; readonly several: boolean } {
  const ids = new Set<string>();
  const names = new Map<string, string>();
  for (const item of items)
    for (const scope of item.scopes) {
      ids.add(scope.organizationId);
      if (scope.kind === 'organization' && scope.organizationName.trim())
        names.set(scope.organizationId, scope.organizationName.trim());
    }
  const [only] = ids;
  return ids.size === 1 && only !== undefined
    ? { name: names.get(only) ?? null, several: false }
    : { name: null, several: ids.size > 1 };
}

/**
 * The Customize dot's own accessible name. It never names the organization:
 * an attribute isn't covered by the tooltip's session-replay block.
 */
export const RECOMMENDED_CONNECTORS_DOT_LABEL = 'Recommended tools to connect';

/** The dot's tooltip: "<Organization> recommends tools to connect". */
export function recommendedConnectorsCueLabel(
  items: readonly RecommendedConnectorToConnect[],
): string {
  const owner = recommendedConnectorsOwner(items);
  if (owner.name !== null) return `${owner.name} recommends tools to connect`;
  return owner.several
    ? 'Your organizations recommend tools to connect'
    : 'Your organization recommends tools to connect';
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
  /**
   * Read with `list`, which (on desktop) also sets the account Not now
   * writes for: for a surface that acts on what it reads. Cues leave it off.
   */
  options: { readonly forWrites?: boolean } = {},
): CatalogRecommendedConnectorsListResult | null {
  return useRecommendedConnectorsRead(params, refresh, options).value;
}

/**
 * `useRecommendedConnectorCues` with whether the current read has answered:
 * `settled` once it landed or failed, so a caller waiting on it can stop.
 */
export function useRecommendedConnectorsRead(
  params: RecommendedConnectorsFilter | null,
  refresh: unknown = undefined,
  options: { readonly forWrites?: boolean } = {},
): {
  readonly value: CatalogRecommendedConnectorsListResult | null;
  readonly settled: boolean;
} {
  const forWrites = options.forWrites === true;
  const client = useOptionalCanopyClient();
  const port =
    client?.capabilities.recommendedConnectors === true
      ? client.recommendedConnectors
      : undefined;
  // Without `peek`, `list` binds nothing, so any surface may show its read.
  const kind = forWrites || port?.peek === undefined ? 'list' : 'peek';
  const key = params === null ? null : JSON.stringify(params);
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const [read, setRead] = useState<{
    readonly key: string;
    readonly port: object;
    readonly version: number;
    /** Null after a failed read. */
    readonly value: CatalogRecommendedConnectorsListResult | null;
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
    const generation = recommendedConnectorsReadGeneration(port);
    const answer = (
      value: CatalogRecommendedConnectorsListResult | null,
    ): void => {
      if (seq !== latest.current) return;
      keepRecommendedConnectors(port, kind, listParams, generation, value);
      setRead({ key, port, version, value });
    };
    void (
      port.peek && !forWrites ? port.peek(listParams) : port.list(listParams)
    ).then(answer, () => answer(null));
  }, [port, key, focus, refresh, version, forWrites, kind]);
  const current =
    read !== null &&
    read.key === key &&
    read.port === port &&
    read.version === version;
  // Until this mount's read lands, show what the port last answered.
  const kept =
    current || port === undefined || params === null
      ? null
      : cachedRecommendedConnectors(port, kind, params);
  return {
    value: current ? read.value : kept,
    settled: current || port === undefined || key === null,
  };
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
