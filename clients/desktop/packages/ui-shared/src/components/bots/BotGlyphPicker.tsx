'use client';
import { useId, useRef, useState, type JSX, type ReactNode } from 'react';
import {
  botGlyphColor,
  normalizeSingleEmoji,
  type BotColor,
  type BotGlyph as BotGlyphValue,
} from '@canopy/protocol/bot-glyph';
import { SIDEBAR_ITEM_GROUP_COLORS } from '@canopy/protocol/sidebar';
import { PencilIcon } from '../../icons/AppIcons';
import { deriveBotColors } from '../../lib/bot-colors';
import { isMacPlatform } from '../../lib/shortcut-platform';
import { Button } from '../../primitives/Button';
import { FieldError, TextInput } from '../../primitives/Field';
import { SearchEmptyState, SearchField } from '../../primitives/SearchField';
import { SegmentedControl } from '../../primitives/SegmentedControl';
import { Tooltip } from '../../primitives/Tooltip';
import { ColorSwatchPicker } from '../ColorSwatchPicker';
import { BotCustomColor } from './BotCustomColor';
import { BotGlyph } from './BotGlyph';
import { BOT_ICON_OPTIONS } from './bot-icons';
import emojiData from './emoji-data.json';
import { useBotColorTheme } from './useBotColorTheme';

/** Tabs in display order. Generate and Upload show only with their panels. */
export type BotGlyphPickerTab = 'bot' | 'generate' | 'emoji' | 'upload';
type BotGlyphPickerExtraTab = Extract<BotGlyphPickerTab, 'generate' | 'upload'>;

export interface BotGlyphPickerProps {
  readonly value: BotGlyphValue;
  readonly onChange: (value: BotGlyphValue) => void;
  /** Host-owned recent history; no persistence or invented usage in display UI. */
  readonly recentEmojis?: readonly string[];
  readonly initialTab?: BotGlyphPickerTab;
  readonly disabled?: boolean;
  /**
   * Panels for the Generate and Upload tabs (CAN-9945, CAN-9946). A tab is
   * shown only when its panel is given.
   */
  readonly extraPanels?: Partial<Record<BotGlyphPickerExtraTab, ReactNode>>;
}

const TABS: readonly { id: BotGlyphPickerTab; label: string }[] = [
  { id: 'bot', label: 'Bot' },
  { id: 'generate', label: 'Generate' },
  { id: 'emoji', label: 'Emoji' },
  { id: 'upload', label: 'Upload' },
];
const DEFAULT_COLOR: BotColor = { kind: 'theme', key: 'categorical-1' };
const EMOJI_PAGE = 120;
// Unicode category metadata stays intact; visible headings follow our copy rules.
const EMOJI_GROUPS = emojiData.map((group) => ({
  ...group,
  label: (group.label.charAt(0) + group.label.slice(1).toLowerCase()).replace(
    ' & ',
    ' and ',
  ),
}));
// Fixed text: the refusal never repeats what was typed.
const EMOJI_ERROR = 'Use a single emoji.';

function emojiPickerHint(): string {
  if (isMacPlatform())
    return 'Press Control-Command-Space to open the emoji picker.';
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  return agent.includes('Windows')
    ? 'Press Windows-period to open the emoji picker.'
    : 'Paste one from your system emoji picker.';
}

/** Controlled picker body; wrap in Popover, or use BotGlyphControl. */
export function BotGlyphPicker({
  value,
  onChange,
  recentEmojis = [],
  initialTab = 'bot',
  disabled = false,
  extraPanels = {},
}: BotGlyphPickerProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const theme = useBotColorTheme(rootRef);
  const id = useId();
  const tabs = TABS.filter(
    (item) =>
      (item.id !== 'generate' && item.id !== 'upload') ||
      extraPanels[item.id] !== undefined,
  );
  const [tab, setTab] = useState<BotGlyphPickerTab>(
    tabs.some((item) => item.id === initialTab) ? initialTab : 'bot',
  );
  const [defaultColor, setDefaultColor] = useState<BotColor>(DEFAULT_COLOR);
  const [query, setQuery] = useState('');
  const [typed, setTyped] = useState('');
  const [typedInvalid, setTypedInvalid] = useState(false);
  const [customOpen, setCustomOpen] = useState(
    botGlyphColor(value)?.kind === 'custom',
  );
  const [limit, setLimit] = useState(EMOJI_PAGE);
  const color = botGlyphColor(value) ?? defaultColor;
  const changeColor = (next: BotColor): void => {
    if (disabled) return;
    // A color prepares the next glyph choice without replacing the default
    // orbit or an image, which carry no color.
    if (value.kind === 'icon' || value.kind === 'emoji') {
      onChange({ ...value, color: next });
    } else setDefaultColor(next);
  };
  const pickEmoji = (emoji: string): void => {
    // The same rule every write meets; picker data always passes it.
    const normalized = normalizeSingleEmoji(emoji);
    if (normalized !== null)
      onChange({ kind: 'emoji', emoji: normalized, color });
  };
  const typeEmoji = (text: string): void => {
    setTyped(text);
    if (text.trim().length === 0) {
      setTypedInvalid(false);
      return;
    }
    const normalized = disabled ? null : normalizeSingleEmoji(text);
    setTypedInvalid(normalized === null);
    if (normalized !== null)
      onChange({ kind: 'emoji', emoji: normalized, color });
  };
  const search = query.trim().toLowerCase();
  const recent = [...new Set(recentEmojis)].flatMap((emoji) => {
    const item = emojiData
      .flatMap((group) => group.items)
      .find((entry) => entry[0] === emoji);
    return item ? [item] : [];
  });
  const groups = [
    ...(recent.length > 0 && !search
      ? [{ label: 'Frequently used', items: recent }]
      : []),
    ...EMOJI_GROUPS,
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
  const typedHintId = `${id}-emoji-hint`;
  let panel: ReactNode;
  if (tab === 'bot') {
    panel = (
      <>
        <div className="grid grid-cols-7 justify-items-center gap-2 px-4 py-4">
          {BOT_ICON_OPTIONS.map((option) => {
            const selected =
              value.kind === 'icon' && value.name === option.name;
            return (
              <Tooltip key={option.name} label={option.label} delay="long">
                <Button
                  variant="ghost"
                  iconOnly
                  size="lg"
                  stateFill={false}
                  aria-label={option.label}
                  aria-pressed={selected}
                  disabled={disabled}
                  onClick={(): void => {
                    setTyped('');
                    setTypedInvalid(false);
                    onChange({ kind: 'icon', name: option.name, color });
                  }}
                >
                  <span
                    className={`inline-flex rounded-lg ${selected ? 'ring-2 ring-line-selected ring-offset-2 ring-offset-base' : ''}`}
                  >
                    <BotGlyph
                      value={{ kind: 'icon', name: option.name, color }}
                      size="md"
                    />
                  </span>
                </Button>
              </Tooltip>
            );
          })}
        </div>
        <div className="flex flex-col gap-3 border-t px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <ColorSwatchPicker
              value={color.kind === 'theme' ? color.key : undefined}
              label="Avatar color"
              disabled={disabled}
              palette={SIDEBAR_ITEM_GROUP_COLORS.map((key) => {
                const c = theme
                  ? deriveBotColors({ kind: 'theme', key }, theme)
                  : null;
                return {
                  value: key,
                  label:
                    key === 'neutral' ? 'Neutral' : `Color ${key.slice(-1)}`,
                  color:
                    c?.swatch ??
                    `var(--${key === 'neutral' ? 'fg-secondary' : key})`,
                  ink: c?.swatchInk,
                };
              })}
              onChange={(key): void => {
                const found = SIDEBAR_ITEM_GROUP_COLORS.find(
                  (candidate) => candidate === key,
                );
                if (found) {
                  setCustomOpen(false);
                  changeColor({ kind: 'theme', key: found });
                }
              }}
            />
            <Tooltip label="Custom color">
              <Button
                variant={customOpen ? 'secondary' : 'ghost'}
                iconOnly
                size="compact"
                aria-label="Custom color"
                aria-expanded={customOpen}
                disabled={disabled}
                onClick={(): void => setCustomOpen(!customOpen)}
              >
                <PencilIcon size="sm" />
              </Button>
            </Tooltip>
          </div>
          {customOpen ? (
            <BotCustomColor
              color={color}
              theme={theme}
              disabled={disabled}
              onChange={changeColor}
            />
          ) : null}
        </div>
      </>
    );
  } else if (tab === 'emoji') {
    panel = (
      <>
        <div className="flex flex-col gap-1.5 border-b px-3 py-3">
          <TextInput
            value={typed}
            aria-label="Emoji"
            placeholder="Paste or type an emoji"
            aria-invalid={typedInvalid}
            aria-describedby={typedHintId}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            onChange={(event): void => typeEmoji(event.target.value)}
          />
          {typedInvalid ? (
            <FieldError id={typedHintId}>{EMOJI_ERROR}</FieldError>
          ) : (
            <span id={typedHintId} className="text-xs fg-tertiary">
              {emojiPickerHint()}
            </span>
          )}
        </div>
        <div className="border-b px-3 py-2">
          <SearchField
            value={query}
            onValueChange={(next): void => {
              setQuery(next);
              setLimit(EMOJI_PAGE);
            }}
            aria-label="Search emoji"
            placeholder="Search emoji"
            clearOnEscape={false}
          />
        </div>
        <div className="flex max-h-72 flex-col gap-3 overflow-auto px-3 py-3">
          {emojis
            .filter((group) => group.items.length > 0)
            .map((group) => (
              <div key={group.label} className="flex flex-col gap-1.5">
                <span className="text-xs fg-tertiary">{group.label}</span>
                <div className="flex flex-wrap gap-0.5">
                  {group.items.map(([emoji, label]) => (
                    <Tooltip key={emoji} label={label ?? ''} delay="long">
                      <Button
                        variant="ghost"
                        iconOnly
                        iconShape="nested"
                        size="md"
                        aria-label={label ?? 'Emoji'}
                        aria-pressed={
                          value.kind === 'emoji' && value.emoji === emoji
                        }
                        disabled={disabled}
                        onClick={(): void => {
                          if (!emoji) return;
                          setTyped('');
                          setTypedInvalid(false);
                          pickEmoji(emoji);
                        }}
                      >
                        <span className="text-lg" aria-hidden="true">
                          {emoji}
                        </span>
                      </Button>
                    </Tooltip>
                  ))}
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
      </>
    );
  } else {
    panel = extraPanels[tab] ?? null;
  }
  return (
    <div
      ref={rootRef}
      className="flex w-96 max-w-full flex-col"
      data-testid="bot-glyph-picker"
    >
      <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
        <SegmentedControl<BotGlyphPickerTab>
          label="Avatar type"
          semantics="tabs"
          width="content"
          value={tab}
          disabled={disabled}
          options={tabs.map((item) => ({
            value: item.id,
            label: item.label,
            id: tabId(item.id),
            controls: panelId,
          }))}
          onChange={(next): void => {
            setTab(next);
            setQuery('');
            setLimit(EMOJI_PAGE);
          }}
        />
        {/* Never disabled by the value: disabling the focused button would
            drop focus out of the popover, and Escape would then close the
            host dialog with the change unsaved. */}
        <Button
          variant="ghost"
          size="compact"
          disabled={disabled}
          onClick={(): void => {
            setTyped('');
            setTypedInvalid(false);
            onChange({ kind: 'default' });
          }}
        >
          Reset
        </Button>
      </div>
      <div role="tabpanel" id={panelId} aria-labelledby={tabId(tab)}>
        {panel}
      </div>
    </div>
  );
}
