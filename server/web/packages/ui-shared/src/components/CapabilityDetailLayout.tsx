import {
  createContext,
  Fragment,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { Button } from '../primitives/Button';
import { DetailFact, DetailFactList } from './DetailFact';
import { ItemStateMark, useItemStateMarks } from './ItemStateMark';
import { RefreshSpinner } from './RefreshSpinner';
import { Tooltip } from '../primitives/Tooltip';
import {
  DetailActionBarIntoShell,
  useDetailHeaderActionsClaim,
} from './DetailActionBar';
import { Heading } from '../primitives/Heading';
import { DetailEntityType } from './MarketplaceTypeLabel';
import { Stack } from '../primitives/Stack';
import { REPLAY_BLOCK_CLASS, REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { TextLink } from '../primitives/TextLink';

export interface CapabilityDetailFacts {
  readonly status?: ReactNode;
  readonly health?: ReactNode;
  readonly source?: ReactNode;
  readonly website?: ReactNode;
  readonly otherVersions?: ReactNode;
  readonly updated?: ReactNode;
  readonly version?: ReactNode;
  readonly entity?: ReactNode;
}

export interface CapabilityDetailLayoutProps {
  readonly logo?: ReactNode;
  readonly title: ReactNode;
  readonly titleId?: string;
  readonly typeLabel?: ReactNode;
  readonly publisher?: ReactNode;
  readonly actions?: ReactNode;
  readonly actionsNotice?: ReactNode;
  readonly description?: string;
  readonly descriptionReplay?: 'block' | 'mask';
  readonly facts?: CapabilityDetailFacts;
  readonly factsFooter?: ReactNode;
  readonly accounts?: ReactNode;
  readonly worksWith?: ReactNode;
  readonly contents?: ReactNode;
  readonly settings?: ReactNode;
  readonly docs?: ReactNode;
  readonly related?: ReactNode;
  readonly includeHostRelated?: boolean;
  readonly dataTestId?: string;
}

const DetailRelatedContext = createContext<ReactNode>(null);

export function DetailHostRelated(): ReactNode {
  return useContext(DetailRelatedContext);
}

export function DetailRelatedProvider({
  related,
  children,
}: {
  related: ReactNode;
  children: ReactNode;
}): JSX.Element {
  return (
    <DetailRelatedContext.Provider value={related}>
      {children}
    </DetailRelatedContext.Provider>
  );
}

export function CapabilityDetailLayout({
  logo,
  title,
  titleId,
  typeLabel,
  publisher,
  actions,
  actionsNotice,
  description,
  descriptionReplay,
  facts,
  factsFooter,
  accounts,
  worksWith,
  contents,
  settings,
  docs,
  related,
  includeHostRelated = true,
  dataTestId = 'capability-detail',
}: CapabilityDetailLayoutProps): JSX.Element {
  const shellActions = useDetailHeaderActionsClaim();
  const listed = facts
    ? (
        [
          ['health', facts.health],
          ['source', facts.source],
          ['website', facts.website],
          ['otherVersions', facts.otherVersions],
          ['updated', facts.updated],
          ['version', facts.version],
          ['entity', facts.entity],
        ] satisfies [string, ReactNode][]
      ).filter(([, row]) => present(row))
    : [];
  const hasFacts =
    facts !== undefined && (present(facts.status) || listed.length > 0);
  return (
    <div className="flex min-w-0 flex-col gap-6" data-testid={dataTestId}>
      <header
        className="flex min-w-0 flex-col gap-3"
        data-testid={`${dataTestId}-header`}
      >
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {logo}
            <div className="flex min-w-0 flex-col gap-0.5">
              <Heading
                level={1}
                variant="page"
                id={titleId}
                className="min-w-0 break-words"
                data-testid={`${dataTestId}-title`}
              >
                <span className="inline-flex flex-wrap items-baseline gap-x-2">
                  {title}
                  {typeLabel ?? <DetailEntityType />}
                </span>
              </Heading>
              {present(publisher) && (
                <p
                  className={`truncate text-xs fg-secondary ${REPLAY_BLOCK_CLASS}`}
                  data-testid={`${dataTestId}-publisher`}
                >
                  {publisher}
                </p>
              )}
            </div>
          </div>
          {(present(shellActions) || present(actions)) && (
            <div
              className="flex shrink-0 flex-wrap items-center justify-end gap-2"
              data-testid={`${dataTestId}-actions`}
            >
              {shellActions}
              {present(shellActions) ? (
                <DetailActionBarIntoShell>{actions}</DetailActionBarIntoShell>
              ) : (
                actions
              )}
            </div>
          )}
        </div>
        {present(actionsNotice) && (
          <div
            className="flex justify-end text-s"
            data-testid={`${dataTestId}-actions-notice`}
          >
            {actionsNotice}
          </div>
        )}
        {description && (
          <ClampedDescription
            text={description}
            testId={`${dataTestId}-description`}
            replay={descriptionReplay}
          />
        )}
      </header>
      {(hasFacts || present(factsFooter)) && (
        <section aria-label="Details" data-testid={`${dataTestId}-facts`}>
          <Stack gap="tight">
            {present(facts?.status) && <div>{facts?.status}</div>}
            {listed.length > 0 && (
              <DetailFactList>
                {listed.map(([key, row]) => (
                  <Fragment key={key}>{row}</Fragment>
                ))}
              </DetailFactList>
            )}
            {factsFooter}
          </Stack>
        </section>
      )}
      {accounts}
      {worksWith}
      {contents}
      {settings}
      {docs}
      {related}
      {includeHostRelated && <DetailHostRelated />}
    </div>
  );
}

function present(node: ReactNode): boolean {
  return node !== undefined && node !== null && node !== false && node !== '';
}

export function ClampedDescription({
  text,
  testId,
  replay,
}: {
  readonly text: string;
  readonly testId?: string;
  readonly replay?: 'block' | 'mask';
}): JSX.Element {
  const ref = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const [shownText, setShownText] = useState(text);
  if (shownText !== text) {
    setShownText(text);
    setExpanded(false);
  }
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || expanded) return;
    const measure = (): void =>
      setOverflows(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return (): void => observer.disconnect();
  }, [text, expanded]);
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <p
        ref={ref}
        className={`max-w-2xl whitespace-pre-line break-words text-pretty text-s fg-secondary${expanded ? '' : ' line-clamp-3'}${replay === 'block' ? ` ${REPLAY_BLOCK_CLASS}` : replay === 'mask' ? ` ${REPLAY_MASK_CLASS}` : ''}`}
        data-testid={testId}
      >
        {text}
      </p>
      {(overflows || expanded) && (
        <Button
          variant="link"
          onClick={() => setExpanded((open) => !open)}
          aria-expanded={expanded}
          data-testid={testId ? `${testId}-toggle` : undefined}
        >
          {expanded ? 'Show less' : 'Show more'}
        </Button>
      )}
    </div>
  );
}

export type DetailUpdateState =
  | 'available'
  | 'current'
  | 'unknown'
  | 'checking'
  | 'applying';

export interface DetailVersionUpdate {
  readonly version?: string;
  readonly state?: DetailUpdateState;
  readonly checked?: string;
  readonly busy?: boolean;
  readonly run?: () => void;
  readonly check?: () => void;
  readonly error?: string;
  readonly failure?: {
    readonly text: string;
    readonly detail?: string;
    readonly tone?: 'failed' | 'attention';
    readonly retry?: {
      readonly label: string;
      readonly run: () => void;
      readonly disabled: boolean;
    };
  };
  readonly note?: string;
  readonly versionReplay?: 'block';
}

const UPDATE_STATE_PARTS: Record<
  DetailUpdateState,
  {
    readonly text: string;
    readonly label: string;
    readonly mark?: 'update' | 'installed';
    readonly working?: true;
  }
> = {
  available: { text: 'Update available', label: 'Update', mark: 'update' },
  current: {
    text: 'Up to date',
    label: 'Check for updates',
    mark: 'installed',
  },
  unknown: { text: 'Update status unknown', label: 'Check for updates' },
  checking: {
    text: 'Checking for updates…',
    label: 'Checking for updates…',
    working: true,
  },
  applying: { text: 'Updating…', label: 'Updating…', working: true },
};

export function DetailVersionUpdateFact({
  update,
  name,
  testId = 'detail-version-update',
}: {
  readonly update: DetailVersionUpdate;
  readonly name?: string;
  readonly testId?: string;
}): JSX.Element {
  const marks = useItemStateMarks();
  const idle = update.state ?? 'available';
  const state: DetailUpdateState =
    !update.busy || idle === 'checking' || idle === 'applying'
      ? idle
      : idle === 'available'
        ? 'applying'
        : 'checking';
  const { text, label, mark, working } = UPDATE_STATE_PARTS[state];
  const action =
    state === 'available'
      ? update.run
      : state === 'current' || state === 'unknown'
        ? update.check
        : undefined;
  const showIcon =
    action !== undefined ||
    (working && (update.run !== undefined || update.check !== undefined));
  const failure =
    update.failure ?? (update.error ? { text: update.error } : undefined);
  return (
    <DetailFact label="Version" testId={testId}>
      <span
        className="inline-flex min-w-0 flex-wrap items-center gap-1.5"
        data-state={marks ? state : undefined}
      >
        {update.version && (
          <span
            className={
              update.versionReplay === 'block' ? REPLAY_BLOCK_CLASS : undefined
            }
          >
            {update.version}
          </span>
        )}
        {update.version && <span aria-hidden>·</span>}
        {!marks && <ItemStateMark tone="update" />}
        {!marks && <span>Update available</span>}
        {!marks && update.run !== undefined && (
          <>
            <span aria-hidden>·</span>
            <Button
              variant="link"
              onClick={update.run}
              disabled={update.busy}
              aria-busy={update.busy || undefined}
              aria-label={name === undefined ? 'Update' : `Update ${name}`}
              data-testid={`${testId}-run`}
            >
              {update.busy ? 'Updating…' : 'Update'}
            </Button>
          </>
        )}
        {marks && (
          <>
            {failure ? (
              <DetailFactError
                error={failure.text}
                {...(failure.detail ? { detail: failure.detail } : {})}
                tone={failure.tone}
                testId={`${testId}-error`}
              />
            ) : (
              <span
                role="status"
                className="inline-flex min-w-0 items-center gap-1.5"
              >
                {mark && !(showIcon && state === 'available') && (
                  <ItemStateMark tone={mark} />
                )}
                {text}
              </span>
            )}
            {showIcon && (
              <Tooltip label={label} suppressed={working}>
                <Button
                  iconOnly
                  variant="ghost"
                  size="compact"
                  busyAppearance="preserved"
                  onClick={action}
                  aria-busy={working || undefined}
                  aria-disabled={working || undefined}
                  aria-label={label}
                  data-testid={`${testId}-run`}
                >
                  <RefreshSpinner spinning={working} />
                </Button>
              </Tooltip>
            )}
            {failure?.retry && (
              <>
                <span aria-hidden>·</span>
                <Button
                  variant="link"
                  onClick={failure.retry.run}
                  disabled={failure.retry.disabled}
                  data-testid={`${testId}-retry`}
                >
                  {failure.retry.label}
                </Button>
              </>
            )}
            {update.checked !== undefined && (
              <>
                <span aria-hidden>·</span>
                <span className="fg-tertiary" data-testid={`${testId}-checked`}>
                  {update.checked}
                </span>
              </>
            )}
          </>
        )}
        {update.note && (
          <span className="fg-tertiary" data-testid={`${testId}-note`}>
            {update.note}
          </span>
        )}
        {!marks && update.error && (
          <DetailFactError error={update.error} testId={`${testId}-error`} />
        )}
      </span>
    </DetailFact>
  );
}

export function DetailFactError({
  error,
  detail,
  testId,
  tone = 'failed',
}: {
  readonly error: string;
  readonly detail?: string;
  readonly testId?: string;
  readonly tone?: 'failed' | 'attention';
}): JSX.Element {
  return (
    <span
      role="status"
      className={`inline-flex min-w-0 ${detail ? 'items-start' : 'items-center'} gap-1 fg-secondary`}
      data-testid={testId}
    >
      <ItemStateMark tone={tone === 'failed' ? 'failed' : 'sign-in'} />
      <span
        className={
          detail ? 'min-w-0 break-words' : `truncate ${REPLAY_BLOCK_CLASS}`
        }
        title={error}
      >
        {error}
        {detail && (
          <>
            {': '}
            <span className={REPLAY_BLOCK_CLASS}>{detail}</span>
          </>
        )}
      </span>
    </span>
  );
}

export function DetailWebsiteFact({
  href,
  testId = 'detail-website',
}: {
  readonly href: string;
  readonly testId?: string;
}): JSX.Element {
  return (
    <DetailFact label="Website" testId={testId}>
      <TextLink href={href} size="xs" target="_blank" rel="noopener noreferrer">
        {detailWebsiteHost(href)}
      </TextLink>
    </DetailFact>
  );
}

export function detailWebsiteHost(href: string): string {
  try {
    return new URL(href).hostname.replace(/^www\./, '');
  } catch {
    return 'Website';
  }
}
