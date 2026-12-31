'use client';

import { useMemo, useState, type JSX } from 'react';
import type {
  BotTemplate,
  BotTemplateId,
} from '@canopy/protocol/bots/bot-templates';
import {
  Button,
  ControlButton,
  PageHeader,
  SearchField,
  Surface,
  useOverlayEscape,
} from '@canopy/ui-shared/components';
import { BOT_ICON_OPTIONS } from '@canopy/ui-shared/components/bots/bot-icons';
import {
  ChevronRightIcon,
  MoreHorizontalIcon,
  ScheduleIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { describeSchedule } from '@canopy/ui-shared/lib/schedule-presets';
import { BOT_EVENT_RUNS_WHEN, BotSourceLogo } from './bot-starts-when';

export const BOT_TEMPLATE_GALLERY_COPY = {
  allTemplates: 'All templates',
  title: 'Templates',
  search: 'Search templates',
  noMatches: 'No templates match',
  back: 'Back',
  backToBots: 'Bots',
  onMessage: 'When you message it',
} as const;

type RunsWhen =
  | { readonly kind: 'event'; readonly source: string; readonly text: string }
  | { readonly kind: 'schedule'; readonly text: string }
  | { readonly kind: 'message'; readonly text: string };

function templateRunsWhen(template: BotTemplate): RunsWhen {
  for (const [source, events] of Object.entries(template.suggestedTriggers)) {
    const first = events?.[0];
    if (first !== undefined)
      return {
        kind: 'event',
        source,
        text: BOT_EVENT_RUNS_WHEN[first] ?? first,
      };
  }
  const routine = template.routines[0];
  if (routine !== undefined) {
    const described = describeSchedule(routine.schedule);
    return {
      kind: 'schedule',
      text:
        described.kind === 'cron' && described.words !== null
          ? described.words
          : routine.name,
    };
  }
  return { kind: 'message', text: BOT_TEMPLATE_GALLERY_COPY.onMessage };
}

function isLogoSource(
  source: string,
): source is 'github' | 'linear' | 'gmail' | 'webhook' {
  return (
    source === 'github' ||
    source === 'linear' ||
    source === 'gmail' ||
    source === 'webhook'
  );
}

function RunsWhenLine({
  template,
}: {
  readonly template: BotTemplate;
}): JSX.Element {
  const runs = templateRunsWhen(template);
  return (
    <span className="flex min-w-0 items-center gap-1 text-xs fg-tertiary">
      {runs.kind === 'event' && isLogoSource(runs.source) ? (
        <BotSourceLogo source={runs.source} />
      ) : (
        <ScheduleIcon size="sm" className="shrink-0" aria-hidden />
      )}
      <span className="min-w-0 truncate">{runs.text}</span>
    </span>
  );
}

function TemplateMark({
  template,
}: {
  readonly template: BotTemplate;
}): JSX.Element {
  const Glyph =
    BOT_ICON_OPTIONS.find((option) => option.name === template.glyph.name)
      ?.icon ?? MoreHorizontalIcon;
  return (
    <div className="flex size-8 shrink-0 fg-secondary">
      <Surface
        variant="base"
        corner="8"
        className="flex flex-1 items-center justify-center"
      >
        <Glyph size="md" exactSize aria-hidden />
      </Surface>
    </div>
  );
}

function TemplateTile({
  template,
  onPick,
}: {
  readonly template: BotTemplate;
  readonly onPick: (templateId: BotTemplateId) => void;
}): JSX.Element {
  return (
    <Surface
      as="li"
      variant="outline"
      corner="8"
      interactive
      className="relative min-w-0 cursor-pointer"
      data-testid={`bot-template-${template.id}`}
    >
      <ControlButton
        presentation="card-open"
        appearance={{}}
        onClick={(): void => onPick(template.id)}
        aria-label={template.name}
        data-testid={`bot-template-${template.id}-pick`}
      />
      <div className="pointer-events-none relative z-10 flex min-w-0 items-start gap-3 px-3 py-2.5">
        <TemplateMark template={template} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-s font-medium fg-primary">
            {template.name}
          </span>
          <span className="line-clamp-2 text-s fg-secondary">
            {template.description}
          </span>
          <RunsWhenLine template={template} />
        </div>
      </div>
    </Surface>
  );
}

export function AllTemplatesLink({
  onClick,
}: {
  readonly onClick: () => void;
}): JSX.Element {
  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      onClick={onClick}
      data-testid="bot-templates-all"
    >
      <span className="inline-flex items-center gap-1 fg-secondary">
        {BOT_TEMPLATE_GALLERY_COPY.allTemplates}
        <ChevronRightIcon size="sm" aria-hidden />
      </span>
    </Button>
  );
}

export function BotsSubviewHeader({
  title,
  backLabel,
  onBack,
  testId,
  active = true,
  headingInset,
}: {
  readonly title: string;
  readonly backLabel: string;
  readonly onBack: () => void;
  readonly testId: string;
  readonly active?: boolean;
  readonly headingInset?: 'page' | 'none';
}): JSX.Element {
  useOverlayEscape(active, onBack, undefined, { layer: 'page' });
  return (
    <PageHeader
      title={title}
      back={{ label: backLabel, onClick: onBack, testId }}
      inset={headingInset}
    />
  );
}

export function BotTemplatesView({
  templates,
  onPick,
  onBack,
  backLabel,
  active = true,
  headingInset,
}: {
  readonly templates: readonly BotTemplate[];
  readonly onPick: (templateId: BotTemplateId) => void;
  readonly onBack: () => void;
  readonly backLabel: string;
  readonly active?: boolean;
  readonly headingInset?: 'page' | 'none';
}): JSX.Element {
  const [query, setQuery] = useState('');
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === '') return templates;
    return templates.filter(
      (template) =>
        template.name.toLowerCase().includes(needle) ||
        template.description.toLowerCase().includes(needle),
    );
  }, [query, templates]);
  return (
    <section
      className="@container flex flex-col gap-4"
      data-testid="bot-templates-view"
    >
      <BotsSubviewHeader
        title={BOT_TEMPLATE_GALLERY_COPY.title}
        backLabel={backLabel}
        onBack={onBack}
        testId="bot-templates-back"
        active={active}
        headingInset={headingInset}
      />
      <SearchField
        value={query}
        onValueChange={setQuery}
        aria-label={BOT_TEMPLATE_GALLERY_COPY.search}
        placeholder={BOT_TEMPLATE_GALLERY_COPY.search}
        data-testid="bot-templates-search"
      />
      {shown.length === 0 ? (
        <p className="text-s fg-tertiary" data-testid="bot-templates-none">
          {BOT_TEMPLATE_GALLERY_COPY.noMatches}
        </p>
      ) : (
        <ul className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
          {shown.map((template) => (
            <TemplateTile
              key={template.id}
              template={template}
              onPick={onPick}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
