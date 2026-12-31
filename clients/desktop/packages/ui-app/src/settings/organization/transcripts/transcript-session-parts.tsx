'use client';

import { useRef, useState, type ComponentType, type JSX } from 'react';
import type {
  OrgTranscriptSessionSummary,
  OrgTranscriptTurn,
} from '@canopy/protocol/canopy-core/core';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  Button,
  InlineMeasuredSkeleton,
  MENU_GAP,
  Menu,
  MemoryTranscriptEntry,
  Notice,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import { ChevronDown } from '@canopy/ui-shared/icons/AppIcons';
import { PageHeader } from '@canopy/ui-shared/primitives/PageHeader';
import { withPrivacyClass } from '../../account/privacy-class';
import { SettingsLink, useSettingsPrivacy } from '../../host';
import {
  useMemorySettingsSlots,
  type MemoryTranscriptMessageProps,
} from '../../memory/memory-settings-slots';
import {
  formatSessionTimeRange,
  formatTranscriptCost,
  memberName,
  transcriptsViewHref,
  turnCountLabel,
} from './transcripts-format';

/**
 * A shared session's display parts: its breadcrumb and header, and its
 * turns. The page and its loading skeleton draw the same ones; the reads
 * and downloads stay in the page.
 */

const UNAVAILABLE_TURN_COPY = "This part of the transcript isn't available.";

export type DownloadFormat = 'md' | 'jsonl';

/** A plain transcript the loading skeletons measure. */
export const SAMPLE_TURN: OrgTranscriptTurn = {
  id: '00000000-0000-4000-8000-000000000000',
  startedAt: '2026-01-01T12:00:00.000Z',
  completedAt: '2026-01-01T12:01:00.000Z',
  model: null,
  messages: [
    {
      scope: 'worktree',
      localChatId: 'transcript-skeleton',
      localMessageId: 'transcript-skeleton-1',
      role: 'user',
      status: 'complete',
      content: 'Which database do the integration tests use?',
      occurredAt: '2026-01-01T12:00:00.000Z',
    },
    {
      scope: 'worktree',
      localChatId: 'transcript-skeleton',
      localMessageId: 'transcript-skeleton-2',
      role: 'assistant',
      status: 'complete',
      content: 'They run against the staging database on port 5433.',
      occurredAt: '2026-01-01T12:01:00.000Z',
    },
  ],
};

function DownloadMenu({
  disabled,
  onDownload,
}: {
  readonly disabled: boolean;
  readonly onDownload: (format: DownloadFormat) => void;
}): JSX.Element {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const items: ActionMenuItem<DownloadFormat>[] = [
    {
      key: 'md',
      label: 'Markdown (.md)',
      icon: null,
      testId: 'transcript-download-md',
      onSelect: (): void => onDownload('md'),
    },
    {
      key: 'jsonl',
      label: 'JSONL (.jsonl)',
      icon: null,
      testId: 'transcript-download-jsonl',
      onSelect: (): void => onDownload('jsonl'),
    },
  ];
  return (
    <>
      <Button
        ref={anchorRef}
        variant="secondary"
        size="compact"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={(): void => setOpen(!open)}
        data-testid="transcript-download"
      >
        Download
        <ChevronDown size={14} aria-hidden="true" />
      </Button>
      <Menu
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        gap={MENU_GAP}
        interaction="menu"
        aria-label="Download format"
        className="w-44"
      >
        <ActionMenuRowStyle>
          <ActionMenuItems
            items={items}
            onSelect={(item): void => {
              setOpen(false);
              anchorRef.current?.focus({ preventScroll: true });
              item.onSelect?.();
            }}
          />
        </ActionMenuRowStyle>
      </Menu>
    </>
  );
}

function SessionMeta({
  session,
  testId,
}: {
  readonly session: OrgTranscriptSessionSummary;
  readonly testId?: string;
}): JSX.Element {
  const { blockClassName, maskClassName } = useSettingsPrivacy();
  const parts: { key: string; text: string; className?: string }[] = [
    {
      key: 'member',
      text: memberName(session.member),
      className: blockClassName,
    },
    { key: 'project', text: session.project.name, className: maskClassName },
    { key: 'turns', text: turnCountLabel(session.turnCount) },
    ...(session.model === null ? [] : [{ key: 'model', text: session.model }]),
    { key: 'cost', text: formatTranscriptCost(session.totalCostUsd) },
    {
      key: 'time',
      text: formatSessionTimeRange(
        session.firstActivityAt,
        session.lastActivityAt,
      ),
    },
  ];
  return (
    <p
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-s fg-secondary"
      data-testid={testId}
    >
      {parts.map((part, index) => (
        <span key={part.key} className="flex items-center gap-2">
          {index === 0 ? null : <span aria-hidden="true">·</span>}
          <span className={withPrivacyClass('', part.className ?? '')}>
            {part.text}
          </span>
        </span>
      ))}
    </p>
  );
}

/**
 * A session's turns. Messages render through the host's `TranscriptMessage`
 * slot, else `fallbackMessage`: Markdown on the page, plain text in the
 * loading skeleton, which never loads the Markdown renderer.
 */
export function TranscriptTurns({
  turns,
  fallbackMessage,
}: {
  readonly turns: readonly OrgTranscriptTurn[];
  readonly fallbackMessage: ComponentType<MemoryTranscriptMessageProps>;
}): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  const { TranscriptMessage = fallbackMessage } = useMemorySettingsSlots();
  return (
    <div className="flex flex-col gap-3" data-testid="transcript-session-turns">
      {turns.map((turn) =>
        turn.unavailable === undefined ? (
          <div
            key={turn.id}
            className={withPrivacyClass('flex flex-col gap-3', blockClassName)}
          >
            {turn.messages.map((message) => (
              <MemoryTranscriptEntry
                key={message.localMessageId}
                highlighted={false}
              >
                <TranscriptMessage message={message} />
              </MemoryTranscriptEntry>
            ))}
          </div>
        ) : (
          <Notice
            key={turn.id}
            intent="attention"
            data-testid={`transcript-turn-unavailable-${turn.id}`}
          >
            {UNAVAILABLE_TURN_COPY}
          </Notice>
        ),
      )}
    </div>
  );
}

/** A plain session the header measures while the real one loads. */
const SAMPLE_SESSION: OrgTranscriptSessionSummary = {
  id: '00000000-0000-4000-8000-000000000000',
  member: { id: null, name: 'Sam Lee', formerMember: false },
  project: { id: '00000000-0000-4000-8000-000000000001', name: 'checkout' },
  branchName: 'feature/branch-name',
  firstActivityAt: '2026-01-01T12:00:00.000Z',
  lastActivityAt: '2026-01-01T12:30:00.000Z',
  turnCount: 4,
  model: null,
  totalCostUsd: 0.42,
  status: 'done',
};

/**
 * The way back to Sessions and the session's page header. Until `session`
 * arrives, its branch and line of details are measured placeholders.
 */
export function TranscriptSessionHeader({
  organizationId,
  session,
  downloadDisabled,
  onDownload,
}: {
  readonly organizationId: string;
  readonly session: OrgTranscriptSessionSummary | null;
  readonly downloadDisabled: boolean;
  readonly onDownload: (format: DownloadFormat) => void;
}): JSX.Element {
  const { maskClassName } = useSettingsPrivacy();
  const sessionsHref = transcriptsViewHref(organizationId, 'sessions');
  return (
    <>
      <nav aria-label="Breadcrumb" data-testid="transcript-session-breadcrumb">
        <ol className="flex items-center gap-1 text-s fg-secondary">
          <li>
            <SettingsLink
              href={sessionsHref}
              className="transition-colors hover:fg-primary"
            >
              Transcripts
            </SettingsLink>
          </li>
          <li aria-hidden="true">/</li>
          <li>
            <SettingsLink
              href={sessionsHref}
              className="transition-colors hover:fg-primary"
            >
              Sessions
            </SettingsLink>
          </li>
        </ol>
      </nav>
      <PageHeader
        inset="none"
        headingLevel="h1"
        reserveActions
        title={
          session === null ? (
            <InlineMeasuredSkeleton>
              <span className="font-mono">feature/branch-name</span>
            </InlineMeasuredSkeleton>
          ) : (
            <span className={withPrivacyClass('font-mono', maskClassName)}>
              {session.branchName}
            </span>
          )
        }
        description={
          session === null ? (
            // Reserved from the first render, so the body never moves down
            // when the session arrives.
            <InlineMeasuredSkeleton>
              <SessionMeta session={SAMPLE_SESSION} />
            </InlineMeasuredSkeleton>
          ) : (
            <SessionMeta session={session} testId="transcript-session-meta" />
          )
        }
        actions={
          <DownloadMenu disabled={downloadDisabled} onDownload={onDownload} />
        }
      />
    </>
  );
}
