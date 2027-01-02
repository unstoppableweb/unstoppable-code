'use client';
import { useId, useRef, useState, type JSX } from 'react';
import {
  botGlyphColor,
  normalizeSingleEmoji,
  type BotColor,
  type BotGlyph as BotGlyphValue,
  type BotImageGlyph,
} from '@canopy/protocol/bot-glyph';
import { ChevronLeftMediumIcon, PlusMediumIcon } from '../../icons/AppIcons';
import { deriveBotColors } from '../../lib/bot-colors';
import { Button } from '../../primitives/Button';
import { SearchEmptyState, SearchField } from '../../primitives/SearchField';
import { OverlayScrollArea } from '../../primitives/OverlayScrollArea';
import { SegmentedControl } from '../../primitives/SegmentedControl';
import { Tooltip } from '../../primitives/Tooltip';
import { BotAvatarColors } from './BotAvatarColors';
import {
  BotAvatarGenerate,
  type BotAvatarGenerator,
} from './BotAvatarGenerate';
import { BotGlyphTile } from './BotGlyph';
import { BITMAP_AVATARS, bitmapAvatarSource } from './bot-portraits';
import { readBotShape, shapeGlyph } from './bot-shapes';
import { BOT_ICON_OPTIONS } from './bot-icons';
import emojiData from './emoji-data.json';
import { useBotColorTheme } from './useBotColorTheme';

export type BotGlyphPickerTab = 'avatars' | 'icons' | 'emoji';

export interface BotGlyphPickerProps {
  readonly value: BotGlyphValue;
  readonly botId?: string;
  readonly onChange: (value: BotGlyphValue) => void;
  readonly recentEmojis?: readonly string[];
  readonly generateAvatar?: BotAvatarGenerator;
  readonly initialTab?: BotGlyphPickerTab;
  readonly disabled?: boolean;
}

const TABS = [
  { id: 'avatars', label: 'Avatars' },
  { id: 'icons', label: 'Icons' },
  { id: 'emoji', label: 'Emoji' },
] as const;
const DEFAULT_COLOR: BotColor = { kind: 'theme', key: 'categorical-1' };
const CHOICE_GRID = 'grid grid-cols-6 justify-items-center gap-y-2';
const EMOJI_PAGE = 120;
const EMOJI_GROUPS = emojiData.map((group) => ({
  ...group,
  label: (group.label.charAt(0) + group.label.slice(1).toLowerCase()).replace(
    ' & ',
    ' and ',
  ),
}));

export function BotGlyphPicker({
  value,
  botId,
  onChange,
  recentEmojis = [],
  generateAvatar,
  initialTab = value.kind === 'icon' && !bitmapAvatarSource(value)
    ? 'icons'
    : value.kind === 'emoji'
      ? 'emoji'
      : 'avatars',
  disabled = false,
}: BotGlyphPickerProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const plusRef = useRef<HTMLButtonElement>(null);
  const theme = useBotColorTheme(rootRef);
  const id = useId();
  const [view, setView] = useState<BotGlyphPickerTab | 'generate'>(initialTab);
  const tab = view === 'generate' ? 'avatars' : view;
  const creating = view === 'generate' && generateAvatar !== undefined;
  const [generated, setGenerated] = useState<BotImageGlyph | null>(null);
  const [generatedColor, setGeneratedColor] = useState<BotColor | null>(null);
  const [defaultColor, setDefaultColor] = useState<BotColor>(DEFAULT_COLOR);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(EMOJI_PAGE);
  const showTab = (next: BotGlyphPickerTab): void => {
    setView(next);
    setGenerated(null);
    setGeneratedColor(null);
    setQuery('');
    setLimit(EMOJI_PAGE);
  };
  const color =
    (creating ? generatedColor : null) ?? botGlyphColor(value) ?? defaultColor;
  const duplicateChart =
    value.kind === 'icon' && value.name === 'line-chart'
      ? 'chart'
      : 'line-chart';
  const [custom, setCustom] = useState(
    color.kind === 'custom' ? color.hex : undefined,
  );
  const accent = theme ? deriveBotColors(color, theme).swatch : undefined;
  const changeColor = (next: BotColor): void => {
    if (disabled) return;
    if (creating) {
      setGeneratedColor(next);
      return;
    }
    const shape = readBotShape(value);
    if (shape) {
      onChange(shapeGlyph(shape, next));
    } else if (value.kind === 'icon' || value.kind === 'emoji') {
      onChange({ ...value, color: next });
    } else setDefaultColor(next);
  };
  const search = query.trim().toLowerCase();
  const recent = [...new Set(tab === 'emoji' ? recentEmojis : [])].flatMap(
    (emoji) => {
      const item = emojiData
        .flatMap((group) => group.items)
        .find((entry) => entry[0] === emoji);
      return item ? [item] : [];
    },
  );
  const groups = [
    ...(recent.length > 0 && !search
      ? [{ label: 'Frequently used', items: recent }]
      : []),
    ...(tab === 'emoji' ? EMOJI_GROUPS : []),
  ];
  let remaining = limit;
  let count = 0;
  const emojis = groups.map((group) => {
    const matches = group.items.filter((entry) =>
      `${entry[0]} ${entry[1]} ${group.label}`.toLowerCase().includes(search),
    );
    count += matches.length;
    const items = matches.slice(0, Math.max(0, remaining));
    remaining -= items.length;
    return { label: group.label, items };
  });
  const tabId = (item: BotGlyphPickerTab): string => `${id}-tab-${item}`;
  const panelId = `${id}-panel`;
  const choice = (
    label: string,
    glyph: Extract<BotGlyphValue, { kind: 'icon' | 'emoji' }>,
  ): JSX.Element => {
    const selected =
      glyph.kind === 'icon'
        ? value.kind === 'icon' && value.name === glyph.name
        : value.kind === 'emoji' && value.emoji === glyph.emoji;
    return (
      <Tooltip
        key={glyph.kind === 'emoji' ? glyph.emoji : glyph.name}
        label={label}
        delay="long"
        tone="inverse"
      >
        <Button
          variant="ghost"
          iconOnly
          iconShape="avatar"
          size="lg"
          stateFill={false}
          aria-label={label}
          aria-pressed={selected}
          disabled={disabled}
          onClick={(): void => onChange(glyph)}
        >
          <span
            className={`inline-flex rounded-full p-0.5 ${selected ? 'ring-2 ring-fg-selected' : ''}`}
          >
            <BotGlyphTile
              value={glyph}
              size="md"
              appearance={tab === 'avatars' ? 'avatar' : 'choice'}
              accent={accent}
            />
          </span>
        </Button>
      </Tooltip>
    );
  };
  return (
    <div
      ref={rootRef}
      className="flex w-74 max-w-full flex-col"
      data-testid="bot-glyph-picker"
    >
      <div className="relative flex flex-col items-center gap-4 px-4 pt-4">
        <BotGlyphTile
          value={creating && generated ? generated : value}
          botId={botId}
          theme={theme}
          size="xl"
          label="Avatar preview"
          accent={
            (creating && generated) || botGlyphColor(value) ? accent : undefined
          }
        />
        <SegmentedControl<BotGlyphPickerTab>
          label="Avatar type"
          semantics="tabs"
          width="fill"
          value={tab}
          disabled={disabled}
          options={TABS.map((item) => ({
            value: item.id,
            label: item.label,
            id: tabId(item.id),
            controls: panelId,
          }))}
          onChange={showTab}
        />
        {creating && (
          <div className="absolute left-2 top-2">
            <Tooltip label="Back to avatars">
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                aria-label="Back to avatars"
                disabled={disabled}
                onClick={(): void => {
                  showTab('avatars');
                  requestAnimationFrame(() => plusRef.current?.focus());
                }}
              >
                <ChevronLeftMediumIcon size="md" />
              </Button>
            </Tooltip>
          </div>
        )}
        <Button
          variant="ghost"
          size="compact"
          className="absolute right-2 top-2"
          disabled={disabled}
          onClick={(): void => {
            showTab(tab);
            setDefaultColor(DEFAULT_COLOR);
            setCustom(undefined);
            onChange({ kind: 'default' });
          }}
        >
          Reset
        </Button>
      </div>
      <div role="tabpanel" id={panelId} aria-labelledby={tabId(tab)}>
        {creating ? (
          <BotAvatarGenerate
            generate={generateAvatar}
            previewControl={{
              value: generated,
              onChange: setGenerated,
              background: accent,
            }}
            onUse={(glyph): void => {
              showTab('avatars');
              onChange(glyph);
            }}
            disabled={disabled}
          />
        ) : tab === 'avatars' ? (
          <div className={`${CHOICE_GRID} p-4`}>
            {BITMAP_AVATARS.map(({ id, name }) =>
              choice(name, { kind: 'icon', name: id, color }),
            )}
            {generateAvatar && (
              <Tooltip label="Generate avatar" className="self-center">
                <Button
                  ref={plusRef}
                  variant="secondary"
                  iconOnly
                  iconShape="avatar"
                  size="md"
                  aria-label="Generate avatar"
                  disabled={disabled}
                  onClick={(): void => setView('generate')}
                >
                  <PlusMediumIcon size="lg" />
                </Button>
              </Tooltip>
            )}
          </div>
        ) : tab === 'icons' ? (
          <div className={`${CHOICE_GRID} p-4`}>
            {BOT_ICON_OPTIONS.filter(({ name }) => name !== duplicateChart).map(
              ({ name, label }) => choice(label, { kind: 'icon', name, color }),
            )}
          </div>
        ) : (
          <>
            <div className="px-4 pt-3">
              <SearchField
                value={query}
                onValueChange={(next): void => {
                  const emoji = normalizeSingleEmoji(next);
                  if (emoji) onChange({ kind: 'emoji', emoji, color });
                  setQuery(emoji ?? next);
                  setLimit(EMOJI_PAGE);
                }}
                aria-label="Search emoji"
                placeholder="Search or paste an emoji"
                disabled={disabled}
                clearOnEscape={false}
              />
            </div>
            <OverlayScrollArea className="h-52">
              <div className="flex flex-col gap-3 px-4 py-2">
                {emojis
                  .filter((group) => group.items.length > 0)
                  .map((group) => (
                    <div key={group.label} className="flex flex-col gap-1.5">
                      <span className="text-xs fg-tertiary">{group.label}</span>
                      <div className={CHOICE_GRID}>
                        {group.items.map(([emoji, label]) => {
                          const normalized =
                            emoji && normalizeSingleEmoji(emoji);
                          return normalized
                            ? choice(label ?? 'Emoji', {
                                kind: 'emoji',
                                emoji: normalized,
                                color,
                              })
                            : null;
                        })}
                      </div>
                    </div>
                  ))}
                {count === 0 ? (
                  <SearchEmptyState
                    title="Nothing matches your search."
                    actionLabel="Clear search"
                    onAction={(): void => setQuery('')}
                  />
                ) : null}
                {count > limit ? (
                  <Button
                    variant="secondary"
                    size="compact"
                    onClick={(): void => setLimit(limit + EMOJI_PAGE)}
                  >
                    Show more emoji
                  </Button>
                ) : null}
              </div>
            </OverlayScrollArea>
          </>
        )}
      </div>
      <div className="border-t px-4 py-2.5 pointer-coarse:py-3.5">
        <BotAvatarColors
          color={color}
          custom={custom}
          theme={theme}
          disabled={disabled}
          onChange={changeColor}
        />
      </div>
    </div>
  );
}
