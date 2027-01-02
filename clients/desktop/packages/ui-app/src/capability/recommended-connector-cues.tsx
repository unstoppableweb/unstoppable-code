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

type RecommendedConnectorsFilter = NonNullable<
  Parameters<RecommendedConnectorsClient['list']>[0]
>;
import { Button, Dot } from '@canopy/ui-shared/components';

interface SelectedMcpRefs {
  readonly mcpServerRefs?: readonly { readonly serverId: string }[];
}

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

export type RecommendedConnectorToConnect =
  CatalogRecommendedConnectorsListResult['items'][number];

export function recommendedConnectorsToConnect(
  read: CatalogRecommendedConnectorsListResult,
): RecommendedConnectorToConnect[] {
  return read.items.flatMap((item) => {
    if (item.hasUsableAccount) return [];
    const scopes = item.scopes.filter((scope) => !scope.dismissed);
    return scopes.length === 0 ? [] : [{ ...item, scopes }];
  });
}

export function recommendedConnectorsOpen(
  read: CatalogRecommendedConnectorsListResult,
): RecommendedConnectorToConnect[] {
  return read.items.filter(
    (item) => !item.hasUsableAccount && item.scopes.length > 0,
  );
}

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

export const RECOMMENDED_CONNECTORS_DOT_LABEL = 'Recommended tools to connect';

export function recommendedConnectorsCueLabel(
  items: readonly RecommendedConnectorToConnect[],
): string {
  const owner = recommendedConnectorsOwner(items);
  if (owner.name !== null) return `${owner.name} recommends tools to connect`;
  return owner.several
    ? 'Your organizations recommend tools to connect'
    : 'Your organization recommends tools to connect';
}

export function useRecommendedConnectorCues(
  params: RecommendedConnectorsFilter | null,
  refresh: unknown = undefined,
  options: { readonly forWrites?: boolean } = {},
): CatalogRecommendedConnectorsListResult | null {
  return useRecommendedConnectorsRead(params, refresh, options).value;
}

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
  const kind = forWrites || port?.peek === undefined ? 'list' : 'peek';
  const key = params === null ? null : JSON.stringify(params);
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const [read, setRead] = useState<{
    readonly key: string;
    readonly port: object;
    readonly version: number;
    readonly value: CatalogRecommendedConnectorsListResult | null;
  } | null>(null);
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
  const kept =
    current || port === undefined || params === null
      ? null
      : cachedRecommendedConnectors(port, kind, params);
  return {
    value: current ? read.value : kept,
    settled: current || port === undefined || key === null,
  };
}

function tools(count: number): string {
  return count === 1
    ? '1 recommended tool isn’t'
    : `${count} recommended tools aren’t`;
}

export function RecommendedConnectorsCueRow({
  count,
  onReview,
  disabled = false,
}: {
  readonly count: number;
  readonly onReview: () => void;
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
