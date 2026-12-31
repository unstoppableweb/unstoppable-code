'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  ArrowUp,
  FeedIcon,
  Pause,
  Play,
  RefreshCw,
  UserPlus,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  Button,
  buttonClassName,
  CenteredLoadingSpinner,
  DelayedLoadingPlaceholder,
  EmptyState,
  ErrorBanner,
  SearchEmptyState,
  Dot,
  StatusGlyph,
  Tooltip,
} from '@canopy/ui-shared/components';
import type { FeedItem, FeedItemType } from '@canopy/protocol';
import type { OrganizationMember } from '@canopy/protocol/settings/organization';
import { useSettingsFeedSubscription } from '@canopy/app-state/settings';
import {
  SettingsLink,
  useSettingsClient,
  useSettingsScrollElement,
} from '../host';
import {
  feedItemMatchesClientFilters,
  mergeLiveFeedItem,
} from './merge-live-feed-item';
import {
  getTeamFeed,
  getTeamFeedItem,
  TeamApiError,
  type TeamFeedFilters,
} from './team-api';
import { useSettingsLoadFailure } from '../errors';
import { FeedActorProfileLinksProvider, FeedItemCard } from './team-feed-cards';
import { TeamFeedSkeleton } from './team-feed-skeleton';
import { TeamFeedToolbar } from './team-feed-toolbar';
import { TeamPageHeaderActions } from './team-page-header-slot';
import { useViewerDataSharing } from './use-viewer-data-sharing';
import { OrganizationDataSharingOptIn } from './web-data-sharing-opt-in';
import type { SettingsFailure } from '../errors';
import { Surface } from '@canopy/ui-shared/components';

interface TeamFeedSectionProps {
  orgId: string;
  organizationName: string;
  viewerIdentity?: string;
  mobileBrowser: boolean;
  canManageMembers: boolean;
  members?: OrganizationMember[];
  highlightItemId?: string;
  personal?: boolean;
}

const SEARCH_DEBOUNCE_MS = 300;

function isFeedSharingHintVisible(
  initialLoaded: boolean,
  hasActiveFilters: boolean,
  searchInput: string,
): boolean {
  return initialLoaded && !hasActiveFilters && searchInput.trim() === '';
}

export function TeamFeedSection({
  orgId,
  organizationName,
  viewerIdentity,
  mobileBrowser,
  canManageMembers,
  members,
  highlightItemId,
  personal = false,
}: TeamFeedSectionProps): JSX.Element {
  const client = useSettingsClient();
  const loadErrorCopy = useSettingsLoadFailure(
    'settings.organization.timeline',
  );
  const [items, setItems] = useState<FeedItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [failedLoad, setFailedLoad] = useState<'page' | 'more'>('page');

  const [live, setLive] = useState(true);
  const liveRef = useRef(true);
  const [bufferedCount, setBufferedCount] = useState(0);

  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [selectedTypes, setSelectedTypes] = useState<Set<FeedItemType>>(
    () => new Set(),
  );
  const [selectedMember, setSelectedMember] = useState('');

  const contentScrollElement = useSettingsScrollElement();

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const fetchingRef = useRef(false);
  const requestIdRef = useRef(0);
  const didScrollToAnchor = useRef(false);

  const filters = useMemo<TeamFeedFilters>(
    () => ({
      q: debouncedQuery.trim() || undefined,
      types: selectedTypes.size > 0 ? [...selectedTypes] : undefined,
      actorId: selectedMember || undefined,
    }),
    [debouncedQuery, selectedTypes, selectedMember],
  );

  const hasActiveFilters =
    filters.q !== undefined ||
    (filters.types?.length ?? 0) > 0 ||
    filters.actorId !== undefined;

  const viewerSharing = useViewerDataSharing(
    personal ? null : orgId,
    viewerIdentity,
  );
  const showSharingHint =
    isFeedSharingHintVisible(initialLoaded, hasActiveFilters, searchInput) &&
    !personal;

  const memberByUserId = useMemo(() => {
    const map = new Map<string, OrganizationMember>();
    for (const member of members ?? []) {
      map.set(member.id, member);
    }
    return map;
  }, [members]);

  useEffect(() => {
    const id = window.setTimeout(
      () => setDebouncedQuery(searchInput),
      SEARCH_DEBOUNCE_MS,
    );
    return (): void => window.clearTimeout(id);
  }, [searchInput]);

  const loadInitial = useCallback(async (): Promise<void> => {
    const requestId = ++requestIdRef.current;
    fetchingRef.current = true;
    try {
      if (highlightItemId) {
        try {
          const permalink = await getTeamFeedItem(
            client,
            orgId,
            highlightItemId,
          );
          if (requestId !== requestIdRef.current) {
            return;
          }
          setItems([...permalink.newer, permalink.anchor, ...permalink.older]);
          setNextCursor(permalink.backwardCursor);
          setError(null);
          return;
        } catch (err) {
          if (!(err instanceof TeamApiError) || err.status !== 404) {
            throw err;
          }
        }
      }
      const page = await getTeamFeed(client, orgId);
      if (requestId !== requestIdRef.current) {
        return;
      }
      setItems(page.items);
      setNextCursor(page.nextCursor);
      setError(null);
      setBufferedCount(0);
    } catch (err) {
      if (requestId !== requestIdRef.current) {
        return;
      }
      setFailedLoad('page');
      setError(loadErrorCopy(err));
    } finally {
      if (requestId === requestIdRef.current) {
        fetchingRef.current = false;
      }
      setInitialLoaded(true);
    }
  }, [client, orgId, highlightItemId, loadErrorCopy]);

  const reloadFeed = useCallback(async (): Promise<void> => {
    const requestId = ++requestIdRef.current;
    fetchingRef.current = true;
    setRefreshing(true);
    setError(null);
    try {
      const page = await getTeamFeed(client, orgId, undefined, filters);
      if (requestId !== requestIdRef.current) {
        return;
      }
      setItems(page.items);
      setNextCursor(page.nextCursor);
      setBufferedCount(0);
    } catch (err) {
      if (requestId !== requestIdRef.current) {
        return;
      }
      setFailedLoad('page');
      setError(loadErrorCopy(err));
    } finally {
      if (requestId === requestIdRef.current) {
        fetchingRef.current = false;
      }
      setRefreshing(false);
      setInitialLoaded(true);
    }
  }, [client, orgId, filters, loadErrorCopy]);

  useEffect(() => {
    liveRef.current = live;
  }, [live]);

  const handleLiveItem = useCallback(
    (item: FeedItem): void => {
      if (liveRef.current && filters.q === undefined) {
        setItems((prev) => mergeLiveFeedItem(prev, item, filters));
        return;
      }
      if (feedItemMatchesClientFilters(item, filters)) {
        setBufferedCount((count) => count + 1);
      }
    },
    [filters],
  );

  const handleReconnect = useCallback((): void => {
    setBufferedCount(0);
    void reloadFeed();
  }, [reloadFeed]);

  const [streamStopped, setStreamStopped] = useState(false);
  const subscription = useSettingsFeedSubscription({
    client,
    orgId,
    enabled: !streamStopped,
    onItem: handleLiveItem,
    onReconnect: handleReconnect,
  });
  if (
    !streamStopped &&
    subscription.state === 'disabled' &&
    subscription.error !== null
  ) {
    setStreamStopped(true);
  }
  const subscriptionState = subscription.state;

  const showBufferedItems = useCallback((): void => {
    setBufferedCount(0);
    void reloadFeed();
  }, [reloadFeed]);

  const toggleLive = useCallback((): void => {
    setLive((prev) => {
      const next = !prev;
      liveRef.current = next;
      if (next) {
        setBufferedCount(0);
        void reloadFeed();
      }
      return next;
    });
  }, [reloadFeed]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  const reloadedFilters = useRef(filters);
  useEffect(() => {
    const changed = reloadedFilters.current !== filters;
    reloadedFilters.current = filters;
    if (!changed && !hasActiveFilters) return;
    void reloadFeed();
  }, [filters, hasActiveFilters, reloadFeed]);

  const loadMore = useCallback(async (): Promise<void> => {
    if (fetchingRef.current || nextCursor === null) {
      return;
    }
    const requestId = ++requestIdRef.current;
    fetchingRef.current = true;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await getTeamFeed(client, orgId, nextCursor, filters);
      if (requestId !== requestIdRef.current) {
        return;
      }
      setItems((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...page.items.filter((item) => !seen.has(item.id))];
      });
      setNextCursor(page.nextCursor);
    } catch (err) {
      if (requestId !== requestIdRef.current) {
        return;
      }
      setFailedLoad('more');
      setError(loadErrorCopy(err));
    } finally {
      if (requestId === requestIdRef.current) {
        fetchingRef.current = false;
      }
      setLoadingMore(false);
    }
  }, [client, orgId, nextCursor, filters, loadErrorCopy]);

  const retryLoad = useCallback((): void => {
    setError(null);
    if (failedLoad === 'more') {
      void loadMore();
      return;
    }
    if (items.length === 0) setInitialLoaded(false);
    void reloadFeed();
  }, [failedLoad, items.length, loadMore, reloadFeed]);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || nextCursor === null) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          void loadMore();
        }
      },
      { root: contentScrollElement, rootMargin: '200px' },
    );
    observer.observe(sentinel);
    return (): void => observer.disconnect();
  }, [contentScrollElement, loadMore, nextCursor]);

  useEffect(() => {
    if (!highlightItemId || didScrollToAnchor.current || items.length === 0) {
      return;
    }
    const target = document.getElementById(`feed-item-${highlightItemId}`);
    if (target) {
      didScrollToAnchor.current = true;
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [highlightItemId, items]);

  const toggleType = useCallback((type: FeedItemType): void => {
    setSelectedTypes((prev) => {
      const next = new Set(prev);
      if (next.has(type)) {
        next.delete(type);
      } else {
        next.add(type);
      }
      return next;
    });
  }, []);

  const clearFilters = useCallback((): void => {
    setSearchInput('');
    setDebouncedQuery('');
    setSelectedTypes(new Set());
    setSelectedMember('');
  }, []);

  const header = (
    <TeamFeedToolbar
      searchInput={searchInput}
      onSearchChange={setSearchInput}
      members={personal ? [] : (members ?? [])}
      selectedMember={selectedMember}
      onMemberChange={setSelectedMember}
      selectedTypes={selectedTypes}
      onToggleType={toggleType}
      hasActiveFilters={hasActiveFilters}
      onClearFilters={clearFilters}
    >
      <TeamPageHeaderActions>
        {bufferedCount > 0 && (
          <Button
            variant="secondary"
            size="compact"
            onClick={showBufferedItems}
            data-testid="team-feed-new-items"
            aria-label={`Show ${bufferedCount > 99 ? '99+' : bufferedCount} new ${
              bufferedCount === 1 ? 'item' : 'items'
            }`}
          >
            <ArrowUp size={14} />
            {bufferedCount > 99 ? '99+' : bufferedCount} new
          </Button>
        )}

        {subscriptionState === 'disabled' ? (
          <Button
            variant="secondary"
            size="compact"
            onClick={() => void reloadFeed()}
            disabled={refreshing}
            data-testid="team-feed-refresh"
            aria-label="Refresh activity"
          >
            <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
            Refresh
          </Button>
        ) : (
          <Tooltip
            label={
              subscriptionState === 'reconnecting'
                ? 'Reconnecting…'
                : live
                  ? 'Live — pause updates'
                  : 'Paused — resume updates'
            }
          >
            <Button
              variant="secondary"
              size="compact"
              pressedHover
              onClick={toggleLive}
              data-testid="team-feed-live-toggle"
              aria-pressed={live}
              aria-label={live ? 'Pause live updates' : 'Resume live updates'}
            >
              {subscriptionState === 'open' ? (
                <Dot tone="success" />
              ) : subscriptionState === 'reconnecting' ? (
                <StatusGlyph state="running" size={12} />
              ) : (
                <StatusGlyph state="paused" size={12} />
              )}
              {live ? <Pause size={14} /> : <Play size={14} />}
              {live ? 'Live' : 'Paused'}
            </Button>
          </Tooltip>
        )}
      </TeamPageHeaderActions>
    </TeamFeedToolbar>
  );

  let body: JSX.Element;
  if (!initialLoaded) {
    body = (
      <DelayedLoadingPlaceholder slowNote="Still loading the timeline…">
        <TeamFeedSkeleton orgId={orgId} label="Loading the timeline" />
      </DelayedLoadingPlaceholder>
    );
  } else if (items.length === 0) {
    body = (
      <Surface variant="elevated" corner="16">
        {error && (
          <div className="px-6 pt-6">
            <ErrorBanner
              errorSource="team-feed-section"
              error={error?.copy}
              details={error?.details}
              onRetry={retryLoad}
            />
          </div>
        )}
        {hasActiveFilters ? (
          <div className="px-6">
            <SearchEmptyState
              testId="team-feed-no-results"
              title="No activity matches these filters"
              actionLabel="Clear filters"
              onAction={clearFilters}
              actionTestId="team-feed-no-results-clear"
            />
          </div>
        ) : (
          <div className="px-6">
            <EmptyState
              icon={
                <FeedIcon
                  size={24}
                  aria-hidden="true"
                  className="fg-tertiary"
                />
              }
              title="No activity yet"
              subtitle={
                personal
                  ? 'Your agent runs, plans, commits, and updates will appear here as you work.'
                  : "This is your organization's timeline. As people get to work, their agent runs, plans, commits, and updates will stream in here so everyone stays in sync."
              }
              action={
                !personal && canManageMembers ? (
                  <SettingsLink
                    href={`/organization/${orgId}/members?invite=1`}
                    data-testid="team-feed-invite-cta"
                    className={buttonClassName({
                      variant: 'secondary',
                      size: 'compact',
                    })}
                  >
                    <UserPlus size={14} />
                    Invite teammates
                  </SettingsLink>
                ) : undefined
              }
            />
          </div>
        )}
      </Surface>
    );
  } else {
    body = (
      <div className="flex flex-col gap-3">
        {items.map((item) => (
          <FeedItemCard
            key={item.id}
            item={item}
            orgId={orgId}
            highlighted={item.id === highlightItemId}
            member={memberByUserId.get(item.actor.userId) ?? null}
          />
        ))}

        {error && (
          <ErrorBanner
            errorSource="team-feed-section"
            error={error?.copy}
            details={error?.details}
            onRetry={retryLoad}
          />
        )}

        {nextCursor !== null && (
          <div
            ref={sentinelRef}
            data-testid="team-feed-sentinel"
            className="py-4"
          >
            {loadingMore && (
              <DelayedLoadingPlaceholder>
                <CenteredLoadingSpinner />
              </DelayedLoadingPlaceholder>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <FeedActorProfileLinksProvider value={!personal}>
      <section data-testid="team-feed-section" className="flex flex-col gap-4">
        {header}
        {showSharingHint && (
          <OrganizationDataSharingOptIn
            feature="feed-activity"
            orgId={orgId}
            organizationName={organizationName}
            mobileBrowser={mobileBrowser}
            sharing={viewerSharing}
          />
        )}
        {body}
      </section>
    </FeedActorProfileLinksProvider>
  );
}
