import { LiveShareCommentRow } from '@/live-share/LiveShareCommentRow';
import { LiveSharePresenceDivider } from '@canopy/ui-app/sharing';
import { CodeBlock } from '@canopy/ui-shared/components';
import { ImageThumbnail } from '@canopy/ui-shared/components';
import { StepRow } from '@canopy/ui-shared/components';
import {
  DelegationTranscriptSourceContext,
  PairedDelegationReadSourceContext,
  transcriptReadSource,
  useDelegatedAgentTranscript,
  useDelegationStreamHint,
} from './delegated-agent-transcript';
import {
  renderDelegationChildRows,
  renderDelegationChildBlock,
} from './delegation-child-row-renderer';
import {
  isClaudeAiCreditsFallbackErrorCode,
  isCanopyProxyErrorBody,
} from '@canopy/protocol/llm-gateway';
import { ClaudeAiCreditsFallbackError } from './ClaudeAiCreditsFallbackError';
import { codexAgentState } from './agent-block-state';
import { readAntigravityVerification } from '@canopy/protocol/session-recovery';
import { openSignInLink } from '@/lib/remote-control/open-sign-in-link';
import {
  Children,
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ComponentPropsWithoutRef,
  type JSX,
  type ReactNode,
} from 'react';
import {
  AccountProxySwitchLine,
  AntigravityVerificationNotice,
  type AnsweredQuestionDisplay,
  AnsweredQuestionsBlock,
  ApprovalSafetyDeniedNotice,
  type AskUserQuestionResultEvidence,
  ChatAppNote,
  ChatVoiceTurn,
  compactionHeadline,
  CompactionInfoBlock,
  copyTextToClipboard,
  extractExitPlanModePlan,
  Markdown,
  ErrorBanner,
  MarkdownCodeBlock,
  MarkdownImage,
  MarkdownImageUnavailable,
  isRemoteContentImageSource,
  markdownOptions,
  type MarkdownOverrides,
  markdownTableCellProps,
  AskUserQuestionPreparingRow,
  resolveAskUserQuestionPresentation,
  Surface,
  ChatAutomationStartedMarker,
  ChatPullRequestWorkflowMarker,
  ChatRebaseResolutionMarker,
  ChatRevertMarker,
  ClaudeTerminalSyncWarningNotice,
  TranscriptEventRow,
  TRANSCRIPT_PROSE_CLASS,
  TRANSCRIPT_PROSE_OPTIONS,
  useTranscriptBlockWindow,
  useSmoothStreaming,
  withSoftLineBreaks,
} from '@canopy/ui-shared/components';
import type { PendingQuestion } from '@/stores/chatStore';
import { ThinkingSpinner } from '../shared/loading/spinners/ThinkingSpinner';
import { parseAnsweredQuestions } from './answered-questions';
import { AgentBlock } from './AgentBlock';
import { WorkflowBlock } from './WorkflowBlock';
import { CollapsibleBlock } from './CollapsibleBlock';
import { ToolCallBlock } from './ToolCallBlock';
import {
  ChatVisualBlock,
  ClaudeModsSkippedNoticeView,
  GitHubReferencePreview,
  LinearReferencePreview,
  ManagedDelegationCard,
  overlayManagedDelegationSnapshot,
  type ChatVisualOwner,
} from '@canopy/ui-app';
import type {
  ClaudeModPluginDetailsTarget,
  ClaudeModsChatContext,
} from '@canopy/protocol/claude-mods';
import { useChatTabRenderState } from '@/stores/chatStore';
import { openClaudeModPluginDetails } from './open-claude-mod-plugin-details';
import type { ToolResult } from './types';
import { TurnTimer } from './TurnTimer';
import type { DisplayBlock } from './types';
import { HookInfoBanner } from './HookInfoBanner';
import { useExpandedRunInterest } from '@/lib/chat-interest';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { pairedDelegateCardSource } from './paired-delegate-read-source';
import { useRemoteImagesAllowed } from '@/lib/remote-image';
import { isAskUserQuestionToolName } from '@/lib/canopy-tool-aliases';
import { findAskUserQuestionRecordState } from './ask-user-pending-match';
import { SkillIcon } from '@canopy/ui-shared/icons';
import { ShieldIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  LegacyTranscriptSearchContext,
  TranscriptSearchRevealContext,
} from './transcript-search-reveal';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  stripOpaqueAgentCitationMarkers,
  stripProposedPlanEnvelope,
} from '@canopy/ui-shared/lib';
import { getDisplayBlockKey } from './display-block-keys';
import { InvocableMention } from './InvocableMention';
import { InvocableDetailsButton } from './InvocableDetailsModal';
import {
  findInvocableMentionTarget,
  splitTextByInvocableMentions,
  type InvocableMentionIndex,
} from '@/lib/invocableMentionIndex';
import {
  splitTextByFilePathMentions,
  type FilePathMentionIndex,
} from '@/lib/filePathMentionIndex';
import { FilePathMention } from './FilePathMention';
import {
  splitTextByPluginMentions,
  type PluginMentionIndex,
} from '@/lib/pluginMentionIndex';
import { PluginMention } from './PluginMention';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { ChatMarkdownFileTargetContext } from './chat-markdown-file-target';
import { ChatMarkdownLink } from './ChatMarkdownLink';
import { isSupportedAppLink } from '@canopy/desktop-shared/lib/default-app-links';
import { openOrchestratorResponseLink } from './chat-message-link-actions';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { detectChatStoreSurface } from '@/stores/chat/surface';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { botHistorySearchProjectId } from '@/lib/bots/bot-history';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  gitHubReferenceFromHref,
  gitHubReferenceLabel,
} from '@canopy/desktop-shared/lib/github-reference-occurrences';
import {
  decorateReferences,
  isGeneratedGitHubLinkLabel,
  isGeneratedLinearLabel,
  linearReferenceFromHref,
  scanGitHubCandidates,
  scanLinearCandidates,
  useGitHubDecoration,
  useLinearDecoration,
  type GitHubCandidates,
  type GitHubDecoration,
  type LinearCandidates,
  type LinearDecoration,
} from './referencePreviewDecoration';
import {
  isSafeCodexInlineImage,
  PAIRED_SAVED_IMAGE_MAX_CHARS,
} from '@canopy/agent-transcript/lib/codex-tool-images';
import { subscribePairedAccountConfirmed } from '@/stores/chat/paired-computer/account-generation';
import { useServedFullOutputRef } from './use-served-full-output-ref';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { usePairedImageReads } from '@/components/activity/usePairedActivityReads';
import {
  PAIRED_IMAGE_BUSY,
  pairedImageSource,
} from '@/stores/chat/paired-computer/image-seam';
import { pairedImageBlockOrdinal } from '@/stores/chat/paired-computer/translate';
import { AuthRecoveryCard } from './AuthRecoveryCard';
import { CanopyProxyErrorNotice } from './CanopyProxyErrorNotice';
import { CanopyProxyErrorSummary } from '@canopy/ui-shared/components';
import {
  CreditsNotice,
  type CreditsNoticeOwner,
  type CreditsNoticePurchase,
} from '@canopy/ui-app/credits';
import { CodexAccountModelNoticeAction } from './CodexAccountModelNoticeAction';
import { AccountProxyFailureNoticeAction } from './AccountProxyFailureNoticeAction';
import { isAccountProxySettingsFailure } from '@canopy/protocol/auth-recovery';
import { APPROVAL_MODE_PROSE_LABELS } from './approval-mode-labels';
import {
  getHarnessConnectionProvider,
  legacyProviderAuthFailure,
  parseCanopyProxyError,
} from './chatConnectionErrors';
import { readAuthDependencyFailures } from '@canopy/protocol/auth-recovery';
import type { DelegationWorkspaceChanges } from '@canopy/protocol/delegation';
import {
  ManagedDelegationStopContext,
  requestManagedDelegationChanges,
  requestManagedDelegationStop,
} from './managed-delegation-stop';
import { useSubagentOpenChatCallback } from '@/components/subagents/subagent-entry-actions';

/**
 * Conservative fast path for the common one-line prose blocks that Markdown
 * renders as a single paragraph. Anything with block syntax, inline emphasis,
 * links/autolinks, math dollars, escapes, HTML, entities, or line breaks stays
 * on the full parser. Mention and file-path decoration is applied separately
 * below.
 */
// The transcript's credit refusal (CAN-5160) only says why the chat stopped:
// the composer's notice owns the payment choice, so the line names no wallet
// and offers no purchase.
const STOP_LINE_OWNER: CreditsNoticeOwner = { kind: 'unknown' };
const STOP_LINE_PURCHASE: CreditsNoticePurchase = { kind: 'elsewhere' };

function canRenderAsPlainParagraph(text: string): boolean {
  if (
    text.trim().length === 0 ||
    /[\r\n\\&*_`[\]<>#~|]/.test(text) ||
    text.includes('$') ||
    /^(?: {4,}| {0,3}\t)/.test(text)
  ) {
    return false;
  }
  if (
    /^\s*(?:[-+>]|\d+[.)])(?:\s|$)/.test(text) ||
    /^ {0,3}(?:-\s*){3,}$/.test(text) ||
    /!\[/.test(text) ||
    /(?:https?:\/\/|mailto:|www\.)/i.test(text) ||
    /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/.test(text)
  ) {
    return false;
  }
  return true;
}

const MARKDOWN_COMPONENTS: MarkdownOverrides = {
  ...TRANSCRIPT_PROSE_OPTIONS.overrides,
  a: ChatMarkdownLink,
  img: ({
    src,
    alt,
    node,
    ...props
  }: ComponentPropsWithoutRef<'img'> & { node?: unknown }): JSX.Element => {
    void node;
    return <ChatMarkdownImage src={src} alt={alt} {...props} />;
  },
};

function isAbsoluteLocalImageSource(source: string): boolean {
  return /^\/(?!\/)/.test(source) || /^[a-zA-Z]:[\\/]/.test(source);
}

// `//host/...` and `\\host\...` resolve against the renderer's `file:` or
// custom-scheme origin, never the web, and on Windows reach SMB. No source of
// that shape is a loadable chat image, so it never becomes a request.
export function isNetworkPathImageSource(source: string): boolean {
  return /^[\\/]{2}/.test(source.trimStart());
}

const ChatMarkdownImage = memo(function ChatMarkdownImage({
  src,
  alt,
  ...props
}: ComponentPropsWithoutRef<'img'>): JSX.Element {
  const rawSrc = typeof src === 'string' ? src : '';
  const target = useContext(ChatMarkdownFileTargetContext);
  // A local-only build loads no remote images in chat; the image shows as
  // unavailable instead of the transcript making a request.
  const remoteImages = useRemoteImagesAllowed();
  const [resolvedSrc, setResolvedSrc] = useState<string | null | undefined>();
  const isPairedScope = target !== null && isPairedComputerId(target.projectId);
  const shouldResolve =
    target !== null && !isPairedScope && isAbsoluteLocalImageSource(rawSrc);

  useEffect(() => {
    if (!shouldResolve || !target) return;
    let cancelled = false;
    setResolvedSrc(undefined);
    void (async (): Promise<void> => {
      try {
        const resolved = await window.api.resolveFileReference({
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          baseFilePath: rawSrc,
          href: rawSrc,
        });
        if (!resolved) {
          if (!cancelled) setResolvedSrc(null);
          return;
        }
        const content = await window.api.readFileContent({
          absolutePath: resolved.absolutePath,
        });
        if (!cancelled) {
          setResolvedSrc(content.kind === 'image' ? content.content : null);
        }
      } catch {
        if (!cancelled) setResolvedSrc(null);
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [rawSrc, shouldResolve, target]);

  const trimmedSrc = rawSrc.trimStart();
  // A paired computer's images load only over HTTPS or inline, never in
  // plain HTTP that anyone on the network path can read or swap: the rule
  // web Remote Control applies too (CAN-9485).
  const isAllowedPairedImageSource = isRemoteContentImageSource(rawSrc);
  if (
    isNetworkPathImageSource(rawSrc) ||
    (isPairedScope && !isAllowedPairedImageSource) ||
    (!remoteImages && /^https?:/i.test(trimmedSrc))
  ) {
    return <MarkdownImageUnavailable alt={alt} />;
  }
  if (!shouldResolve) {
    return <MarkdownImage {...props} src={src} alt={alt} />;
  }

  if (resolvedSrc === undefined) {
    return <span className="text-xs fg-secondary">Loading image…</span>;
  }
  if (resolvedSrc === null) {
    return <MarkdownImageUnavailable alt={alt} />;
  }
  return <MarkdownImage {...props} src={resolvedSrc} alt={alt} />;
});

interface ChatImageBlockProps {
  path: string;
  dataUrl?: string;
  alt: string;
  /** A paired image's chat and message, read from that computer (CAN-9186). */
  originChatTabId?: string;
  originMessageId?: string;
}

const ChatImageBlock = memo(function ChatImageBlock({
  path,
  dataUrl,
  alt,
  originChatTabId,
  originMessageId,
}: ChatImageBlockProps): JSX.Element {
  const target = useContext(ChatMarkdownFileTargetContext);
  const isPairedScope = target !== null && isPairedComputerId(target.projectId);
  const pairedImagesServed =
    usePairedImageReads(target?.projectId ?? '') === 'served';
  const [src, setSrc] = useState<string | null | undefined>();
  // A read fenced by an account check is tried again once it's confirmed.
  const [accountConfirmations, setAccountConfirmations] = useState(0);
  useEffect(
    () =>
      isPairedScope
        ? subscribePairedAccountConfirmed(() =>
            setAccountConfirmations((count) => count + 1),
          )
        : undefined,
    [isPairedScope],
  );

  useEffect(() => {
    let cancelled = false;
    setSrc(undefined);
    if (dataUrl !== undefined) {
      setSrc(isSafeCodexInlineImage(dataUrl) ? dataUrl : null);
      return;
    }
    // A paired saved image is read from that computer by ids (CAN-9186).
    const ordinal = pairedImageBlockOrdinal(path);
    const source = pairedImageSource();
    if (
      isPairedScope &&
      target !== null &&
      ordinal !== undefined &&
      pairedImagesServed &&
      source !== null &&
      originChatTabId !== undefined &&
      originMessageId !== undefined
    ) {
      // A read the paired computer turned away as busy is asked again while
      // the block is shown: after 1, 2, 4 and 8 s, then it stays unavailable.
      // Each new read starts with the full count (CAN-9639).
      let retry: ReturnType<typeof setTimeout> | undefined;
      let busyRetries = 0;
      const read = (): void => {
        void source(
          {
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            chatId: originChatTabId,
          },
          originMessageId,
          ordinal,
        )
          .then((answer) => {
            if (cancelled) return;
            if (answer === PAIRED_IMAGE_BUSY && busyRetries < 4) {
              retry = setTimeout(read, 1000 * 2 ** busyRetries);
              busyRetries += 1;
              return;
            }
            setSrc(
              typeof answer === 'string' &&
                isSafeCodexInlineImage(answer, PAIRED_SAVED_IMAGE_MAX_CHARS)
                ? answer
                : null,
            );
          })
          .catch((error: unknown) => {
            reportClientAppError(error);
            if (!cancelled) setSrc(null);
          });
      };
      read();
      return (): void => {
        cancelled = true;
        clearTimeout(retry);
      };
    }
    if (isPairedScope || path.trim() === '') {
      setSrc(null);
      return;
    }
    const windowsPath = path.replace(/\//g, '\\');
    if (
      windowsPath.startsWith('\\\\') ||
      windowsPath.startsWith('\\??\\') ||
      windowsPath.toUpperCase().startsWith('\\GLOBALROOT\\')
    ) {
      setSrc(null);
      return (): void => {
        cancelled = true;
      };
    }
    void window.api
      .readFileContent({
        absolutePath: path,
        allowedRoot: 'codex-generated-images',
      })
      .then((content) => {
        if (!cancelled) {
          setSrc(content.kind === 'image' ? content.content : null);
        }
      })
      .catch(() => {
        if (!cancelled) setSrc(null);
      });
    return (): void => {
      cancelled = true;
    };
  }, [
    path,
    dataUrl,
    isPairedScope,
    target,
    pairedImagesServed,
    originChatTabId,
    originMessageId,
    accountConfirmations,
  ]);

  if (src === undefined) {
    return (
      <Surface
        variant="subtle"
        corner="16"
        data-testid="chat-generated-image-loading"
      >
        <div className="flex items-center justify-center min-h-32 fg-secondary">
          <ThinkingSpinner tone="accent" />
        </div>
      </Surface>
    );
  }
  if (src === null) {
    return (
      <Surface
        variant="subtle"
        corner="16"
        data-testid="chat-generated-image-unavailable"
      >
        <div className="px-4 py-3 text-s fg-secondary">Image unavailable</div>
      </Surface>
    );
  }

  return (
    <ImageThumbnail
      variant="generated-image"
      data-testid="chat-generated-image"
      src={src}
      alt={alt}
      onError={() => setSrc(null)}
    />
  );
});

function decorateFilePathText(
  text: string,
  index: FilePathMentionIndex | null | undefined,
  keyPrefix: string,
  originChatTabId: string | undefined,
): ReactNode[] {
  return splitTextByFilePathMentions(text, index).map((piece, index) => {
    if (piece.type === 'text') {
      return piece.text;
    }
    return (
      <FilePathMention
        key={`${keyPrefix}-file-${index}`}
        target={piece.target}
        location={piece.location}
        displayText={piece.text}
        originChatTabId={originChatTabId}
      >
        {piece.text}
      </FilePathMention>
    );
  });
}

/**
 * The file chip for inline code whose whole text is one file path, labelled
 * with the file name and line only (reference chips name the ID, the tooltip
 * keeps the full path), or null for any other code.
 */
function wholeFilePathMention(
  decorators: MentionDecorators,
  children: ReactNode,
): JSX.Element | null {
  if (typeof children !== 'string' || !decorators.filePathIndex) return null;
  const text = children.trim();
  const pieces = splitTextByFilePathMentions(text, decorators.filePathIndex);
  const piece = pieces.length === 1 ? pieces[0] : undefined;
  if (piece?.type !== 'file' || piece.text !== text) return null;
  // Keep the line suffix as written (`:12`, `#L12-L20`): what follows the
  // file name the scanner matched, which may itself contain `:12`.
  const { filename } = piece.target;
  const suffix = piece.location
    ? text.slice(text.lastIndexOf(filename) + filename.length)
    : '';
  return (
    <FilePathMention
      target={piece.target}
      location={piece.location}
      displayText={piece.text}
      originChatTabId={decorators.originChatTabId}
    >
      {`${filename}${suffix}`}
    </FilePathMention>
  );
}

function decoratePluginAndFilePathText(
  text: string,
  filePathIndex: FilePathMentionIndex | null | undefined,
  pluginIndex: PluginMentionIndex | null | undefined,
  keyPrefix: string,
  originChatTabId: string | undefined,
): ReactNode[] {
  return splitTextByPluginMentions(text, pluginIndex).flatMap(
    (piece, index) => {
      if (piece.type === 'text') {
        return decorateFilePathText(
          piece.text,
          filePathIndex,
          `${keyPrefix}-plugin-${index}`,
          originChatTabId,
        );
      }
      return (
        <PluginMention
          key={`${keyPrefix}-plugin-mention-${index}`}
          target={piece.target}
        >
          {piece.text}
        </PluginMention>
      );
    },
  );
}

function decorateMentionText(
  text: string,
  invocableIndex: InvocableMentionIndex | null | undefined,
  filePathIndex: FilePathMentionIndex | null | undefined,
  pluginIndex: PluginMentionIndex | null | undefined,
  keyPrefix: string,
  originChatTabId: string | undefined,
): ReactNode[] {
  return splitTextByInvocableMentions(text, invocableIndex).flatMap(
    (piece, index) => {
      if (piece.type === 'text') {
        return decoratePluginAndFilePathText(
          piece.text,
          filePathIndex,
          pluginIndex,
          `${keyPrefix}-text-${index}`,
          originChatTabId,
        );
      }
      return (
        <InvocableMention
          key={`${keyPrefix}-mention-${index}`}
          target={piece.target}
        >
          {piece.text}
        </InvocableMention>
      );
    },
  );
}

function hasTextDecorators(
  invocableIndex: InvocableMentionIndex | null | undefined,
  filePathIndex: FilePathMentionIndex | null | undefined,
  pluginIndex: PluginMentionIndex | null | undefined,
): boolean {
  return Boolean(
    (invocableIndex && invocableIndex.aliases.size > 0) ||
    (filePathIndex && filePathIndex.aliases.size > 0) ||
    (pluginIndex && pluginIndex.aliases.size > 0),
  );
}

function decorateMentionChildren(
  children: ReactNode,
  invocableIndex: InvocableMentionIndex | null | undefined,
  filePathIndex: FilePathMentionIndex | null | undefined,
  pluginIndex: PluginMentionIndex | null | undefined,
  keyPrefix: string,
  originChatTabId: string | undefined,
  linear: LinearDecoration | null = null,
  github: GitHubDecoration | null = null,
): ReactNode {
  const mentions = hasTextDecorators(
    invocableIndex,
    filePathIndex,
    pluginIndex,
  );
  const teamKeys = linear?.teamKeys ?? null;
  if (!mentions && !teamKeys && !github) return children;
  return Children.toArray(children).map((child, childIndex) => {
    if (typeof child === 'string') {
      const key = `${keyPrefix}-${childIndex}`;
      const decorateText = (text: string): ReactNode =>
        mentions
          ? decorateMentionText(
              text,
              invocableIndex,
              filePathIndex,
              pluginIndex,
              key,
              originChatTabId,
            )
          : text;
      return (
        <Fragment key={key}>
          {teamKeys || github
            ? decorateReferences(
                child,
                key,
                decorateText,
                teamKeys,
                github,
                linear?.mode,
              )
            : decorateText(child)}
        </Fragment>
      );
    }
    return child;
  });
}

interface MentionDecorators {
  invocableIndex: InvocableMentionIndex | null | undefined;
  filePathIndex: FilePathMentionIndex | null | undefined;
  pluginIndex: PluginMentionIndex | null | undefined;
  originChatTabId: string | undefined;
  openWebLinksExternally: boolean;
  /** Settled prose whose Linear references are eligible for decoration. */
  linear: LinearDecoration | null;
  /** Settled prose whose GitHub references are eligible for decoration. */
  github: GitHubDecoration | null;
}

const NO_MENTION_DECORATORS: MentionDecorators = {
  invocableIndex: undefined,
  filePathIndex: undefined,
  pluginIndex: undefined,
  originChatTabId: undefined,
  openWebLinksExternally: false,
  linear: null,
  github: null,
};

/**
 * Mention indexes for the Markdown elements of one text block.
 *
 * The indexes reach the element overrides through context so the overrides
 * keep one identity. An override that changes identity is a different
 * component type to React: when a file index loaded after a transcript was
 * shown, every paragraph, heading and table cell of every visible message was
 * unmounted and rebuilt (and re-styled and laid out), only to render the same
 * text with its mentions decorated.
 */
const MentionDecoratorsContext = createContext<MentionDecorators>(
  NO_MENTION_DECORATORS,
);

/**
 * True inside a fenced or indented block. A block's `code` has no language
 * class when the fence names none, so the class alone can't tell it apart
 * from inline code.
 */
const InCodeBlockContext = createContext(false);

function decorateWithMentions(
  decorators: MentionDecorators,
  children: ReactNode,
  keyPrefix: string,
  references = true,
): ReactNode {
  return decorateMentionChildren(
    children,
    decorators.invocableIndex,
    decorators.filePathIndex,
    decorators.pluginIndex,
    keyPrefix,
    decorators.originChatTabId,
    references ? decorators.linear : null,
    references ? decorators.github : null,
  );
}

function useDecoratedChildren(
  children: ReactNode,
  keyPrefix: string,
): ReactNode {
  return decorateWithMentions(
    useContext(MentionDecoratorsContext),
    children,
    keyPrefix,
  );
}

const MENTION_MARKDOWN_COMPONENTS: MarkdownOverrides = {
  ...MARKDOWN_COMPONENTS,
  pre: function MentionPre(
    props: ComponentPropsWithoutRef<'pre'>,
  ): JSX.Element {
    return (
      <InCodeBlockContext.Provider value={true}>
        <MarkdownCodeBlock {...props} />
      </InCodeBlockContext.Provider>
    );
  },
  a: function MentionMarkdownLink(
    props: ComponentPropsWithoutRef<'a'>,
  ): JSX.Element {
    const decorators = useContext(MentionDecoratorsContext);
    // A link label never nests a reference trigger, including in its emphasis.
    const labelDecorators = useMemo(
      (): MentionDecorators => ({ ...decorators, linear: null, github: null }),
      [decorators],
    );
    const linear =
      decorators.linear?.urls === true && typeof props.href === 'string'
        ? linearReferenceFromHref(props.href)
        : null;
    const github =
      decorators.github && typeof props.href === 'string'
        ? gitHubReferenceFromHref(props.href)
        : null;
    return (
      <MentionDecoratorsContext.Provider value={labelDecorators}>
        {github && decorators.github && typeof props.href === 'string' ? (
          <GitHubReferencePreview
            target={github.target}
            mode={decorators.github.mode}
            href={props.href}
            label={gitHubReferenceLabel(
              github.target,
              decorators.github.originRepository,
            )}
            expandTitle={isGeneratedGitHubLinkLabel(
              props.children,
              props.href,
              github.target,
            )}
          >
            {props.children}
          </GitHubReferencePreview>
        ) : linear && typeof props.href === 'string' ? (
          <LinearReferencePreview
            {...linear}
            mode={decorators.linear?.mode}
            href={props.href}
            expandTitle={isGeneratedLinearLabel(
              props.children,
              props.href,
              linear.identifier,
            )}
          >
            {props.children}
          </LinearReferencePreview>
        ) : (
          <ChatMarkdownLink
            {...props}
            originChatTabId={decorators.originChatTabId}
            onWebLinkClick={
              decorators.openWebLinksExternally
                ? openOrchestratorResponseLink
                : undefined
            }
          />
        )}
      </MentionDecoratorsContext.Provider>
    );
  },
  p: function MentionParagraph({
    children,
    ...props
  }: ComponentPropsWithoutRef<'p'>): JSX.Element {
    return <p {...props}>{useDecoratedChildren(children, 'p')}</p>;
  },
  li: function MentionListItem({
    children,
    ...props
  }: ComponentPropsWithoutRef<'li'>): JSX.Element {
    return <li {...props}>{useDecoratedChildren(children, 'li')}</li>;
  },
  strong: function MentionStrong({
    children,
    ...props
  }: ComponentPropsWithoutRef<'strong'>): JSX.Element {
    return (
      <strong {...props}>{useDecoratedChildren(children, 'strong')}</strong>
    );
  },
  em: function MentionEmphasis({
    children,
    ...props
  }: ComponentPropsWithoutRef<'em'>): JSX.Element {
    return <em {...props}>{useDecoratedChildren(children, 'em')}</em>;
  },
  code: function MentionCode({
    children,
    className,
    ...props
  }: ComponentPropsWithoutRef<'code'>): JSX.Element {
    const decorators = useContext(MentionDecoratorsContext);
    const inBlock = useContext(InCodeBlockContext);
    const isCodeBlock =
      inBlock ||
      (typeof className === 'string' &&
        (className.includes('lang-') || className.includes('language-')));
    // Fenced code stays literal, so it is never scanned for mentions: a large
    // generated block would otherwise pay for a decoration it then drops.
    // Inline code that is only a file path is the file chip alone, never a
    // chip boxed inside a code pill.
    const file = isCodeBlock
      ? null
      : wholeFilePathMention(decorators, children);
    if (file) return file;
    // Other inline code keeps skill and plugin mentions, but never a file
    // chip or a reference link inside its box.
    return (
      <code className={className} {...props}>
        {isCodeBlock
          ? children
          : decorateWithMentions(
              { ...decorators, filePathIndex: null },
              children,
              'code',
              false,
            )}
      </code>
    );
  },
  h1: function MentionHeading1({
    children,
    ...props
  }: ComponentPropsWithoutRef<'h1'>): JSX.Element {
    return <h1 {...props}>{useDecoratedChildren(children, 'h1')}</h1>;
  },
  h2: function MentionHeading2({
    children,
    ...props
  }: ComponentPropsWithoutRef<'h2'>): JSX.Element {
    return <h2 {...props}>{useDecoratedChildren(children, 'h2')}</h2>;
  },
  h3: function MentionHeading3({
    children,
    ...props
  }: ComponentPropsWithoutRef<'h3'>): JSX.Element {
    return <h3 {...props}>{useDecoratedChildren(children, 'h3')}</h3>;
  },
  blockquote: function MentionBlockquote({
    children,
    ...props
  }: ComponentPropsWithoutRef<'blockquote'>): JSX.Element {
    return (
      <blockquote {...props} dir="auto">
        {useDecoratedChildren(children, 'blockquote')}
      </blockquote>
    );
  },
  td: function MentionTableCell({
    children,
    ...props
  }: ComponentPropsWithoutRef<'td'>): JSX.Element {
    return (
      <td {...props} {...markdownTableCellProps(children)}>
        {useDecoratedChildren(children, 'td')}
      </td>
    );
  },
  th: function MentionTableHeader({
    children,
    ...props
  }: ComponentPropsWithoutRef<'th'>): JSX.Element {
    return (
      <th {...props} {...markdownTableCellProps(children, true)}>
        {useDecoratedChildren(children, 'th')}
      </th>
    );
  },
};

// A chat link may name a local `file:` URL or a supported app link
// (CAN-10318); ChatMarkdownLink decides what each opens, on a click only.
const CHAT_LINK_TARGETS = {
  allowLocalFileLinks: true,
  allowFileUrlLinks: true,
  keepLinkTarget: isSupportedAppLink,
} as const;

const MENTION_MARKDOWN_OPTIONS = markdownOptions(
  MENTION_MARKDOWN_COMPONENTS,
  CHAT_LINK_TARGETS,
);
const MENTION_MARKDOWN_OPTIONS_WITH_LINE_BREAKS = withSoftLineBreaks(
  MENTION_MARKDOWN_OPTIONS,
);

const MARKDOWN_OPTIONS = markdownOptions(
  MARKDOWN_COMPONENTS,
  CHAT_LINK_TARGETS,
);

/**
 * A chat's Markdown options, whose images obey the chat's file target: a
 * paired computer's images load only from `https:` or `data:image/`, and a
 * network path never loads. Text shown outside a chat that came from a paired
 * computer, such as its workflow run's result, renders with these under its
 * target (CAN-9219).
 */
// eslint-disable-next-line react-refresh/only-export-components -- Shared with surfaces that show a paired computer's run.
export const CHAT_MARKDOWN_OPTIONS = MARKDOWN_OPTIONS;

const EMPTY_PENDING: PendingQuestion[] = [];
const EMPTY_WAITING_DELEGATIONS: ReadonlySet<string> = new Set();

/** Delegations whose request to this chat still waits in its queue. */
// eslint-disable-next-line react-refresh/only-export-components -- The parent message list owns this provider.
export const WaitingDelegationsContext = createContext<ReadonlySet<string>>(
  EMPTY_WAITING_DELEGATIONS,
);

/**
 * The compaction marker. In a Bot's chat while Bots is on it also offers
 * "Search history": that Bot's history in the command palette (CAN-7402).
 * The App Advisor window has no palette, so it is offered in the main
 * window only.
 */
const CompactionBlockView = memo(function CompactionBlockView({
  block,
}: {
  block: Extract<DisplayBlock, { type: 'compaction_info' }>;
}): JSX.Element {
  const source = useContext(DelegationTranscriptSourceContext);
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const historyProjectId =
    source === null || detectChatStoreSurface() !== 'main'
      ? null
      : botHistorySearchProjectId(source.projectId, botsEnabled);
  const searchHistory = useCallback((): void => {
    if (historyProjectId === null) return;
    useNavigationStore.getState().openCommandPalette('', { historyProjectId });
  }, [historyProjectId]);
  // Compaction banner copy is keyed off both provider and interface mode
  // so native Codex events do not inherit the Claude-specific fallback;
  // the rule is shared with the portal transcript. The block is
  // append-only — earlier transcript content is never rewritten by the
  // renderer.
  return (
    <CompactionInfoBlock
      headline={compactionHeadline(block.provider, block.interfaceMode)}
      timestamp={block.timestamp}
      summary={block.summary}
      {...(historyProjectId === null ? {} : { onSearchHistory: searchHistory })}
    />
  );
});

/**
 * The skipped-Mod notice for this chat: its context names the chat and the
 * repository it has selected, so the desktop finds the chat's skills folder.
 */
const ClaudeModsSkippedBlockView = memo(function ClaudeModsSkippedBlockView({
  block,
}: {
  block: Extract<DisplayBlock, { type: 'claude_mods_skipped' }>;
}): JSX.Element {
  const source = useContext(DelegationTranscriptSourceContext);
  const projectId = source?.projectId;
  const worktreeId = source?.worktreeId;
  const chatId = source?.chatId;
  const chatTarget = useMemo(
    () =>
      projectId !== undefined &&
      worktreeId !== undefined &&
      chatId !== undefined
        ? { projectId, worktreeId, chatId }
        : null,
    [projectId, worktreeId, chatId],
  );
  const repoId = useChatTabRenderState(chatTarget, ({ tab }) =>
    tab && tab.kind !== 'file' ? tab.selectedRepoId : undefined,
  );
  const context = useMemo<ClaudeModsChatContext | undefined>(
    () =>
      chatTarget
        ? { ...chatTarget, ...(repoId !== undefined ? { repoId } : {}) }
        : undefined,
    [chatTarget, repoId],
  );
  const onOpenDetails = useCallback(
    (details: ClaudeModPluginDetailsTarget): void =>
      openClaudeModPluginDetails(details),
    [],
  );
  // Another computer's chat: its Mods are that computer's (CAN-8572).
  const fileTarget = useContext(ChatMarkdownFileTargetContext);
  const paired =
    fileTarget !== null && isPairedComputerId(fileTarget.projectId);
  return (
    <ClaudeModsSkippedNoticeView
      mods={block.mods}
      {...(context !== undefined ? { context } : {})}
      onOpenDetails={onOpenDetails}
      readOnly={paired}
    />
  );
});

function copyNativeSessionId(id: string): void {
  void copyTextToClipboard(id);
}

/**
 * The delegated-task card with the host's Stop. Only this component reads
 * the stop context, so a change in live delegations re-renders the delegated
 * cards, never the rest of the transcript.
 */
const DelegatedAgentCallCard = memo(function DelegatedAgentCallCard({
  block: committed,
  renderSubBlock,
}: {
  block: Extract<DisplayBlock, { type: 'delegated_agent_call' }>;
  renderSubBlock: (subBlock: DisplayBlock, index: number) => ReactNode;
}): JSX.Element {
  // A logged card's progress and children come from its live snapshots or
  // its delegate log rather than from committed child rows.
  const block = useDelegatedAgentTranscript(committed);
  const hint = useDelegationStreamHint(block);
  const source = useContext(DelegationTranscriptSourceContext);
  const pairedSource = useContext(PairedDelegationReadSourceContext);
  const chatTarget = useContext(ChatMarkdownFileTargetContext);
  // A paired chat's card shows as that computer committed it, and reads its
  // messages there where that computer serves them (CAN-9185).
  const pairedReads =
    useScopeCapabilities({ projectId: pairedSource?.scope.workspaceId ?? '' })
      .delegationTranscriptReads === true;
  const readSource = source
    ? transcriptReadSource(source)
    : pairedDelegateCardSource(
        pairedSource,
        pairedReads,
        block.transcriptStore,
      );
  const pairedNotice =
    chatTarget !== null &&
    isPairedComputerId(chatTarget.projectId) &&
    readSource === null
      ? 'Its messages are on the other computer.'
      : undefined;
  const [expanded, setExpanded] = useState(false);
  useExpandedRunInterest(
    source
      ? {
          projectId: source.projectId,
          worktreeId: source.worktreeId,
          chatId: source.chatId,
          delegationId: block.delegationId,
          runGeneration: block.runGeneration,
        }
      : null,
    expanded,
  );
  const stopControls = useContext(ManagedDelegationStopContext);
  const waitingDelegations = useContext(WaitingDelegationsContext);
  const target = stopControls?.target;
  const delegationId = block.delegationId;
  // A cloud card keeps its first state; the web core's read is current
  // (CAN-7245).
  const shown = useMemo(
    () =>
      stopControls?.liveSnapshots === undefined
        ? block
        : overlayManagedDelegationSnapshot(
            block,
            stopControls.liveSnapshots.get(delegationId),
          ),
    [block, delegationId, stopControls?.liveSnapshots],
  );
  // A cloud delegate has no stream hint here: its lifecycle reloads its
  // open pages, as on the web.
  const liveEpoch = stopControls?.liveEpochs?.get(delegationId);
  const pagesHint = useMemo(
    () =>
      liveEpoch === undefined
        ? hint
        : {
            epoch: (hint?.epoch ?? 0) + liveEpoch,
            ...(hint?.streamRevision !== undefined
              ? { streamRevision: hint.streamRevision }
              : {}),
          },
    [hint, liveEpoch],
  );
  const onOpenChat = useSubagentOpenChatCallback(
    'managed',
    delegationId,
    block.description,
  );
  const live = shown.status === 'pending' || shown.status === 'running';
  // A cloud chat stops only the delegates on its own cards (CAN-7245).
  const ownDelegationIds = stopControls?.ownDelegationIds;
  const owned =
    ownDelegationIds === undefined || ownDelegationIds.has(delegationId);
  const onStop = useMemo(
    () =>
      target && live && owned
        ? (): Promise<boolean> =>
            requestManagedDelegationStop(target, delegationId)
        : undefined,
    [delegationId, live, owned, target],
  );
  const revision = block.workspaceDiscarded
    ? undefined
    : block.isolatedWorkspace?.revision;
  // Only a scope that reads a delegate's retained worktree here offers Load
  // changes; a cloud scope's doesn't (CAN-7245).
  const worktreeDetails = stopControls?.worktreeDetails === true;
  const onLoadChanges = useMemo(
    () =>
      target && revision && worktreeDetails
        ? (): Promise<DelegationWorkspaceChanges> =>
            requestManagedDelegationChanges(target, delegationId, revision)
        : undefined,
    [delegationId, revision, target, worktreeDetails],
  );
  return (
    <ManagedDelegationCard
      delegation={shown}
      runGeneration={shown.runGeneration ?? block.runGeneration}
      onCopyNativeSessionId={copyNativeSessionId}
      onOpenChat={onOpenChat}
      onExpandedChange={setExpanded}
      onStop={onStop}
      onLoadChanges={onLoadChanges}
      hasLiveDescendants={
        stopControls?.withLiveDescendants.has(delegationId) ?? false
      }
      waitingOnParent={waitingDelegations.has(delegationId)}
      {...(readSource ? { source: readSource } : {})}
      hint={pagesHint}
      renderRows={(entries, shown) =>
        renderDelegationChildRows(entries, block, renderSubBlock, shown)
      }
      v2Available={true}
      {...(pairedNotice !== undefined
        ? { unavailableLabel: pairedNotice }
        : {})}
      renderBlock={(entry, row) =>
        renderDelegationChildBlock(entry, row, renderSubBlock)
      }
    >
      {pairedNotice !== undefined && block.subBlocks.length === 0 ? (
        <p className="px-2.5 py-2 text-xs fg-secondary">{pairedNotice}</p>
      ) : null}
      {block.subBlocks
        .filter(
          (child) =>
            !(
              child.type === 'text' &&
              child.text.trim() === block.finalText?.trim()
            ),
        )
        .map((child, i) => renderSubBlock(child, i))}
    </ManagedDelegationCard>
  );
});
const LARGE_TRANSCRIPT_MARKDOWN_PROGRESSIVE_OPTIONS = Object.freeze({
  minimumCharacters: 16_000,
  initialBlocks: 6,
  blocksPerFrame: 3,
});

const visualOwners = new WeakMap<ToolResult, ChatVisualOwner>();

/** Share owner identity across ordinary and collapsed visual mounts. */
export function ChatVisualResult({
  result,
  variant,
}: {
  result?: ToolResult;
  variant: 'inline' | 'visual-only';
}): JSX.Element | null {
  if (
    !result ||
    result.isError ||
    !result.visualRef ||
    !result.messageId ||
    !result.toolUseId
  ) {
    return null;
  }
  let owner = visualOwners.get(result);
  if (!owner) {
    owner = {
      messageId: result.messageId,
      toolUseId: result.toolUseId,
      reference: result.visualRef,
    };
    visualOwners.set(result, owner);
  }
  return <ChatVisualBlock owner={owner} variant={variant} />;
}

interface TranscriptProseProps {
  block: DisplayBlock;
  text: string;
  invocableMentionIndex: InvocableMentionIndex | null | undefined;
  filePathMentionIndex: FilePathMentionIndex | null | undefined;
  pluginMentionIndex: PluginMentionIndex | null | undefined;
  originChatTabId: string | undefined;
  isAssistantMessage: boolean;
  markdownOptions: typeof MENTION_MARKDOWN_OPTIONS;
  streaming: boolean;
  progressiveMarkdown: boolean;
  linear: LinearDecoration | null;
  github: GitHubDecoration | null;
}

function TranscriptProse({
  block,
  text,
  invocableMentionIndex,
  filePathMentionIndex,
  pluginMentionIndex,
  originChatTabId,
  isAssistantMessage,
  markdownOptions,
  streaming,
  progressiveMarkdown,
  linear,
  github,
}: TranscriptProseProps): JSX.Element {
  // Smooth streaming (Labs) paces text inside `Markdown`, so a block that
  // mounts streaming with it on stays on that path, even as plain prose,
  // until it unmounts; switching paths at the end would cut its last words
  // short. Decided at mount, like `Markdown`'s own choice.
  const smoothStreaming = useSmoothStreaming();
  const [smoothStreamed] = useState(() => streaming && smoothStreaming);
  const target = useContext(ChatMarkdownFileTargetContext);
  const openWebLinksExternally =
    isAssistantMessage &&
    target?.projectId === APP_ADVISOR_PROJECT_ID &&
    detectChatStoreSurface() === 'app-advisor';
  const mentionDecorators = useMemo(
    (): MentionDecorators => ({
      invocableIndex: invocableMentionIndex,
      filePathIndex: filePathMentionIndex,
      pluginIndex: pluginMentionIndex,
      originChatTabId,
      openWebLinksExternally,
      linear,
      github,
    }),
    [
      filePathMentionIndex,
      invocableMentionIndex,
      pluginMentionIndex,
      originChatTabId,
      openWebLinksExternally,
      linear,
      github,
    ],
  );
  const blockWindow = useTranscriptBlockWindow(
    isAssistantMessage && !streaming && !progressiveMarkdown && !smoothStreamed
      ? block
      : undefined,
    text,
  );
  return (
    <div ref={blockWindow} className={TRANSCRIPT_PROSE_CLASS}>
      {!smoothStreamed && canRenderAsPlainParagraph(text) ? (
        <p>
          {decorateMentionChildren(
            text,
            invocableMentionIndex,
            filePathMentionIndex,
            pluginMentionIndex,
            'p',
            originChatTabId,
            linear,
            github,
          )}
        </p>
      ) : (
        <MentionDecoratorsContext.Provider value={mentionDecorators}>
          <Markdown
            options={markdownOptions}
            streaming={streaming}
            progressive={
              progressiveMarkdown && !streaming
                ? LARGE_TRANSCRIPT_MARKDOWN_PROGRESSIVE_OPTIONS
                : undefined
            }
          >
            {text}
          </Markdown>
        </MentionDecoratorsContext.Provider>
      )}
    </div>
  );
}

/**
 * Smooth-streamed prose: one component whether or not the block has settled,
 * decorating what its candidates allow once it has.
 */
function SmoothTranscriptProse({
  linearCandidates,
  githubCandidates,
  ...props
}: TranscriptProseProps & {
  linearCandidates: LinearCandidates | null;
  githubCandidates: GitHubCandidates | null;
}): JSX.Element {
  const target = useContext(ChatMarkdownFileTargetContext);
  return (
    <TranscriptProse
      {...props}
      linear={useLinearDecoration(linearCandidates)}
      github={useGitHubDecoration(githubCandidates, target)}
    />
  );
}

/** Settled prose with GitHub candidates: decorate what the origin allows. */
function GitHubTranscriptProse({
  candidates,
  ...props
}: TranscriptProseProps & { candidates: GitHubCandidates }): JSX.Element {
  const target = useContext(ChatMarkdownFileTargetContext);
  return (
    <TranscriptProse
      {...props}
      github={useGitHubDecoration(candidates, target)}
    />
  );
}

/** Settled prose with Linear candidates: decorate what the catalog allows. */
function LinearTranscriptProse({
  candidates,
  githubCandidates,
  ...props
}: TranscriptProseProps & {
  candidates: LinearCandidates;
  githubCandidates: GitHubCandidates | null;
}): JSX.Element {
  const linear = useLinearDecoration(candidates);
  return githubCandidates ? (
    <GitHubTranscriptProse
      {...props}
      linear={linear}
      candidates={githubCandidates}
    />
  ) : (
    <TranscriptProse {...props} linear={linear} />
  );
}

export const ChatBlockRenderer = memo(function ChatBlockRenderer({
  block,
  streaming = false,
  chatPendingQuestions = EMPTY_PENDING,
  invocableMentionIndex,
  filePathMentionIndex,
  pluginMentionIndex,
  originChatTabId,
  originMessageId,
  isCodeReviewChat,
  stripAgentCitations = false,
  isSystemMessage = false,
  isAssistantMessage = false,
  preserveLineBreaks = false,
  progressiveMarkdown = false,
  settled = !streaming,
  turnSettled = false,
}: {
  block: DisplayBlock;
  streaming?: boolean;
  chatPendingQuestions?: PendingQuestion[];
  invocableMentionIndex?: InvocableMentionIndex | null;
  filePathMentionIndex?: FilePathMentionIndex | null;
  /**
   * Whole-plugin `@` mentions of THIS message (built from its
   * `file_references` block), rendered as inline chips.
   */
  pluginMentionIndex?: PluginMentionIndex | null;
  originChatTabId?: string;
  originMessageId?: string;
  /** True inside a Code Review sidecar chat — forwarded to `ToolCallBlock`
   * so the shared plan/review comment tools pick the code-flavored icon. */
  isCodeReviewChat?: boolean;
  /** Strip opaque provider citation markers from assistant-authored text. */
  stripAgentCitations?: boolean;
  /** Enables narrowly classified recovery UI for host-generated errors. */
  isSystemMessage?: boolean;
  isAssistantMessage?: boolean;
  /**
   * Render single newlines in text blocks as line breaks (CAN-2811). Set for
   * user-authored bubbles, where a typed newline is deliberate; agent prose
   * keeps standard markdown soft-break handling.
   */
  preserveLineBreaks?: boolean;
  /** Progressively commit top-level blocks for large, completed transcript text. */
  progressiveMarkdown?: boolean;
  /**
   * The block's text is final, so references may be decorated. Defaults to
   * `!streaming`; a streaming turn's earlier blocks pass `true`.
   */
  settled?: boolean;
  /**
   * The owning turn is authoritatively settled, so a tool call with no
   * result renders interrupted rather than pending.
   */
  turnSettled?: boolean;
}): JSX.Element | null {
  // Smooth streaming (Labs): a text block that mounts streaming with it on
  // renders through one component for its lifetime, so settling (a later
  // block arriving) never re-mounts it and restarts or cuts its reveal.
  const smoothStreaming = useSmoothStreaming();
  const legacySearch = useContext(LegacyTranscriptSearchContext);
  const revealSearchMatch = useContext(TranscriptSearchRevealContext);
  const [smoothTextBlock] = useState(
    () => block.type === 'text' && streaming && smoothStreaming,
  );
  const textMarkdownOptions = preserveLineBreaks
    ? MENTION_MARKDOWN_OPTIONS_WITH_LINE_BREAKS
    : MENTION_MARKDOWN_OPTIONS;
  const chatTarget = useContext(ChatMarkdownFileTargetContext);
  // Only a reference this chat can read routes to the tool row (CAN-9186).
  const fullOutputRef = useServedFullOutputRef(
    block.type === 'tool_use' ? block.result?.fullOutputRef : undefined,
  );
  const isPairedScope =
    (chatTarget !== null && isPairedComputerId(chatTarget.projectId)) ||
    (originChatTabId !== undefined && isPairedComputerId(originChatTabId));
  const blockText = block.type === 'text' ? block.text : '';
  // Pure scans, once per settled text; prose without reference candidates
  // never reads preview state. Paired transcripts stay isolated from local
  // Linear/GitHub probes.
  const linearCandidates = useMemo(
    () => (settled && !isPairedScope ? scanLinearCandidates(blockText) : null),
    [blockText, isPairedScope, settled],
  );
  const githubCandidates = useMemo(
    () => (settled && !isPairedScope ? scanGitHubCandidates(blockText) : null),
    [blockText, isPairedScope, settled],
  );
  // Recursive sub-block renderer passed down to AgentBlock so the AgentBlock
  // module does not need to import ChatBlockRenderer (which would create a
  // mutually-recursive import cycle). Same chatPendingQuestions is propagated
  // so nested ask-user prompts continue to resolve correctly. Tool-approval
  // prompts no longer thread through here — they render in `ToolApprovalDock`
  // above the composer instead of anchoring to a transcript block.
  const renderSubBlock = (
    subBlock: DisplayBlock,
    index: number,
  ): JSX.Element | null => (
    <ChatBlockRenderer
      key={getDisplayBlockKey(subBlock, index)}
      block={subBlock}
      streaming={streaming}
      settled={settled}
      chatPendingQuestions={chatPendingQuestions}
      invocableMentionIndex={invocableMentionIndex}
      filePathMentionIndex={filePathMentionIndex}
      pluginMentionIndex={pluginMentionIndex}
      originChatTabId={originChatTabId}
      originMessageId={originMessageId}
      isCodeReviewChat={isCodeReviewChat}
      stripAgentCitations={stripAgentCitations}
      isSystemMessage={subBlock.isSystemMessage ?? isSystemMessage}
      isAssistantMessage={isAssistantMessage}
    />
  );

  if (block.type === 'tool_use' && fullOutputRef) {
    return (
      <>
        <ToolCallBlock
          originChatTabId={originChatTabId}
          originMessageId={originMessageId}
          toolName={block.toolName}
          toolUseId={block.toolUseId}
          input={block.input}
          result={block.result}
          resolvedRecipient={block.resolvedRecipient}
          isCodeReviewChat={isCodeReviewChat}
        />
        <ChatVisualResult result={block.result} variant="inline" />
      </>
    );
  }
  switch (block.type) {
    case 'mcp_activation':
      return null;
    case 'file_references':
      return null;

    case 'image':
      return (
        <ChatImageBlock
          path={block.path}
          dataUrl={block.dataUrl}
          alt={block.alt}
          originChatTabId={originChatTabId}
          originMessageId={originMessageId}
        />
      );

    case 'text': {
      const verification = readAntigravityVerification(
        block.antigravityVerification,
      );
      if (verification) {
        return (
          <AntigravityVerificationNotice
            verification={verification}
            openInBrowser={openSignInLink}
          />
        );
      }
      if (block.providerErrorDetails !== undefined) {
        return (
          <div data-chat-notice>
            <ErrorBanner
              errorSource="chat-provider-error-block"
              error={block.text}
              details={block.providerErrorDetails}
              testId="chat-provider-error"
            />
          </div>
        );
      }
      if (isClaudeAiCreditsFallbackErrorCode(block.errorCode)) {
        return isPairedScope ? (
          <ChatAppNote text="Log in on the paired computer." />
        ) : (
          <ClaudeAiCreditsFallbackError />
        );
      }
      if (block.asyncQuestionAnswer) {
        const { answers } = block.asyncQuestionAnswer;
        const displayAnswers: AnsweredQuestionDisplay[] = answers.map(
          (answer) => ({
            question: answer.question,
            answer: answer.selectedOptions.join(', '),
            ...(answer.freeformText ? { additional: answer.freeformText } : {}),
          }),
        );
        return (
          <>
            {/* Clean chat look: the answers card says it all; the question
                step itself folds into the work line before it. */}

            <AnsweredQuestionsBlock answers={displayAnswers} />
          </>
        );
      }
      if (block.asyncQuestion) {
        const pending = chatPendingQuestions.find(
          (question) => question.requestId === block.asyncQuestion?.requestId,
        );
        if (pending && pending.dismissedAt === undefined) {
          // Active controls live above the composer; completed answers stay here.
          return null;
        }
      }
      if (block.verbatim) {
        return (
          <CodeBlock
            data-testid="chat-verbatim-text"
            variant="chat-tint"
            size="s"
            tone="soft"
            font="sans"
            replay="inherit"
            className="max-w-none"
          >
            {block.text}
          </CodeBlock>
        );
      }
      const text = stripAgentCitations
        ? stripProposedPlanEnvelope(stripOpaqueAgentCitationMarkers(block.text))
        : block.text;
      // A Codex turn the ChatGPT account was refused for its model (CAN-4716).
      // Structured, validated data stamped from the terminal event (or restored
      // from a Portal part or import), so not gated on `isSystemMessage`; the
      // raw `Error:` text is not rendered for it. The action re-checks live
      // tab state before it resends. In a chat on another computer, the switch
      // and the resend go to that computer (CAN-9186).
      if (block.modelAccessFailure) {
        return (
          <CodexAccountModelNoticeAction
            failure={block.modelAccessFailure}
            originChatTabId={originChatTabId}
            sourceText={block.text}
          />
        );
      }
      // Checked BEFORE the harness-connection check: a structured AI Credits
      // proxy failure gets its own notice, and its `credentials_unavailable`
      // case must not fall through to a provider sign-in CTA. A body without
      // the proxy marker parses to `null` and keeps today's rendering, so this
      // is the single switch between the two paths.
      // The desktop's own account proxy failure: only proxy settings fix it.
      if (isSystemMessage && isAccountProxySettingsFailure(text)) {
        return isPairedScope ? (
          <ChatAppNote text={text} />
        ) : (
          <AccountProxyFailureNoticeAction text={text} />
        );
      }
      const proxyError =
        isSystemMessage || (isAssistantMessage && isCanopyProxyErrorBody(text))
          ? parseCanopyProxyError(text)
          : null;
      // The stop line reads its turn's outcome by this row's id (CAN-8894).
      const refusal =
        originMessageId !== undefined
          ? { refusalMessageId: originMessageId }
          : {};
      if (proxyError && isPairedScope) {
        return <CanopyProxyErrorSummary error={proxyError} {...refusal} />;
      }
      if (proxyError?.code === 'no_billing_source') {
        return (
          <CreditsNotice
            condition="out_of_credits"
            owner={STOP_LINE_OWNER}
            placement="transcript"
            purchase={STOP_LINE_PURCHASE}
            {...refusal}
          />
        );
      }
      if (proxyError && !isSystemMessage) {
        return <CanopyProxyErrorSummary error={proxyError} {...refusal} />;
      }
      if (proxyError) {
        return (
          <CanopyProxyErrorNotice
            error={proxyError}
            originChatTabId={originChatTabId}
            sourceText={block.text}
          />
        );
      }
      // Structured data (CAN-1814) wins over the text heuristic below, and is
      // NOT gated on `isSystemMessage`: main attached this verdict to the
      // block itself, so there is nothing to guess at. Re-validated here for
      // the same reason `ToolCallBlock` re-validates — the persisted read path
      // passes `authFailure` through unchecked, so a hand-edited chat file
      // could otherwise pair a non-recoverable class with a login recovery.
      const structuredAuthFailures = readAuthDependencyFailures(block).failures;
      if (structuredAuthFailures.length > 0) {
        return (
          <AuthRecoveryCard
            failures={structuredAuthFailures}
            originChatTabId={originChatTabId}
            sourceMessageId={originMessageId}
          />
        );
      }
      const connectionProvider = isSystemMessage
        ? getHarnessConnectionProvider(text)
        : null;
      if (connectionProvider) {
        return (
          <AuthRecoveryCard
            failures={[legacyProviderAuthFailure(connectionProvider, text)]}
            originChatTabId={originChatTabId}
          />
        );
      }
      // Clean chat look: the app's own messages read as a quiet note, not as
      // the agent talking.
      if (isSystemMessage) {
        return <ChatAppNote text={text} />;
      }
      const proseProps: TranscriptProseProps = {
        block,
        text,
        invocableMentionIndex,
        filePathMentionIndex,
        pluginMentionIndex,
        originChatTabId,
        isAssistantMessage,
        markdownOptions: textMarkdownOptions,
        streaming,
        progressiveMarkdown,
        linear: null,
        github: null,
      };
      if (smoothTextBlock) {
        return (
          <SmoothTranscriptProse
            {...proseProps}
            linearCandidates={linearCandidates}
            githubCandidates={githubCandidates}
          />
        );
      }
      if (linearCandidates) {
        return (
          <LinearTranscriptProse
            {...proseProps}
            candidates={linearCandidates}
            githubCandidates={githubCandidates}
          />
        );
      }
      return githubCandidates ? (
        <GitHubTranscriptProse {...proseProps} candidates={githubCandidates} />
      ) : (
        <TranscriptProse {...proseProps} />
      );
    }

    case 'thinking':
      if (block.text.trim().length === 0) {
        return null;
      }
      return (
        <CollapsibleBlock
          label="Thinking"
          doneLabel="Thought"
          running={!settled}
          content={block.text}
        />
      );

    case 'tool_use': {
      if (block.toolName === 'ExitPlanMode') {
        const plan = extractExitPlanModePlan(block.input);
        if (!plan) return null;
        return (
          <div className={TRANSCRIPT_PROSE_CLASS}>
            <Markdown options={MARKDOWN_OPTIONS} streaming={streaming}>
              {plan}
            </Markdown>
          </div>
        );
      }

      if (block.toolName === 'EnterPlanMode') return null;

      if (block.toolName === 'Skill') {
        let skillName = 'skill';
        let rawCommand = '';
        try {
          const p: unknown = JSON.parse(block.input);
          if (p !== null && typeof p === 'object') {
            if ('skill' in p && typeof p.skill === 'string')
              skillName = p.skill;
            if ('raw_command' in p && typeof p.raw_command === 'string')
              rawCommand = p.raw_command;
          }
        } catch {
          // ignore
        }
        if (rawCommand.length > 0) {
          return (
            <ToolCallBlock
              originChatTabId={originChatTabId}
              originMessageId={originMessageId}
              toolName={block.toolName}
              toolUseId={block.toolUseId}
              input={block.input}
              result={block.result}
              turnSettled={turnSettled}
            />
          );
        }
        // Only a name the inventory resolves becomes a details button; an
        // unknown name stays plain text rather than guessing a target.
        const skillTarget = findInvocableMentionTarget(
          invocableMentionIndex,
          skillName,
        );
        // A step row like the web's Skill row: the words shimmer while the
        // skill loads, with no spinner.
        return (
          <StepRow
            step
            icon={<SkillIcon />}
            label={
              <>
                Using skill{' '}
                {skillTarget ? (
                  <InvocableDetailsButton target={skillTarget}>
                    {skillName}
                  </InvocableDetailsButton>
                ) : (
                  skillName
                )}
              </>
            }
            running={!block.result}
          />
        );
      }

      if (isAskUserQuestionToolName(block.toolName)) {
        // The shared resolver owns precedence between the tool result and the
        // chat's question record (see `ask-user-question-presentation.ts`).
        // A restored question whose turn ended can lack a result, or carry a
        // synthetic `Cancelled` one; its answered record still settles it.
        const resultAnswers =
          block.result && !block.result.isError
            ? parseAnsweredQuestions(block.input, block.result.output)
            : null;
        const resultEvidence: AskUserQuestionResultEvidence = !block.result
          ? { kind: 'none' }
          : block.result.isError
            ? { kind: 'error' }
            : resultAnswers && resultAnswers.length > 0
              ? { kind: 'answers', answers: resultAnswers }
              : { kind: 'other' };
        const presentation = resolveAskUserQuestionPresentation(
          resultEvidence,
          findAskUserQuestionRecordState(
            chatPendingQuestions,
            block.toolName,
            block.toolUseId,
            block.input,
          ),
          turnSettled ? false : undefined,
        );
        switch (presentation.kind) {
          case 'awaiting':
            // The composer owns the unanswered prompt.
            return null;
          case 'preparing':
            return <AskUserQuestionPreparingRow />;
          case 'answered':
            return (
              <>
                <AnsweredQuestionsBlock answers={presentation.answers} />
              </>
            );
          case 'settled':
            return (
              <ToolCallBlock
                originChatTabId={originChatTabId}
                originMessageId={originMessageId}
                toolName={block.toolName}
                toolUseId={block.toolUseId}
                input={block.input}
                result={block.result}
                status={presentation.status}
              />
            );
          case 'result':
            // Errors and other results use the generic tool row below.
            break;
        }
      }

      return (
        <>
          <ToolCallBlock
            originChatTabId={originChatTabId}
            originMessageId={originMessageId}
            toolName={block.toolName}
            toolUseId={block.toolUseId}
            input={block.input}
            result={block.result}
            resolvedRecipient={block.resolvedRecipient}
            isCodeReviewChat={isCodeReviewChat}
            turnSettled={turnSettled}
          />
          <ChatVisualResult result={block.result} variant="inline" />
        </>
      );
    }

    case 'delegated_agent_call':
      return (
        <DelegatedAgentCallCard block={block} renderSubBlock={renderSubBlock} />
      );
    case 'agent':
      return (
        <AgentBlock
          toolUseId={block.toolUseId}
          chatId={originChatTabId}
          subagentIdentity={{
            kind: 'claude-native',
            id: block.toolUseId,
            title: block.description,
          }}
          subagentType={block.subagentType}
          description={block.description}
          prompt={block.prompt}
          runInBackground={block.runInBackground}
          result={block.result}
          taskOutputResult={block.taskOutputResult}
          subBlocks={block.subBlocks}
          usage={block.usage}
          nativeTaskStop
          renderSubBlock={renderSubBlock}
        />
      );

    case 'workflow':
      return (
        <WorkflowBlock
          toolUseId={block.toolUseId}
          workflowName={block.workflowName}
          summary={block.summary}
          runId={block.runId}
          transcriptDir={block.transcriptDir}
          result={block.result}
          chatId={originChatTabId}
          markdownOptions={MARKDOWN_OPTIONS}
        />
      );

    case 'codex_agent': {
      // Codex `codex_agent` blocks never produce a Claude-shaped tool_result,
      // so we drive the AgentBlock spinner / error label off `status` and
      // `agentsStates` via the `*Override`props. Without these the spinner
      // would be permanent (Phase F3 §4).
      const { running: isRunningOverride, error: isErrorOverride } =
        codexAgentState(block);
      return (
        <AgentBlock
          subagentIdentity={{
            kind: 'codex-native',
            id: block.receiverThreadIds[0] ?? block.agentBlockId,
            title: block.description || block.displayName,
          }}
          subagentType={block.displayName}
          description={block.description}
          prompt={block.prompt}
          model={block.model}
          reasoningEffort={block.reasoningEffort}
          runInBackground={false}
          subBlocks={block.subBlocks}
          usage={block.usage}
          isRunningOverride={isRunningOverride}
          isErrorOverride={isErrorOverride}
          renderSubBlock={renderSubBlock}
        />
      );
    }

    case 'turn_timer':
      return (
        <TurnTimer
          startedAt={block.startedAt}
          pausedAt={block.pausedAt}
          resumedAt={block.resumedAt}
          accumulatedPausedDurationMs={block.accumulatedPausedDurationMs}
          completedAt={block.completedAt}
          // Inline timer blocks (subagent transcripts, standalone messages)
          // are not a turn's footer and have no `group/turn` scope to reveal
          // them, so they stay visible at rest (CAN-4278).
        />
      );

    case 'wake_boundary':
      // `ChatMessageItem` renders a wake's head row, with its turn link.
      return null;

    case 'hook_info':
      return (
        <HookInfoBanner
          triggerName={block.triggerName}
          timestamp={block.timestamp}
          originChatTabId={originChatTabId}
        />
      );

    case 'automation_info':
      return (
        <ChatAutomationStartedMarker
          {...(block.activityName ? { activityName: block.activityName } : {})}
          timestamp={block.timestamp}
        />
      );

    case 'voice_turn':
      return <ChatVoiceTurn speaker={block.speaker} text={block.text} />;

    case 'live_share_comment':
      return <LiveShareCommentRow block={block} />;

    case 'live_share_presence':
      return (
        <LiveSharePresenceDivider text={block.text} at={block.timestamp} />
      );

    case 'claude_terminal_sync_warning':
      return (
        <ClaudeTerminalSyncWarningNotice
          {...(block.message !== undefined ? { message: block.message } : {})}
        />
      );

    case 'account_proxy_switch':
      return (
        <AccountProxySwitchLine
          account={block.account}
          {...(block.previousAccount !== undefined
            ? { previousAccount: block.previousAccount }
            : {})}
          {...(block.previousAtLimit === true ? { previousAtLimit: true } : {})}
        />
      );

    case 'claude_mods_skipped':
      return <ClaudeModsSkippedBlockView block={block} />;

    case 'compaction_info':
      return <CompactionBlockView block={block} />;

    case 'pending_setup_info':
      // Older persisted transcripts still contain this supported legacy
      // block. It read as a setup error, so it is no longer shown; the queued
      // bubble explains a setup wait while it happens.
      return null;

    case 'approval_safety_denied_info':
      // Placed after its denied tool row by `placeSafetyDenialReceipts`;
      // unmatched receipts render where they were committed.
      return (
        <ApprovalSafetyDeniedNotice
          reason={block.reason}
          command={block.command}
        />
      );

    // A pending approval card was released without a click because the user
    // widened the chat's approval mode while it was on screen (CAN-3083).
    // Quiet by design: the user already made this decision in the composer,
    // so this is a receipt, not a thing to act on.
    case 'approval_resolution_info': {
      const modeLabel = APPROVAL_MODE_PROSE_LABELS[block.mode];
      const requestCount = block.titles.length;
      // Only claim a switch when one is actually recorded. Main omits
      //`previousMode` when it cannot name a real widening — the live-authority
      // clamp settled on the mode the chat was already in or on a narrower
      // one, or the registration-window fallback had no prior mode stashed.
      // Saying "by switching to" there would describe a transition that did
      // not happen.
      //
      // Note this is a mode-direction test, not an authority test. A rule that
      // landed while the card sat there can be what granted the allow, and a
      // genuine widening around it still reports `previousMode` and still
      // reads "by switching to" — intended, since without the widening the
      // card would still be standing. The `approval_decision` diagnostic
      // carries the real granting tier for the audit trail.
      const releasedBySwitch = block.previousMode !== undefined;
      const summary =
        requestCount === 1
          ? 'Approved 1 request'
          : `Approved ${requestCount} requests`;
      return (
        <TranscriptEventRow
          icon={<ShieldIcon size="sm" aria-hidden="true" />}
          forceOpen={legacySearch || revealSearchMatch}
          label={summary}
          detail={
            releasedBySwitch ? `Switched to ${modeLabel}` : `Under ${modeLabel}`
          }
        >
          {requestCount > 0 ? (
            <ul
              className={`flex list-none flex-col gap-1 ${REPLAY_BLOCK_CLASS}`}
            >
              {block.titles.map((title, index) => (
                <li key={`${title}:${index}`} className="wrap-anywhere">
                  {title}
                </li>
              ))}
            </ul>
          ) : null}
        </TranscriptEventRow>
      );
    }

    case 'revert_info':
      return (
        <ChatRevertMarker
          fileCount={block.files.length}
          timestamp={block.timestamp}
        />
      );

    // Note: the raw `codex_agent_call` block never reaches this renderer —
    // `mergeToolResults` folds it into the `codex_agent` display variant
    // before grouping. The `case 'codex_agent'` arm above handles it.

    case 'rebase_resolution_info':
      return (
        <ChatRebaseResolutionMarker
          kind={block.kind}
          repoName={block.repoName}
          branchName={block.branchName}
          timestamp={block.timestamp}
        />
      );

    case 'builtin_gh_chat_info':
      return (
        <ChatPullRequestWorkflowMarker
          kind={block.kind}
          {...(block.repoName !== undefined
            ? { repoName: block.repoName }
            : {})}
          {...(block.branchName !== undefined
            ? { branchName: block.branchName }
            : {})}
          timestamp={block.timestamp}
        />
      );
  }
});
