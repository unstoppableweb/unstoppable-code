'use client';
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  botGlyphColor,
  normalizeSingleEmoji,
  type BotColor,
  type BotGlyph as BotGlyphValue,
} from '@canopy/protocol/bot-glyph';
import { BackIcon, MoreHorizontalIcon, PencilIcon } from '../../icons/AppIcons';
import { deriveBotColors } from '../../lib/bot-colors';
import { isMacPlatform } from '../../lib/shortcut-platform';
import { Button } from '../../primitives/Button';
import { FieldError, TextInput } from '../../primitives/Field';
import { SearchEmptyState, SearchField } from '../../primitives/SearchField';
import { OverlayScrollArea } from '../../primitives/OverlayScrollArea';
import { SegmentedControl } from '../../primitives/SegmentedControl';
import { Tooltip } from '../../primitives/Tooltip';
import { BotAvatarColors } from './BotAvatarColors';
import { BotCustomColor } from './BotCustomColor';
import { BotGlyph } from './BotGlyph';
import {
  BOT_SHAPES,
  BOT_STROKES,
  DEFAULT_BOT_STROKE,
  readBotShape,
  shapeName,
  type BotStroke,
} from './bot-shapes';
import { BotShapeMark } from './BotShapeMark';
import { BOT_ICON_OPTIONS } from './bot-icons';
import emojiData from './emoji-data.json';
import { useBotColorTheme } from './useBotColorTheme';

export type BotGlyphPickerTab = 'bot' | 'generate' | 'emoji' | 'upload';
type BotGlyphPickerExtraTab = Extract<BotGlyphPickerTab, 'generate' | 'upload'>;

export interface BotGlyphPickerProps {
  readonly value: BotGlyphValue;
  readonly onChange: (value: BotGlyphValue) => void;
  readonly recentEmojis?: readonly string[];
  readonly initialTab?: BotGlyphPickerTab;
  readonly disabled?: boolean;
  readonly extraPanels?: Partial<Record<BotGlyphPickerExtraTab, ReactNode>>;
}

type PickerPage = BotGlyphPickerTab | 'shapes' | 'icons' | 'color';
const LIBRARY = [
  { id: 'shapes', label: 'Shapes' },
  { id: 'icons', label: 'Icons' },
  { id: 'emoji', label: 'Emoji' },
  { id: 'color', label: 'Custom color' },
] as const;
const FEATURED = BOT_SHAPES.slice(0, 14);
const DEFAULT_COLOR: BotColor = { kind: 'theme', key: 'categorical-1' };
const EMOJI_PAGE = 120;
const EMOJI_GROUPS = emojiData.map((group) => ({
  ...group,
  label: (group.label.charAt(0) + group.label.slice(1).toLowerCase()).replace(
    ' & ',
    ' and ',
  ),
}));
const EMOJI_ERROR = 'Use a single emoji.';

function emojiPickerHint(): string {
  if (isMacPlatform())
    return 'Press Control-Command-Space to open the emoji picker.';
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  return agent.includes('Windows')
    ? 'Press Windows-period to open the emoji picker.'
    : 'Paste one from your system emoji picker.';
}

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
  const choice = readBotShape(value);
  const tabs: { id: PickerPage; label: string }[] = [
    { id: 'bot', label: 'Bot' },
  ];
  if (extraPanels.generate !== undefined)
    tabs.push({ id: 'generate', label: 'Generate' });
  if (extraPanels.upload !== undefined)
    tabs.push({ id: 'upload', label: 'Upload' });
  const [tab, setTab] = useState<PickerPage>(() => {
    if (initialTab === 'emoji') return 'emoji';
    if (initialTab === 'bot' && value.kind === 'icon' && !choice)
      return 'icons';
    return tabs.some((item) => item.id === initialTab) ? initialTab : 'bot';
  });
  const inLibrary = LIBRARY.some((item) => item.id === tab);
  const moreRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const previousLibrary = useRef(inLibrary);
  useLayoutEffect(() => {
    if (previousLibrary.current !== inLibrary) {
      previousLibrary.current = inLibrary;
      (inLibrary ? backRef : moreRef).current?.focus({ preventScroll: true });
    }
  }, [inLibrary]);
  const [defaultColor, setDefaultColor] = useState<BotColor>(DEFAULT_COLOR);
  const [nextStroke, setNextStroke] = useState<BotStroke>(DEFAULT_BOT_STROKE);
  const stroke = choice?.stroke ?? nextStroke;
  const [query, setQuery] = useState('');
  const [typed, setTyped] = useState('');
  const [typedInvalid, setTypedInvalid] = useState(false);
  const [limit, setLimit] = useState(EMOJI_PAGE);
  const color = botGlyphColor(value) ?? defaultColor;
  const [custom, setCustom] = useState(
    color.kind === 'custom' ? color.hex : undefined,
  );
  const ink = theme ? deriveBotColors(color, theme).ink : undefined;
  const changeColor = (next: BotColor): void => {
    if (disabled) return;
    if (value.kind === 'icon' || value.kind === 'emoji') {
      onChange({ ...value, color: next });
    } else setDefaultColor(next);
  };
  const pickEmoji = (emoji: string): void => {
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
  const tabId = (item: PickerPage): string => `${id}-tab-${item}`;
  const panelId = `${id}-panel`;
  const typedHintId = `${id}-emoji-hint`;
  let panel: ReactNode;
  if (tab === 'bot' || tab === 'shapes') {
    const compact =
      choice && !FEATURED.includes(choice.shape)
        ? [...FEATURED.slice(0, -1), choice.shape]
        : FEATURED;
    const shapes = tab === 'shapes' ? BOT_SHAPES : compact;
    panel = (
      <>
        {tab === 'shapes' && (
          <div className="flex justify-center pt-3">
            <SegmentedControl
              label="Stroke width"
              width="content"
              value={String(stroke)}
              options={BOT_STROKES.map((width) => ({
                value: String(width),
                label: `${width} px`,
              }))}
              disabled={disabled}
              onChange={(next): void => {
                const width = BOT_STROKES.find((w) => String(w) === next);
                if (!width) return;
                setNextStroke(width);
                if (choice)
                  onChange({
                    kind: 'icon',
                    name: shapeName(choice.shape, width),
                    color,
                  });
              }}
            />
          </div>
        )}
        <div
          className={
            tab === 'bot'
              ? 'grid grid-cols-5 justify-items-center gap-y-4 px-3 pt-5 pb-3'
              : 'grid grid-cols-6 justify-items-center gap-y-2 px-3 pt-4 pb-2'
          }
        >
          {shapes.map((shape) => {
            const selected = choice?.shape === shape;
            return (
              <Tooltip
                key={shape.label}
                label={shape.label}
                delay="long"
                tone="inverse"
              >
                <Button
                  variant="ghost"
                  iconOnly
                  iconShape="nested"
                  stateFill={false}
                  size="lg"
                  aria-label={shape.label}
                  aria-pressed={selected}
                  disabled={disabled}
                  onClick={(): void => {
                    onChange({
                      kind: 'icon',
                      name: shapeName(shape, stroke),
                      color,
                    });
                  }}
                >
                  <span
                    className={`inline-flex size-9 rounded-lg p-0.5 ${selected ? 'ring-1 ring-line-selected' : ''}`}
                    style={{ color: ink }}
                  >
                    <BotShapeMark shape={shape} stroke={stroke} />
                  </span>
                </Button>
              </Tooltip>
            );
          })}

          {tab === 'bot' && (
            <Tooltip label="More avatar options" tone="inverse">
              <Button
                ref={moreRef}
                variant="ghost"
                size="lg"
                iconOnly
                iconShape="nested"
                aria-label="More avatar options"
                disabled={disabled}
                onClick={(): void => setTab('shapes')}
              >
                <MoreHorizontalIcon size="lg" />
              </Button>
            </Tooltip>
          )}
        </div>
      </>
    );
  } else if (tab === 'icons') {
    panel = (
      <div className="grid grid-cols-5 justify-items-center gap-y-2 px-3 pt-4 pb-2">
        {BOT_ICON_OPTIONS.map((option) => {
          const selected = value.kind === 'icon' && value.name === option.name;
          return (
            <Tooltip
              key={option.name}
              label={option.label}
              delay="long"
              tone="inverse"
            >
              <Button
                variant="ghost"
                iconOnly
                iconShape="nested"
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
                  className={`inline-flex rounded-lg p-0.5 ${selected ? 'ring-1 ring-line-selected' : ''}`}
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
    );
  } else if (tab === 'color') {
    panel = (
      <BotCustomColor
        color={color}
        theme={theme}
        disabled={disabled}
        onChange={(next): void => {
          if (next.kind === 'custom') setCustom(next.hex);
          changeColor(next);
        }}
      />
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
        <OverlayScrollArea className="max-h-72">
          <div className="flex flex-col gap-3 px-3 py-3">
            {emojis
              .filter((group) => group.items.length > 0)
              .map((group) => (
                <div key={group.label} className="flex flex-col gap-1.5">
                  <span className="text-xs fg-tertiary">{group.label}</span>
                  <div className="flex flex-wrap gap-0.5">
                    {group.items.map(([emoji, label]) => (
                      <Tooltip
                        key={emoji}
                        label={label ?? ''}
                        delay="long"
                        tone="inverse"
                      >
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
        </OverlayScrollArea>
      </>
    );
  } else {
    panel = extraPanels[tab] ?? null;
  }
  return (
    <div
      ref={rootRef}
      className="flex w-74 max-w-full flex-col"
      data-testid="bot-glyph-picker"
    >
      <div className="flex items-center justify-between gap-1 border-b p-2">
        {inLibrary && (
          <Tooltip label="Back" tone="inverse">
            <Button
              ref={backRef}
              variant="ghost"
              size="compact"
              iconOnly
              iconShape="nested"
              aria-label="Back"
              disabled={disabled}
              onClick={(): void => setTab('bot')}
            >
              <BackIcon size="sm" />
            </Button>
          </Tooltip>
        )}
        <SegmentedControl<PickerPage>
          label={inLibrary ? 'Avatar options' : 'Avatar type'}
          semantics="tabs"
          width="content"
          value={tab}
          disabled={disabled}
          options={(inLibrary ? LIBRARY : tabs).map((item) => ({
            ...(item.id === 'color'
              ? { icon: <PencilIcon size="sm" />, tooltip: item.label }
              : {}),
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
        {!inLibrary && (
          <Button
            variant="ghost"
            size="compact"
            disabled={disabled}
            onClick={(): void => {
              setTyped('');
              setTypedInvalid(false);
              setDefaultColor(DEFAULT_COLOR);
              setNextStroke(DEFAULT_BOT_STROKE);
              onChange({ kind: 'default' });
            }}
          >
            Reset
          </Button>
        )}
      </div>
      <div role="tabpanel" id={panelId} aria-labelledby={tabId(tab)}>
        {panel}
        {(tab === 'bot' || tab === 'shapes' || tab === 'icons') && (
          <BotAvatarColors
            color={color}
            custom={custom}
            theme={theme}
            disabled={disabled}
            onChange={changeColor}
          />
        )}
      </div>
    </div>
  );
}
