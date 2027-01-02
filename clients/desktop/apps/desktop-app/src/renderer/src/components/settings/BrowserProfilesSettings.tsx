import { Globe } from '@canopy/ui-shared/icons/AppIcons';
import { BrowserProfileDataSettings } from './BrowserProfileDataSettings';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  BrowserProfileDot,
  BrowserProfilePermissions,
  Button,
  ColorSwatchPicker,
  ConfirmDialog,
  DialogModal,
  Disclosure,
  FormField,
  Notice,
  NoticeButton,
  SettingsAddRow,
  SettingsButtonRow,
  SettingsMarkLabel,
} from '@canopy/ui-shared';
import type {
  BrowserProfileRecord,
  BrowserProfilePage,
  BrowserProfilePatch,
  BrowserProfileDeletePreview,
} from '@canopy/protocol/browser-profiles';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import {
  inlineFailure,
  inlineFailureText,
  type InlineFailure,
} from '@/lib/inline-app-error';
import {
  SettingsGroup,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTextField,
} from './SettingsLayout';
import {
  collidingProfileNames,
  compareProfileNames,
  profileNameQualifier,
} from '@/lib/browserProfileNames';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  BrowserProfileRowMenu,
  type BrowserProfileRowAction,
} from './BrowserProfileRowMenu';
import { BrowserSharedProfileSwitch } from './BrowserSharedProfileSwitch';
import {
  sharedProfileStartsNewTasks,
  useSharedProfileForNewTasks,
} from '@/lib/browserSharedProfile';

function taskScopeLabel(
  profile: BrowserProfileRecord,
  projects: SidebarItem[],
): { text: string; mono: boolean } {
  if (profile.kind !== 'task' || profile.owner.kind !== 'task')
    return { text: '', mono: false };
  const scope = profile.owner.taskScope;
  if (scope.kind === 'worktree') {
    const project = projects.find((item) => item.id === scope.projectId);
    const worktree =
      project && project.type !== 'cowork'
        ? project.worktrees.find((entry) => entry.uuid === scope.worktreeId)
        : undefined;
    if (project && worktree)
      return { text: `${project.name} · ${worktree.branchName}`, mono: false };
  }
  return { text: profile.profileId.slice(0, 6), mono: true };
}

function rowLabel(
  profile: BrowserProfileRecord,
  projects: SidebarItem[],
  colliding: ReadonlySet<string>,
): { text: string; mono: boolean } {
  const qualifier = profileNameQualifier(profile, colliding);
  return qualifier
    ? { text: qualifier, mono: true }
    : taskScopeLabel(profile, projects);
}

type FailureOrigin =
  | { readonly kind: 'page' }
  | { readonly kind: 'create' }
  | { readonly kind: 'profile'; readonly profileId: string };

const PAGE: FailureOrigin = { kind: 'page' };
const CREATE_DIALOG: FailureOrigin = { kind: 'create' };

const LOAD_FAILED = "Couldn't load browser profiles.";

const MAX_PAGES = 50;

function isNewer(
  next: BrowserProfileRecord,
  shown: BrowserProfileRecord,
): boolean {
  return (
    next.storageGeneration > shown.storageGeneration ||
    (next.storageGeneration === shown.storageGeneration &&
      next.metadataRevision > shown.metadataRevision)
  );
}

function uniqueProfiles(
  profiles: readonly BrowserProfileRecord[],
): BrowserProfileRecord[] {
  const byId = new Map<string, BrowserProfileRecord>();
  for (const profile of profiles) {
    const shown = byId.get(profile.profileId);
    if (!shown || isNewer(profile, shown)) byId.set(profile.profileId, profile);
  }
  return Array.from(byId.values());
}

function profileFailureCode(cause: unknown): unknown {
  return typeof cause === 'object' && cause !== null && 'code' in cause
    ? cause.code
    : undefined;
}

export function BrowserProfilesSettings({
  children,
}: {
  readonly children?: ReactNode;
}): JSX.Element {
  const projects = useProjectsStore((state) => state.projects);
  const [cleanup, setCleanup] = useState<
    Awaited<
      ReturnType<typeof window.api.browser.profiles.cleanupStatus>
    >['jobs']
  >([]);
  const refreshCleanup = useCallback(async (): Promise<void> => {
    setCleanup((await window.api.browser.profiles.cleanupStatus()).jobs);
  }, []);
  const [profiles, setProfiles] = useState<BrowserProfileRecord[]>([]);
  const shared = useSharedProfileForNewTasks(profiles);
  const [nextOffset, setNextOffset] = useState<number>();
  const listGeneration = useRef(0);
  const [firstPagePending, setFirstPagePending] = useState(true);
  const [settledGeneration, setSettledGeneration] = useState(0);
  const [selectedId, setSelectedId] = useState<string>();
  const [tasksOpen, setTasksOpen] = useState(false);
  const selectionEpoch = useRef(0);
  const selectedIdRef = useRef<string | undefined>(undefined);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [rename, setRename] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<
    | (InlineFailure & {
        readonly failedLoad: boolean;
        readonly origin: FailureOrigin;
      })
    | null
  >(null);
  const dismissDialogFailure = (): void => {
    setError((current) => (current?.origin.kind === 'page' ? current : null));
  };
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<
    BrowserProfileDeletePreview & {
      selectionEpoch: number;
      displayName: string;
    }
  >();
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const renameField = useRef<HTMLInputElement>(null);
  const [requested, setRequested] = useState<{
    readonly profileId: string;
    readonly action: Exclude<BrowserProfileRowAction, 'details'>;
  }>();
  const select = (profileId?: string): void => {
    if (selectedIdRef.current !== profileId) selectionEpoch.current++;
    selectedIdRef.current = profileId;
    setSelectedId(profileId);
    setPreview(undefined);
    setRequested(undefined);
    dismissDialogFailure();
  };
  useEffect(
    () => (): void => {
      selectionEpoch.current++;
    },
    [],
  );
  const selected = profiles.find((profile) => profile.profileId === selectedId);
  const failureOrigin = error?.origin;
  const profileDialogError =
    failureOrigin?.kind === 'profile' &&
    failureOrigin.profileId === selected?.profileId
      ? error
      : null;
  const createDialogError =
    creating && failureOrigin?.kind === 'create' ? error : null;
  const pageError = profileDialogError || createDialogError ? null : error;
  const colliding = collidingProfileNames(profiles);
  const named = profiles
    .filter((profile) => profile.kind === 'named')
    .sort(compareProfileNames);
  const tasks = profiles.filter((profile) => profile.kind === 'task');
  const activePreview =
    preview &&
    preview.profileId === selected?.profileId &&
    preview.metadataRevision === selected.metadataRevision &&
    preview.selectionEpoch === selectionEpoch.current
      ? preview
      : undefined;
  const dismissDeletePrompt = (): void => {
    setPreview(undefined);
  };
  const refreshSelected = useCallback(async (): Promise<void> => {
    if (selectedId) {
      const generation = listGeneration.current;
      const stale = (): boolean => listGeneration.current !== generation;
      try {
        const updated = await window.api.browser.profiles.get({
          profileId: selectedId,
        });
        if (!stale())
          setProfiles((current) =>
            current.map((profile) =>
              profile.profileId === updated.profileId ? updated : profile,
            ),
          );
      } catch (cause) {
        if (!stale()) throw cause;
      }
    }
    await refreshCleanup();
  }, [selectedId, refreshCleanup]);
  useEffect(() => {
    void refreshCleanup().catch((cause: unknown) => {
      reportClientAppError(cause);
    });
  }, [refreshCleanup]);

  const load = useCallback(async (): Promise<void> => {
    listGeneration.current += 1;
    const generation = listGeneration.current;
    setFirstPagePending(true);
    const settle = (): void => {
      setSettledGeneration(generation);
      setFirstPagePending(false);
      setLoading(false);
    };
    let page: BrowserProfilePage;
    let named: BrowserProfilePage;
    try {
      [page, named] = await Promise.all([
        window.api.browser.profiles.list({ offset: 0 }),
        window.api.browser.profiles.list({ named: true }),
      ]);
    } catch (cause) {
      if (listGeneration.current !== generation) return;
      settle();
      throw cause;
    }
    if (listGeneration.current !== generation) return;
    settle();
    setProfiles(uniqueProfiles([...named.profiles, ...page.profiles]));
    setNextOffset(page.nextOffset);
  }, []);
  const loadFirstPage = useCallback((): void => {
    setError(null);
    void load().catch((cause: unknown) => {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError)
        setError({
          ...inlineFailure(appError, LOAD_FAILED),
          failedLoad: true,
          origin: PAGE,
        });
    });
  }, [load]);
  useEffect(() => {
    loadFirstPage();
  }, [loadFirstPage]);
  const renameSource = useRef<{
    profileId: string | undefined;
    name: string;
  }>({ profileId: undefined, name: '' });
  const selectedProfileId = selected?.profileId;
  const selectedName = selected?.displayName ?? '';
  useEffect(() => {
    const shown = renameSource.current;
    renameSource.current = { profileId: selectedProfileId, name: selectedName };
    setRename((draft) =>
      shown.profileId === selectedProfileId &&
      draft !== shown.name &&
      draft.trim() !== selectedName
        ? draft
        : selectedName,
    );
    setPreview(undefined);
  }, [selectedProfileId, selectedName]);
  const run = async (
    operation: () => Promise<void>,
    failureSentence: string,
    origin: FailureOrigin = PAGE,
    failedLoad = false,
  ): Promise<void> => {
    setBusy(true);
    setError(null);
    setNotice('');
    try {
      await operation();
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError)
        setError({
          ...inlineFailure(appError, failureSentence),
          failedLoad,
          origin,
        });
    } finally {
      setBusy(false);
    }
  };
  const loadMore = (): void => {
    if (settledGeneration !== listGeneration.current) return;
    if (loading || nextOffset === undefined) return;
    const generation = listGeneration.current;
    setLoading(true);
    void run(async () => {
      const shown = new Set(profiles.map((profile) => profile.profileId));
      const added: BrowserProfileRecord[] = [];
      const read: BrowserProfileRecord[] = [];
      let offset: number | undefined = nextOffset;
      try {
        for (
          let pages = 0;
          offset !== undefined && added.length === 0 && pages < MAX_PAGES;
          pages++
        ) {
          const page = await window.api.browser.profiles.list({ offset });
          if (listGeneration.current !== generation) return;
          read.push(...page.profiles);
          added.push(...page.profiles.filter((p) => !shown.has(p.profileId)));
          offset = page.nextOffset === offset ? undefined : page.nextOffset;
        }
      } catch (cause) {
        if (listGeneration.current !== generation) return;
        setLoading(false);
        throw cause;
      }
      setLoading(false);
      setProfiles((current) => uniqueProfiles([...current, ...read]));
      setNextOffset(offset);
      if (added.some((profile) => profile.kind === 'task')) setTasksOpen(true);
    }, "Couldn't load more profiles.");
  };
  const update = (patch: BrowserProfilePatch): void => {
    if (!selected) return;
    void run(
      async () => {
        const updated = await window.api.browser.profiles.update({
          operationId: crypto.randomUUID(),
          profileId: selected.profileId,
          expectedMetadataRevision: selected.metadataRevision,
          patch,
        });
        setProfiles((current) =>
          current.map((profile) =>
            profile.profileId === updated.profileId ? updated : profile,
          ),
        );
      },
      "Couldn't update this profile.",
      { kind: 'profile', profileId: selected.profileId },
    );
  };
  const refreshOpenProfile = (profileId: string): void => {
    void run(
      async () => {
        const generation = listGeneration.current;
        let current: BrowserProfileRecord;
        try {
          current = await window.api.browser.profiles.get({ profileId });
        } catch (cause) {
          if (listGeneration.current !== generation) return;
          if (profileFailureCode(cause) !== 'profile_unavailable') throw cause;
          if (selectedIdRef.current === profileId) select(undefined);
          await load();
          return;
        }
        if (listGeneration.current !== generation) return;
        setProfiles((list) =>
          list.map((profile) =>
            profile.profileId === current.profileId ? current : profile,
          ),
        );
      },
      LOAD_FAILED,
      { kind: 'profile', profileId },
      true,
    );
  };
  const askDelete = (profile: BrowserProfileRecord): void => {
    void run(
      async () => {
        const epoch = selectionEpoch.current;
        const result = await window.api.browser.profiles.previewDelete({
          profileId: profile.profileId,
          expectedMetadataRevision: profile.metadataRevision,
        });
        if (
          epoch === selectionEpoch.current &&
          selectedIdRef.current === profile.profileId &&
          result.profileId === profile.profileId
        )
          setPreview({
            ...result,
            selectionEpoch: epoch,
            displayName: profile.displayName,
          });
      },
      "Couldn't check what deleting this profile removes.",
      { kind: 'profile', profileId: profile.profileId },
    );
  };
  const onRowAction = (
    profile: BrowserProfileRecord,
    action: BrowserProfileRowAction,
  ): void => {
    select(profile.profileId);
    if (action === 'rename') setRename(profile.displayName);
    if (action !== 'details')
      setRequested({ profileId: profile.profileId, action });
  };
  const takeRequest = useEffectEvent((): void => {
    if (!requested) return;
    setRequested(undefined);
    if (selected?.profileId !== requested.profileId) return;
    if (requested.action === 'rename') {
      renameField.current?.focus();
      renameField.current?.select();
    } else askDelete(selected);
  });
  useEffect(() => {
    takeRequest();
  }, [requested]);
  const openCreate = (): void => {
    dismissDialogFailure();
    setCreating(true);
  };
  const closeCreate = (): void => {
    setCreating(false);
    setName('');
    dismissDialogFailure();
  };
  const createProfile = (): void => {
    void run(
      async () => {
        const profile = await window.api.browser.profiles.create({
          operationId: crypto.randomUUID(),
          input: { displayName: name },
        });
        setProfiles((current) => [...current, profile]);
        closeCreate();
      },
      "Couldn't create the profile.",
      CREATE_DIALOG,
    );
  };
  const moreProfiles = (
    <SettingsRow
      label="More profiles"
      control={
        <Button
          size="compact"
          variant="secondary"
          disabled={loading || firstPagePending}
          onClick={loadMore}
        >
          Load more
        </Button>
      }
    />
  );
  return (
    <>
      <SettingsSection ariaLabel="Browser" dataTestId="settings-browser">
        <SettingsGroup>{children}</SettingsGroup>
      </SettingsSection>
      <SettingsSection
        title="Shared profiles"
        description="Stay logged in across every task that uses the same profile."
        dataTestId="browser-profiles-settings"
      >
        <DesktopErrorBanner
          errorSource="browser-profiles-error"
          className=""
          error={pageError?.error}
          {...(pageError?.details === undefined
            ? {}
            : { details: pageError.details })}
          {...(pageError?.failedLoad
            ? { onRetry: loadFirstPage }
            : {
                secondaryAction: (
                  <NoticeButton onClick={loadFirstPage}>
                    Refresh profiles
                  </NoticeButton>
                ),
              })}
          testId="browser-profiles-error"
        />
        {notice && <Notice intent="neutral">{notice}</Notice>}
        {cleanup.length > 0 && (
          <Notice
            intent="attention"
            data-testid="browser-profile-cleanup-jobs"
            title={`${cleanup.length} retired ${cleanup.length === 1 ? 'store' : 'stores'} pending cleanup`}
            detail={summarizeCleanup(cleanup)}
            actions={
              <NoticeButton
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await window.api.browser.profiles.retryCleanup();
                    await refreshCleanup();
                  }, "Couldn't clean up the retired browser data.")
                }
              >
                Try again
              </NoticeButton>
            }
          >
            Browser data from deleted or reset profiles is still on disk.
          </Notice>
        )}
        <BrowserSharedProfileSwitch shared={shared} disabled={busy} />
        <SettingsGroup>
          {named.map((profile) => (
            <BrowserProfileRow
              key={profile.profileId}
              profile={profile}
              meta={
                sharedProfileStartsNewTasks(shared.state, profile.profileId)
                  ? { text: 'New tasks start here', mono: false }
                  : rowLabel(profile, projects, colliding)
              }
              disabled={busy}
              onOpen={() => select(profile.profileId)}
              onAction={(action) => onRowAction(profile, action)}
            />
          ))}
          {loading && profiles.length === 0 && (
            <SettingsLoading rows={2} dataTestId="browser-profiles-loading" />
          )}
          <SettingsAddRow
            label="Add profile"
            disabled={busy}
            data-testid="browser-profile-new"
            onClick={openCreate}
          />
        </SettingsGroup>
        {tasks.length > 0 && (
          <Disclosure
            open={tasksOpen}
            onOpenChange={setTasksOpen}
            label={`Task-only profiles (${tasks.length}${nextOffset === undefined ? '' : '+'})`}
            dataTestId="browser-profile-task-section"
          >
            <p className="text-s text-pretty fg-secondary">
              Each task keeps its own logins here, removed when the task is
              archived.
            </p>
            <SettingsGroup>
              {tasks.map((profile) => (
                <BrowserProfileRow
                  key={profile.profileId}
                  profile={profile}
                  meta={rowLabel(profile, projects, colliding)}
                  disabled={busy}
                  onOpen={() => select(profile.profileId)}
                  onAction={(action) => onRowAction(profile, action)}
                />
              ))}
            </SettingsGroup>
          </Disclosure>
        )}
        {nextOffset !== undefined && (
          <SettingsGroup>{moreProfiles}</SettingsGroup>
        )}
      </SettingsSection>
      {creating && (
        <DialogModal
          title="Add a profile"
          maxWidth="sm"
          closeOnBackdrop
          onClose={closeCreate}
          dataTestId="browser-profile-new-dialog"
          footer={
            <>
              <Button size="compact" onClick={closeCreate}>
                Cancel
              </Button>
              <Button
                size="compact"
                variant="primary"
                data-testid="browser-profile-create"
                disabled={busy || !name.trim()}
                onClick={createProfile}
              >
                Add profile
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-4">
            <DesktopErrorBanner
              errorSource="browser-profiles-error"
              className=""
              error={createDialogError?.error}
              {...(createDialogError?.details === undefined
                ? {}
                : { details: createDialogError.details })}
              testId="browser-profile-new-error"
            />
            <FormField label="Name">
              {(control) => (
                <SettingsTextField
                  {...control}
                  width="full"
                  data-testid="browser-profile-new-name"
                  maxLength={100}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && name.trim() && !busy) {
                      event.preventDefault();
                      createProfile();
                    }
                  }}
                  placeholder="Personal or Work"
                />
              )}
            </FormField>
          </div>
        </DialogModal>
      )}
      {selected && (
        <DialogModal
          title={profileTitle(selected)}
          subtitle={profileSummary(selected, projects)}
          maxWidth="xl"
          onClose={() => select(undefined)}
          dataTestId="browser-profile-details"
        >
          <div className="flex flex-col gap-6">
            <DesktopErrorBanner
              errorSource="browser-profiles-error"
              className=""
              error={profileDialogError?.error}
              {...(profileDialogError?.details === undefined
                ? {}
                : { details: profileDialogError.details })}
              {...(profileDialogError?.failedLoad
                ? {
                    onRetry: (): void => refreshOpenProfile(selected.profileId),
                  }
                : {
                    secondaryAction: (
                      <NoticeButton
                        onClick={() => refreshOpenProfile(selected.profileId)}
                      >
                        Refresh profiles
                      </NoticeButton>
                    ),
                  })}
              testId="browser-profile-details-error"
            />
            <SettingsSection ariaLabel="Profile settings">
              <SettingsGroup>
                {selected.kind === 'named' && (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      update({ displayName: rename });
                    }}
                  >
                    <SettingsRow
                      label="Name"
                      htmlFor="browser-profile-rename"
                      control={
                        <>
                          <SettingsTextField
                            ref={renameField}
                            id="browser-profile-rename"
                            width="wide"
                            aria-label="Profile name"
                            value={rename}
                            maxLength={100}
                            onChange={(event) => setRename(event.target.value)}
                          />
                          <Button
                            size="compact"
                            type="submit"
                            variant="secondary"
                            disabled={busy || !rename.trim()}
                          >
                            Rename
                          </Button>
                        </>
                      }
                    />
                  </form>
                )}
                {selected.kind === 'named' && (
                  <SettingsRow
                    label="Color"
                    control={
                      <ColorSwatchPicker
                        value={selected.color}
                        disabled={busy}
                        testId="browser-profile-color-swatches"
                        label="Profile color"
                        onChange={(color) => update({ color })}
                      />
                    }
                  />
                )}
                <BrowserProfilePermissions
                  task={selected.kind === 'task'}
                  allowEnable={selected.agentPermissions.allowEnable}
                  allowClear={selected.agentPermissions.allowClear}
                  disabled={busy}
                  onEnableChange={(allowEnable) => update({ allowEnable })}
                  onClearChange={(allowClear) => update({ allowClear })}
                />
                {selected.kind === 'named' && (
                  <SettingsRow
                    label="Delete profile"
                    description="Removes it with its logins and site data."
                    control={
                      <Button
                        size="compact"
                        ref={deleteTrigger}
                        variant="destructive"
                        data-testid="browser-profile-delete"
                        disabled={busy}
                        onClick={() => askDelete(selected)}
                      >
                        Delete profile
                      </Button>
                    }
                  />
                )}
                {activePreview && (
                  <ConfirmDialog
                    dataTestId="browser-profile-delete-preview"
                    confirmTestId="browser-profile-confirm-delete"
                    cancelTestId="browser-profile-cancel-delete"
                    title={`Delete “${activePreview.displayName}” and its browser data?`}
                    message={`Open pages will close and unsaved changes will be lost.${
                      activePreview.tabs.length > 0
                        ? ` ${activePreview.tabs.length} saved ${activePreview.tabs.length === 1 ? 'tab becomes' : 'tabs become'} unavailable.`
                        : ''
                    }${
                      activePreview.defaults.length > 0
                        ? ` ${activePreview.defaults.length} task ${activePreview.defaults.length === 1 ? 'default needs' : 'defaults need'} another profile.`
                        : ''
                    }`}
                    confirmLabel="Delete profile"
                    destructive
                    busy={busy}
                    errorMessage={inlineFailureText(profileDialogError)}
                    errorRecordingDisabled
                    {...(profileDialogError?.details === undefined
                      ? {}
                      : { errorDetails: profileDialogError.details })}
                    restoreFocusRef={deleteTrigger}
                    onCancel={dismissDeletePrompt}
                    onConfirm={() =>
                      void run(
                        async () => {
                          if (
                            activePreview.selectionEpoch !==
                              selectionEpoch.current ||
                            activePreview.profileId !== selectedIdRef.current
                          )
                            return;
                          const result =
                            await window.api.browser.profiles.delete({
                              operationId: crypto.randomUUID(),
                              token: activePreview.token,
                            });
                          select(undefined);
                          setPreview(undefined);
                          await load();
                          await refreshCleanup();
                          setNotice(
                            result.cleanupPending
                              ? 'Profile deleted. Storage cleanup is still running.'
                              : 'Profile deleted.',
                          );
                        },
                        "Couldn't delete the profile.",
                        { kind: 'profile', profileId: activePreview.profileId },
                      )
                    }
                  />
                )}
              </SettingsGroup>
            </SettingsSection>
            <BrowserProfileDataSettings
              key={`${selected.profileId}:${selected.storageGeneration}`}
              profile={selected}
              api={window.api.browser.profiles}
              onChanged={refreshSelected}
            />
          </div>
        </DialogModal>
      )}
    </>
  );
}

function BrowserProfileRow({
  profile,
  meta,
  disabled,
  onOpen,
  onAction,
}: {
  readonly profile: BrowserProfileRecord;
  readonly meta: { text: string; mono: boolean };
  readonly disabled: boolean;
  readonly onOpen: () => void;
  readonly onAction: (action: BrowserProfileRowAction) => void;
}): JSX.Element {
  const nameId = useId();
  const scopeId = useId();
  const identityIds = meta.text ? `${nameId} ${scopeId}` : nameId;
  const testId = `browser-profile-row-${profile.profileId}`;
  return (
    <SettingsButtonRow
      trailing="open"
      data-testid={testId}
      {...(meta.text ? { 'aria-labelledby': identityIds } : {})}
      onClick={onOpen}
      label={
        <SettingsMarkLabel
          mark={
            profile.kind === 'named' ? (
              <BrowserProfileDot
                {...(profile.color ? { color: profile.color } : {})}
              />
            ) : (
              <Globe size={16} aria-hidden className="shrink-0 fg-tertiary" />
            )
          }
          title={
            <span
              id={nameId}
              className={`block truncate ${POSTHOG_REPLAY_MASK_CLASS}`}
            >
              {profileTitle(profile)}
            </span>
          }
        />
      }
      meta={<ScopeLabel {...meta} id={scopeId} />}
      {...(profile.kind === 'named'
        ? {
            action: (
              <BrowserProfileRowMenu
                nameIds={identityIds}
                revision={profile.metadataRevision}
                disabled={disabled}
                testIdPrefix={testId}
                onAction={onAction}
              />
            ),
          }
        : {})}
    />
  );
}

function profileTitle(profile: BrowserProfileRecord): string {
  return profile.kind === 'task' ? 'Task-only profile' : profile.displayName;
}

function profileSummary(
  profile: BrowserProfileRecord,
  projects: SidebarItem[],
): string {
  if (profile.kind !== 'task') return 'Shared across tasks.';
  const scope = taskScopeLabel(profile, projects);
  return scope.mono || !scope.text
    ? 'Used by one task.'
    : `Used by one task: ${scope.text}.`;
}

function ScopeLabel({
  text,
  mono,
  id,
}: {
  text: string;
  mono: boolean;
  id?: string;
}): JSX.Element | null {
  if (!text) return null;
  return (
    <span
      id={id}
      className={`max-w-48 shrink-0 truncate text-s fg-tertiary ${mono ? 'font-mono' : ''} ${POSTHOG_REPLAY_MASK_CLASS}`}
    >
      {text}
    </span>
  );
}

function summarizeCleanup(
  jobs: Awaited<
    ReturnType<typeof window.api.browser.profiles.cleanupStatus>
  >['jobs'],
): string {
  const waiting = jobs.filter((job) => job.status === 'pending_restart').length;
  const failures = jobs.filter((job) => job.status === 'failed');
  const parts: string[] = [];
  if (waiting) parts.push(`${waiting} waiting for an app restart`);
  if (failures.length) parts.push(`${failures.length} needing attention`);
  if (!parts.length) return 'Cleanup is queued.';
  const reason = failures.find((job) => job.message)?.message;
  return reason ? `${parts.join(', ')}. ${reason}` : parts.join(', ');
}
