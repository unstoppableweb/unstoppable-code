'use client';

import { useEffect, useMemo, useState, type JSX } from 'react';
import type { BotDecisionArtifactRead, BotsClient } from '@canopy/app-core';
import type {
  BotDecisionComment,
  BotDecisionView,
} from '@canopy/protocol/canopy-core';
import {
  Button,
  CodeBlock,
  FileHtmlPreviewFrame,
  Heading,
  Inline,
  Notice,
  OverlayScrollArea,
  Stack,
  Surface,
  TextArea,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  ChevronLeftMediumIcon,
  ChevronRightMediumIcon,
  CloseIcon,
  MessageIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { buildSandboxedHtmlSrcDoc } from '@canopy/ui-shared/lib/sandboxed-html';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { FileMarkdownPreview } from '../../code/file/FileMarkdownPreview';
import { DECISIONS_COPY } from './decisions-copy';
import { fileName } from './decisions-model';
import { splitDecisionScreens, type DecisionScreen } from './decision-screens';

export const DECISION_COMMENTS_MAX = 10;
const COMMENT_CHARS_MAX = 2000;

type ArtifactState = { readonly status: 'loading' } | BotDecisionArtifactRead;

function useDecisionArtifact(
  bots: BotsClient | undefined,
  decision: BotDecisionView,
  path: string,
): ArtifactState {
  const [state, setState] = useState<ArtifactState>({ status: 'loading' });
  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    const reading = bots?.readBotDecisionArtifact?.({
      botId: decision.botId,
      decisionId: decision.decisionId,
      path,
    });
    if (reading === undefined) {
      setState({ status: 'unreadable', reason: 'failed' });
      return;
    }
    void reading
      .catch((): BotDecisionArtifactRead => ({
        status: 'unreadable',
        reason: 'failed',
      }))
      .then((next) => {
        if (!cancelled) setState(next);
      });
    return (): void => {
      cancelled = true;
    };
  }, [bots, decision.botId, decision.decisionId, path]);
  return state;
}

function CommentComposer({
  screen,
  path,
  disabled,
  onAdd,
}: {
  readonly screen: DecisionScreen | null;
  readonly path: string;
  readonly disabled: boolean;
  readonly onAdd: (comment: BotDecisionComment) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const trimmed = text.trim();
  if (!open)
    return (
      <Button
        variant="secondary"
        size="sm"
        leadingIcon
        disabled={disabled}
        onClick={(): void => setOpen(true)}
        data-testid="decisions-preview-comment"
      >
        <MessageIcon size="sm" aria-hidden />
        {screen === null
          ? DECISIONS_COPY.commentOnFile
          : DECISIONS_COPY.commentOnScreen}
      </Button>
    );
  return (
    <div className="w-full" data-decisions-comment>
      <Stack gap="inline" className="w-full">
        <TextArea
          autoGrow
          autoFocus
          rows={2}
          maxLength={COMMENT_CHARS_MAX}
          value={text}
          placeholder={DECISIONS_COPY.commentPlaceholder}
          aria-label={DECISIONS_COPY.commentOnScreen}
          onChange={(event): void => setText(event.target.value)}
          data-testid="decisions-preview-comment-text"
        />
        <Inline gap="inline" justify="end">
          <Button
            variant="ghost"
            size="sm"
            onClick={(): void => {
              setOpen(false);
              setText('');
            }}
          >
            {DECISIONS_COPY.cancel}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={trimmed.length === 0}
            onClick={(): void => {
              onAdd({
                artifactPath: path,
                ...(screen === null
                  ? {}
                  : {
                      screenIndex: screen.index,
                      ...(screen.id === null ? {} : { screenId: screen.id }),
                      ...(screen.title.length === 0
                        ? {}
                        : { screenTitle: screen.title }),
                    }),
                text: trimmed,
              });
              setOpen(false);
              setText('');
            }}
            data-testid="decisions-preview-comment-add"
          >
            {DECISIONS_COPY.addComment}
          </Button>
        </Inline>
      </Stack>
    </div>
  );
}

function HtmlScreens({
  content,
  label,
  path,
  commentsFull,
  onComment,
}: {
  readonly content: string;
  readonly label: string;
  readonly path: string;
  readonly commentsFull: boolean;
  readonly onComment: (comment: BotDecisionComment) => void;
}): JSX.Element {
  const screens = useMemo(() => splitDecisionScreens(content), [content]);
  const [index, setIndex] = useState(0);
  const screen = screens[Math.min(index, screens.length - 1)];
  const paged = screens.length > 1;
  const srcDoc = useMemo(
    () => buildSandboxedHtmlSrcDoc(screen?.html() ?? content),
    [screen, content],
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {paged && screen !== undefined ? (
        <Surface variant="section" boundary="bottom" padding="compact">
          <Inline gap="inline" justify="between" align="center">
            <Inline gap="inline" align="center" className="min-w-0">
              <Tooltip label={DECISIONS_COPY.previousScreen}>
                <Button
                  variant="ghost"
                  size="compact"
                  iconOnly
                  aria-label={DECISIONS_COPY.previousScreen}
                  disabled={index === 0}
                  onClick={(): void =>
                    setIndex((value) => Math.max(0, value - 1))
                  }
                  data-testid="decisions-preview-previous"
                >
                  <ChevronLeftMediumIcon size={16} aria-hidden="true" />
                </Button>
              </Tooltip>
              <Tooltip label={DECISIONS_COPY.nextScreen}>
                <Button
                  variant="ghost"
                  size="compact"
                  iconOnly
                  aria-label={DECISIONS_COPY.nextScreen}
                  disabled={index >= screens.length - 1}
                  onClick={(): void =>
                    setIndex((value) => Math.min(screens.length - 1, value + 1))
                  }
                  data-testid="decisions-preview-next"
                >
                  <ChevronRightMediumIcon size={16} aria-hidden="true" />
                </Button>
              </Tooltip>
              <span
                className={`${REPLAY_BLOCK_CLASS} truncate text-s fg-primary`}
                data-testid="decisions-preview-screen-title"
              >
                {screen.title}
              </span>
            </Inline>
            <span
              className="shrink-0 text-xs tabular-nums fg-tertiary"
              data-testid="decisions-preview-screen-count"
            >
              {DECISIONS_COPY.screenOf(screen.index, screens.length)}
            </span>
          </Inline>
        </Surface>
      ) : null}
      <FileHtmlPreviewFrame
        key={screen?.index ?? 0}
        title={label}
        srcDoc={srcDoc}
        sandbox=""
        referrerPolicy="no-referrer"
        data-testid="decisions-preview-frame"
      />
      <Surface variant="section" boundary="top" padding="compact">
        <CommentComposer
          key={`${path}:${String(screen?.index ?? 0)}`}
          screen={paged ? (screen ?? null) : null}
          path={path}
          disabled={commentsFull}
          onAdd={onComment}
        />
      </Surface>
    </div>
  );
}

export interface DecisionArtifactPreviewProps {
  readonly bots: BotsClient | undefined;
  readonly decision: BotDecisionView;
  readonly path: string;
  readonly label: string | undefined;
  readonly commentsFull: boolean;
  readonly onComment: (comment: BotDecisionComment) => void;
  readonly onClose: () => void;
}

export function DecisionArtifactPreview({
  bots,
  decision,
  path,
  label,
  commentsFull,
  onComment,
  onClose,
}: DecisionArtifactPreviewProps): JSX.Element {
  const state = useDecisionArtifact(bots, decision, path);
  const title = label ?? fileName(path);
  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="decisions-preview"
    >
      <Surface variant="section" boundary="bottom" padding="compact">
        <Inline gap="inline" justify="between" align="center">
          <Heading level={2} variant="title" truncate>
            <span className={REPLAY_BLOCK_CLASS}>{title}</span>
          </Heading>
          <Tooltip label={DECISIONS_COPY.closePreview}>
            <Button
              variant="ghost"
              size="compact"
              iconOnly
              aria-label={DECISIONS_COPY.closePreview}
              onClick={onClose}
              data-testid="decisions-preview-close"
            >
              <CloseIcon size={16} aria-hidden="true" />
            </Button>
          </Tooltip>
        </Inline>
      </Surface>
      {state.status === 'loading' ? (
        <div
          className="flex-1 px-4 py-3 text-s fg-tertiary"
          role="status"
          data-testid="decisions-preview-loading"
        >
          {DECISIONS_COPY.previewLoading}
        </div>
      ) : state.status === 'unreadable' ? (
        <div className="px-4 py-3">
          <Notice intent="attention" data-testid="decisions-preview-unreadable">
            {DECISIONS_COPY.previewUnreadable[state.reason]}
          </Notice>
        </div>
      ) : state.format === 'html' ? (
        <HtmlScreens
          content={state.content}
          label={title}
          path={path}
          commentsFull={commentsFull}
          onComment={onComment}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {state.format === 'markdown' ? (
            <FileMarkdownPreview content={state.content} />
          ) : (
            <OverlayScrollArea className="min-h-0 flex-1">
              <div className={`${REPLAY_BLOCK_CLASS} px-4 py-3`}>
                <CodeBlock variant="bare" size="xs" wrap="words" tone="primary">
                  {state.content}
                </CodeBlock>
              </div>
            </OverlayScrollArea>
          )}
          <Surface variant="section" boundary="top" padding="compact">
            <CommentComposer
              key={path}
              screen={null}
              path={path}
              disabled={commentsFull}
              onAdd={onComment}
            />
          </Surface>
        </div>
      )}
    </div>
  );
}
