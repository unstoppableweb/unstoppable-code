'use client';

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
  readonly busy: boolean;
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

export function BotSetupCard(props: BotSetupCardProps): JSX.Element {
  const root = useRef<HTMLDivElement | null>(null);
  const { rootRef } = props;
  useEffect(() => {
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

export function BotNamedHeader({
  name,
  glyph,
  onEdit,
}: {
  readonly name: string;
  readonly glyph: BotGlyphValue;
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

const BUBBLES_MIN_HEIGHT = 300;
const BUBBLES_MAX_HEIGHT = 560;
const BUBBLES_BOTTOM_GAP = 16;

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

export function BotTemplateBubbles({
  templates,
  onPick,
}: {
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
