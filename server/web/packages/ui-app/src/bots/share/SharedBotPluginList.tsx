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

/** Whether a shared plugin or skill names a GitHub repository. */
export function namesGitHubRepository(ref: ShareablePluginRef): boolean {
  return (
    (ref.type === 'skill' ? ref.source : ref.marketplace).type === 'github'
  );
}

/** Where a shared plugin or skill comes from, for Share and Add alike. */
function sharedPluginSource(ref: ShareablePluginRef): string {
  const source = ref.type === 'skill' ? ref.source : ref.marketplace;
  if (source.type === 'github') return `github.com/${source.repo}`;
  if (source.type === 'builtin') return SHARED_BOT_PREVIEW_COPY.source.builtIn;
  // Someone else's share can name any Codex marketplace.
  return officialMarketplaceRepository({
    id: source.id,
    sourceType: 'codex',
    sourceUrl: source.id,
  }) === undefined
    ? SHARED_BOT_PREVIEW_COPY.source.otherCodex
    : SHARED_BOT_PREVIEW_COPY.source.codexCatalog;
}

/** CAN-10045: the commit a plugin is pinned to, in its short form. */
function pinnedRevision(ref: PinnedShareablePluginRef): string | undefined {
  return 'revision' in ref && ref.revision !== undefined
    ? ref.revision.slice(0, 7)
    : undefined;
}

export interface SharedBotPluginListProps {
  /** A pinned plugin also shows its commit (CAN-9546). */
  readonly plugins: readonly PinnedShareablePluginRef[];
  /** The list's test id, and its rows'. */
  readonly dataTestId: string;
  readonly rowTestId: string;
  /** A plugin's mark, by its key (Add: not on this computer). */
  readonly markOf?: (key: string) => string | undefined;
}

/**
 * Plugins and skills a shared Bot carries, each by name, kind and source: the
 * rows the sharer reviews in Share and the person adding it reviews in Add
 * (CAN-9924). Long names and sources wrap, so the whole source is readable.
 */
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
          // Plugin names and their source repositories: the whole row is
          // blocked in session replay.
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
