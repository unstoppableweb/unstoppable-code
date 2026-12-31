'use client';

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  ApprovalPromptDecision,
  ApprovalPromptRequest,
} from '@canopy/protocol/approvals';
import {
  ChevronLeftMediumIcon as AppCatalogChevronLeftMediumIcon,
  ChevronRightMediumIcon as AppCatalogChevronRightMediumIcon,
} from '../../icons/AppIcons';
import { getDocument } from '../../lib/window-registry';
import { Button } from '../../primitives/Button';
import {
  STATUS_ANNOUNCEMENT_DURATION_MS,
  type StatusAnnouncement,
  StatusAnnouncer,
} from './StatusAnnouncer';
import {
  ToolApprovalCard,
  type ToolApprovalCardHandle,
} from './ToolApprovalCard';
import { approvalAnnouncementText } from './approval-content-preview';
import { SecretInputApprovalCard } from './SecretInputApprovalCard';

export interface ToolApprovalDockDisplayed {
  request: ApprovalPromptRequest;
  index: number;
  count: number;
}

export interface ToolApprovalDockProps {
  chatKey: string;
  pending: readonly ApprovalPromptRequest[];
  onRespond: (
    requestId: string,
    decision: ApprovalPromptDecision,
  ) => Promise<void>;
  canTakeFocus?: () => boolean;
  focusComposer?: () => void;
  onRespondSecretInput?: (
    requestId: string,
    bindingId: string,
    secret: string,
  ) => Promise<void>;
  onDisplayedChange?: (displayed: ToolApprovalDockDisplayed | null) => void;
  ruleScopes?: boolean;
  botAlwaysAllow?: boolean;
  denyReason?: boolean;
  denyAndStop?: boolean;
  reasonMaxLength?: number;
  readOnlyHint?: ReactNode;
}

interface ArrivalQueue {
  chatKey: string;
  items: readonly StatusAnnouncement[];
}

function useApprovalArrivalAnnouncement(
  chatKey: string,
  pending: readonly ApprovalPromptRequest[],
): StatusAnnouncement | null {
  const [queue, setQueue] = useState<ArrivalQueue>({ chatKey, items: [] });
  const announcedRef = useRef<{ chatKey: string; ids: Set<string> }>({
    chatKey,
    ids: new Set(),
  });

  useEffect(() => {
    if (announcedRef.current.chatKey !== chatKey) {
      announcedRef.current = { chatKey, ids: new Set() };
    }
    const announced = announcedRef.current.ids;
    const pendingIds = new Set(pending.map((p) => p.requestId));
    const arrivals = pending.filter((p) => !announced.has(p.requestId));
    for (const arrival of arrivals) announced.add(arrival.requestId);
    setQueue((previous) => {
      const kept =
        previous.chatKey === chatKey
          ? previous.items.filter((item) => pendingIds.has(String(item.id)))
          : [];
      if (
        previous.chatKey === chatKey &&
        arrivals.length === 0 &&
        kept.length === previous.items.length
      ) {
        return previous;
      }
      return {
        chatKey,
        items: [
          ...kept,
          ...arrivals.map((p): StatusAnnouncement => ({
            id: p.requestId,
            text: approvalAnnouncementText(p),
          })),
        ],
      };
    });
  }, [chatKey, pending]);

  const head = queue.chatKey === chatKey ? (queue.items[0] ?? null) : null;
  const headId = head?.id;
  useEffect(() => {
    if (headId === undefined) return undefined;
    const advance = setTimeout(() => {
      setQueue((previous) =>
        previous.items[0]?.id === headId
          ? { chatKey: previous.chatKey, items: previous.items.slice(1) }
          : previous,
      );
    }, STATUS_ANNOUNCEMENT_DURATION_MS);
    return (): void => {
      clearTimeout(advance);
    };
  }, [headId]);

  return head;
}

function focusIsUnowned(doc: Document): boolean {
  const active = doc.activeElement;
  return active === null || active === doc.body || !active.isConnected;
}

function focusDropped(doc: Document, host: HTMLElement | null): boolean {
  if (focusIsUnowned(doc)) return true;
  const active = doc.activeElement;
  return (
    active instanceof HTMLButtonElement &&
    active.disabled &&
    host?.contains(active) === true
  );
}

interface DockSelection {
  chatKey: string;
  index: number;
  requestId: string | null;
}

export const ToolApprovalDock = memo(function ToolApprovalDock({
  chatKey,
  pending,
  onRespond,
  onRespondSecretInput,
  canTakeFocus,
  focusComposer,
  onDisplayedChange,
  ruleScopes,
  botAlwaysAllow,
  denyReason,
  denyAndStop,
  reasonMaxLength,
  readOnlyHint,
}: ToolApprovalDockProps): JSX.Element {
  const [selection, setSelection] = useState<DockSelection>({
    chatKey,
    index: 0,
    requestId: null,
  });
  const ownSelection =
    selection.chatKey === chatKey
      ? selection
      : { chatKey, index: 0, requestId: null };
  const selectedById =
    ownSelection.requestId === null
      ? -1
      : pending.findIndex((p) => p.requestId === ownSelection.requestId);
  const activeIndex =
    pending.length === 0
      ? 0
      : selectedById >= 0
        ? selectedById
        : Math.min(ownSelection.index, pending.length - 1);
  const canGoPrev = activeIndex > 0;
  const canGoNext = activeIndex < pending.length - 1;
  const current = pending[activeIndex];
  const currentRequestId = current?.requestId ?? null;
  if (
    selection.chatKey !== chatKey ||
    selection.index !== activeIndex ||
    selection.requestId !== currentRequestId
  ) {
    setSelection({ chatKey, index: activeIndex, requestId: currentRequestId });
  }

  const select = useCallback(
    (index: number): void => {
      setSelection({
        chatKey,
        index,
        requestId: pending[index]?.requestId ?? null,
      });
    },
    [chatKey, pending],
  );
  const goPrev = useCallback((): void => {
    select(Math.max(0, activeIndex - 1));
  }, [activeIndex, select]);
  const goNext = useCallback((): void => {
    select(Math.min(pending.length - 1, activeIndex + 1));
  }, [activeIndex, pending.length, select]);

  const announcement = useApprovalArrivalAnnouncement(chatKey, pending);

  const hostRef = useRef<HTMLDivElement>(null);
  const cardHandleRef = useRef<ToolApprovalCardHandle>(null);
  const ownsFocusRef = useRef(false);
  const displayedRef = useRef<{
    chatKey: string | null;
    requestId: string | null;
  }>({ chatKey: null, requestId: null });

  useEffect(() => {
    const doc = getDocument(hostRef.current);
    const release = (): void => {
      ownsFocusRef.current = false;
    };
    doc.addEventListener('focusin', release, true);
    return (): void => {
      doc.removeEventListener('focusin', release, true);
    };
  }, []);
  const claimFocus = useCallback((): void => {
    ownsFocusRef.current = true;
  }, []);

  const pendingIdsKey = pending.map((p) => p.requestId).join('\u0000');
  useLayoutEffect(() => {
    const previous = displayedRef.current;
    displayedRef.current = { chatKey, requestId: currentRequestId };
    const doc = getDocument(hostRef.current);
    if (previous.chatKey !== chatKey) {
      ownsFocusRef.current = false;
      return;
    }
    const previousStillPending =
      previous.requestId !== null &&
      pendingIdsKey.split('\u0000').includes(previous.requestId);
    if (previous.requestId === currentRequestId || previousStillPending) {
      if (
        currentRequestId !== null &&
        ownsFocusRef.current &&
        focusDropped(doc, hostRef.current)
      ) {
        cardHandleRef.current?.focusPrimaryAction();
      }
      return;
    }
    if (
      previous.requestId !== null &&
      ownsFocusRef.current &&
      focusDropped(doc, hostRef.current)
    ) {
      if (currentRequestId !== null) {
        cardHandleRef.current?.focusPrimaryAction();
      } else {
        focusComposer?.();
      }
      return;
    }
    if (currentRequestId !== null && canTakeFocus?.() === true) {
      cardHandleRef.current?.focusPrimaryAction();
    }
  }, [canTakeFocus, chatKey, currentRequestId, focusComposer, pendingIdsKey]);

  const count = pending.length;
  useEffect(() => {
    onDisplayedChange?.(
      current ? { request: current, index: activeIndex, count } : null,
    );
  }, [activeIndex, count, current, onDisplayedChange]);
  return (
    <div ref={hostRef} onFocus={claimFocus}>
      <StatusAnnouncer
        announcement={announcement}
        privacy="block"
        data-testid="tool-approval-announcer"
      />
      {current && (
        <div
          data-testid="tool-approval-dock"
          className="pb-1.5 flex flex-col gap-1"
        >
          {pending.length > 1 && (
            <div className="flex items-center justify-between px-0.5">
              <span
                data-testid="tool-approval-count"
                className="text-2xs fg-secondary"
              >
                Approval {activeIndex + 1} of {pending.length}
              </span>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="compact"
                  iconOnly
                  data-testid="tool-approval-nav-prev"
                  aria-label="Previous approval"
                  disabled={!canGoPrev}
                  onClick={goPrev}
                >
                  <AppCatalogChevronLeftMediumIcon
                    aria-hidden="true"
                    size="sm"
                  />
                </Button>
                <Button
                  variant="ghost"
                  size="compact"
                  iconOnly
                  data-testid="tool-approval-nav-next"
                  aria-label="Next approval"
                  disabled={!canGoNext}
                  onClick={goNext}
                >
                  <AppCatalogChevronRightMediumIcon
                    aria-hidden="true"
                    size="sm"
                  />
                </Button>
              </div>
            </div>
          )}
          {current.secretInput ? (
            <SecretInputApprovalCard
              key={current.requestId}
              pending={{ ...current, secretInput: current.secretInput }}
              onRespond={onRespond}
              onRespondSecretInput={onRespondSecretInput}
              focusHandleRef={cardHandleRef}
              readOnlyHint={readOnlyHint}
            />
          ) : (
            <ToolApprovalCard
              key={current.requestId}
              pending={current}
              onRespond={onRespond}
              focusHandleRef={cardHandleRef}
              ruleScopes={ruleScopes}
              botAlwaysAllow={botAlwaysAllow}
              denyReason={denyReason}
              denyAndStop={denyAndStop}
              reasonMaxLength={reasonMaxLength}
              readOnlyHint={readOnlyHint}
            />
          )}
        </div>
      )}
    </div>
  );
});
