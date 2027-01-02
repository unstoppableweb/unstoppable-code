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
import {
  botGlyphColor,
  type BotColor,
  type BotGlyph as BotGlyphValue,
} from '@canopy/protocol/bot-glyph';
import {
  isBotLive,
  type BotLivenessSource,
} from '@canopy/protocol/bot-liveness';
import { deriveBotColors, type BotColors } from '../../lib/bot-colors';
import { useBotColorTheme } from './useBotColorTheme';

export interface BotIdentity {
  readonly botId: string;
  readonly name: string;
  readonly glyph: BotGlyphValue;
  readonly live: boolean;
}

export interface BotIdentityDirectory {
  get(botId: string): BotIdentity | null;
  onMiss?(botId: string): void;
}

export interface BotIdentitySource extends BotLivenessSource {
  readonly botId: string;
  readonly name: string;
  readonly glyph: BotGlyphValue;
}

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

const ImagesWithheldContext = createContext(false);

export function BotImagesWithheldProvider({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return (
    <ImagesWithheldContext.Provider value={true}>
      {children}
    </ImagesWithheldContext.Provider>
  );
}

export function useBotImagesWithheld(): boolean {
  return useContext(ImagesWithheldContext);
}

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

export function useBotIdentityDirectory(): BotIdentityDirectory | null {
  return useContext(DirectoryContext);
}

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

export function botTintColor(glyph: BotGlyphValue): BotColor | null {
  return botGlyphColor(glyph);
}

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
