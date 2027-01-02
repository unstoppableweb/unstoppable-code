'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useCapabilities, type ReferenceTitleSlot } from '@canopy/app-state';
import type {
  IssuePreviewData,
  IssueReferenceRequest,
  ReferenceEnrichmentMode,
} from '@canopy/protocol/reference-previews';
import {
  TextLink,
  chatMessageLinkUrlProps,
  InlineMeasuredSkeleton,
  IssuePreviewCard,
  issueStatusGlyph,
  HoverCard,
  MenuItem,
  WordBoundaryTruncatedText,
  type IssuePreviewCardView,
  INLINE_CHIP_CLASS,
  INLINE_CHIP_ICON_CLASS,
  PREVIEW_CARD_SURFACE,
} from '@canopy/ui-shared/components';
import {
  useIssueReferenceRegistry,
  useIssueReferenceTracker,
  type IssuePreviewView,
  type IssueReferenceTracker,
} from './issue-reference-trackers';
import { useWatchWhileVisible } from './reference-preview-visibility';

const OPEN_DELAY_MS = 250;
const AMBIGUOUS_KEY_COPY = 'More than one issue tracker has this key';

const selectView = (
  view: IssuePreviewView | undefined,
): IssuePreviewView | undefined => view;
const selectReadyPreview = (
  view: IssuePreviewView | undefined,
): IssuePreviewData | null => (view?.status === 'ready' ? view.preview : null);
const selectLinkUrl = (view: IssuePreviewView | undefined): string | null =>
  view?.status === 'ready' ? view.preview.url : null;
const titleSelectors = new WeakMap<
  IssueReferenceTracker,
  (view: IssuePreviewView | undefined) => string | ReferenceTitleSlot
>();
function titleSelectorOf(
  tracker: IssueReferenceTracker,
): (view: IssuePreviewView | undefined) => string | ReferenceTitleSlot {
  const known = titleSelectors.get(tracker);
  if (known) return known;
  const select = (
    view: IssuePreviewView | undefined,
  ): string | ReferenceTitleSlot => {
    const slot = tracker.titleSlot(view);
    return slot.kind === 'title' ? slot.title : slot;
  };
  titleSelectors.set(tracker, select);
  return select;
}
const selectNoTitle = (): null => null;

function useVisibleTitleRead(
  tracker: IssueReferenceTracker,
  ref: RefObject<HTMLElement | null>,
  request: IssueReferenceRequest,
  enabled: boolean,
): number {
  const watch = tracker.useWatch();
  const epoch = tracker.useEpoch();
  useWatchWhileVisible(ref, watch, request, epoch, enabled);
  return epoch;
}

function IssueReferencePreviewContent({
  tracker,
  request,
}: {
  tracker: IssueReferenceTracker;
  request: IssueReferenceRequest;
}): JSX.Element {
  const view = tracker.useSelectView(request, selectView);
  const load = tracker.useLoad();
  const missing = view === undefined;
  const loadedRef = useRef(false);
  useEffect(() => {
    if (loadedRef.current && !missing) return;
    loadedRef.current = true;
    void load(request);
  }, [load, missing, request]);
  const cardView: IssuePreviewCardView =
    !view || view.status === 'loading'
      ? { status: 'loading' }
      : view.status === 'unavailable'
        ? view
        : {
            status: 'ready',
            preview: view.preview,
            checkedAt: view.checkedAt,
            stale:
              view.refreshing || Date.now() - view.checkedAt > tracker.freshMs,
          };
  return (
    <IssuePreviewCard
      identifier={request.identifier}
      tracker={tracker}
      view={cardView}
    />
  );
}

function IssueChipGlyph({
  tracker,
  request,
}: {
  tracker: IssueReferenceTracker;
  request: IssueReferenceRequest;
}): JSX.Element {
  const preview = tracker.useSelectView(request, selectReadyPreview);
  const glyph = preview
    ? issueStatusGlyph(preview.statusType, preview.status)
    : null;
  if (!glyph) {
    const { Icon } = tracker;
    return (
      <Icon aria-hidden="true" className={INLINE_CHIP_ICON_CLASS} exactSize />
    );
  }
  const { Icon } = glyph;
  return (
    <Icon
      aria-hidden="true"
      className={`${INLINE_CHIP_ICON_CLASS} ${glyph.ink}`}
      exactSize
    />
  );
}

function ReferenceLabel({
  tracker,
  request,
  expandTitle,
  bare,
  children,
}: {
  tracker: IssueReferenceTracker;
  request: IssueReferenceRequest;
  expandTitle: boolean;
  bare: boolean;
  children: ReactNode;
}): JSX.Element {
  const slot = tracker.useSelectView(
    request,
    expandTitle ? titleSelectorOf(tracker) : selectNoTitle,
  );
  const title = typeof slot === 'string' ? slot : null;
  const pending =
    slot !== null && typeof slot !== 'string' && slot.kind === 'pending'
      ? slot
      : null;
  return (
    <>
      <IssueChipGlyph tracker={tracker} request={request} />
      {(title !== null || pending !== null) && !bare
        ? request.identifier
        : children}
      {title !== null && (
        <>
          {': '}
          <span className="inline-block max-w-full overflow-hidden align-bottom">
            <WordBoundaryTruncatedText
              text={title}
              data-testid={`${tracker.id}-reference-title`}
              className="inline-block max-w-[40ch] align-bottom"
            />
          </span>
        </>
      )}
      {pending !== null && (
        <span className="inline-block w-[calc(36ch+0.5rem)] max-w-full pl-2 empty:hidden">
          <InlineMeasuredSkeleton
            pulse={pending.reading}
            testId={`${tracker.id}-reference-title-placeholder`}
            className="w-full"
          >
            <WordBoundaryTruncatedText
              text="A sample issue title on a single line"
              className="inline-block max-w-full align-bottom"
            />
          </InlineMeasuredSkeleton>
        </span>
      )}
    </>
  );
}

const BareIdentifierLink = forwardRef<
  HTMLSpanElement,
  ComponentPropsWithoutRef<'span'> & {
    tracker: IssueReferenceTracker;
    request: IssueReferenceRequest;
  }
>(function BareIdentifierLink(
  { tracker, request, children, ...triggerProps },
  ref,
) {
  const load = tracker.useLoad();
  const linkUrl = tracker.useSelectView(request, selectLinkUrl);
  const openIssue = (event: MouseEvent | KeyboardEvent): void => {
    const owner = event.currentTarget.ownerDocument.defaultView ?? window;
    void load(request).then((preview) => {
      if (preview) owner.open(preview.url, '_blank', 'noopener,noreferrer');
    });
  };
  return (
    <span
      {...triggerProps}
      ref={ref}
      role="link"
      tabIndex={0}
      data-testid={`${tracker.id}-reference`}
      className={`${INLINE_CHIP_CLASS} cursor-pointer`}
      onClick={openIssue}
      onKeyDown={(event) => {
        if (event.key === 'Enter') openIssue(event);
      }}
      {...chatMessageLinkUrlProps(linkUrl)}
    >
      {children}
    </span>
  );
});

function PlainReference({
  href,
  children,
}: {
  href: string | undefined;
  children: ReactNode;
}): JSX.Element {
  return href ? (
    <TextLink
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      variant="inline"
    >
      {children}
    </TextLink>
  ) : (
    <>{children}</>
  );
}

export interface IssueReferencePreviewProps {
  readonly providerId: string;
  readonly identifier: string;
  readonly site?: string;
  readonly href?: string;
  readonly mode?: ReferenceEnrichmentMode;
  readonly expandTitle?: boolean;
  readonly children: ReactNode;
}

export function IssueReferencePreview({
  providerId,
  identifier,
  site,
  href,
  mode = 'replace',
  expandTitle = href === undefined,
  children,
}: IssueReferencePreviewProps): JSX.Element {
  const supported = useCapabilities().referencePreviews === true;
  const tracker = useIssueReferenceTracker(providerId);
  if (!supported || mode === 'off' || tracker === null) {
    return <PlainReference href={href}>{children}</PlainReference>;
  }
  return (
    <SupportedIssueReference
      key={tracker.id}
      tracker={tracker}
      identifier={identifier}
      site={site}
      href={href}
      mode={mode}
      expandTitle={expandTitle}
    >
      {children}
    </SupportedIssueReference>
  );
}

function SupportedIssueReference({
  tracker,
  identifier,
  site,
  href,
  mode,
  expandTitle,
  children,
}: {
  tracker: IssueReferenceTracker;
  identifier: string;
  site: string | undefined;
  href: string | undefined;
  mode: ReferenceEnrichmentMode;
  expandTitle: boolean;
  children: ReactNode;
}): JSX.Element {
  const request = useMemo<IssueReferenceRequest>(
    () => (site ? { identifier, site } : { identifier }),
    [identifier, site],
  );
  const triggerRef = useRef<HTMLElement | null>(null);
  const setTrigger = useCallback((element: HTMLElement | null): void => {
    triggerRef.current = element;
  }, []);
  const epoch = useVisibleTitleRead(
    tracker,
    triggerRef,
    request,
    mode === 'replace',
  );
  const label =
    mode === 'hover' ? (
      <>
        <IssueChipGlyph tracker={tracker} request={request} />
        {children}
      </>
    ) : (
      <ReferenceLabel
        tracker={tracker}
        request={request}
        expandTitle={expandTitle}
        bare={href === undefined}
      >
        {children}
      </ReferenceLabel>
    );
  const trigger = href ? (
    <TextLink
      ref={setTrigger}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-testid={`${tracker.id}-reference`}
      variant="mention"
    >
      {label}
    </TextLink>
  ) : (
    <BareIdentifierLink ref={setTrigger} tracker={tracker} request={request}>
      {label}
    </BareIdentifierLink>
  );
  return (
    <HoverCard
      deferUntilInteraction
      resetKey={`${epoch}:${tracker.previewKey(request)}`}
      content={
        <IssueReferencePreviewContent tracker={tracker} request={request} />
      }
      openDelay={OPEN_DELAY_MS}
      focusOpenDelay={0}
      dismissOnEscape
      {...PREVIEW_CARD_SURFACE}
      triggerWrapperClassName="inline!"
    >
      {trigger}
    </HoverCard>
  );
}

export interface AmbiguousIssueReferenceProps {
  readonly providerIds: readonly string[];
  readonly identifier: string;
  readonly mode?: ReferenceEnrichmentMode;
  readonly children: ReactNode;
}

function TrackerChoices({
  identifier,
  trackers,
  onPick,
}: {
  identifier: string;
  trackers: readonly IssueReferenceTracker[];
  onPick: (tracker: IssueReferenceTracker) => void;
}): JSX.Element {
  return (
    <div
      data-testid="issue-reference-trackers"
      className="flex min-w-0 flex-col gap-1 text-xs"
    >
      <span className="font-mono text-2xs fg-secondary">{identifier}</span>
      <span className="fg-secondary">
        {AMBIGUOUS_KEY_COPY}. Choose one to preview it.
      </span>
      <div className="-mx-1 flex flex-col">
        {trackers.map((tracker) => {
          const { Icon } = tracker;
          return (
            <MenuItem
              key={tracker.id}
              type="button"
              onClick={() => onPick(tracker)}
            >
              <Icon
                aria-hidden="true"
                className={INLINE_CHIP_ICON_CLASS}
                exactSize
              />
              {tracker.label}
            </MenuItem>
          );
        })}
      </div>
    </div>
  );
}

export function AmbiguousIssueReference({
  providerIds,
  identifier,
  mode = 'replace',
  children,
}: AmbiguousIssueReferenceProps): JSX.Element {
  const supported = useCapabilities().referencePreviews === true;
  const registry = useIssueReferenceRegistry();
  const trackers = useMemo(
    () =>
      registry.trackers.filter((tracker) => providerIds.includes(tracker.id)),
    [providerIds, registry.trackers],
  );
  const [picked, setPicked] = useState<IssueReferenceTracker | null>(null);
  const request = useMemo<IssueReferenceRequest>(
    () => ({ identifier }),
    [identifier],
  );
  if (!supported || mode === 'off' || trackers.length < 2) {
    return <>{children}</>;
  }
  return (
    <HoverCard
      deferUntilInteraction
      interactive
      content={
        picked ? (
          <IssueReferencePreviewContent
            key={picked.id}
            tracker={picked}
            request={request}
          />
        ) : (
          <TrackerChoices
            identifier={identifier}
            trackers={trackers}
            onPick={setPicked}
          />
        )
      }
      onOpenChange={(open) => {
        if (!open) setPicked(null);
      }}
      openDelay={OPEN_DELAY_MS}
      focusOpenDelay={0}
      dismissOnEscape
      {...PREVIEW_CARD_SURFACE}
      triggerWrapperClassName="inline!"
    >
      <span
        tabIndex={0}
        aria-description={AMBIGUOUS_KEY_COPY}
        data-testid="issue-reference-ambiguous"
        className={INLINE_CHIP_CLASS}
      >
        {children}
      </span>
    </HoverCard>
  );
}
