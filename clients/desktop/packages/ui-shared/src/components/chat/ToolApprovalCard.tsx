'use client';

import { CodeBlock } from '../../primitives/CodeBlock';
import { Badge } from '../../primitives/Badge';
import { surfaceClassName } from '../../primitives/Surface';
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import type {
  ApprovalPromptDecision,
  ApprovalPromptRequest,
} from '@canopy/protocol/approvals';
import { ChevronDownMediumIcon as AppCatalogChevronDownMediumIcon } from '../../icons/AppIcons';
import { Fact, FactList } from '../../primitives/FactList';
import { Stack } from '../../primitives/Stack';
import { formatTransferBytes } from '../../lib/format-transfer-bytes';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
import { isMacPlatform } from '../../lib/shortcut-platform';
import {
  type ActionMenuItem,
  ActionMenuItems,
  ActionMenuRowStyle,
} from '../../primitives/ActionMenuItems';
import { ControlButton, Button } from '../../primitives/Button';
import { SplitButton } from '../../primitives/SplitButton';
import { TextArea } from '../../primitives/Field';
import { Menu } from '../../primitives/Menu';
import { FormField } from '../../primitives/FormField';
import { Tooltip } from '../../primitives/Tooltip';
import {
  ApprovalContentModal,
  type ApprovalContentModalContent,
} from './ApprovalContentModal';
import { BOT_PROPOSAL_CARD_LABELS } from '../bots/bot-proposal-card-model';
import { previewApprovalContent } from './approval-content-preview';
import { ApprovalFileChangePreview } from './ApprovalFileChangePreview';
import { approvalFileChangeExpansionCopy } from './approval-file-change-rows';

export interface ToolApprovalCardProps {
  pending: ApprovalPromptRequest;
  /** Records the decision; the host owns the request and what it does. */
  onRespond: (
    requestId: string,
    decision: ApprovalPromptDecision,
  ) => Promise<void>;
  /**
   * Whether the host can remember a decision as a chat, project, or global
   * rule. Without it the scoped allow and deny options are hidden.
   */
  ruleScopes?: boolean;
  /**
   * CAN-9953: whether the person can turn on Always allow Bot changes here.
   * The button shows only on a request whose host offers it.
   */
  botAlwaysAllow?: boolean;
  /** Whether a denial's reason reaches the agent; hides "Add a reason" if not. */
  denyReason?: boolean;
  /** Whether a denial can also stop the turn ("Deny and stop"). */
  denyAndStop?: boolean;
  /** The longest reason the host passes on; unlimited when absent. */
  reasonMaxLength?: number;
  /**
   * Shown instead of the actions to a viewer who may not decide. The card
   * then answers nothing.
   */
  readOnlyHint?: ReactNode;
  /**
   * Lets a host move focus into the card (CAN-4997). The chat dock uses it
   * to hand focus between successive approvals; Settings leaves it unset, so
   * the card never takes focus on its own.
   */
  focusHandleRef?: Ref<ToolApprovalCardHandle>;
}

export interface ToolApprovalCardHandle {
  /**
   * Focuses the primary action (Allow once, or Choose file(s)… for a
   * browser file request), or the labelled card when it is unavailable.
   */
  focusPrimaryAction: () => void;
}

/** The reason draft and its disclosure belong to one request. */
interface ReasonDraft {
  requestId: string;
  open: boolean;
  text: string;
}

/**
 * Cmd+Enter on macOS, Ctrl+Enter elsewhere, with no other modifier. IME
 * composition and key repeat never submit.
 */
function isReasonSubmitChord(
  event: KeyboardEvent<HTMLTextAreaElement>,
): boolean {
  if (event.key !== 'Enter') return false;
  if (event.nativeEvent.isComposing || event.repeat) return false;
  if (event.shiftKey || event.altKey) return false;
  return isMacPlatform()
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

/** What the full-content modal shows when opened from the card or a menu. */
interface FullContentView {
  title: string;
  subtitle?: string;
  content: ApprovalContentModalContent;
}

type FileWriteDetails = Extract<
  ApprovalPromptRequest['details'],
  { kind: 'file-write' }
>;

/** Copy for the one payload field per request kind that can grow unbounded. */
interface ApprovalContentCopy {
  /** Card button label when the inline preview was cut. */
  viewFull: string;
  /** Modal title when opened from that button. */
  title: string;
}

const APPROVAL_CONTENT_COPY: Record<
  'command' | 'mcp' | 'tool',
  ApprovalContentCopy
> = {
  command: { viewFull: 'View full command', title: 'Full command' },
  mcp: { viewFull: 'View full parameters', title: 'Full parameters' },
  tool: { viewFull: 'View full input', title: 'Full input' },
};

/**
 * The server an MCP approval names: the connector and the account it acts as
 * when the person holds several accounts of it (CAN-6228), else its server.
 */
function mcpServerLabel(details: {
  server: string;
  connector?: string;
  account?: string;
}): string {
  if (details.account === undefined) return details.server;
  return `${details.connector ?? details.server} (${details.account})`;
}

interface ApprovalContentPreviewProps {
  content: string;
  copy: ApprovalContentCopy;
  onViewFull: (view: FullContentView) => void;
  /** `block` keeps the content itself out of session replay. */
  replay?: 'block' | 'inherit';
}

/**
 * Bounded preview of a request's variable-size payload (CAN-3001). The card
 * is docked at the bottom of the window with no scroll ancestor, so an
 * unbounded `<pre>` pushed the Allow/Deny row off-screen. The preview is cut
 * at a fixed line/character budget; the full text is only ever rendered in
 * `ApprovalContentModal`, which scrolls.
 */
function ApprovalContentPreview({
  content,
  copy,
  onViewFull,
  replay = 'inherit',
}: ApprovalContentPreviewProps): JSX.Element {
  const preview = previewApprovalContent(content);
  return (
    <>
      <CodeBlock
        data-testid="tool-approval-content-preview"
        variant="approval-preview"
        size="2xs"
        wrap="all"
        tone="soft"
        replay={replay}
        overflow="horizontal"
      >
        <code>
          {preview.text}
          {preview.truncated ? '…' : ''}
        </code>
      </CodeBlock>
      {preview.truncated && (
        <div className="pt-1 text-2xs">
          <Button
            variant="link"
            data-testid="tool-approval-content-view-full"
            onClick={(): void =>
              onViewFull({
                title: copy.title,
                content: { kind: 'text', text: content },
              })
            }
          >
            {copy.viewFull}
          </Button>
        </div>
      )}
    </>
  );
}

/**
 * The file a write targets, on one truncated line (CAN-5165). The host
 * projects a worktree-relative `displayPath` when the path is inside the
 * working directory; otherwise the provider path shows as supplied. The
 * complete path is in the tooltip and, for keyboard and touch, in the inline
 * disclosure the same control toggles.
 */
function ApprovalFileTarget({
  path,
  displayPath,
}: {
  path: string;
  displayPath: string | undefined;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const fullPathId = useId();
  return (
    <Stack gap="tight" className="min-w-0">
      <Tooltip
        label={<span className={REPLAY_BLOCK_CLASS}>{path}</span>}
        contentClassName="max-w-96 break-all"
        className="max-w-full self-start"
        allowShrink
        delay="long"
      >
        <ControlButton
          type="button"
          data-testid="tool-approval-file-target"
          aria-expanded={open}
          aria-controls={open ? fullPathId : undefined}
          onClick={(): void => setOpen((value) => !value)}
          presentation="ledger-file"
          className="min-w-0"
        >
          <span
            data-testid="tool-approval-file-target-label"
            className="min-w-0 truncate whitespace-nowrap"
          >
            {displayPath ?? path}
          </span>
          <span
            aria-hidden="true"
            className={`shrink-0 fg-secondary transition-transform ${open ? 'rotate-180' : ''}`}
          >
            <AppCatalogChevronDownMediumIcon size={14} />
          </span>
        </ControlButton>
      </Tooltip>
      {open && (
        <div
          id={fullPathId}
          data-testid="tool-approval-file-target-full"
          className="select-text whitespace-pre-wrap break-all font-mono text-2xs fg-secondary"
        >
          {path}
        </div>
      )}
    </Stack>
  );
}

function FileWriteDetailsView({
  details,
  onViewFull,
}: {
  details: FileWriteDetails;
  onViewFull: (view: FullContentView) => void;
}): JSX.Element {
  const { change, path } = details;
  // A projected relative path stands in for the absolute one in the card
  // body, so the modal's subtitle is the only place the latter repeats.
  const viewChange =
    change === undefined
      ? undefined
      : (): void =>
          onViewFull({
            title: approvalFileChangeExpansionCopy(change.truncated === true)
              .title,
            subtitle: path,
            content: { kind: 'change', change },
          });
  return (
    <div
      className={`${REPLAY_BLOCK_CLASS} flex min-w-0 flex-col gap-1 text-xs fg-primary/80`}
    >
      {(path || change) && (
        <div className="flex flex-col gap-1.5">
          {path && (
            <ApprovalFileTarget path={path} displayPath={details.displayPath} />
          )}
          {change && (
            <div>
              <ApprovalFileChangePreview
                change={change}
                mode="compact"
                onExpand={viewChange}
              />
            </div>
          )}
        </div>
      )}
      {details.reason && (
        <div className="text-2xs fg-secondary">{details.reason}</div>
      )}
    </div>
  );
}

/** Pretty-prints a JSON summary for reading; other text shows as given. */
function readableInput(summary: string): string {
  try {
    const parsed: unknown = JSON.parse(summary);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return summary;
  }
}

/**
 * An app action's request for the curious: the plain-words rows when the host
 * sent them, with the raw request one click further; otherwise the raw input.
 */
function AppActionDetails({
  details,
  onViewFull,
}: {
  details: Extract<ApprovalPromptRequest['details'], { kind: 'tool' }>;
  onViewFull: (view: FullContentView) => void;
}): JSX.Element {
  const raw =
    details.inputSummary === undefined
      ? undefined
      : readableInput(details.inputSummary);
  if (details.facts === undefined || details.facts.length === 0) {
    return (
      <div
        data-testid="tool-approval-app-action-details"
        className={`${REPLAY_BLOCK_CLASS} min-w-0`}
      >
        {raw !== undefined && (
          <ApprovalContentPreview
            content={raw}
            copy={APPROVAL_CONTENT_COPY.tool}
            onViewFull={onViewFull}
          />
        )}
      </div>
    );
  }
  return (
    <div
      data-testid="tool-approval-app-action-details"
      className="flex min-w-0 flex-col gap-2 border-l border-fg-primary/10 pl-3"
    >
      <FactList labelTone="secondary" rowGap="1">
        {details.facts.map((fact) => (
          <Fact key={fact.label} label={fact.label}>
            <span className={`${REPLAY_BLOCK_CLASS} whitespace-pre-wrap`}>
              {fact.value}
            </span>
          </Fact>
        ))}
      </FactList>
      {raw !== undefined && (
        <div className="text-2xs">
          <Button
            variant="link"
            data-testid="tool-approval-app-action-raw"
            onClick={(): void =>
              onViewFull({
                title: 'Raw request',
                subtitle: details.toolName,
                content: { kind: 'text', text: raw },
              })
            }
          >
            Show raw request
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * The request's details: the command, path, parameters, or input the agent
 * asks to run. Each kind's root carries the session-replay block, so the
 * card's title and actions stay recorded while the tool input does not.
 */
function ApprovalDetails({
  details,
  onViewFull,
}: {
  details: ApprovalPromptRequest['details'];
  onViewFull: (view: FullContentView) => void;
}): JSX.Element {
  switch (details.kind) {
    case 'command':
      return (
        <div className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-1`}>
          <ApprovalContentPreview
            content={details.command}
            copy={APPROVAL_CONTENT_COPY.command}
            onViewFull={onViewFull}
          />
          {details.cwd && (
            <div className="text-2xs fg-secondary">in {details.cwd}</div>
          )}
          {details.reason && (
            <div className="text-2xs fg-secondary">{details.reason}</div>
          )}
        </div>
      );
    case 'file-write':
      return <FileWriteDetailsView details={details} onViewFull={onViewFull} />;
    case 'mcp':
      return (
        <div
          className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-1 text-xs fg-primary/80`}
        >
          <div>
            <code className="rounded bg-fg-primary/[0.06] px-1 py-0.5 font-mono text-2xs">
              {mcpServerLabel(details)}: {details.tool}
            </code>
          </div>
          {details.paramsDisplay && (
            <div>
              <ApprovalContentPreview
                content={details.paramsDisplay}
                copy={APPROVAL_CONTENT_COPY.mcp}
                onViewFull={onViewFull}
              />
            </div>
          )}
          {details.reason && (
            <div className="text-2xs fg-secondary">{details.reason}</div>
          )}
        </div>
      );
    case 'network':
      return (
        <div
          className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-1 text-xs fg-primary/80`}
        >
          <div>
            <code className="rounded bg-fg-primary/[0.06] px-1 py-0.5 font-mono text-2xs">
              {details.host}
            </code>
          </div>
          {details.reason && (
            <div className="text-2xs fg-secondary">{details.reason}</div>
          )}
        </div>
      );
    case 'tool':
      return (
        <div
          className={`${REPLAY_BLOCK_CLASS} flex min-w-0 flex-col gap-1 text-xs fg-primary/80`}
        >
          {/* A read tool names its target (CAN-4998); the title names the tool. */}
          {details.path ? (
            <ApprovalFileTarget
              path={details.path}
              displayPath={details.displayPath}
            />
          ) : (
            <div>
              <code className="rounded bg-fg-primary/[0.06] px-1 py-0.5 font-mono text-2xs">
                {details.toolName}
              </code>
            </div>
          )}
          {details.inputSummary && (
            <div>
              <ApprovalContentPreview
                content={details.inputSummary}
                copy={APPROVAL_CONTENT_COPY.tool}
                onViewFull={onViewFull}
              />
            </div>
          )}
          {details.reason && (
            <div className="text-2xs fg-secondary">{details.reason}</div>
          )}
        </div>
      );
    case 'browser-upload':
      return (
        <div
          data-testid="tool-approval-upload-details"
          className="text-xs fg-primary/80 flex flex-col gap-1"
        >
          <ul className="max-h-24 grid grid-cols-1 content-start gap-0.5 overflow-y-auto">
            {details.files.map((file, index) => (
              <li
                key={`${index}:${file.displayPath}`}
                className="flex min-w-0 items-baseline gap-2"
              >
                <code className="min-w-0 truncate rounded bg-fg-primary/[0.06] px-1 py-0.5 font-mono text-2xs">
                  {file.displayPath}
                </code>
                <span className="shrink-0 text-2xs fg-secondary">
                  {formatTransferBytes(file.sizeBytes)}
                </span>
              </li>
            ))}
          </ul>
          <div className="text-2xs fg-secondary">
            To {details.origin}
            {details.topOrigin && details.topOrigin !== details.origin
              ? ` on ${details.topOrigin}`
              : ''}
          </div>
          {details.reason && (
            <div className="text-2xs fg-secondary">{details.reason}</div>
          )}
        </div>
      );
    case 'browser-file-request':
      return (
        <div
          data-testid="tool-approval-file-request-details"
          className="text-xs fg-primary/80 flex flex-col gap-1"
        >
          {details.purpose && (
            <div className="whitespace-pre-wrap break-words">
              “{details.purpose}”
            </div>
          )}
          <div className="text-2xs fg-secondary">
            For {details.origin}
            {details.topOrigin && details.topOrigin !== details.origin
              ? ` on ${details.topOrigin}`
              : ''}
          </div>
        </div>
      );
    case 'agent-secret-use':
      return (
        <div
          data-testid="tool-approval-secret-use-details"
          className="flex min-w-0 flex-col gap-1.5 text-xs fg-primary/80"
        >
          {/* Only the command or path is kept out of session replay, not
              the "View full" button beside it. */}
          <div>
            {details.command !== undefined ? (
              <ApprovalContentPreview
                content={details.command}
                copy={APPROVAL_CONTENT_COPY.command}
                onViewFull={onViewFull}
                replay="block"
              />
            ) : (
              <code
                className={`${REPLAY_BLOCK_CLASS} rounded bg-fg-primary/[0.06] px-1 py-0.5 font-mono text-2xs`}
              >
                {details.path ?? details.tool}
              </code>
            )}
          </div>
          {details.cwd && details.cwd !== '.' && (
            <div className={`${REPLAY_BLOCK_CLASS} text-2xs fg-secondary`}>
              in {details.cwd}
            </div>
          )}
          <ul
            className="flex flex-wrap items-center gap-1"
            aria-label="Secrets it receives"
          >
            {details.secretNames.map((name) => (
              <li key={name}>
                <Badge>
                  <span className="font-mono">{name}</span>
                </Badge>
              </li>
            ))}
          </ul>
          <div className="text-2xs fg-secondary">Ask before each use</div>
        </div>
      );
    default:
      return <></>;
  }
}

export const ToolApprovalCard = memo(function ToolApprovalCard({
  pending,
  onRespond: respondWith,
  focusHandleRef,
  ruleScopes: hostRuleScopes = true,
  botAlwaysAllow = false,
  denyReason = true,
  denyAndStop: denyAndStopAvailable = true,
  reasonMaxLength,
  readOnlyHint,
}: ToolApprovalCardProps): JSX.Element {
  // A use of agent secrets is asked every time: no rule can remember it.
  const ruleScopes =
    hostRuleScopes && pending.details.kind !== 'agent-secret-use';
  /**
   * One response at a time. A repeated click or chord while the first is in
   * flight is ignored; a failed response leaves the card for a retry. The
   * buttons are not disabled meanwhile, because disabling the focused one
   * would drop focus to the body.
   */
  const respondingRef = useRef(false);
  const respondToApproval = useCallback(
    async (
      requestId: string,
      decision: ApprovalPromptDecision,
    ): Promise<void> => {
      // A read-only card decides nothing, keyboard shortcuts included.
      if (respondingRef.current || readOnlyHint !== undefined) return;
      respondingRef.current = true;
      try {
        await respondWith(requestId, decision);
      } finally {
        respondingRef.current = false;
      }
    },
    [readOnlyHint, respondWith],
  );

  const appActionDetails =
    pending.details.kind === 'tool' &&
    pending.details.presentation === 'app-action'
      ? pending.details
      : null;
  // Keyed by request, so the next card opens collapsed.
  const [detailsOpenFor, setDetailsOpenFor] = useState<string | null>(null);
  const detailsOpen = detailsOpenFor === pending.requestId;
  const detailsId = useId();
  const [allowMenuOpen, setAllowMenuOpen] = useState(false);
  const [denyMenuOpen, setDenyMenuOpen] = useState(false);
  // Keyed by request, like the full view below, so a reason typed for one
  // request never carries over to the next.
  const [reasonDraft, setReasonDraft] = useState<ReasonDraft | null>(null);
  const ownReasonDraft =
    reasonDraft?.requestId === pending.requestId ? reasonDraft : null;
  const reasonOpen = ownReasonDraft?.open ?? false;
  const reason = ownReasonDraft?.text ?? '';
  const setReason = useCallback(
    (text: string): void =>
      setReasonDraft({ requestId: pending.requestId, open: true, text }),
    [pending.requestId],
  );
  const titleId = useId();
  const descriptionId = useId();
  const reasonId = useId();
  const reasonToggleRef = useRef<HTMLButtonElement>(null);
  const reasonFieldRef = useRef<HTMLTextAreaElement>(null);
  const primaryActionRef = useRef<HTMLButtonElement>(null);
  /** Where focus goes after the reason field opens or closes. */
  const reasonFocusRef = useRef<'field' | 'toggle' | null>(null);
  // Keyed by request so a card reused for the next request never shows the
  // previous request's content.
  const [openView, setOpenView] = useState<{
    requestId: string;
    view: FullContentView;
  } | null>(null);
  const fullView =
    openView?.requestId === pending.requestId ? openView.view : null;
  const setFullView = useCallback(
    (view: FullContentView): void =>
      setOpenView({ requestId: pending.requestId, view }),
    [pending.requestId],
  );
  const cardRef = useRef<HTMLDivElement>(null);
  useImperativeHandle(
    focusHandleRef,
    (): ToolApprovalCardHandle => ({
      focusPrimaryAction: (): void => {
        const primary = primaryActionRef.current;
        if (primary && !primary.disabled && primary.isConnected) {
          primary.focus();
          return;
        }
        cardRef.current?.focus();
      },
    }),
    [],
  );

  const toggleReason = useCallback((): void => {
    reasonFocusRef.current = reasonOpen ? 'toggle' : 'field';
    setReasonDraft({
      requestId: pending.requestId,
      open: !reasonOpen,
      text: reason,
    });
  }, [pending.requestId, reason, reasonOpen]);

  useEffect(() => {
    const target = reasonFocusRef.current;
    reasonFocusRef.current = null;
    if (target === 'field') reasonFieldRef.current?.focus();
    else if (target === 'toggle') reasonToggleRef.current?.focus();
  }, [reasonOpen]);
  /**
   * The Allow/Deny button cluster. Passed to both menus as their outside-press
   * boundary so a click on "Allow once" or "Deny" while a menu is open still
   * resolves the prompt in one click instead of being swallowed as the press
   * that dismissed the menu. The two menus close each other explicitly.
   */
  const actionsRef = useRef<HTMLDivElement>(null);
  const allowTriggerRef = useRef<HTMLButtonElement>(null);
  const denyTriggerRef = useRef<HTMLButtonElement>(null);

  const target = ruleScopes ? pending.suggestedTarget : undefined;

  const closeFullView = useCallback((): void => setOpenView(null), []);

  const toggleAllowMenu = useCallback((): void => {
    setDenyMenuOpen(false);
    setAllowMenuOpen((open) => !open);
  }, []);

  const toggleDenyMenu = useCallback((): void => {
    setAllowMenuOpen(false);
    setDenyMenuOpen((open) => !open);
  }, []);

  const allowOnce = useCallback((): void => {
    void respondToApproval(pending.requestId, {
      behavior: 'allow',
      scope: 'once',
    });
  }, [pending.requestId, respondToApproval]);

  const offersBotAlwaysAllow =
    botAlwaysAllow && pending.offersBotAlwaysAllow === true;
  const allowBotAlways = useCallback((): void => {
    void respondToApproval(pending.requestId, {
      behavior: 'allow',
      scope: 'once',
      botAlwaysAllow: true,
    });
  }, [pending.requestId, respondToApproval]);

  const allowScoped = useCallback(
    (scope: 'session' | 'project' | 'global'): void => {
      if (!target) return;
      void respondToApproval(pending.requestId, {
        behavior: 'allow',
        scope,
        target,
      });
      setAllowMenuOpen(false);
    },
    [pending.requestId, respondToApproval, target],
  );

  const denyOnce = useCallback((): void => {
    void respondToApproval(pending.requestId, {
      behavior: 'deny',
      scope: 'once',
      ...(reason.trim() ? { message: reason.trim() } : {}),
    });
  }, [pending.requestId, reason, respondToApproval]);

  // Cmd/Ctrl+Enter denies once with the reason. The chord stops here so it
  // never reaches the composer's own send shortcut.
  const onReasonKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): void => {
      if (!isReasonSubmitChord(event)) return;
      event.preventDefault();
      event.stopPropagation();
      denyOnce();
    },
    [denyOnce],
  );

  const denyScoped = useCallback(
    (scope: 'project' | 'global'): void => {
      if (!target) return;
      void respondToApproval(pending.requestId, {
        behavior: 'deny',
        scope,
        target,
        ...(reason.trim() ? { message: reason.trim() } : {}),
      });
      setDenyMenuOpen(false);
    },
    [pending.requestId, reason, respondToApproval, target],
  );

  const denyAndStop = useCallback((): void => {
    void respondToApproval(pending.requestId, {
      behavior: 'deny',
      scope: 'once',
      stopTurn: true,
      ...(reason.trim() ? { message: reason.trim() } : {}),
    });
    setDenyMenuOpen(false);
  }, [pending.requestId, reason, respondToApproval]);

  // Each menu's rows are variants of one decision (allow or deny). They are
  // actions, not choices, so they carry no icon and no checkmark.
  const allowMenuItems: readonly ActionMenuItem[] = [
    {
      key: 'session',
      label: 'Allow for this chat',
      icon: null,
      onSelect: (): void => allowScoped('session'),
    },
    {
      key: 'project',
      label: 'Always in this project',
      icon: null,
      onSelect: (): void => allowScoped('project'),
    },
    {
      key: 'global',
      label: 'Always everywhere',
      icon: null,
      onSelect: (): void => allowScoped('global'),
    },
  ];
  const hasTarget = target !== undefined;
  const denyMenuItems: readonly ActionMenuItem[] = [
    // An app action's "always" is an allow rule only.
    ...(hasTarget && appActionDetails === null
      ? [
          {
            key: 'project',
            label: 'Never in this project',
            icon: null,
            onSelect: (): void => denyScoped('project'),
          },
          {
            key: 'global',
            label: 'Never everywhere',
            icon: null,
            onSelect: (): void => denyScoped('global'),
          },
        ]
      : []),
    ...(appActionDetails !== null && denyReason && !reasonOpen
      ? [
          {
            key: 'reason',
            label: 'Deny with a reason…',
            icon: null,
            onSelect: toggleReason,
          },
        ]
      : []),
    ...(denyAndStopAvailable
      ? [
          {
            key: 'stop',
            label: 'Deny and stop',
            icon: null,
            onSelect: denyAndStop,
          },
        ]
      : []),
  ];

  return (
    <div
      ref={cardRef}
      data-testid="tool-approval-card"
      role="group"
      aria-labelledby={titleId}
      aria-describedby={pending.description ? descriptionId : undefined}
      tabIndex={-1}
      // A pending-input form: the neutral group box (docs/design/surfaces.md).
      className={surfaceClassName({
        variant: 'subtle',
        corner: '16',
        className: 'flex flex-col gap-3 px-4 py-3',
      })}
    >
      <div className="flex flex-col gap-1.5">
        <div>
          <div className="flex items-center gap-1.5">
            {/* An app action's title names the person's chats and schedules. */}
            <div
              id={titleId}
              className={`text-s font-medium fg-primary ${appActionDetails === null ? '' : REPLAY_MASK_CLASS}`}
            >
              {pending.title}
            </div>
            {pending.subagentId && (
              <Badge data-testid="tool-approval-subagent-badge">
                Subagent request
              </Badge>
            )}
          </div>
          {pending.description && (
            <div
              id={descriptionId}
              className={`${REPLAY_BLOCK_CLASS} mt-0.5 text-xs fg-secondary`}
            >
              {pending.description}
            </div>
          )}
        </div>
        {appActionDetails === null ? (
          <ApprovalDetails details={pending.details} onViewFull={setFullView} />
        ) : (
          detailsOpen && (
            <div id={detailsId} className="pt-1">
              <AppActionDetails
                details={appActionDetails}
                onViewFull={setFullView}
              />
            </div>
          )
        )}
      </div>
      <Stack gap="inline">
        {readOnlyHint !== undefined ||
        pending.details.kind === 'browser-file-request' ? (
          <div className="flex flex-wrap items-center gap-2">
            {readOnlyHint !== undefined ? (
              // A viewer who may not decide sees why instead of the actions.
              <span
                data-testid="tool-approval-read-only"
                className="text-xs fg-secondary"
              >
                {readOnlyHint}
              </span>
            ) : (
              // The user picks the files, so there is no rule to remember.
              <>
                <Button
                  variant="primary"
                  size="sm"
                  ref={primaryActionRef}
                  onClick={allowOnce}
                  data-testid="tool-approval-choose-files"
                >
                  {pending.details.kind === 'browser-file-request' &&
                  pending.details.multiple
                    ? 'Choose files…'
                    : 'Choose file…'}
                </Button>
                <Button
                  size="sm"
                  onClick={denyOnce}
                  data-testid="tool-approval-decline-files"
                >
                  Decline
                </Button>
              </>
            )}
          </div>
        ) : appActionDetails !== null ? (
          <div ref={actionsRef} className="flex flex-wrap items-center gap-2">
            {offersBotAlwaysAllow && (
              // Always visible: it is what Always allow consents to.
              <p
                className="basis-full text-xs fg-secondary"
                data-testid="tool-approval-bot-always-allow-hint"
              >
                {BOT_PROPOSAL_CARD_LABELS.alwaysAllowHint}
              </p>
            )}
            <Button
              ref={primaryActionRef}
              variant="primary"
              size="sm"
              onClick={allowOnce}
              data-testid="tool-approval-allow"
            >
              Allow
            </Button>
            {offersBotAlwaysAllow && (
              <Button
                size="sm"
                onClick={allowBotAlways}
                data-testid="tool-approval-bot-always-allow"
              >
                {BOT_PROPOSAL_CARD_LABELS.alwaysAllow}
              </Button>
            )}
            {hasTarget && (
              <Tooltip
                label="Don't ask again. Undo in Settings › Approvals."
                contentClassName="max-w-80"
              >
                <Button
                  size="sm"
                  onClick={(): void => allowScoped('global')}
                  data-testid="tool-approval-always-allow"
                >
                  Always allow
                </Button>
              </Tooltip>
            )}
            {denyMenuItems.length > 0 ? (
              <>
                <SplitButton
                  ref={denyTriggerRef}
                  size="sm"
                  onClick={denyOnce}
                  menuLabel="More deny options"
                  menuOpen={denyMenuOpen}
                  onMenuToggle={toggleDenyMenu}
                  data-testid="tool-approval-deny"
                >
                  Deny
                </SplitButton>
                <Menu
                  open={denyMenuOpen}
                  onOpenChange={setDenyMenuOpen}
                  anchorRef={denyTriggerRef}
                  outsidePressBoundaryRef={actionsRef}
                  placement="top-left"
                  aria-label="Deny options"
                  data-testid="tool-approval-deny-menu"
                  className="min-w-55 max-w-80"
                >
                  <ActionMenuRowStyle>
                    <ActionMenuItems
                      items={denyMenuItems}
                      onSelect={(item): void => {
                        if (item.disabled || !item.onSelect) return;
                        item.onSelect();
                        setDenyMenuOpen(false);
                      }}
                    />
                  </ActionMenuRowStyle>
                </Menu>
              </>
            ) : (
              <Button
                size="sm"
                onClick={denyOnce}
                data-testid="tool-approval-deny"
              >
                Deny
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto"
              data-testid="tool-approval-details-toggle"
              aria-expanded={detailsOpen}
              aria-controls={detailsOpen ? detailsId : undefined}
              onClick={(): void =>
                setDetailsOpenFor(detailsOpen ? null : pending.requestId)
              }
            >
              {detailsOpen ? 'Hide details' : 'Details'}
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <div ref={actionsRef} className="flex flex-wrap items-center gap-2">
              <div className="relative flex">
                {/* The scoped rows need a target to allow, so without one
                    there is no menu to open. */}
                {hasTarget ? (
                  <>
                    <SplitButton
                      ref={allowTriggerRef}
                      actionRef={primaryActionRef}
                      variant="primary"
                      size="sm"
                      onClick={allowOnce}
                      menuLabel="More allow options"
                      menuOpen={allowMenuOpen}
                      onMenuToggle={toggleAllowMenu}
                      data-testid="tool-approval-allow"
                    >
                      Allow once
                    </SplitButton>
                    {/* Portaled and collision-clamped: the card sits at the bottom of
              the window, so an in-card popover opening downward ran behind
              the composer and off the viewport (CAN-3001). */}
                    <Menu
                      open={allowMenuOpen}
                      onOpenChange={setAllowMenuOpen}
                      anchorRef={allowTriggerRef}
                      outsidePressBoundaryRef={actionsRef}
                      placement="top-left"
                      aria-label="Allow options"
                      data-testid="tool-approval-allow-menu"
                      className="min-w-55 max-w-80"
                    >
                      <ActionMenuRowStyle>
                        <ActionMenuItems
                          items={allowMenuItems}
                          onSelect={(item): void => {
                            if (item.disabled || !item.onSelect) return;
                            item.onSelect();
                            setAllowMenuOpen(false);
                            allowTriggerRef.current?.focus({
                              preventScroll: true,
                            });
                          }}
                        />
                      </ActionMenuRowStyle>
                    </Menu>
                  </>
                ) : (
                  <Button
                    ref={primaryActionRef}
                    variant="primary"
                    size="sm"
                    onClick={allowOnce}
                    data-testid="tool-approval-allow"
                  >
                    Allow once
                  </Button>
                )}
              </div>

              <div className="relative flex">
                {denyMenuItems.length > 0 ? (
                  <>
                    <SplitButton
                      ref={denyTriggerRef}
                      size="sm"
                      onClick={denyOnce}
                      menuLabel="More deny options"
                      menuOpen={denyMenuOpen}
                      onMenuToggle={toggleDenyMenu}
                      data-testid="tool-approval-deny"
                    >
                      Deny
                    </SplitButton>
                    <Menu
                      open={denyMenuOpen}
                      onOpenChange={setDenyMenuOpen}
                      anchorRef={denyTriggerRef}
                      outsidePressBoundaryRef={actionsRef}
                      placement="top-left"
                      aria-label="Deny options"
                      data-testid="tool-approval-deny-menu"
                      className="min-w-55 max-w-80"
                    >
                      <ActionMenuRowStyle>
                        <ActionMenuItems
                          items={denyMenuItems}
                          onSelect={(item): void => {
                            if (item.disabled || !item.onSelect) return;
                            item.onSelect();
                            setDenyMenuOpen(false);
                            denyTriggerRef.current?.focus({
                              preventScroll: true,
                            });
                          }}
                        />
                      </ActionMenuRowStyle>
                    </Menu>
                  </>
                ) : (
                  <Button
                    size="sm"
                    onClick={denyOnce}
                    data-testid="tool-approval-deny"
                  >
                    Deny
                  </Button>
                )}
              </div>
            </div>

            {denyReason && (
              <Button
                variant="ghost"
                size="sm"
                ref={reasonToggleRef}
                data-testid="tool-approval-reason-toggle"
                aria-expanded={reasonOpen}
                aria-controls={reasonOpen ? reasonId : undefined}
                onClick={toggleReason}
              >
                {reasonOpen ? 'Hide reason' : 'Add a reason'}
              </Button>
            )}
          </div>
        )}

        {reasonOpen && readOnlyHint === undefined && (
          <div>
            <FormField id={reasonId} label="Reason for denying">
              {(control) => (
                <div className={REPLAY_BLOCK_CLASS}>
                  <TextArea
                    {...control}
                    ref={reasonFieldRef}
                    data-testid="tool-approval-reason"
                    value={reason}
                    onChange={(e): void => setReason(e.target.value)}
                    onKeyDown={onReasonKeyDown}
                    placeholder="Included in the response to the agent…"
                    rows={2}
                    maxLength={reasonMaxLength}
                  />
                </div>
              )}
            </FormField>
          </div>
        )}
      </Stack>
      {fullView && (
        <ApprovalContentModal
          title={fullView.title}
          subtitle={fullView.subtitle}
          content={fullView.content}
          onClose={closeFullView}
          restoreFocusRef={cardRef}
        />
      )}
    </div>
  );
});
