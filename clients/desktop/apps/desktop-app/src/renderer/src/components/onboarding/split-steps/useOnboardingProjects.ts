import { useEffect, useMemo, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  EXTERNAL_PROJECT_MAX_CUSTOM_ROOTS,
  type ExternalProjectCandidate,
  type ExternalProjectDiscoverResponse,
} from '@canopy/desktop-shared/types';
import type {
  OnboardingProjectItem,
  OnboardingProjectScan,
} from '@canopy/ui-shared/components';
import { PROJECT_COLORS } from '@canopy/desktop-shared/constants/project-colors';
import { getGitHubOwnerAvatarUrl } from '@canopy/desktop-shared/lib/github-owner-avatar';
import { formatCompactAge } from '@canopy/ui-shared/lib';
import { shortLocation } from '@/components/import-projects/importProjectsCopy';
import {
  bulkSelection,
  isBulkSelectable,
  isDirectPick,
  orderPickedGroups,
  reconcileSelection,
  selectAllExclusive,
  selectExclusive,
} from '@/components/import-projects/pickedFolders';
import { useClaudeAuthStatus } from '@/hooks/useClaudeAuthStatus';
import { useCodexAuthStatus } from '@/hooks/useCodexAuthStatus';
import { useRemoteImagesAllowed } from '@/lib/remote-image';
import {
  createFirstRunImportVisit,
  providerConnection,
  UNKNOWN_IMPORT_SCAN,
  type ImportScanState,
} from '@/lib/projectImportTelemetry';
import {
  activityMs,
  initialSelection,
  isRecent,
  isScratchSession,
} from '../first-run-import';
import type { OnboardingFinish } from './onboardingImports';

export interface OnboardingProjects {
  readonly scan: OnboardingProjectScan;
  readonly projects: readonly OnboardingProjectItem[];
  readonly picked: ReadonlySet<string>;
  readonly adding: string | null;
  /**
   * A folder is being chosen or checked, from opening the picker until its
   * search returns: the step can't finish yet, or the folder would be left
   * out of what is added.
   */
  readonly choosing: boolean;
  /**
   * As many folders are chosen as one search checks: the step offers no
   * more, rather than take one that would never be searched.
   */
  readonly folderLimitReached: boolean;
  readonly fresh: ReadonlySet<string>;
  readonly toggle: (id: string) => void;
  /**
   * Every project `Select all` picks is picked: it then drops them all,
   * otherwise it picks them all.
   */
  readonly allPicked: boolean;
  /** Absent when Select all would pick nothing. */
  readonly toggleAll: (() => void) | undefined;
  readonly retry: () => void;
  /**
   * Opens the folder chooser and searches the folder chosen. Resolves to
   * the listed project it became, picked, or `null` when nothing was chosen
   * or it can't be picked as a whole.
   */
  readonly chooseFolder: () => Promise<string | null>;
  /**
   * The projects that can be added as they are, most recent first: what
   * the first-job step's project question offers (CAN-10444).
   */
  readonly importable: readonly ExternalProjectCandidate[];
  /** Repositories the search found, added or not: a developer signal. */
  readonly repositoryCount: number;
  /**
   * The search has answered, or failed: what it found is known, so the
   * first-job step can choose its jobs.
   */
  readonly searched: boolean;
  /**
   * What the last step hands to the app once the dialog closes: the picked
   * projects, or only the project `only` names (the first-job step's tour;
   * `null` adds none).
   */
  readonly finish: (only?: string | null) => OnboardingFinish;
}

/** The avatar's pixel width: 2x the list's 36px project tile. */
const AVATAR_SIZE = 72;

const isOffered = (candidate: ExternalProjectCandidate): boolean =>
  candidate.status === 'available' && !isScratchSession(candidate);

/** A folder's own name, for its row while it is checked. */
function folderName(path: string): string {
  return (
    path
      .split(/[\\/]/)
      .filter((part) => part !== '')
      .pop() ?? path
  );
}

/**
 * The projects step's data, by first run's rules (`first-run-import`): the
 * projects other tools have worked in, recent ones picked, and folders the
 * person chooses by hand. Lives for the whole flow, so the search runs once
 * and picks survive going back a step. Off (`enabled` false), as for the Git
 * step alone, it neither searches nor counts a visit.
 */
/**
 * The listed project a chosen folder resolves to: a folder inside a
 * repository, or one of its linked worktrees, is found as that repository,
 * so it is the listed folder that holds the choice most closely.
 */
function closestPick(
  candidates: readonly ExternalProjectCandidate[],
  folder: string,
): string | undefined {
  const holds = (root: string): boolean =>
    folder === root ||
    folder.startsWith(`${root}/`) ||
    folder.startsWith(`${root}\\`);
  return candidates
    .filter(isDirectPick)
    .flatMap((candidate) =>
      [candidate.rootPath, ...candidate.linkedWorktreePaths]
        .filter(holds)
        .map((root) => ({ id: candidate.id, depth: root.length })),
    )
    .sort((a, b) => b.depth - a.depth)[0]?.id;
}

/**
 * The listed project a chosen folder became. Discovery reports a folder at
 * its real path, so one reached through a symlink holds no listed path;
 * it is then the one project this search first reports as chosen by hand.
 */
function resolvePick(
  response: ExternalProjectDiscoverResponse,
  folder: string,
  directBefore: ReadonlySet<string>,
): string | undefined {
  // Main resolved the folder by its real path (a symlink, a folder inside a
  // repository); its answer wins. An older host sends none.
  const resolved = response.customRootCandidateIds?.[folder];
  if (resolved !== undefined) return resolved;
  const { candidates } = response;
  const holding = closestPick(candidates, folder);
  if (holding !== undefined) return holding;
  const newlyDirect = candidates.filter(
    (candidate) => isDirectPick(candidate) && !directBefore.has(candidate.id),
  );
  return newlyDirect.length === 1 ? newlyDirect[0]?.id : undefined;
}

/** The listed projects several chosen folders became, each once. */
function resolvePicks(
  response: ExternalProjectDiscoverResponse,
  folders: readonly string[],
  directBefore: ReadonlySet<string>,
): readonly string[] {
  const ids = folders
    .map((folder) => resolvePick(response, folder, directBefore))
    .filter((id): id is string => id !== undefined);
  return [...new Set(ids)];
}

/**
 * The chosen projects a search can pick: a folder found as chosen by hand
 * that is free to import and is picked as a whole, not one whose nested
 * repositories wait for a choice (`isBulkSelectable`).
 */
function pickableChoices(
  response: ExternalProjectDiscoverResponse,
  ids: readonly string[],
): readonly string[] {
  return ids.filter((id) => {
    const candidate = response.candidates.find((entry) => entry.id === id);
    return (
      candidate !== undefined &&
      isDirectPick(candidate) &&
      candidate.status === 'available' &&
      isBulkSelectable(candidate)
    );
  });
}

/**
 * Each chosen folder wins over a repository it sits in or holds, as a press
 * on its row would, in the order they were chosen, so a later one wins over
 * an earlier one.
 */
function preferChosen(
  selection: ReadonlySet<string>,
  chosenIds: readonly string[],
  candidates: readonly ExternalProjectCandidate[],
): ReadonlySet<string> {
  return chosenIds.reduce<ReadonlySet<string>>(
    (current, chosen) => selectExclusive(current, chosen, candidates),
    selection,
  );
}

const directPickIds = (
  response: ExternalProjectDiscoverResponse,
): ReadonlySet<string> =>
  new Set(response.candidates.filter(isDirectPick).map(({ id }) => id));

export function useOnboardingProjects(
  enabled: boolean,
  /**
   * The projects step is on screen: GitHub owner avatars are looked up
   * only then, so nothing is asked of GitHub for a step not reached.
   */
  showing: boolean,
): OnboardingProjects {
  // Only once enabled (the terms and Git are behind): before, no account
  // status is read for this step.
  const claude = useClaudeAuthStatus(0, { enabled });
  const codex = useCodexAuthStatus(0, { enabled });
  const [scan, setScan] = useState<ExternalProjectDiscoverResponse | null>(
    null,
  );
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [adding, setAdding] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  // Every folder chosen by hand. Each search sends all of them, so a later
  // search (another folder, Try again) keeps what the earlier ones found.
  const roots = useRef<readonly string[]>([]);
  const [folderLimitReached, setFolderLimitReached] = useState(false);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [attempt, setAttempt] = useState(0);
  // Every project a search has shown, so a later search picks only new ones.
  const shown = useRef(new Set<string>());
  // The projects the last search shown reports as chosen by hand.
  const directShown = useRef<ReadonlySet<string>>(new Set());
  // Latest request wins: a slower earlier search never replaces a newer one.
  const request = useRef(0);
  const [visit] = useState(createFirstRunImportVisit);
  const connections = {
    claude: providerConnection(claude),
    codex: providerConnection(codex),
  };
  const begun = useRef(false);
  useEffect(() => {
    if (!enabled || begun.current || claude === null || codex === null) return;
    begun.current = true;
    visit.begin({
      claude: providerConnection(claude),
      codex: providerConnection(codex),
    });
  }, [enabled, claude, codex, visit]);

  // Folders chosen whose search failed, each picked by the next search
  // that succeeds (Try again, or choosing another folder).
  const unsettledPicks = useRef<readonly string[]>([]);
  // Try again is searching: like a folder being checked, the step can't
  // finish until it answers, or what it finds would be left out.
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const id = ++request.current;
    setFailed(false);
    setRetrying(attempt > 0);
    void window.api.externalProjects
      .discover(
        roots.current.length > 0 ? { customRoots: [...roots.current] } : {},
      )
      .then((response) => {
        if (id !== request.current) return;
        const initial = initialSelection(
          response,
          (candidate) => !isScratchSession(candidate) && isRecent(candidate),
        );
        // A search again (Try again) keeps what the person chose: the
        // default picks apply only to projects no earlier search showed.
        const seen = shown.current;
        const first = seen.size === 0;
        // A folder the person chose, found for the first time now (its
        // first search failed), is picked as a direct pick is, recent or not.
        const chosen = response.candidates
          .filter(
            (candidate) =>
              roots.current.length > 0 &&
              isDirectPick(candidate) &&
              candidate.status === 'available' &&
              isBulkSelectable(candidate),
          )
          .map((candidate) => candidate.id);
        // Folders chosen while their search failed are picked now, even when
        // their projects were already listed unpicked, as their own searches
        // would.
        // They follow a folder pick's rules: only one picked as a whole, and
        // each wins over a repository it sits in or holds.
        const repicked = pickableChoices(
          response,
          resolvePicks(response, unsettledPicks.current, directShown.current),
        );
        unsettledPicks.current = [];
        const fresh = [
          ...[...initial, ...chosen].filter((id) => !seen.has(id)),
          ...repicked,
        ];
        for (const candidate of response.candidates) seen.add(candidate.id);
        directShown.current = directPickIds(response);
        setScan(response);
        setRetrying(false);
        setPicked((current) =>
          preferChosen(
            first && current.size === 0
              ? new Set([...initial, ...chosen])
              : reconcileSelection(
                  [...current, ...fresh],
                  response.candidates,
                  (candidate) => candidate.status === 'available',
                ),
            repicked,
            response.candidates,
          ),
        );
      })
      .catch((error: unknown) => {
        if (id !== request.current) return;
        reportClientAppError(error);
        setRetrying(false);
        setFailed(true);
      });
  }, [enabled, attempt]);

  const offered = useMemo(
    () =>
      orderPickedGroups(
        (scan?.candidates ?? []).filter(isOffered),
        (a, b) =>
          activityMs(b.lastActivityAt) - activityMs(a.lastActivityAt) ||
          a.displayName.localeCompare(b.displayName) ||
          a.rootPath.localeCompare(b.rootPath),
      ),
    [scan],
  );
  // Each project gets its color as it turns up, the next in the palette, so
  // neighbors differ; adding it keeps that color (`finishOnboarding`).
  const colors = useRef(new Map<string, string>());
  for (const candidate of offered)
    if (!colors.current.has(candidate.id))
      colors.current.set(
        candidate.id,
        PROJECT_COLORS[colors.current.size % PROJECT_COLORS.length] ??
          PROJECT_COLORS[0],
      );
  // A repository on GitHub shows its owner's avatar, as its sidebar badge
  // will once added (`ProjectIcon`). Each origin is read once, one after
  // another so a long list never fans out Git; a project with no origin, or
  // one elsewhere, keeps its tile. Not in a local-only build, which loads no
  // remote images.
  const remoteImages = useRemoteImagesAllowed();
  const [avatars, setAvatars] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const avatarLookups = useRef(new Set<string>());
  const avatarQueue = useRef<Promise<void>>(Promise.resolve());
  // Read by queued lookups as they start: leaving the step stops the rest.
  const avatarsWanted = useRef(showing);
  avatarsWanted.current = showing;
  useEffect(
    () => (): void => {
      avatarsWanted.current = false;
    },
    [],
  );
  useEffect(() => {
    if (!remoteImages || !showing) return;
    for (const candidate of offered) {
      if (candidate.kind !== 'git' || avatarLookups.current.has(candidate.id))
        continue;
      avatarLookups.current.add(candidate.id);
      avatarQueue.current = avatarQueue.current.then(async () => {
        if (!avatarsWanted.current) {
          // Left the step first: looked up again when it is shown again.
          avatarLookups.current.delete(candidate.id);
          return;
        }
        try {
          const { remoteUrl } = await window.api.getRemoteUrl({
            repoPath: candidate.rootPath,
          });
          const url = remoteUrl
            ? getGitHubOwnerAvatarUrl(remoteUrl, AVATAR_SIZE)
            : null;
          if (url === null) return;
          // Closed or left while the origin was read: nothing is asked of
          // GitHub, and it is looked up again if the step is shown again.
          if (!avatarsWanted.current) {
            avatarLookups.current.delete(candidate.id);
            return;
          }
          // Shown only once it has loaded, so the tile is never swapped
          // for an empty box; an avatar that fails leaves the tile.
          const image = new Image();
          image.referrerPolicy = 'no-referrer';
          image.onload = (): void =>
            setAvatars((current) => new Map(current).set(candidate.id, url));
          image.src = url;
        } catch (error: unknown) {
          // The tile stays as it is; the reason is recorded.
          reportClientAppError(error);
        }
      });
    }
  }, [offered, remoteImages, showing]);
  const now = Date.now();
  const projects = offered.map(
    (candidate): OnboardingProjectItem => ({
      id: candidate.id,
      name: candidate.displayName,
      // From the home folder, without its `~/`: `code/storefront`.
      location: shortLocation(candidate.rootPath).replace(/^~[\\/]?/, ''),
      color: colors.current.get(candidate.id),
      avatarUrl: avatars.get(candidate.id) ?? null,
      age: candidate.lastActivityAt
        ? formatCompactAge(candidate.lastActivityAt, now)
        : '',
    }),
  );
  const state: OnboardingProjectScan = failed
    ? 'failed'
    : scan === null
      ? 'scanning'
      : offered.length > 0
        ? 'found'
        : 'none';
  const scanState: ImportScanState = scan
    ? { kind: 'completed', scan, found: offered }
    : failed
      ? { kind: 'failed' }
      : UNKNOWN_IMPORT_SCAN;

  const chooseFolder = (): Promise<string | null> => {
    if (adding !== null || choosing || folderLimitReached)
      return Promise.resolve(null);
    setChoosing(true);
    let chosenProject: string | null = null;
    return window.api.externalProjects
      .pickFolder()
      .then(async (folder) => {
        if (!folder) return;
        const id = ++request.current;
        // This search checks every folder Try again would, so it takes over
        // from one still running.
        setRetrying(false);
        visit.markPickedFolder();
        const name = folderName(folder);
        setAdding(name);
        if (!roots.current.includes(folder))
          roots.current = [...roots.current, folder];
        if (roots.current.length >= EXTERNAL_PROJECT_MAX_CUSTOM_ROOTS)
          setFolderLimitReached(true);
        try {
          const response = await window.api.externalProjects
            .discover({ customRoots: [...roots.current] })
            .catch((error: unknown): null => {
              reportClientAppError(error);
              // Shown as the search failing, with Try again, which searches
              // again with every folder chosen so far, this one included;
              // that search picks this folder's project as this one would.
              if (id === request.current) {
                if (!unsettledPicks.current.includes(folder))
                  unsettledPicks.current = [...unsettledPicks.current, folder];
                setFailed(true);
              }
              return null;
            });
          if (response === null || id !== request.current) return;
          const known = new Set(offered.map((candidate) => candidate.id));
          // The folder just picked joins what is already picked: only picks
          // new to this search are added, so folders picked before keep
          // whatever the person chose for them;
          // repositories found inside it wait for a choice, as on the
          // first-run page.
          // The folder chosen just now is picked even when it was already
          // listed unpicked: choosing it is the person picking it. So is
          // each folder chosen earlier whose search failed, this search
          // being the first to answer for it.
          const earlier = resolvePicks(
            response,
            unsettledPicks.current.filter((root) => root !== folder),
            directShown.current,
          );
          unsettledPicks.current = [];
          const chosenId = resolvePick(response, folder, directShown.current);
          const chosenIds = pickableChoices(response, [
            ...earlier,
            ...(chosenId === undefined ? [] : [chosenId]),
          ]);
          if (chosenId !== undefined && chosenIds.includes(chosenId))
            chosenProject = chosenId;
          const direct = response.candidates
            .filter(
              (candidate) =>
                isDirectPick(candidate) &&
                (!known.has(candidate.id) ||
                  chosenIds.includes(candidate.id)) &&
                candidate.status === 'available' &&
                isBulkSelectable(candidate),
            )
            .map((candidate) => candidate.id);
          // A folder picked before the first search answered: this search
          // is the first to show anything, so the default picks (recent
          // projects) apply here, as they would have there.
          const defaults =
            shown.current.size === 0
              ? initialSelection(
                  response,
                  (candidate) =>
                    !isScratchSession(candidate) && isRecent(candidate),
                )
              : [];
          for (const candidate of response.candidates)
            shown.current.add(candidate.id);
          directShown.current = directPickIds(response);
          setScan(response);
          setFailed(false);
          setPicked((current) => {
            const reconciled = reconcileSelection(
              [...current, ...defaults, ...direct],
              response.candidates,
              (candidate) => candidate.status === 'available',
            );
            // The one chosen just now goes last, so it wins over an earlier one.
            return preferChosen(reconciled, chosenIds, response.candidates);
          });
          setFresh(
            new Set(
              response.candidates
                .filter((candidate) => isOffered(candidate))
                .map((candidate) => candidate.id)
                .filter((candidateId) => !known.has(candidateId)),
            ),
          );
        } finally {
          // Whichever search wins, this folder's check is over.
          setAdding((current) => (current === name ? null : current));
        }
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
      })
      .finally(() => setChoosing(false))
      .then(() => chosenProject);
  };

  const toggle = (id: string): void =>
    setPicked((current) => {
      if (!current.has(id))
        // A folder and the repositories found in it are exclusive.
        return selectExclusive(current, id, scan?.candidates ?? []);
      const next = new Set(current);
      next.delete(id);
      return next;
    });

  // As the first-run page's Select all: folders holding repositories and
  // uncertain picks are left to a press of their own.
  const bulk = bulkSelection(offered);
  const allPicked = bulk.size > 0 && [...bulk].every((id) => picked.has(id));
  const toggleAll =
    bulk.size === 0
      ? undefined
      : (): void =>
          setPicked((current) => {
            // From `current`, not the render's `allPicked`: two queued presses
            // must not take the same branch.
            if (![...bulk].every((id) => current.has(id)))
              return selectAllExclusive(current, bulk, scan?.candidates ?? []);
            const next = new Set(current);
            for (const id of bulk) next.delete(id);
            return next;
          });

  const importable = useMemo(
    () =>
      offered
        .filter(isBulkSelectable)
        .sort(
          (a, b) =>
            activityMs(b.lastActivityAt) - activityMs(a.lastActivityAt) ||
            a.displayName.localeCompare(b.displayName),
        ),
    [offered],
  );
  const repositoryCount =
    scan?.candidates.filter((candidate) => candidate.kind === 'git').length ??
    0;

  return {
    scan: state,
    projects,
    importable,
    repositoryCount,
    searched: scan !== null || failed,
    picked,
    adding,
    choosing: choosing || retrying,
    folderLimitReached,
    fresh,
    toggle,
    allPicked,
    toggleAll,
    // Not while a folder is checked: its search would be overtaken.
    retry: (): void => {
      if (adding === null) setAttempt((value) => value + 1);
    },
    chooseFolder,
    finish: (only): OnboardingFinish => {
      // The agents step, always passed on the way to Done, shows the
      // account row and its AI Credits offer (as the first-run page does).
      visit.markCreditsOffered();
      return {
        scan,
        picked: offered.filter((candidate) =>
          only === undefined ? picked.has(candidate.id) : candidate.id === only,
        ),
        colors: colors.current,
        scanState,
        connections,
        visit,
      };
    },
  };
}
