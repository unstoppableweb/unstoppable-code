'use client';

import type { JSX, ReactNode } from 'react';
import {
  isSharedWorkflowRoutine,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import {
  getShareablePluginRefKey,
  type PinnedShareablePluginRef,
} from '@canopy/protocol/plugins';
import {
  BotGlyph,
  CodeBlock,
  Disclosure,
  Heading,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_SHARE_COPY, SHARED_BOT_PREVIEW_COPY } from '../bots-copy';
import {
  namesGitHubRepository,
  sharedPluginKind,
  sharedPluginName,
} from './SharedBotPluginList';
import { SharedBotWorkflowRoutineList } from './SharedBotWorkflowRoutineList';

export type SharedBotPreviewVariant = 'page' | 'install';

export interface SharedBotPreviewProps {
  readonly document: SharedBotDocument;
  /** The sharer's public username; omitted when there is none to show. */
  readonly authorUsername: string | null;
  readonly variant: SharedBotPreviewVariant;
  /** The host's own actions under the header (Add, Download). */
  readonly actions?: ReactNode;
}

/**
 * Every plugin and skill a shared Bot needs (CAN-9526): its own plugins, then
 * each routine's plugins it does not already list, once each by
 * {@link getShareablePluginRefKey}. The one rule for what a preview lists
 * under Needs and what a host checks against the device. Today's desktop
 * builder sends no routines (CAN-9528), but the document contract accepts
 * routine plugin refs, so this must not rely on that.
 */
export function sharedBotNeededPlugins(
  document: Pick<SharedBotDocument, 'plugins' | 'routines'>,
): PinnedShareablePluginRef[] {
  const seen = new Set<string>();
  // The Bot's own plugins come first and keep their pinned commit (CAN-10045).
  const needed: PinnedShareablePluginRef[] = [];
  const add = (ref: PinnedShareablePluginRef): void => {
    const key = getShareablePluginRefKey(ref);
    if (seen.has(key)) return;
    seen.add(key);
    needed.push(ref);
  };
  for (const ref of document.plugins) add(ref);
  for (const routine of document.routines) {
    // A workflow routine carries no plugins (CAN-9550).
    if (routine.action.kind === 'chat')
      for (const ref of routine.action.plugins) add(ref);
  }
  return needed;
}

/**
 * Whether a shared copy names or carries something its sharer must see before
 * it goes out, so the Share dialog opens Includes by itself: a GitHub
 * repository (CAN-9924) or a workflow's whole text (CAN-9550).
 */
export function sharedBotNeedsReview(document: SharedBotDocument): boolean {
  return (
    sharedBotNeededPlugins(document).some(namesGitHubRepository) ||
    document.routines.some(isSharedWorkflowRoutine)
  );
}

function DetailSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <section className="flex min-w-0 flex-col gap-1">
      <Heading level={3} variant="label">
        {title}
      </Heading>
      {children}
    </section>
  );
}

/**
 * What a shared Bot is (CAN-9526), the same on the web page, the desktop
 * install modal and the share dialog: its glyph, name, sharer and
 * description, then, under Show details, its full instructions, what it
 * needs, its routines (added turned off) and what never travels
 * with it. The page also says what each workflow routine runs (CAN-9550); the
 * dialogs list that themselves, outside the details.
 * Presentational only: each host loads the document and brings its own
 * actions.
 */
export function SharedBotPreview({
  document,
  authorUsername,
  variant,
  actions,
}: SharedBotPreviewProps): JSX.Element {
  const large = variant === 'page';
  const needed = sharedBotNeededPlugins(document);
  const workflows = large
    ? document.routines.filter(isSharedWorkflowRoutine)
    : [];
  return (
    // Replay (CAN-9526): what a shared Bot shows (its name, sharer,
    // description, instructions, needs and routines) is Bot content, and an
    // unlisted Bot's page is its link. The desktop recorder blocks each of
    // those elements, so the toggle and section headings stay recordable; the
    // web recorder hides the whole root.
    <div
      className="flex min-w-0 flex-col gap-4"
      data-dd-privacy="hidden"
      data-testid="shared-bot-preview"
      data-variant={variant}
    >
      <div className="flex min-w-0 items-start gap-3">
        <BotGlyph value={document.glyph} size={large ? 'lg' : 'md'} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <Heading
              level={large ? 1 : 2}
              variant={large ? 'page' : 'title'}
              className="min-w-0"
            >
              <span
                className={REPLAY_BLOCK_CLASS}
                data-testid="shared-bot-preview-name"
              >
                {document.name}
              </span>
            </Heading>
            {authorUsername !== null && (
              <span
                className={`${REPLAY_BLOCK_CLASS} text-s fg-tertiary`}
                data-testid="shared-bot-preview-author"
              >
                {SHARED_BOT_PREVIEW_COPY.byAuthor(authorUsername)}
              </span>
            )}
          </div>
          {document.description !== null && (
            <p
              className={`${REPLAY_BLOCK_CLASS} text-s fg-secondary`}
              data-testid="shared-bot-preview-description"
            >
              {document.description}
            </p>
          )}
        </div>
      </div>
      {actions !== undefined && (
        <div className="flex flex-wrap items-center gap-3">{actions}</div>
      )}
      <Disclosure
        label={SHARED_BOT_PREVIEW_COPY.showDetails}
        dataTestId="shared-bot-preview-details"
      >
        <div className="flex min-w-0 flex-col gap-4">
          <DetailSection title={SHARED_BOT_PREVIEW_COPY.instructions}>
            {document.instructions.trim().length === 0 ? (
              <span className="text-s fg-tertiary">
                {SHARED_BOT_PREVIEW_COPY.instructionsEmpty}
              </span>
            ) : (
              <CodeBlock
                variant="tint"
                size="xs"
                font="sans"
                // CodeBlock blocks its own content in replay.
                className="max-h-80"
                data-testid="shared-bot-preview-instructions"
              >
                {document.instructions}
              </CodeBlock>
            )}
          </DetailSection>
          <DetailSection title={SHARED_BOT_PREVIEW_COPY.needs}>
            {needed.length === 0 ? (
              <span className="text-s fg-tertiary">
                {SHARED_BOT_PREVIEW_COPY.needsNothing}
              </span>
            ) : (
              <ul
                className="flex flex-col gap-1 text-s"
                data-testid="shared-bot-preview-needs"
              >
                {needed.map((ref) => {
                  const key = getShareablePluginRefKey(ref);
                  return (
                    <li
                      key={key}
                      className={`${REPLAY_BLOCK_CLASS} flex min-w-0 items-center gap-2`}
                      data-testid="shared-bot-preview-need"
                    >
                      <span className="truncate fg-primary">
                        {sharedPluginName(ref)}
                      </span>
                      <span className="text-xs fg-tertiary">
                        {sharedPluginKind(ref)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </DetailSection>
          {document.routines.length > 0 && (
            <DetailSection title={SHARED_BOT_PREVIEW_COPY.routines}>
              <ul
                className="flex flex-col gap-1 text-s"
                data-testid="shared-bot-preview-routines"
              >
                {document.routines.map((routine) => (
                  <li
                    key={routine.id}
                    className={`${REPLAY_BLOCK_CLASS} flex min-w-0 items-center gap-2`}
                    data-testid="shared-bot-preview-routine"
                  >
                    <span className="truncate fg-primary">{routine.name}</span>
                  </li>
                ))}
              </ul>
              <span
                className="text-xs fg-tertiary"
                data-testid="shared-bot-preview-routines-paused"
              >
                {SHARED_BOT_PREVIEW_COPY.routinesArrivePaused}
              </span>
            </DetailSection>
          )}
          {workflows.length > 0 && (
            <DetailSection title={SHARED_BOT_PREVIEW_COPY.workflowRoutines}>
              <SharedBotWorkflowRoutineList
                routines={workflows}
                dataTestId="shared-bot-preview-workflows"
                rowTestId="shared-bot-preview-workflow"
              />
            </DetailSection>
          )}
          <DetailSection title={SHARED_BOT_PREVIEW_COPY.neverIncluded}>
            <span
              className="text-s fg-secondary"
              data-testid="shared-bot-preview-never-included"
            >
              {BOT_SHARE_COPY.neverShared}
            </span>
          </DetailSection>
        </div>
      </Disclosure>
    </div>
  );
}
