'use client';

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import type {
  BotColor,
  BotGlyph as BotGlyphValue,
} from '@canopy/protocol/bot-glyph';
import {
  isBotLive,
  type BotLivenessSource,
} from '@canopy/protocol/bot-liveness';
import { deriveBotColors, type BotColors } from '../../lib/bot-colors';
import { useBotColorTheme } from './useBotColorTheme';

/** Display identity of one Bot. Display data only, never authority. */
export interface BotIdentity {
  readonly botId: string;
  readonly name: string;
  readonly glyph: BotGlyphValue;
  /**
   * `false` once the Bot is archived (`isBotLive`). Names of past senders
   * still show; surfaces about the Bot's current activity render nothing.
   */
  readonly live: boolean;
}

/**
 * The one shared Bot identity source for display surfaces (message titles,
 * bubbles, rows). A synchronous lookup, read during render: an unknown or
 * deleted Bot is `null`. A host gives no directory while the `bots` Labs
 * experiment is off, so every consumer then renders as it did before.
 */
export interface BotIdentityDirectory {
  get(botId: string): BotIdentity | null;
  /**
   * Called after render when `get` answered `null`, so a host can read its
   * registry again (a Bot made since the last read). Hosts throttle it.
   */
  onMiss?(botId: string): void;
}

/** A registry row's display fields; `BotRecord` fits. */
export interface BotIdentitySource extends BotLivenessSource {
  readonly botId: string;
  readonly name: string;
  readonly glyph: BotGlyphValue;
}

/** A directory over registry rows. A tombstoned row is unknown. */
export function createBotIdentityDirectory(
  records: readonly BotIdentitySource[],
): BotIdentityDirectory {
  const byId = new Map<string, BotIdentity>();
  for (const record of records) {
    if (record.deletedAt) continue;
    byId.set(record.botId, {
      botId: record.botId,
      name: record.name,
      glyph: record.glyph,
      live: isBotLive(record),
    });
  }
  return { get: (botId) => byId.get(botId) ?? null };
}

const DirectoryContext = createContext<BotIdentityDirectory | null>(null);

/**
 * Mount once per window or app root. Give a new directory object when the
 * list changes, and `null` while the experiment is off or the list is not
 * loaded.
 */
export function BotIdentityDirectoryProvider({
  directory,
  children,
}: {
  directory: BotIdentityDirectory | null;
  children: ReactNode;
}): JSX.Element {
  return (
    <DirectoryContext.Provider value={directory}>
      {children}
    </DirectoryContext.Provider>
  );
}

/**
 * The window's directory, or `null` while the `bots` Labs experiment is off
 * or the list is not loaded. A surface that lists Bot activity reads it to
 * stay closed (and read nothing) while Bots is off.
 */
export function useBotIdentityDirectory(): BotIdentityDirectory | null {
  return useContext(DirectoryContext);
}

/** The live identity of `botId`, or `null` when the host cannot name it. */
export function useBotIdentity(botId: string | undefined): BotIdentity | null {
  const directory = useContext(DirectoryContext);
  const identity =
    directory && botId !== undefined ? directory.get(botId) : null;
  const missed = directory !== null && botId !== undefined && !identity;
  useEffect(() => {
    if (missed && botId !== undefined) directory?.onMiss?.(botId);
  }, [directory, botId, missed]);
  return identity;
}

/** The identity color of a glyph; the default glyph has none, so no tint. */
export function botTintColor(glyph: BotGlyphValue): BotColor | null {
  return glyph.kind === 'default' ? null : glyph.color;
}

/**
 * Derived colors of `color` for the element behind the returned ref, through
 * the shared contrast helper. `null` until the element's theme is read, or
 * with no color.
 */
export function useBotColors<Element extends HTMLElement>(
  color: BotColor | null,
): { ref: RefObject<Element | null>; colors: BotColors | null } {
  const ref = useRef<Element>(null);
  const theme = useBotColorTheme(ref);
  return {
    ref,
    colors: color && theme ? deriveBotColors(color, theme) : null,
  };
}

/**
 * The Bot tint behind a bubble's content: an aria-hidden layer, so a bubble
 * keeps one element type, and its content keeps its state and focus, whether
 * or not it is tinted. Put it first in a surface with `relative isolate`.
 * Only `deriveBotColors` turns the stored color into the fill; until the
 * theme is read, the surface's own neutral fill shows.
 */
export function BotTintLayer({ color }: { color: BotColor }): JSX.Element {
  const { ref, colors } = useBotColors<HTMLSpanElement>(color);
  return (
    <span
      ref={ref}
      aria-hidden="true"
      data-bot-tint-layer=""
      className="pointer-events-none absolute inset-0 -z-10 rounded-xl"
      style={colors ? { backgroundColor: colors.bubble } : undefined}
    />
  );
}
