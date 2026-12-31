'use client';

import { useRef, useState, type JSX, type RefObject } from 'react';
import {
  isSharedWorkflowRoutine,
  type SharedBotDocument,
} from '@canopy/protocol/bots';
import {
  AgentInstructionsMarkdown,
  Button,
  ControlLabel,
  DataTableBody,
  DataTableCell,
  DataTableFrame,
  DataTableHead,
  DataTableHeaderCell,
  DataTableRow,
  DialogModal,
  Heading,
  Inline,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import { WarningIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_SHARE_COPY } from '../bots-copy';
import { sharedBotNeededPlugins } from './SharedBotPreview';
import {
  botShareCarriesWorkflowText,
  botShareGitHubSources,
  botShareIncludedSummary,
  type BotShareProblem,
} from './bot-share-review';
import {
  BotShareIncludedList,
  type BotShareExclusionRow,
} from './BotShareIncludedList';
import {
  BotShareFixButton,
  BotShareFixFooter,
  useBotShareFix,
  type BotShareFixPort,
  type BotShareFixState,
} from './BotShareFix';

export interface BotShareContentsProps {
  readonly document: SharedBotDocument;
  readonly excluded: readonly BotShareExclusionRow[];
  readonly problems: readonly BotShareProblem[];
  readonly fix?: BotShareFixPort;
}

type PreviewSection = 'instructions' | 'problems' | 'contents' | null;

function hasSharedRows(
  document: SharedBotDocument,
  excluded: readonly BotShareExclusionRow[],
): boolean {
  return (
    sharedBotNeededPlugins(document).length > 0 ||
    document.routines.some(isSharedWorkflowRoutine) ||
    excluded.length > 0
  );
}

function BotShareProblemsTable({
  problems,
  fix,
}: {
  readonly problems: readonly BotShareProblem[];
  readonly fix: BotShareFixState | null;
}): JSX.Element {
  return (
    <DataTableFrame
      caption={BOT_SHARE_COPY.problemsTitle}
      appearance="plain"
      testId="bot-share-problems-table"
    >
      <DataTableHead>
        <DataTableHeaderCell width="7rem">
          {BOT_SHARE_COPY.problemWhere}
        </DataTableHeaderCell>
        <DataTableHeaderCell>{BOT_SHARE_COPY.problemWhat}</DataTableHeaderCell>
        {fix !== null && (
          <DataTableHeaderCell width="6rem">
            <span className="sr-only">{BOT_SHARE_COPY.fix}</span>
          </DataTableHeaderCell>
        )}
      </DataTableHead>
      <DataTableBody>
        {problems.map((problem) => (
          <DataTableRow
            key={problem.key}
            data-testid="bot-share-problem"
            data-kind={problem.finding.kind}
          >
            <DataTableCell rowHeader overflow="nowrap">
              {problem.where}
            </DataTableCell>
            <DataTableCell overflow="wrap" tone="secondary">
              {problem.problem}
            </DataTableCell>
            {fix !== null && (
              <DataTableCell overflow="nowrap">
                {problem.finding.part === 'instructions' && (
                  <BotShareFixButton state={fix} line={problem.finding.line} />
                )}
              </DataTableCell>
            )}
          </DataTableRow>
        ))}
      </DataTableBody>
    </DataTableFrame>
  );
}

export function BotShareContents({
  document,
  excluded,
  problems,
  fix,
}: BotShareContentsProps): JSX.Element {
  const [section, setSection] = useState<PreviewSection>(null);
  const problemsRef = useRef<HTMLDivElement | null>(null);
  const contentsRef = useRef<HTMLDivElement | null>(null);
  const { instructions } = document;
  const empty = instructions.trim().length === 0;
  const lineCount = instructions.trimEnd().split(/\r\n|\r|\n/).length;
  const repos = botShareGitHubSources(document);
  const hasDetails = hasSharedRows(document, excluded);
  const open = (next: Exclude<PreviewSection, null>): void => {
    setSection(next);
    if (next === 'instructions') return;
    requestAnimationFrame(() => {
      (next === 'problems' ? problemsRef : contentsRef).current?.scrollIntoView(
        { block: 'start' },
      );
    });
  };
  return (
    <div className="flex flex-col gap-2" data-testid="bot-share-contents">
      <Inline justify="between" data-testid="bot-share-instructions">
        <Inline>
          <ControlLabel appearance="field">
            {BOT_SHARE_COPY.instructions}
          </ControlLabel>
          <span className="text-xs fg-tertiary">
            {empty
              ? BOT_SHARE_COPY.instructionsEmpty
              : BOT_SHARE_COPY.instructionLines(lineCount)}
          </span>
        </Inline>
        {!empty && (
          <Button
            type="button"
            variant="secondary"
            size="compact"
            data-testid="bot-share-instructions-preview-open"
            onClick={(): void => open('instructions')}
          >
            {BOT_SHARE_COPY.preview}
          </Button>
        )}
      </Inline>
      {problems.length > 0 && (
        <Notice
          intent="attention"
          icon={<WarningIcon size="sm" aria-hidden />}
          data-testid="bot-share-problems"
          data-count={problems.length}
          actions={
            <NoticeButton
              data-testid="bot-share-problems-review"
              onClick={(): void => open('problems')}
            >
              {BOT_SHARE_COPY.review}
            </NoticeButton>
          }
        >
          {BOT_SHARE_COPY.problems(problems.length)}
        </Notice>
      )}
      <div
        className="flex flex-col gap-0.5 text-xs fg-tertiary"
        data-testid="bot-share-counts"
      >
        {(hasDetails || document.routines.length > 0) && (
          <p>
            <span data-testid="bot-share-counts-summary">
              {botShareIncludedSummary(document)}
            </span>
            {hasDetails && (
              <>
                {' · '}
                <Button
                  type="button"
                  variant="link"
                  data-testid="bot-share-details"
                  onClick={(): void => open('contents')}
                >
                  {BOT_SHARE_COPY.details}
                </Button>
              </>
            )}
          </p>
        )}
        {repos.length > 0 && (
          <p
            className={REPLAY_BLOCK_CLASS}
            data-testid="bot-share-counts-sources"
          >
            {BOT_SHARE_COPY.gitHubSources(repos)}
          </p>
        )}
        {botShareCarriesWorkflowText(document) && (
          <p data-testid="bot-share-counts-workflow-text">
            {BOT_SHARE_COPY.workflowTextShared}
          </p>
        )}
        <p data-testid="share-bot-never-shared">{BOT_SHARE_COPY.neverShared}</p>
      </div>
      {section !== null && (
        <DialogModal
          title={
            <span className={REPLAY_MASK_CLASS}>
              {BOT_SHARE_COPY.previewTitle(document.name)}
            </span>
          }
          maxWidth="md"
          motion="stack-sheet"
          retainContentHeight
          onClose={(): void => setSection(null)}
          dataTestId="bot-share-preview"
        >
          <BotSharePreviewBody
            document={document}
            excluded={excluded}
            problems={problems}
            {...(fix === undefined ? {} : { fix })}
            problemsRef={problemsRef}
            contentsRef={contentsRef}
          />
        </DialogModal>
      )}
    </div>
  );
}

export function BotSharePreviewBody({
  document,
  excluded,
  problems,
  fix,
  problemsRef,
  contentsRef,
}: BotShareContentsProps & {
  readonly problemsRef?: RefObject<HTMLDivElement | null>;
  readonly contentsRef?: RefObject<HTMLDivElement | null>;
}): JSX.Element {
  const hasDetails = hasSharedRows(document, excluded);
  const fixState = useBotShareFix(fix, document, problems);
  return (
    <div className="flex flex-col gap-4">
      {problems.length > 0 && (
        <div ref={problemsRef} className="flex flex-col gap-2">
          <BotShareProblemsTable problems={problems} fix={fixState} />
          {fixState !== null && <BotShareFixFooter state={fixState} />}
        </div>
      )}
      <div
        className={REPLAY_BLOCK_CLASS}
        data-testid="bot-share-instructions-rendered"
      >
        {document.instructions.trim().length === 0 ? (
          <p className="text-s fg-tertiary">
            {BOT_SHARE_COPY.instructionsEmpty}
          </p>
        ) : (
          <AgentInstructionsMarkdown
            instructions={document.instructions}
            dataTestId="bot-share-instructions-markdown"
            scroll={false}
          />
        )}
      </div>
      {hasDetails && (
        <div ref={contentsRef} className="flex flex-col gap-2">
          <Heading level={3} variant="label">
            {BOT_SHARE_COPY.sharedWithIt}
          </Heading>
          <BotShareIncludedList document={document} excluded={excluded} />
        </div>
      )}
    </div>
  );
}
