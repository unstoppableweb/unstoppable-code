'use client';

import { useState, type JSX, type ReactNode } from 'react';
import {
  isSharedWorkflowRoutine,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import type { PinnedShareablePluginRef } from '@canopy/protocol/plugins';
import {
  AgentInstructionsMarkdown,
  BotGlyph,
  DialogModal,
} from '@canopy/ui-shared/components';
import { describeFiveFieldCron } from '@canopy/ui-shared/lib/cron-description';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { Chip } from '@canopy/ui-shared/primitives/Chip';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Divider, Surface } from '@canopy/ui-shared/primitives/Surface';
import { TextLink } from '@canopy/ui-shared/primitives/TextLink';
import {
  BOT_SHARE_COPY,
  SHARED_BOT_LANDING_COPY,
  SHARED_BOT_PREVIEW_COPY,
} from '../bots-copy';
import { SharedBotPluginList } from './SharedBotPluginList';
import { sharedBotNeededPlugins } from './SharedBotPreview';
import { SharedBotWorkflowRoutineList } from './SharedBotWorkflowRoutineList';

/** One part of what a shared Bot carries: a chip, and the dialog it opens. */
export type SharedBotLandingChip =
  | {
      readonly kind: 'instructions';
      readonly label: string;
      readonly instructions: string;
    }
  | {
      readonly kind: 'plugins' | 'skills';
      readonly label: string;
      readonly plugins: readonly PinnedShareablePluginRef[];
    }
  | {
      readonly kind: 'routines';
      readonly label: string;
      readonly routines: SharedBotDocument['routines'];
    };

/**
 * The chips line, and the one place a shared Bot is split into parts: each
 * chip carries the rows its dialog lists, so a chip's count and its dialog
 * can't disagree. Empty parts are left out.
 */
export function sharedBotLandingChips(
  document: SharedBotDocument,
): SharedBotLandingChip[] {
  const needed = sharedBotNeededPlugins(document);
  const skills = needed.filter((ref) => ref.type === 'skill');
  const plugins = needed.filter((ref) => ref.type !== 'skill');
  const chips: SharedBotLandingChip[] = [];
  if (document.instructions.trim().length > 0) {
    chips.push({
      kind: 'instructions',
      label: SHARED_BOT_LANDING_COPY.chipInstructions,
      instructions: document.instructions,
    });
  }
  if (plugins.length > 0) {
    chips.push({
      kind: 'plugins',
      label: SHARED_BOT_LANDING_COPY.chipPlugins(plugins.length),
      plugins,
    });
  }
  if (skills.length > 0) {
    chips.push({
      kind: 'skills',
      label: SHARED_BOT_LANDING_COPY.chipSkills(skills.length),
      plugins: skills,
    });
  }
  if (document.routines.length > 0) {
    chips.push({
      kind: 'routines',
      label: SHARED_BOT_LANDING_COPY.chipRoutines(document.routines.length),
      routines: document.routines,
    });
  }
  return chips;
}

const DIALOG_TITLES: Record<SharedBotLandingChip['kind'], string> = {
  instructions: SHARED_BOT_PREVIEW_COPY.instructions,
  plugins: SHARED_BOT_LANDING_COPY.pluginsTitle,
  skills: SHARED_BOT_LANDING_COPY.skillsTitle,
  routines: SHARED_BOT_PREVIEW_COPY.routines,
};

function ChipDetails({
  chip,
}: {
  readonly chip: SharedBotLandingChip;
}): JSX.Element {
  switch (chip.kind) {
    case 'instructions':
      // Instructions are the Bot's prompt. The dialog body scrolls, so the
      // Markdown doesn't scroll again inside it.
      return (
        <div className={REPLAY_BLOCK_CLASS}>
          <AgentInstructionsMarkdown
            instructions={chip.instructions}
            scroll={false}
            dataTestId="shared-bot-landing-instructions"
          />
        </div>
      );
    case 'plugins':
    case 'skills':
      return (
        <SharedBotPluginList
          plugins={chip.plugins}
          dataTestId="shared-bot-landing-needs"
          rowTestId="shared-bot-landing-need"
        />
      );
    case 'routines': {
      const workflows = chip.routines.filter(isSharedWorkflowRoutine);
      return (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <ul
              className="flex flex-col gap-1 text-s"
              data-testid="shared-bot-landing-routines"
            >
              {chip.routines.map((routine) => (
                <li
                  key={routine.id}
                  className={`${REPLAY_BLOCK_CLASS} flex min-w-0 flex-wrap items-baseline justify-between gap-x-2`}
                  data-testid="shared-bot-landing-routine"
                >
                  <span className="min-w-0 wrap-anywhere fg-primary">
                    {routine.name}
                  </span>
                  <span className="min-w-0 wrap-anywhere text-xs fg-tertiary">
                    {describeFiveFieldCron(routine.schedule.expression) ??
                      routine.schedule.expression}
                  </span>
                </li>
              ))}
            </ul>
            <p
              className="text-xs fg-tertiary"
              data-testid="shared-bot-landing-routines-paused"
            >
              {SHARED_BOT_PREVIEW_COPY.routinesArrivePaused}
            </p>
          </div>
          {workflows.length > 0 && (
            <section className="flex flex-col gap-1.5">
              <Heading level={3} variant="label" tone="muted">
                {SHARED_BOT_PREVIEW_COPY.workflowRoutines}
              </Heading>
              <SharedBotWorkflowRoutineList
                routines={workflows}
                dataTestId="shared-bot-landing-workflows"
                rowTestId="shared-bot-landing-workflow"
              />
            </section>
          )}
        </div>
      );
    }
  }
}

export interface SharedBotLandingCardProps {
  readonly document: SharedBotDocument;
  /** Under the name: "by @sam" for a public link, or who it's shared with. */
  readonly byline?: ReactNode;
  /** Add, as one big button; the host brings its deep link. */
  readonly action?: ReactNode;
  /** Add's label, quoted in the consent line above it. */
  readonly actionLabel?: string;
  /** A note about Add, said under it. */
  readonly actionNotice?: ReactNode;
  /** The host's terms page, linked from the consent line. */
  readonly termsHref?: string;
}

/**
 * A shared Bot's public landing card (CAN-10052): its glyph, name, byline and
 * description, and one chips line; each chip opens a dialog with that part in
 * full (instructions, plugins, skills, routines). What never travels is one
 * line by the consent text, and Add sits at the bottom as one button.
 *
 * Presentational only: the host loads the document and brings Add.
 * Session replay: the host's page root hides everything on the web; each Bot
 * field here is blocked for the desktop recorder too. The dialog portals out
 * of the page root, so its body hides itself from web replay again.
 */
export function SharedBotLandingCard({
  document,
  byline,
  action,
  actionLabel,
  actionNotice,
  termsHref,
}: SharedBotLandingCardProps): JSX.Element {
  const chips = sharedBotLandingChips(document);
  const [openKind, setOpenKind] = useState<SharedBotLandingChip['kind'] | null>(
    null,
  );
  const open = chips.find((chip) => chip.kind === openKind);
  return (
    <Surface
      variant="elevated"
      corner="16"
      className="w-full overflow-hidden"
      data-testid="shared-bot-landing"
    >
      <Surface variant="well">
        <div className="flex h-28 items-center justify-center">
          <BotGlyph value={document.glyph} size="xl" />
        </div>
      </Surface>
      <div className="flex flex-col items-center gap-4 px-6 pb-6 pt-5 text-center">
        <div className="flex flex-col items-center gap-0.5">
          <Heading
            level={1}
            variant="display"
            id="plugin-detail-title"
            className="wrap-anywhere"
            data-testid="shared-bot-landing-name"
          >
            <span className={REPLAY_BLOCK_CLASS}>{document.name}</span>
          </Heading>
          {byline !== undefined && (
            // The sharer's username is a person's name: blocked.
            <div
              className={`${REPLAY_BLOCK_CLASS} text-s fg-secondary`}
              data-testid="shared-bot-landing-byline"
            >
              {byline}
            </div>
          )}
        </div>
        {document.description !== null &&
          document.description.trim().length > 0 && (
            <p
              className={`${REPLAY_BLOCK_CLASS} whitespace-pre-line wrap-anywhere text-s fg-secondary`}
              data-testid="shared-bot-landing-description"
            >
              {document.description}
            </p>
          )}
        {chips.length > 0 && (
          <ul
            className="flex flex-wrap justify-center gap-1.5"
            data-testid="shared-bot-landing-chips"
          >
            {chips.map((chip) => (
              <li key={chip.kind}>
                <Chip
                  onClick={() => setOpenKind(chip.kind)}
                  aria-haspopup="dialog"
                  actionTestId={`shared-bot-landing-chip-${chip.kind}`}
                >
                  {chip.label}
                </Chip>
              </li>
            ))}
          </ul>
        )}
        <div className="flex w-full flex-col items-center gap-3">
          <Divider className="w-full" />
          {action !== undefined && actionLabel !== undefined && (
            <p
              className="text-xs fg-tertiary"
              data-testid="shared-bot-landing-consent"
            >
              {SHARED_BOT_LANDING_COPY.addConsent(actionLabel)}
              {termsHref !== undefined && (
                <>
                  {' '}
                  <TextLink variant="inline" href={termsHref}>
                    {SHARED_BOT_LANDING_COPY.terms}
                  </TextLink>
                </>
              )}
            </p>
          )}
          <p
            className="text-xs fg-tertiary"
            data-testid="shared-bot-landing-never-included"
          >
            {BOT_SHARE_COPY.neverShared}
          </p>
          {action}
          {actionNotice}
        </div>
      </div>
      {open !== undefined && (
        <DialogModal
          title={DIALOG_TITLES[open.kind]}
          onClose={() => setOpenKind(null)}
          maxWidth="lg"
          scrollableBody
          trapFocus
          dataTestId={`shared-bot-landing-dialog-${open.kind}`}
        >
          {/* The dialog portals out of the page's root, so its body hides
              itself from web replay again, as the root does; each Bot field
              inside is blocked for the desktop recorder, not the headings. */}
          <div data-dd-privacy="hidden">
            <ChipDetails chip={open} />
          </div>
        </DialogModal>
      )}
    </Surface>
  );
}
