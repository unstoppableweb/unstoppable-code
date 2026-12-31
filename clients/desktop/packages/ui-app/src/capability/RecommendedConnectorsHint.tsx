import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { useCapabilities, useOnboardingTipsStore } from '@canopy/app-state';
import type { CatalogRecommendedConnectorsListResult } from '@canopy/protocol/canopy-core';
import {
  ComposerNoticeClaimed,
  Notice,
  NoticeButton,
  useComposerNoticeRankedSlot,
} from '@canopy/ui-shared/components';
import { McpServerIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { useSuggestionsClaimApi } from '../suggestions/SuggestionsProvider';
import {
  useSuggestionClaim,
  useSuggestionEligible,
} from '../suggestions/useSuggestionClaim';

type RecommendedItems = CatalogRecommendedConnectorsListResult['items'];

/** Copy for the composer hint (CAN-8460 phase 05b). */
export const RECOMMENDED_CONNECTORS_HINT_COPY = {
  review: 'Review',
  notNow: 'Not now',
  dismissForever: 'Don’t show again',
  /** When no organization scope names who recommends them. */
  fallbackOrganization: 'Your organization',
} as const;

/** The organization any recommendation's organization scope names. */
function recommendingOrganization(items: RecommendedItems): string | undefined {
  for (const item of items) {
    for (const scope of item.scopes) {
      if (scope.kind === 'organization') return scope.organizationName;
    }
  }
  return undefined;
}

/**
 * "<Organization> recommends connecting Slack and Linear for this project."
 * (`… 4 tools …` above three). The organization is masked and each tool name
 * blocked in session replay, as in Needs you.
 */
function RecommendedConnectorsHintMessage({
  items,
}: {
  items: RecommendedItems;
}): JSX.Element {
  const organization = recommendingOrganization(items);
  const last = items.length - 1;
  return (
    <>
      {organization === undefined ? (
        RECOMMENDED_CONNECTORS_HINT_COPY.fallbackOrganization
      ) : (
        <span className={REPLAY_MASK_CLASS}>{organization}</span>
      )}{' '}
      recommends connecting{' '}
      {items.length > 3
        ? `${items.length} tools`
        : items.map((item, index) => (
            <Fragment key={item.serverKey}>
              {index === 0 ? '' : index === last ? ' and ' : ', '}
              <span className={REPLAY_BLOCK_CLASS}>{item.name}</span>
            </Fragment>
          ))}{' '}
      for this project.
    </>
  );
}

/**
 * Which recommendations a project's hint already showed, on this device: a
 * project shows the hint again only for a server it hasn't shown.
 */
export interface RecommendedConnectorsHintSeen {
  readonly seen: (projectId: string) => readonly string[];
  readonly markSeen: (projectId: string, serverKeys: readonly string[]) => void;
  /**
   * Calls `listener` when a seen set may have changed, here or in another
   * window, so a composer waiting for its slot never shows a hint another
   * composer already showed.
   */
  readonly subscribe: (listener: () => void) => () => void;
  /** Forgets every project's set: **Show tips again** brings the hint back. */
  readonly clear: () => void;
  /** Bumped by every clear, here or in another window. */
  readonly generation: () => number;
}

const SEEN_KEY = 'canopy:recommended-connectors-hint:seen:v1';
/** Most projects remembered; the oldest written goes first. */
const SEEN_PROJECT_LIMIT = 200;

function readSeen(storage: Storage | null): Map<string, readonly string[]> {
  const seen = new Map<string, readonly string[]>();
  let raw: string | null = null;
  try {
    raw = storage?.getItem(SEEN_KEY) ?? null;
  } catch {
    return seen;
  }
  if (raw === null) return seen;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return seen;
  }
  if (!Array.isArray(parsed)) return seen;
  const entries: readonly unknown[] = parsed;
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const pair: readonly unknown[] = entry;
    const projectId = pair[0];
    const keys = pair[1];
    if (typeof projectId !== 'string' || !Array.isArray(keys)) continue;
    const list: readonly unknown[] = keys;
    seen.set(
      projectId,
      list.filter((key): key is string => typeof key === 'string'),
    );
  }
  return seen;
}

/**
 * The seen sets in origin-local storage, as `[projectId, serverKeys][]`,
 * newest last. A storage failure keeps them in memory for the session.
 */
export function createRecommendedConnectorsHintSeen(
  storage: Storage | null,
): RecommendedConnectorsHintSeen {
  let memory: Map<string, readonly string[]> | null = null;
  const current = (): Map<string, readonly string[]> =>
    memory ?? readSeen(storage);
  const listeners = new Set<() => void>();
  let generation = 0;
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== SEEN_KEY) return;
    // Another window's clear removes the record (or all of storage).
    if (event.newValue === null) generation += 1;
    notify();
  };
  return {
    subscribe: (listener) => {
      if (listeners.size === 0 && typeof window !== 'undefined')
        window.addEventListener('storage', onStorage);
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
        if (listeners.size === 0 && typeof window !== 'undefined')
          window.removeEventListener('storage', onStorage);
      };
    },
    seen: (projectId) => current().get(projectId) ?? [],
    generation: () => generation,
    clear: () => {
      generation += 1;
      memory = null;
      try {
        storage?.removeItem(SEEN_KEY);
      } catch {
        memory = new Map();
      }
      notify();
    },
    markSeen: (projectId, serverKeys) => {
      const next = current();
      const merged = new Set([...(next.get(projectId) ?? []), ...serverKeys]);
      next.delete(projectId);
      next.set(projectId, [...merged].sort());
      while (next.size > SEEN_PROJECT_LIMIT) {
        const [oldest] = next.keys();
        if (oldest === undefined) break;
        next.delete(oldest);
      }
      try {
        if (storage === null) throw new Error('No storage');
        storage.setItem(SEEN_KEY, JSON.stringify([...next]));
        memory = null;
      } catch {
        memory = next;
      }
      notify();
    },
  };
}

export interface RecommendedConnectorsHintProps {
  /** The recommendations it names. */
  readonly items: RecommendedItems;
  readonly onReview: () => void;
  readonly onNotNow: () => void;
  /** Don't show again; omitted where it can't be kept. */
  readonly onDismissForever?: () => void;
}

/** The hint's notice: Review opens Customize, and nothing connects here. */
export function RecommendedConnectorsHint({
  items,
  onReview,
  onNotNow,
  onDismissForever,
}: RecommendedConnectorsHintProps): JSX.Element {
  return (
    <Notice
      intent="neutral"
      icon={<McpServerIcon size={16} aria-hidden="true" />}
      data-testid="recommended-connectors-hint"
      actions={
        <>
          {onDismissForever ? (
            <NoticeButton
              data-testid="recommended-connectors-hint-dismiss-forever"
              onClick={onDismissForever}
            >
              {RECOMMENDED_CONNECTORS_HINT_COPY.dismissForever}
            </NoticeButton>
          ) : null}
          <NoticeButton
            data-testid="recommended-connectors-hint-not-now"
            onClick={onNotNow}
          >
            {RECOMMENDED_CONNECTORS_HINT_COPY.notNow}
          </NoticeButton>
          <NoticeButton
            variant="primary"
            data-testid="recommended-connectors-hint-review"
            onClick={onReview}
          >
            {RECOMMENDED_CONNECTORS_HINT_COPY.review}
          </NoticeButton>
        </>
      }
    >
      <RecommendedConnectorsHintMessage items={items} />
    </Notice>
  );
}

export interface RecommendedConnectorsHintHostProps {
  /** The tracked project the chat belongs to. */
  readonly projectId: string;
  /** Its recommendations the chat doesn't turn on (`…NeedingAttentionItems`). */
  readonly items: RecommendedItems;
  readonly seenStore: RecommendedConnectorsHintSeen;
  /** Opens Customize › MCP servers. */
  readonly onReview: () => void;
  /** Whether this composer is actually on screen (not a background mount). */
  readonly isComposerVisible: () => boolean;
  /**
   * Whether the host page and panel tab containing this composer are shown.
   * Defaults to true; setting it false releases the slots immediately.
   */
  readonly visible?: boolean;
  /**
   * The document of the window currently showing this composer (a popped-out
   * panel's child document when detached, otherwise the main document).
   * Changing this prop rebinds visibility tracking to the new window.
   */
  readonly ownerDocument?: Document | null;
}

function noopSubscribe(): () => void {
  return (): void => {};
}

function alwaysFalse(): boolean {
  return false;
}

/** The tip dismissal that keeps the hint's Don't show again. */
const DISMISSAL_TIP_ID = 'recommended-connectors-hint';

/** The project and tools Not now or Review hid the hint for. */
interface Hidden {
  readonly projectId: string;
  readonly keys: readonly string[];
  /** The seen store's generation: Show tips again forgets it. */
  readonly generation: number;
}

/**
 * The composer hint for a project's recommended tools (CAN-8460 phase 05b).
 *
 * Shown once per project for each recommendation it hasn't shown, only
 * through the suggestion rules: it asks the chat's one-notice slot first and
 * the shared suggestion slot second, follows **Show suggestions**, and shows
 * nothing on a host that keeps no suggestion preferences. Don't show again
 * is an onboarding-tip dismissal, which every host's tip reader tolerates
 * (the suggestion category itself is never stored). Not now hides the hint
 * here for the tools it named, so a newly recommended one brings it back; it
 * never dismisses the recommendations, so the attention cues stay.
 */
export function RecommendedConnectorsHintHost({
  projectId,
  items,
  seenStore,
  onReview,
  isComposerVisible,
  visible = true,
  ownerDocument,
}: RecommendedConnectorsHintHostProps): JSX.Element | null {
  const keys = useMemo(
    () => [...new Set(items.map((item) => item.serverKey))].sort(),
    [items],
  );
  // The project this mount showed the hint for: it stays on screen there
  // until Review or Not now, though it is already marked seen.
  const [shownFor, setShownFor] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Hidden | null>(null);
  const generation = useSyncExternalStore(
    seenStore.subscribe,
    seenStore.generation,
    () => 0,
  );
  const hiddenHere =
    hidden !== null &&
    hidden.generation === generation &&
    hidden.projectId === projectId &&
    keys.every((key) => hidden.keys.includes(key));
  // Read live: another composer marking the set seen withdraws this one.
  const seenKey = useSyncExternalStore(
    seenStore.subscribe,
    () => seenStore.seen(projectId).join('\n'),
    () => '',
  );
  const fresh = useMemo(() => {
    const seen = new Set(seenKey === '' ? [] : seenKey.split('\n'));
    return keys.some((key) => !seen.has(key));
  }, [keys, seenKey]);
  // Only where suggestions are kept and on: a hint that can't be granted
  // reserves no slot.
  const claimApi = useSuggestionsClaimApi();
  const eligible = useSuggestionEligible(
    'recommended-connectors-hint',
    claimApi,
  );
  // Don't show again, through the host's onboarding-tip dismissals; a host
  // without them shows the hint without it.
  const keepsTips = useCapabilities().onboardingTips === true;
  const tipsStatus = useOnboardingTipsStore((state) => state.status);
  const dismissedForever = useOnboardingTipsStore(
    (state) => state.dismissed[DISMISSAL_TIP_ID] !== undefined,
  );
  const loadTips = useOnboardingTipsStore((state) => state.load);
  const dismissTip = useOnboardingTipsStore((state) => state.dismiss);
  useEffect(() => {
    if (keepsTips) loadTips();
  }, [keepsTips, loadTips]);
  const tipsAllow = !keepsTips || (tipsStatus === 'ready' && !dismissedForever);
  const wanted =
    claimApi !== null &&
    eligible &&
    tipsAllow &&
    keys.length > 0 &&
    !hiddenHere &&
    (fresh || shownFor === projectId);

  // A minimized or hidden window shows nothing: it claims no slot and marks
  // nothing seen. Subscribing through the reactive `ownerDocument` prop
  // rebinds immediately when a panel moves between the main window and a
  // pop-out.
  const doc =
    ownerDocument ?? (typeof document === 'undefined' ? null : document);
  const subscribeVisibility = useCallback(
    (onChange: () => void): (() => void) => {
      if (doc === null) return noopSubscribe();
      doc.addEventListener('visibilitychange', onChange);
      return (): void => doc.removeEventListener('visibilitychange', onChange);
    },
    [doc],
  );
  const getDocumentVisible = useCallback(
    (): boolean => doc !== null && doc.visibilityState === 'visible',
    [doc],
  );
  const documentVisible = useSyncExternalStore(
    subscribeVisibility,
    getDocumentVisible,
    alwaysFalse,
  );
  // A composer mounted behind another page becomes visible without any of
  // this host's inputs changing, so the check runs after every render.
  const [composerShown, setComposerShown] = useState(false);
  useEffect(() => {
    const shown = wanted && visible && documentVisible && isComposerVisible();
    if (shown !== composerShown) setComposerShown(shown);
  });
  // The chat's one-notice slot first, the shared suggestion slot second. A
  // hint the shared slot refuses lets go of the composer slot for this
  // project, so it never holds that slot with nothing on screen.
  const [slotReleasedFor, setSlotReleasedFor] = useState<string | null>(null);
  // `composerShown` settles an effect later; panel and window visibility are
  // read now, so hiding immediately releases the slots and marks nothing seen.
  const showable = wanted && visible && documentVisible && composerShown;
  const slotWanted = showable && slotReleasedFor !== projectId;
  const composerSlot = useComposerNoticeRankedSlot(slotWanted, {
    label: 'recommended-connectors-hint',
  });
  // Only a registered member's grant counts: an unregistered one reads as
  // shown, which would put the hint beside a higher notice.
  const slotShown = slotWanted && composerSlot === 'shown';
  const claim = useSuggestionClaim(
    'recommended-connectors-hint',
    showable && slotShown,
    projectId,
    projectId,
    claimApi,
  );
  const refused = slotShown && claim.status === 'refused';
  useEffect(() => {
    if (refused) setSlotReleasedFor(projectId);
  }, [refused, projectId]);
  const onScreen = showable && slotShown && claim.gated && claim.allowed;

  const marked = useRef<string | null>(null);
  const { confirmShown } = claim;
  useEffect(() => {
    // Checked again as the impression lands: only a hint really on screen
    // spends it.
    if (
      !onScreen ||
      !visible ||
      doc === null ||
      doc.visibilityState !== 'visible' ||
      !isComposerVisible()
    )
      return;
    confirmShown();
    const mark = `${generation}\n${projectId}\n${keys.join('\n')}`;
    if (marked.current === mark) return;
    marked.current = mark;
    // Before the seen write, whose notification rerenders this host.
    setShownFor(projectId);
    seenStore.markSeen(projectId, keys);
  }, [
    onScreen,
    confirmShown,
    generation,
    projectId,
    keys,
    seenStore,
    visible,
    doc,
    isComposerVisible,
  ]);

  if (!onScreen) return null;
  // Hidden for the tools it named, and no longer "shown here": a seen tool
  // that leaves the list and returns doesn't bring it back.
  const hide = (): void => {
    setHidden({ projectId, keys, generation });
    setShownFor(null);
  };
  return (
    // Its own claims above hold its place, so the notice doesn't register.
    <ComposerNoticeClaimed>
      <RecommendedConnectorsHint
        items={items}
        onReview={(): void => {
          hide();
          onReview();
        }}
        onNotNow={hide}
        {...(keepsTips
          ? {
              onDismissForever: (): void => {
                hide();
                dismissTip(DISMISSAL_TIP_ID);
              },
            }
          : {})}
      />
    </ComposerNoticeClaimed>
  );
}
