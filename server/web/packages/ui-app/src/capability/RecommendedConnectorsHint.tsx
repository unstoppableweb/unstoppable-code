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

export const RECOMMENDED_CONNECTORS_HINT_COPY = {
  review: 'Review',
  notNow: 'Not now',
  dismissForever: 'Don’t show again',
  fallbackOrganization: 'Your organization',
} as const;

function recommendingOrganization(items: RecommendedItems): string | undefined {
  for (const item of items) {
    for (const scope of item.scopes) {
      if (scope.kind === 'organization') return scope.organizationName;
    }
  }
  return undefined;
}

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

export interface RecommendedConnectorsHintSeen {
  readonly seen: (projectId: string) => readonly string[];
  readonly markSeen: (projectId: string, serverKeys: readonly string[]) => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly clear: () => void;
  readonly generation: () => number;
}

const SEEN_KEY = 'canopy:recommended-connectors-hint:seen:v1';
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
  readonly items: RecommendedItems;
  readonly onReview: () => void;
  readonly onNotNow: () => void;
  readonly onDismissForever?: () => void;
}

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
  readonly projectId: string;
  readonly items: RecommendedItems;
  readonly seenStore: RecommendedConnectorsHintSeen;
  readonly onReview: () => void;
  readonly isComposerVisible: () => boolean;
  readonly visible?: boolean;
  readonly ownerDocument?: Document | null;
}

function noopSubscribe(): () => void {
  return (): void => {};
}

function alwaysFalse(): boolean {
  return false;
}

const DISMISSAL_TIP_ID = 'recommended-connectors-hint';

interface Hidden {
  readonly projectId: string;
  readonly keys: readonly string[];
  readonly generation: number;
}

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
  const seenKey = useSyncExternalStore(
    seenStore.subscribe,
    () => seenStore.seen(projectId).join('\n'),
    () => '',
  );
  const fresh = useMemo(() => {
    const seen = new Set(seenKey === '' ? [] : seenKey.split('\n'));
    return keys.some((key) => !seen.has(key));
  }, [keys, seenKey]);
  const claimApi = useSuggestionsClaimApi();
  const eligible = useSuggestionEligible(
    'recommended-connectors-hint',
    claimApi,
  );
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
  const [composerShown, setComposerShown] = useState(false);
  useEffect(() => {
    const shown = wanted && visible && documentVisible && isComposerVisible();
    if (shown !== composerShown) setComposerShown(shown);
  });
  const [slotReleasedFor, setSlotReleasedFor] = useState<string | null>(null);
  const showable = wanted && visible && documentVisible && composerShown;
  const slotWanted = showable && slotReleasedFor !== projectId;
  const composerSlot = useComposerNoticeRankedSlot(slotWanted, {
    label: 'recommended-connectors-hint',
  });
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
  const hide = (): void => {
    setHidden({ projectId, keys, generation });
    setShownFor(null);
  };
  return (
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
