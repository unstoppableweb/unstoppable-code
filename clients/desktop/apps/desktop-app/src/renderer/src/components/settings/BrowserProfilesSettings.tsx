import { Globe } from '@canopy/ui-shared/icons/AppIcons';
import { BrowserProfileDataSettings } from './BrowserProfileDataSettings';
import {
  useCallback,
  useEffect,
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
  profileNameQualifier,
} from '@/lib/browserProfileNames';

/**
 * Readable trailing label for a profile row.
 *
 * Every Task profile is stored with the display name `Task`, so the list needs
 * a second fact to tell two of them apart. Prefer the names the user already
 * knows: the workspace and branch this profile belongs to. Fall back to a
 * short monospaced id only when the owning task is not in the sidebar (an
 * archived worktree, a cowork entry this view cannot resolve); an id is a
 * technical identifier of last resort here, never the primary label.
 *
 * The whole task must resolve for the friendly label to be used. A workspace
 * name on its own is not a label — every archived worktree under one workspace
 * would render the same words, which is exactly the collision this trailing
 * column exists to break. A partial answer falls through to the id.
 *
 * A named profile needs nothing: its name is already unique to the user, and a
 * second column repeating "Named profile" on every row would only compete with
 * it. The detail panel still states the kind for the selected profile.
 */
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

/**
 * The trailing label for one row: the task's scope, or — for the named profile
 * whose name another profile is also using — the short id that tells them
 * apart. Nothing enforces unique names, so two rows can otherwise be identical
 * and there is no way to pick the intended one.
 */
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

/**
 * Where a failed action was started. A dialog covers the page, so a failure
 * started from one shows inside it; anything else shows above the list.
 */
type FailureOrigin =
  | { readonly kind: 'page' }
  | { readonly kind: 'create' }
  | { readonly kind: 'profile'; readonly profileId: string };

const PAGE: FailureOrigin = { kind: 'page' };
const CREATE_DIALOG: FailureOrigin = { kind: 'create' };

const LOAD_FAILED = "Couldn't load browser profiles.";

/** One row a profile: a later page can repeat a profile an earlier one had. */
function uniqueProfiles(
  profiles: readonly BrowserProfileRecord[],
): BrowserProfileRecord[] {
  return Array.from(
    new Map(profiles.map((profile) => [profile.profileId, profile])).values(),
  );
}

/** The code main gives a refused profile command; preload keeps it on the error. */
function profileFailureCode(cause: unknown): unknown {
  return typeof cause === 'object' && cause !== null && 'code' in cause
    ? cause.code
    : undefined;
}

/**
 * Settings › Browser: the rows passed in as their own group, then the
 * Profiles section, a list of every profile and the row that adds one.
 * Picking a profile opens its settings and browser data in a dialog; adding
 * one asks for its name in a dialog.
 */
export function BrowserProfilesSettings({
  children,
}: {
  /** The Browser group's rows above Profiles. */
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
  const [nextOffset, setNextOffset] = useState<number>();
  // Each first-page read starts a new list: it replaces the rows and the
  // offset Load more continues from. A read answers only the list it was
  // asked for, so a late answer for an earlier list is dropped.
  const listGeneration = useRef(0);
  // The first page is being read: Load more waits for it, since the offset
  // on screen belongs to the rows that read replaces.
  const [firstPagePending, setFirstPagePending] = useState(true);
  // The list whose first page answered last: the one on screen.
  const [settledGeneration, setSettledGeneration] = useState(0);
  const [selectedId, setSelectedId] = useState<string>();
  const selectionEpoch = useRef(0);
  const selectedIdRef = useRef<string | undefined>(undefined);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [rename, setRename] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  // A failed load offers Try again; any other failed action keeps the list
  // refresh beside it, since a stale profile is the usual cause.
  const [error, setError] = useState<
    | (InlineFailure & {
        readonly failedLoad: boolean;
        readonly origin: FailureOrigin;
      })
    | null
  >(null);
  // A failure shown in a dialog goes away with that dialog. One that arrived
  // after its dialog closed is above the list until the next dialog opens.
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
  // The delete button is disabled while the preview loads, so the
  // confirmation names it as the place focus returns to when it closes.
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const select = (profileId?: string): void => {
    if (selectedIdRef.current !== profileId) selectionEpoch.current++;
    selectedIdRef.current = profileId;
    setSelectedId(profileId);
    setPreview(undefined);
    dismissDialogFailure();
  };
  useEffect(
    () => (): void => {
      selectionEpoch.current++;
    },
    [],
  );
  const selected = profiles.find((profile) => profile.profileId === selectedId);
  // One place per failure: the open dialog an action was started from, or
  // the page when that dialog is no longer open.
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
      // A list read again since then has this profile as it is now, so
      // neither this read's answer nor its failure is applied.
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

  // Reads the first page, replacing the list. Reading it again (the page
  // coming back into view, a refresh) keeps the rows on screen meanwhile.
  const load = useCallback(async (): Promise<void> => {
    listGeneration.current += 1;
    const generation = listGeneration.current;
    setFirstPagePending(true);
    // The rows and offset on screen stand when the read fails, so either
    // answer settles this list. A next page still on its way is dropped when
    // it answers and never clears its own busy state, so this clears it.
    const settle = (): void => {
      setSettledGeneration(generation);
      setFirstPagePending(false);
      setLoading(false);
    };
    let page: BrowserProfilePage;
    try {
      page = await window.api.browser.profiles.list({ offset: 0 });
    } catch (cause) {
      if (listGeneration.current !== generation) return;
      settle();
      throw cause;
    }
    if (listGeneration.current !== generation) return;
    settle();
    setProfiles(uniqueProfiles(page.profiles));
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
  // The stored name the field last showed, to tell a name being typed from
  // one that only mirrors the profile.
  const renameSource = useRef<{
    profileId: string | undefined;
    name: string;
  }>({ profileId: undefined, name: '' });
  const selectedProfileId = selected?.profileId;
  const selectedName = selected?.displayName ?? '';
  useEffect(() => {
    const shown = renameSource.current;
    renameSource.current = { profileId: selectedProfileId, name: selectedName };
    // The same profile read again (a refresh after a failed save) keeps a
    // name the person is typing. A saved name or another profile replaces it.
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
    // Not while the first page is being read again: the offset here is the
    // old rows', and that read replaces whatever this page would add. The
    // generation is compared as drawn, so a press that lands before the
    // refresh is drawn (either end of it) waits too.
    if (settledGeneration !== listGeneration.current) return;
    if (loading || nextOffset === undefined) return;
    const generation = listGeneration.current;
    setLoading(true);
    void run(async () => {
      let page: BrowserProfilePage;
      try {
        page = await window.api.browser.profiles.list({ offset: nextOffset });
      } catch (cause) {
        if (listGeneration.current !== generation) return;
        setLoading(false);
        throw cause;
      }
      if (listGeneration.current !== generation) return;
      setLoading(false);
      setProfiles((current) => uniqueProfiles([...current, ...page.profiles]));
      setNextOffset(page.nextOffset);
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
  // Refresh profiles from a profile's dialog reads that profile again, so a
  // save refused for a changed profile can be tried again: the dialog stays
  // open on what is stored now, with the name being typed. A profile that is
  // gone closes the dialog and reads the list again.
  const refreshOpenProfile = (profileId: string): void => {
    void run(
      async () => {
        const generation = listGeneration.current;
        let current: BrowserProfileRecord;
        try {
          current = await window.api.browser.profiles.get({ profileId });
        } catch (cause) {
          // A list read again since then is the newer news: this read's
          // failure, and a profile it found missing, say nothing about it.
          if (listGeneration.current !== generation) return;
          if (profileFailureCode(cause) !== 'profile_unavailable') throw cause;
          if (selectedIdRef.current === profileId) select(undefined);
          await load();
          return;
        }
        // A list read again since then has this profile as it is now.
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
  return (
    <>
      <SettingsSection ariaLabel="Browser" dataTestId="settings-browser">
        <SettingsGroup>{children}</SettingsGroup>
      </SettingsSection>
      <SettingsSection
        title="Profiles"
        description="Each profile keeps its own sign-ins and site data."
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
        <SettingsGroup>
          {profiles.map((profile) => (
            // Picking a profile opens its settings below; the chosen row
            // carries the checkmark.
            <SettingsButtonRow
              key={profile.profileId}
              trailing="open"
              data-testid={`browser-profile-row-${profile.profileId}`}
              onClick={() => select(profile.profileId)}
              label={
                // The dot sits in the rows' mark column, centered with the
                // plus of Add profile, and every name starts on the same
                // edge. A named profile shows the color the person gave
                // it. A task profile has no color of its own, and a dot
                // beside it reads as a status, so it shows a quiet globe
                // instead of an empty column (Daniil, 2026-11-30).
                <SettingsMarkLabel
                  mark={
                    profile.kind === 'named' ? (
                      <BrowserProfileDot
                        {...(profile.color ? { color: profile.color } : {})}
                      />
                    ) : (
                      <Globe
                        size={16}
                        aria-hidden
                        className="shrink-0 fg-tertiary"
                      />
                    )
                  }
                  title={
                    <span className="block truncate">
                      {profile.displayName}
                    </span>
                  }
                />
              }
              meta={<ScopeLabel {...rowLabel(profile, projects, colliding)} />}
            />
          ))}
          {/* First load only: loading more keeps the listed profiles and
              holds the button until the next page arrives. */}
          {loading && profiles.length === 0 && (
            <SettingsLoading rows={2} dataTestId="browser-profiles-loading" />
          )}
          {nextOffset !== undefined && (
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
          )}
          <SettingsAddRow
            label="Add profile"
            disabled={busy}
            data-testid="browser-profile-new"
            onClick={openCreate}
          />
        </SettingsGroup>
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
        // A profile's settings and data open over the list, so the page
        // stays the list of profiles. Automation scopes both together.
        <DialogModal
          title={selected.displayName}
          subtitle={profileSummary(selected, projects)}
          maxWidth="xl"
          onClose={() => select(undefined)}
          dataTestId="browser-profile-details"
        >
          <div className="flex flex-col gap-6">
            {/* The page's own banner is behind this dialog, so a failed
                change here says so here, with the same recovery. */}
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
                {/* The shared permissions control lays out both agent
                  permissions itself, so together they are one row here. */}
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
                    description="Removes it with its sign-ins and site data."
                    control={
                      <Button
                        size="compact"
                        ref={deleteTrigger}
                        variant="destructive"
                        data-testid="browser-profile-delete"
                        disabled={busy}
                        onClick={() =>
                          void run(
                            async () => {
                              const epoch = selectionEpoch.current;
                              const result =
                                await window.api.browser.profiles.previewDelete(
                                  {
                                    profileId: selected.profileId,
                                    expectedMetadataRevision:
                                      selected.metadataRevision,
                                  },
                                );
                              if (
                                epoch === selectionEpoch.current &&
                                selectedIdRef.current === selected.profileId &&
                                result.profileId === selected.profileId
                              )
                                setPreview({
                                  ...result,
                                  selectionEpoch: epoch,
                                  displayName: selected.displayName,
                                });
                            },
                            "Couldn't check what deleting this profile removes.",
                            { kind: 'profile', profileId: selected.profileId },
                          )
                        }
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
                    // The dialog's banner records this failure.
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

/** One line under a profile's name in its dialog: what the profile is for. */
function profileSummary(
  profile: BrowserProfileRecord,
  projects: SidebarItem[],
): string {
  if (profile.kind !== 'task') return 'Use it in any task.';
  const scope = taskScopeLabel(profile, projects);
  return scope.mono || !scope.text
    ? 'Used by one task.'
    : `Used by one task: ${scope.text}.`;
}

/** Trailing identity for a profile row: a name, or a monospaced id fallback. */
function ScopeLabel({
  text,
  mono,
}: {
  text: string;
  mono: boolean;
}): JSX.Element | null {
  if (!text) return null;
  return (
    <span
      className={`max-w-48 shrink-0 truncate text-s fg-tertiary ${mono ? 'font-mono' : ''}`}
    >
      {text}
    </span>
  );
}

/**
 * One readable line for the pending retired-storage jobs.
 *
 * A failure carries a diagnostic message, and it is the only thing that tells
 * the user why Retry might not work either — a locked file, a missing
 * directory. Counting the failures without saying what went wrong leaves them
 * pressing the same button. One message is enough: the failures in a batch are
 * near-always the same cause, and the notice is a summary line, not a log.
 */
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
