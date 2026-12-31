'use client';

import type { JSX } from 'react';
import {
  getShareablePluginRefKey,
  officialMarketplaceRepository,
  type PinnedShareablePluginRef,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { SHARED_BOT_PREVIEW_COPY } from '../bots-copy';

export function sharedPluginName(ref: ShareablePluginRef): string {
  return ref.type === 'skill' ? ref.skill_name : ref.plugin_name;
}

export function sharedPluginKind(ref: ShareablePluginRef): string {
  return ref.type === 'skill'
    ? SHARED_BOT_PREVIEW_COPY.needKind.skill
    : SHARED_BOT_PREVIEW_COPY.needKind.plugin;
}

export function namesGitHubRepository(ref: ShareablePluginRef): boolean {
  return (
    (ref.type === 'skill' ? ref.source : ref.marketplace).type === 'github'
  );
}

function sharedPluginSource(ref: ShareablePluginRef): string {
  const source = ref.type === 'skill' ? ref.source : ref.marketplace;
  if (source.type === 'github') return `github.com/${source.repo}`;
  if (source.type === 'builtin') return SHARED_BOT_PREVIEW_COPY.source.builtIn;
  return officialMarketplaceRepository({
    id: source.id,
    sourceType: 'codex',
    sourceUrl: source.id,
  }) === undefined
    ? SHARED_BOT_PREVIEW_COPY.source.otherCodex
    : SHARED_BOT_PREVIEW_COPY.source.codexCatalog;
}

function pinnedRevision(ref: PinnedShareablePluginRef): string | undefined {
  return 'revision' in ref && ref.revision !== undefined
    ? ref.revision.slice(0, 7)
    : undefined;
}

export interface SharedBotPluginListProps {
  readonly plugins: readonly PinnedShareablePluginRef[];
  readonly dataTestId: string;
  readonly rowTestId: string;
  readonly markOf?: (key: string) => string | undefined;
}

export function SharedBotPluginList({
  plugins,
  dataTestId,
  rowTestId,
  markOf,
}: SharedBotPluginListProps): JSX.Element {
  return (
    <ul className="flex flex-col gap-1 text-s" data-testid={dataTestId}>
      {plugins.map((ref) => {
        const key = getShareablePluginRefKey(ref);
        const mark = markOf?.(key);
        const revision = pinnedRevision(ref);
        return (
          <li
            key={key}
            className={`${REPLAY_BLOCK_CLASS} flex min-w-0 flex-wrap items-baseline gap-x-2`}
            data-testid={rowTestId}
          >
            <span className="min-w-0 wrap-anywhere fg-primary">
              {sharedPluginName(ref)}
            </span>
            <span className="text-xs fg-tertiary">{sharedPluginKind(ref)}</span>
            <span
              className="min-w-0 wrap-anywhere text-xs fg-tertiary"
              data-testid={`${rowTestId}-source`}
            >
              {sharedPluginSource(ref)}
            </span>
            {revision !== undefined && (
              <span
                className="shrink-0 font-mono text-xs fg-tertiary"
                data-testid={`${rowTestId}-revision`}
              >
                {revision}
              </span>
            )}
            {mark !== undefined && (
              <span
                className="shrink-0 text-xs fg-tertiary"
                data-testid={`${rowTestId}-missing`}
              >
                {mark}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
