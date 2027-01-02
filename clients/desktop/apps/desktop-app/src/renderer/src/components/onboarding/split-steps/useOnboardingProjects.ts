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
  readonly choosing: boolean;
  readonly folderLimitReached: boolean;
  readonly fresh: ReadonlySet<string>;
  readonly toggle: (id: string) => void;
  readonly allPicked: boolean;
  readonly toggleAll: (() => void) | undefined;
  readonly retry: () => void;
  readonly chooseFolder: () => Promise<string | null>;
  readonly importable: readonly ExternalProjectCandidate[];
  readonly repositoryCount: number;
  readonly searched: boolean;
  readonly finish: (only?: string | null) => OnboardingFinish;
}

const AVATAR_SIZE = 72;

const isOffered = (candidate: ExternalProjectCandidate): boolean =>
  candidate.status === 'available' && !isScratchSession(candidate);

function folderName(path: string): string {
  return (
    path
      .split(/[\\/]/)
      .filter((part) => part !== '')
      .pop() ?? path
  );
}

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

function resolvePick(
  response: ExternalProjectDiscoverResponse,
  folder: string,
  directBefore: ReadonlySet<string>,
): string | undefined {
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
  showing: boolean,
): OnboardingProjects {
  const claude = useClaudeAuthStatus(0, { enabled });
  const codex = useCodexAuthStatus(0, { enabled });
  const [scan, setScan] = useState<ExternalProjectDiscoverResponse | null>(
    null,
  );
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [adding, setAdding] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const roots = useRef<readonly string[]>([]);
  const [folderLimitReached, setFolderLimitReached] = useState(false);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [attempt, setAttempt] = useState(0);
  const shown = useRef(new Set<string>());
  const directShown = useRef<ReadonlySet<string>>(new Set());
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

  const unsettledPicks = useRef<readonly string[]>([]);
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
        const seen = shown.current;
        const first = seen.size === 0;
        const chosen = response.candidates
          .filter(
            (candidate) =>
              roots.current.length > 0 &&
              isDirectPick(candidate) &&
              candidate.status === 'available' &&
              isBulkSelectable(candidate),
          )
          .map((candidate) => candidate.id);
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
  const colors = useRef(new Map<string, string>());
  for (const candidate of offered)
    if (!colors.current.has(candidate.id))
      colors.current.set(
        candidate.id,
        PROJECT_COLORS[colors.current.size % PROJECT_COLORS.length] ??
          PROJECT_COLORS[0],
      );
  const remoteImages = useRemoteImagesAllowed();
  const [avatars, setAvatars] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const avatarLookups = useRef(new Set<string>());
  const avatarQueue = useRef<Promise<void>>(Promise.resolve());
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
          if (!avatarsWanted.current) {
            avatarLookups.current.delete(candidate.id);
            return;
          }
          const image = new Image();
          image.referrerPolicy = 'no-referrer';
          image.onload = (): void =>
            setAvatars((current) => new Map(current).set(candidate.id, url));
          image.src = url;
        } catch (error: unknown) {
          reportClientAppError(error);
        }
      });
    }
  }, [offered, remoteImages, showing]);
  const now = Date.now();
  const projects = offered.map((candidate): OnboardingProjectItem => ({
    id: candidate.id,
    name: candidate.displayName,
    location: shortLocation(candidate.rootPath).replace(/^~[\\/]?/, ''),
    color: colors.current.get(candidate.id),
    avatarUrl: avatars.get(candidate.id) ?? null,
    age: candidate.lastActivityAt
      ? formatCompactAge(candidate.lastActivityAt, now)
      : '',
  }));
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
              if (id === request.current) {
                if (!unsettledPicks.current.includes(folder))
                  unsettledPicks.current = [...unsettledPicks.current, folder];
                setFailed(true);
              }
              return null;
            });
          if (response === null || id !== request.current) return;
          const known = new Set(offered.map((candidate) => candidate.id));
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
        return selectExclusive(current, id, scan?.candidates ?? []);
      const next = new Set(current);
      next.delete(id);
      return next;
    });

  const bulk = bulkSelection(offered);
  const allPicked = bulk.size > 0 && [...bulk].every((id) => picked.has(id));
  const toggleAll =
    bulk.size === 0
      ? undefined
      : (): void =>
          setPicked((current) => {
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
    retry: (): void => {
      if (adding === null) setAttempt((value) => value + 1);
    },
    chooseFolder,
    finish: (only): OnboardingFinish => {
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
