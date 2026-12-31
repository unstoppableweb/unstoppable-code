'use client';

/**
 * The conversational New Bot setup's pieces (CAN-10617), shown in the new
 * Bot's own chat; the host renders the real chat surface around them.
 *
 * - `BotSetupStep`: one numbered step, its circle in the gutter left of the
 *   Bot's line, a check once answered.
 * - `BotSetupCard`: the Bot's first card. A large avatar with a "+" opens
 *   the Bot icon picker; under it, the onboarding bot step's own identity
 *   form (`OnboardingBotIdentity`); then Continue.
 * - `BotNamedHeader`: the card once named, as a compact header.
 * - `BotTemplateBubbles`: the templates as the onboarding first-job step's
 *   bubbles (`RoleBubbles`), all of them.
 * - `BotCreateProposalCard`: a chat's create proposal, which opens the setup.
 */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  BotGlyph as BotGlyphValue,
  BotImageGlyph,
} from '@canopy/protocol/bot-glyph';
import type {
  BotTemplate,
  BotTemplateId,
} from '@canopy/protocol/bots/bot-templates';
import { BOT_NAME_MAX_LENGTH } from '@canopy/protocol/canopy-core/core';
import {
  Button,
  OnboardingBotIdentity,
  Popover,
  RoleBubbles,
  Surface,
  Tooltip,
  type ChoiceBubble,
} from '@canopy/ui-shared/components';
import { TranscriptCard } from '@canopy/ui-shared/components/chat';
import {
  BotAvatarGenerate,
  BotGlyph,
  BotGlyphPicker,
  BotImageUpload,
  type BotAvatarGenerator,
  type BotColorTheme,
} from '@canopy/ui-shared/components/bots';
import { BOT_ICON_OPTIONS } from '@canopy/ui-shared/components/bots/bot-icons';
import {
  CheckIcon,
  MoreHorizontalIcon,
  PlusIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BotDraftGlyph } from './BotDraftGlyph';
import { BotSetupEditButton } from './BotSetupEditButton';
import { NEW_BOT_SETUP_COPY } from './bots-copy';

/** The onboarding first-job step's bubble tuning. */
const TEMPLATE_BUBBLES = {
  drift: 26,
  swirl: 0.16,
  entranceGrow: 2.4,
  entranceStagger: 0.28,
} as const;

export interface BotSetupCardProps {
  readonly name: string;
  readonly glyph: BotGlyphValue;
  readonly suggestions: readonly string[];
  readonly tileSeeds: readonly string[];
  readonly selectedTile: number | null;
  readonly theme: BotColorTheme | null;
  /** A tile is being drawn or the identity saved, so Continue waits. */
  readonly busy: boolean;
  /** Why the last save failed, under the card. */
  readonly error?: string | null;
  readonly rootRef: (element: HTMLDivElement | null) => void;
  readonly onNameChange: (name: string) => void;
  readonly onSelectTile: (index: number) => void;
  readonly onShuffle: () => void;
  readonly onUseGenerated: (glyph: BotImageGlyph) => void;
  readonly onGlyphChange: (glyph: BotGlyphValue) => void;
  readonly generateAvatar?: BotAvatarGenerator;
  readonly onContinue: () => void;
}

/** The large avatar: dashed while it has none, with a "+" to pick one. */
function AvatarPicker({
  glyph,
  onChange,
  generateAvatar,
}: {
  readonly glyph: BotGlyphValue;
  readonly onChange: (glyph: BotGlyphValue) => void;
  readonly generateAvatar?: BotAvatarGenerator;
}): JSX.Element {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const id = useId();
  const use = (next: BotGlyphValue): void => {
    onChange(next);
    setOpen(false);
  };
  // The avatar shows what the card holds; the "+" on it is the control.
  return (
    <span
      className="relative inline-flex shrink-0"
      data-testid="bot-setup-avatar"
    >
      {glyph.kind === 'default' ? (
        <BotDraftGlyph size="xl" />
      ) : (
        <BotGlyph value={glyph} size="xl" emojiTile={false} />
      )}
      <Tooltip label={NEW_BOT_SETUP_COPY.chooseAvatar} suppressed={open}>
        <Button
          ref={anchorRef}
          variant="secondary"
          size="xs"
          iconOnly
          className="absolute -bottom-1 -right-1"
          aria-label={NEW_BOT_SETUP_COPY.chooseAvatar}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={(): void => setOpen(!open)}
          data-testid="bot-setup-avatar-picker"
        >
          <PlusIcon size="xs" />
        </Button>
      </Tooltip>
      <Popover
        id={id}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        returnFocusRef={anchorRef}
        aria-label={NEW_BOT_SETUP_COPY.chooseAvatar}
        width="content"
        inset="flush"
      >
        <div data-canopy-escape-boundary="true">
          <BotGlyphPicker
            value={glyph}
            onChange={onChange}
            initialTab="bot"
            extraPanels={{
              ...(generateAvatar === undefined
                ? {}
                : {
                    generate: (
                      <BotAvatarGenerate
                        generate={generateAvatar}
                        onUse={use}
                      />
                    ),
                  }),
              upload: <BotImageUpload onUse={use} />,
            }}
          />
        </div>
      </Popover>
    </span>
  );
}

/** The Bot's first card: its avatar, name and tiles, then Continue. */
export function BotSetupCard(props: BotSetupCardProps): JSX.Element {
  const root = useRef<HTMLDivElement | null>(null);
  const { rootRef } = props;
  useEffect(() => {
    // The cursor starts in the name.
    root.current
      ?.querySelector<HTMLInputElement>('[data-testid=onboarding-bot-name]')
      ?.focus();
  }, []);
  const trimmed = props.name.trim();
  const named = trimmed !== '';
  return (
    <TranscriptCard data-testid="bot-setup-card">
      <div className="flex flex-col gap-5 p-4">
        <div className="flex items-center gap-4">
          <AvatarPicker
            glyph={props.glyph}
            onChange={props.onGlyphChange}
            {...(props.generateAvatar === undefined
              ? {}
              : { generateAvatar: props.generateAvatar })}
          />
          <span
            className={`min-w-0 truncate font-medium ${named ? `fg-primary ${REPLAY_MASK_CLASS}` : 'fg-tertiary'}`}
          >
            {named ? trimmed : NEW_BOT_SETUP_COPY.namePlaceholder}
          </span>
        </div>
        <OnboardingBotIdentity
          rootRef={(element): void => {
            root.current = element;
            rootRef(element);
          }}
          theme={props.theme}
          name={props.name}
          onNameChange={props.onNameChange}
          nameMaxLength={BOT_NAME_MAX_LENGTH}
          error={props.error ?? null}
          suggestions={props.suggestions}
          tileSeeds={props.tileSeeds}
          selectedTile={props.selectedTile}
          onSelectTile={props.onSelectTile}
          onShuffle={props.onShuffle}
          onUseGenerated={props.onUseGenerated}
          namePlaceholder={NEW_BOT_SETUP_COPY.namePlaceholder}
          {...(props.generateAvatar === undefined
            ? {}
            : { generateAvatar: props.generateAvatar })}
        />
        <div className="flex justify-end">
          <Button
            variant="primary"
            disabled={!named || props.busy}
            onClick={props.onContinue}
            data-testid="bot-setup-continue"
          >
            {NEW_BOT_SETUP_COPY.continue}
          </Button>
        </div>
      </div>
    </TranscriptCard>
  );
}

/** The first card once named: the avatar and name. */
export function BotNamedHeader({
  name,
  glyph,
  onEdit,
}: {
  readonly name: string;
  readonly glyph: BotGlyphValue;
  /** Re-opens the first card; absent, no pencil. */
  readonly onEdit?: () => void;
}): JSX.Element {
  return (
    <TranscriptCard data-testid="bot-setup-named">
      <div className="flex items-center gap-2.5 px-3 py-2">
        <BotGlyph value={glyph} size="sm" />
        <span
          className={`min-w-0 truncate font-medium fg-primary ${REPLAY_MASK_CLASS}`}
        >
          {name}
        </span>
        {onEdit === undefined ? null : (
          <BotSetupEditButton
            label={NEW_BOT_SETUP_COPY.editIdentity}
            onClick={onEdit}
            testId="bot-setup-edit-identity"
          />
        )}
      </div>
    </TranscriptCard>
  );
}

function templateIcon(template: BotTemplate): ChoiceBubble['icon'] {
  const Icon =
    BOT_ICON_OPTIONS.find((option) => option.name === template.glyph.name)
      ?.icon ?? MoreHorizontalIcon;
  return ({ size }) => <Icon size={size ?? 16} exactSize aria-hidden />;
}

/** The bubble box never gets smaller than this, nor larger than the max. */
const BUBBLES_MIN_HEIGHT = 300;
const BUBBLES_MAX_HEIGHT = 560;
/** Room kept between the bubbles and the bottom of the transcript. */
const BUBBLES_BOTTOM_GAP = 16;

/**
 * The height that fills the transcript's free space below `element`, so the
 * bubbles gather in the middle of it rather than leaving a gap above the
 * composer. Bounded, so a short window scrolls instead of squashing them.
 */
function useFreeHeight(element: HTMLDivElement | null): number {
  const [height, setHeight] = useState(BUBBLES_MIN_HEIGHT);
  useEffect(() => {
    if (element === null) return undefined;
    let scroller: HTMLElement | null = element.parentElement;
    while (scroller !== null) {
      const overflow = getComputedStyle(scroller).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') break;
      scroller = scroller.parentElement;
    }
    if (scroller === null) return undefined;
    const area = scroller;
    const measure = (): void => {
      const top =
        element.getBoundingClientRect().top -
        area.getBoundingClientRect().top +
        area.scrollTop;
      const free = area.clientHeight - top - BUBBLES_BOTTOM_GAP;
      setHeight(
        Math.round(
          Math.min(BUBBLES_MAX_HEIGHT, Math.max(BUBBLES_MIN_HEIGHT, free)),
        ),
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return (): void => observer.disconnect();
  }, [element]);
  return height;
}

/** The templates, as the onboarding first-job step's bubbles: all of them. */
export function BotTemplateBubbles({
  templates,
  onPick,
}: {
  /** The templates this host offers, in order. */
  readonly templates: readonly BotTemplate[];
  readonly onPick: (templateId: BotTemplateId) => void;
}): JSX.Element {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const height = useFreeHeight(element);
  const items: ChoiceBubble[] = templates.map((template) => ({
    id: template.id,
    label: template.name,
    icon: templateIcon(template),
  }));
  return (
    <div
      ref={setElement}
      className="flex flex-col"
      style={{ height }}
      data-testid="bot-setup-templates"
    >
      <RoleBubbles
        aria-label={NEW_BOT_SETUP_COPY.templates}
        items={items}
        iconSize={28}
        wrapLabels
        selectedId={null}
        onChoose={(id): void => {
          const template = templates.find((t) => t.id === id);
          if (template !== undefined) onPick(template.id);
        }}
        tuning={TEMPLATE_BUBBLES}
      />
    </div>
  );
}

export type BotSetupStepState = 'current' | 'answered';

/**
 * The top that centres the marker on the first line box of the step's
 * first text (the Bot's line), read from the laid-out text, so it holds at
 * any font size or line height.
 */
function useFirstLineCentre(
  group: HTMLDivElement | null,
  marker: HTMLSpanElement | null,
): number {
  const [top, setTop] = useState(0);
  useLayoutEffect(() => {
    if (group === null || marker === null) return undefined;
    const measure = (): void => {
      const walker = document.createTreeWalker(group, NodeFilter.SHOW_TEXT, {
        acceptNode: (node) =>
          marker.contains(node) ||
          node.parentElement?.closest('.sr-only') !== null ||
          (node.textContent ?? '').trim() === ''
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_ACCEPT,
      });
      const text = walker.nextNode();
      if (text === null) return;
      const range = document.createRange();
      range.selectNodeContents(text);
      // The first line's box: half-leading sits evenly above and below the
      // glyphs, so its centre is the line box's centre at any line height.
      const line = range.getClientRects()[0];
      if (line === undefined) return;
      const centre =
        line.top + line.height / 2 - group.getBoundingClientRect().top;
      setTop(Math.round(centre - marker.offsetHeight / 2));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(group);
    return (): void => observer.disconnect();
  }, [group, marker]);
  return top;
}

/**
 * One setup step: the Bot's line and the person's answer, with its number in
 * a circle in the gutter left of the text line (a filled check once
 * answered), centred on the Bot line's first line.
 */
export function BotSetupStep({
  number,
  state,
  children,
  testId,
}: {
  readonly number: number;
  readonly state: BotSetupStepState;
  readonly children: ReactNode;
  readonly testId: string;
}): JSX.Element {
  const [group, setGroup] = useState<HTMLDivElement | null>(null);
  const [marker, setMarker] = useState<HTMLSpanElement | null>(null);
  const top = useFirstLineCentre(group, marker);
  return (
    <div
      ref={setGroup}
      className="relative flex flex-col gap-2"
      data-testid={testId}
      data-step-state={state}
    >
      {/* The 20px step marker, 6px left of the text line (12px in from the
          column): outside the content edge. */}
      <span
        ref={setMarker}
        aria-hidden
        data-testid={`${testId}-marker`}
        style={{ top }}
        className="absolute -left-3.5 inline-flex"
      >
        <Surface as="span" variant="guidance-step">
          {state === 'answered' ? (
            <CheckIcon size="xs" exactSize drawnStrokeWidth={2} />
          ) : (
            number
          )}
        </Surface>
      </span>
      <span className="sr-only">
        {state === 'answered'
          ? NEW_BOT_SETUP_COPY.stepDone(number)
          : NEW_BOT_SETUP_COPY.stepCurrent(number)}
      </span>
      {children}
    </div>
  );
}

/**
 * A chat's "make me a Bot" proposal (`bots.propose` create, CAN-10626) as one
 * compact card: the suggested avatar, name and job, and Set up, which opens
 * the same New Bot setup as the sidebar's +, prefilled. Once the proposal
 * made its Bot, the card opens that Bot instead.
 */
export function BotCreateProposalCard({
  name,
  glyph,
  job,
  applied,
  onAction,
}: {
  readonly name: string | null;
  readonly glyph: BotGlyphValue | null;
  readonly job: string | null;
  /** The proposal made its Bot: the button opens it. */
  readonly applied: boolean;
  readonly onAction: () => void;
}): JSX.Element {
  const shown = name?.trim() ?? '';
  const shownJob = job?.trim() ?? '';
  return (
    <TranscriptCard data-testid="bot-create-proposal">
      <div className="flex items-center gap-3 px-3 py-2.5">
        {glyph === null || glyph.kind === 'default' ? (
          <BotDraftGlyph size="md" />
        ) : (
          <BotGlyph value={glyph} size="md" />
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          <span
            className={`truncate font-medium fg-primary ${shown === '' ? '' : REPLAY_MASK_CLASS}`}
          >
            {shown === '' ? NEW_BOT_SETUP_COPY.proposalUnnamed : shown}
          </span>
          {shownJob === '' ? null : (
            <span
              className={`truncate text-xs fg-secondary ${REPLAY_MASK_CLASS}`}
            >
              {shownJob}
            </span>
          )}
        </div>
        <Button
          variant={applied ? 'secondary' : 'primary'}
          size="compact"
          onClick={onAction}
          data-testid={
            applied ? 'bot-create-proposal-open' : 'bot-create-proposal-set-up'
          }
        >
          {applied
            ? NEW_BOT_SETUP_COPY.openProposalBot(shown)
            : NEW_BOT_SETUP_COPY.setUpProposal(shown)}
        </Button>
      </div>
    </TranscriptCard>
  );
}
