'use client';

import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import { Badge } from '@canopy/ui-shared/primitives/Badge';
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { CardStackIcon, Plus } from '@canopy/ui-shared/icons/AppIcons';
import {
  Button,
  DelayedLoadingPlaceholder,
  DialogModal,
  EmptyState,
  ErrorState,
  SearchField,
  SegmentedControl,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsRowsGroup,
  SettingsRowsRow,
  Skeleton,
  type SettingsRowFailure,
} from '@canopy/ui-shared/components';
import {
  MAX_FEATURED_ARTIFACTS,
  PROFILE_ARTIFACT_PATH_KINDS,
  type ProfileArtifactPathKind,
  type PublishableArtifactItem,
  type PublishedProfileArtifactItem,
} from '@canopy/protocol/settings/account-publishing';
import type { PublicProfileArtifactDetail } from '@canopy/protocol/profile';
import { SettingsConfirmDialog, SettingsLink } from '../host';
import { SETTINGS_LOAD_ERROR_COPY, settingsRowFailureCopy } from '../errors';
import {
  WORKFLOW_ITEM_LABEL,
  WORKFLOW_ITEM_LABEL_PLURAL,
} from '@canopy/ui-shared/lib/workflow-labels';
import { formatDate } from '@canopy/ui-shared/lib';
import { CopyTextButton } from './CopyTextButton';
import { usePublicProfileEditor } from './use-public-profile-editor';
import { Surface } from '@canopy/ui-shared/components';

const KIND_LABELS: Record<ProfileArtifactPathKind, string> = {
  skills: 'Skill',
  runs: 'Run',
  plans: 'Plan',
  pipelines: WORKFLOW_ITEM_LABEL,
};

const KIND_TAB_LABELS: Record<ProfileArtifactPathKind, string> = {
  skills: 'Skills',
  runs: 'Runs',
  plans: 'Plans',
  pipelines: WORKFLOW_ITEM_LABEL_PLURAL,
};

function previewBody(detail: PublicProfileArtifactDetail): string {
  if (detail.kind === 'run') {
    const r = detail.rollup;
    return [
      detail.summary,
      '',
      `Tokens: ${r.inputTokens + r.outputTokens}`,
      `Turns: ${r.turnCount}`,
      `Tools used: ${r.toolUseCount}`,
      `Provider: ${r.provider}`,
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (detail.kind === 'plan') {
    return detail.content;
  }
  return [detail.description, '', detail.rawPipeline]
    .filter(Boolean)
    .join('\n');
}

interface PendingPublish {
  kind: ProfileArtifactPathKind;
  id: string;
  title: string;
  detail: PublicProfileArtifactDetail | null;
}

const noop = (): void => undefined;

function FeaturedWorkEmpty({
  onAdd,
}: {
  readonly onAdd: (() => void) | null;
}): JSX.Element {
  return (
    <div className="py-8">
      <EmptyState
        testId={onAdd === null ? undefined : 'featured-work-empty'}
        art={CardStackIcon}
        title="No featured work"
        titleWeight="normal"
        action={
          <Button
            size="compact"
            onClick={onAdd ?? noop}
            data-testid={onAdd === null ? undefined : 'featured-work-add'}
          >
            <Plus size={14} aria-hidden="true" />
            Add work
          </Button>
        }
      />
    </div>
  );
}

export function PublishedArtifactsManager(): JSX.Element {
  const editor = usePublicProfileEditor();
  const [published, setPublished] = useState<
    PublishedProfileArtifactItem[] | null
  >(null);
  const [loadError, setLoadError] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pending, setPending] = useState<PendingPublish | null>(null);
  const [pendingRevoke, setPendingRevoke] =
    useState<PublishedProfileArtifactItem | null>(null);

  const atLimit = (published?.length ?? 0) >= MAX_FEATURED_ARTIFACTS;

  const readRef = useRef(0);

  const refresh = useCallback(async (): Promise<void> => {
    const read = ++readRef.current;
    const result = await editor.listPublished();
    if (read !== readRef.current) return;
    if (result) {
      setPublished(result.items);
      setLoadError(false);
    } else {
      setLoadError(true);
    }
  }, [editor]);

  useEffect(() => {
    const id = window.setTimeout(() => void refresh(), 0);
    return (): void => window.clearTimeout(id);
  }, [refresh]);

  const beginPublish = async (
    kind: ProfileArtifactPathKind,
    item: { id: string; title: string },
  ): Promise<void> => {
    if (kind === 'skills') {
      setPending({ kind, id: item.id, title: item.title, detail: null });
      return;
    }
    const detail = await editor.previewArtifact(kind, item.id);
    setPending({ kind, id: item.id, title: item.title, detail });
  };

  const confirmPublish = async (): Promise<void> => {
    if (!pending) {
      return;
    }
    const ok = await editor.publishArtifact(pending.kind, pending.id);
    setPending(null);
    if (ok) {
      await refresh();
    }
  };

  const unpublish = async (
    item: PublishedProfileArtifactItem,
  ): Promise<void> => {
    const ok = await editor.unpublishArtifact(item.kind, item.id);
    if (ok) {
      await refresh();
    }
  };

  const confirmRevokeShare = async (): Promise<void> => {
    if (!pendingRevoke) {
      return;
    }
    const ok = await editor.revokeSkillShare(pendingRevoke.id);
    setPendingRevoke(null);
    if (ok) {
      await refresh();
    }
  };

  const failure: SettingsRowFailure | null = loadError
    ? {
        message: settingsRowFailureCopy(SETTINGS_LOAD_ERROR_COPY),
        errorSource: 'published-artifacts-manager-load',
        testId: 'featured-work-load-error',
        onRetry: (): void => void refresh(),
      }
    : editor.error !== null
      ? {
          message: editor.error.copy,
          errorSource: 'published-artifacts-manager-editor',
          testId: 'featured-work-error',
          details: editor.error.details,
        }
      : null;

  return (
    <div
      className="flex flex-col gap-4"
      data-testid="published-artifacts-manager"
    >
      <SettingsRowsGroup>
        {published && published.length === 0 && failure === null ? (
          <FeaturedWorkEmpty onAdd={() => setPickerOpen(true)} />
        ) : published === null && failure === null ? (
          <DelayedLoadingPlaceholder>
            <Skeleton loading label="Loading featured work">
              <FeaturedWorkEmpty onAdd={null} />
            </Skeleton>
          </DelayedLoadingPlaceholder>
        ) : (
          <SettingsRowsRow
            label="Add work"
            description={
              failure !== null ? (
                <SettingsRowFailureText failure={failure} />
              ) : published ? (
                atLimit ? (
                  `${published.length} of ${MAX_FEATURED_ARTIFACTS}. Remove one to add more.`
                ) : (
                  `${published.length} of ${MAX_FEATURED_ARTIFACTS} featured.`
                )
              ) : undefined
            }
            dataTestId="featured-work-count"
            control={
              <>
                {failure === null ? null : (
                  <SettingsRowFailureActions failure={failure} />
                )}
                <Button
                  size="compact"
                  onClick={() => setPickerOpen(true)}
                  disabled={atLimit}
                  data-testid="featured-work-add"
                >
                  <Plus size={14} aria-hidden="true" />
                  Add work
                </Button>
              </>
            }
          />
        )}
        {published && published.length > 0 && (
          <>
            {published.map((item) => (
              <div
                key={`${item.kind}-${item.id}`}
                className="flex flex-wrap items-center justify-between gap-3"
                data-testid={`featured-row-${item.kind}-${item.id}`}
              >
                <div className="min-w-0 flex flex-col gap-1">
                  <div>
                    <div className="flex items-center gap-2">
                      <Badge>{KIND_LABELS[item.kind]}</Badge>
                      <p className="truncate text-s font-medium fg-primary">
                        {item.title}
                      </p>
                    </div>

                    <p className="mt-0.5 text-xs fg-secondary">
                      Featured {formatDate(item.publishedAt)}
                      {item.publishedStale && (
                        <span className="pl-2 fg-warning">
                          Source changed since — update the snapshot
                        </span>
                      )}
                    </p>
                  </div>

                  {item.kind === 'skills' && item.sharePath && (
                    <div className="flex flex-wrap items-center gap-2">
                      <SettingsLink
                        href={item.sharePath}
                        className="text-xs fg-accent hover:underline"
                      >
                        {item.sharePath}
                      </SettingsLink>
                      <CopyTextButton
                        value={item.sharePath}
                        label="Copy link"
                        copiedLabel="Copied"
                      />
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {item.publishedStale && (
                    <Button
                      size="compact"
                      onClick={() => void beginPublish(item.kind, item)}
                      disabled={editor.busy}
                      data-testid={`featured-update-${item.id}`}
                    >
                      Update
                    </Button>
                  )}
                  {item.kind === 'skills' && item.sharePath && (
                    <Button
                      size="compact"
                      variant="ghost-destructive"
                      onClick={() => setPendingRevoke(item)}
                      disabled={editor.busy}
                      data-testid={`featured-revoke-${item.id}`}
                    >
                      Revoke link
                    </Button>
                  )}
                  <Button
                    size="compact"
                    onClick={() => void unpublish(item)}
                    disabled={editor.busy}
                    data-testid={`featured-remove-${item.id}`}
                  >
                    Remove
                  </Button>
                </div>
              </div>
            ))}
          </>
        )}
      </SettingsRowsGroup>

      {pickerOpen && (
        <AddWorkDialog
          published={published ?? []}
          search={editor.searchArtifacts}
          busy={editor.busy}
          atLimit={atLimit}
          onPick={(kind, item) => void beginPublish(kind, item)}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {pending && (
        <SettingsConfirmDialog
          title={`Feature “${pending.title}”?`}
          confirmLabel="Add to profile"
          busyLabel="Adding…"
          busy={editor.busy}
          onCancel={() => setPending(null)}
          onConfirm={() => void confirmPublish()}
          dataTestId="publish-artifact-confirm"
          message={
            <div className="flex flex-col gap-2">
              {pending.kind === 'skills' ? (
                <p>
                  This creates a public share link and lists the skill on your
                  profile. Anyone with the link can view its current contents.
                </p>
              ) : (
                <>
                  <p>This is exactly what will be public:</p>
                  <Surface
                    variant="subtle"
                    corner="8"
                    className="overflow-hidden"
                  >
                    <CodeBlock
                      variant="document"
                      size="xs"
                      wrap="none"
                      tone="primary"
                      replay="inherit"
                      className="max-h-64"
                    >
                      {pending.detail ? previewBody(pending.detail) : '…'}
                    </CodeBlock>
                  </Surface>
                </>
              )}
            </div>
          }
        />
      )}

      {pendingRevoke && (
        <SettingsConfirmDialog
          title={`Revoke the share link for “${pendingRevoke.title}”?`}
          confirmLabel="Revoke share link"
          busyLabel="Revoking…"
          busy={editor.busy}
          destructive
          onCancel={() => setPendingRevoke(null)}
          onConfirm={() => void confirmRevokeShare()}
          dataTestId="revoke-share-confirm"
          message={
            <p>
              This permanently breaks every existing {pendingRevoke.sharePath}{' '}
              link and removes the skill from your profile. Anyone you shared
              the link with will no longer be able to open it. You can publish
              it again later to create a new link.
            </p>
          }
        />
      )}
    </div>
  );
}

interface AddWorkDialogProps {
  published: PublishedProfileArtifactItem[];
  search: ReturnType<typeof usePublicProfileEditor>['searchArtifacts'];
  busy: boolean;
  atLimit: boolean;
  onPick: (
    kind: ProfileArtifactPathKind,
    item: { id: string; title: string },
  ) => void;
  onClose: () => void;
}

const SEARCH_DEBOUNCE_MS = 250;

const LOADING_ROWS = ['one', 'two', 'three', 'four'] as const;

function searchKeyFor(kind: ProfileArtifactPathKind, query: string): string {
  return `${kind} ${query}`;
}

function AddWorkDialog({
  published,
  search,
  busy,
  atLimit,
  onPick,
  onClose,
}: AddWorkDialogProps): JSX.Element {
  const [kind, setKind] = useState<ProfileArtifactPathKind>('skills');
  const [query, setQuery] = useState('');
  const [answers, setAnswers] = useState<
    ReadonlyMap<string, PublishableArtifactItem[]>
  >(() => new Map());
  const [lastShown, setLastShown] = useState<
    Partial<Record<ProfileArtifactPathKind, PublishableArtifactItem[]>>
  >({});
  const [failure, setFailure] = useState<{
    readonly key: string;
    readonly retrying: boolean;
  } | null>(null);
  const requestSeq = useRef(0);

  const searchKey = searchKeyFor(kind, query);
  const answer = answers.get(searchKey);
  const failedSearch =
    answer === undefined && failure !== null && failure.key === searchKey
      ? failure
      : null;
  const failed = failedSearch !== null;
  const retrying = failedSearch !== null && failedSearch.retrying;
  const searching = answer === undefined && (!failed || retrying);
  const results = answer ?? lastShown[kind] ?? null;

  const publishedIds = new Set(
    published.filter((p) => p.kind === kind).map((p) => p.id),
  );

  useEffect(() => {
    if (!searching) return undefined;
    const seq = ++requestSeq.current;
    const key = searchKeyFor(kind, query);
    const id = window.setTimeout(
      () => {
        void search(kind, query).then((response) => {
          if (seq !== requestSeq.current) {
            return;
          }
          if (response === null) {
            setFailure({ key, retrying: false });
            return;
          }
          const { items } = response;
          setFailure((current) => (current?.key === key ? null : current));
          setAnswers((current) => new Map(current).set(key, items));
          setLastShown((current) => ({ ...current, [kind]: items }));
        });
      },
      query === '' || retrying ? 0 : SEARCH_DEBOUNCE_MS,
    );
    return (): void => window.clearTimeout(id);
  }, [kind, query, search, searching, retrying]);

  const changeKind = (next: ProfileArtifactPathKind): void => {
    setFailure(null);
    setKind(next);
  };
  const changeQuery = (next: string): void => {
    setFailure(null);
    setQuery(next);
  };

  const kindNoun = KIND_TAB_LABELS[kind].toLowerCase();

  return (
    <DialogModal
      onClose={onClose}
      title="Add work to your profile"
      subtitle={
        atLimit
          ? `Your profile holds ${String(MAX_FEATURED_ARTIFACTS)} pieces of work. Remove one to add another.`
          : undefined
      }
      maxWidth="lg"
      dataTestId="add-work-dialog"
    >
      <div className="flex flex-col gap-3">
        <SegmentedControl
          value={kind}
          onChange={changeKind}
          label="Work type"
          semantics="tabs"
          width="fill"
          options={PROFILE_ARTIFACT_PATH_KINDS.map((tabKind) => ({
            value: tabKind,
            label: KIND_TAB_LABELS[tabKind],
            dataTestId: `add-work-tab-${tabKind}`,
          }))}
        />

        <SearchField
          value={query}
          onValueChange={changeQuery}
          aria-label={`Search your ${kindNoun}`}
          placeholder={`Search ${kindNoun}`}
          data-testid="add-work-search"
        />

        <div
          className="flex h-72 flex-col overflow-y-auto"
          aria-busy={searching || undefined}
        >
          {failed ? (
            <div className="flex flex-1 items-center justify-center">
              <ErrorState
                space="panel"
                testId="add-work-error"
                retryTestId="add-work-retry"
                message={SETTINGS_LOAD_ERROR_COPY}
                retrying={retrying}
                onRetry={() => setFailure({ key: searchKey, retrying: true })}
              />
            </div>
          ) : results === null ? (
            <DelayedLoadingPlaceholder>
              <Skeleton loading label={`Loading your ${kindNoun}`}>
                <ul className="divide-y">
                  {LOADING_ROWS.map((row) => (
                    <li
                      key={row}
                      className="flex items-center justify-between gap-3 px-1 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="text-s font-medium">A piece of work</p>
                        <p className="text-xs">Updated a while ago</p>
                      </div>
                      <Button size="compact">Add</Button>
                    </li>
                  ))}
                </ul>
              </Skeleton>
            </DelayedLoadingPlaceholder>
          ) : results.length === 0 ? (
            searching ? null : (
              <div className="flex flex-1 items-center justify-center">
                <EmptyState
                  testId="add-work-empty"
                  art={CardStackIcon}
                  title={
                    query
                      ? `No ${kindNoun} match “${query}”`
                      : `No ${kindNoun} yet`
                  }
                  titleWeight="normal"
                />
              </div>
            )
          ) : (
            <ul
              className={`divide-y transition-opacity ${searching ? 'opacity-50' : ''}`}
            >
              {results.map((item) => {
                const alreadyFeatured =
                  item.published || publishedIds.has(item.id);
                return (
                  <li
                    key={item.id}
                    className="flex items-center justify-between gap-3 px-1 py-2.5"
                    data-testid={`add-work-row-${item.id}`}
                  >
                    <div className="min-w-0">
                      <p className="truncate text-s font-medium fg-primary">
                        {item.title}
                      </p>
                      <p className="text-xs fg-secondary">
                        Updated {formatDate(item.updatedAt)}
                      </p>
                    </div>
                    {alreadyFeatured ? (
                      <span className="shrink-0 text-xs fg-secondary">
                        On profile
                      </span>
                    ) : (
                      <Button
                        size="compact"
                        onClick={() => onPick(kind, item)}
                        disabled={busy || atLimit}
                        data-testid={`add-work-pick-${item.id}`}
                      >
                        Add
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </DialogModal>
  );
}
