'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  LINEAR_PREVIEW_CACHE_LIMITS,
  issueCatalogKey,
  issueEpochOf,
  issueKeyCatalogOf,
  issuePreviewKey,
  issuePreviewViewOf,
  issueTitleSlot,
  useCapabilities,
  useLinearPreviewStore,
  type LinearPreviewStoreState,
  type ReferencePreviewView,
  type ReferenceTitleSlot,
} from '@canopy/app-state';
import {
  LINEAR_ISSUE_TRACKER,
  type IssueTrackerProviderDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  AUTOMATIC_ISSUE_TRACKER_CHOICE,
  isPlainIssueKeyToken,
  LINEAR_ISSUE_KEY_TOKEN,
  parseIssueChipLink,
  resolveIssueReference,
  type IssuePreviewData,
  type IssueReferenceResolution,
  type IssueReferenceRequest,
  type IssueReferenceShape,
  type IssueTrackerChoice,
} from '@canopy/protocol/reference-previews';
import { LinearIcon } from '@canopy/ui-shared/icons/AppIcons';

export type IssuePreviewView = ReferencePreviewView<IssuePreviewData>;

export interface IssueKeyCatalog {
  readonly keys: ReadonlySet<string> | null;
  readonly connected: boolean;
  readonly pending: boolean;
}

export interface IssueReferenceIconProps {
  readonly 'aria-hidden'?: boolean | 'true' | 'false';
  readonly className?: string;
  readonly exactSize?: boolean;
}

export interface IssueReferenceTracker extends IssueReferenceShape {
  readonly label: string;
  readonly Icon: ComponentType<IssueReferenceIconProps>;
  readonly keyPrefixOf: (key: string) => string | null;
  readonly freshMs: number;
  readonly titleSlot: (
    view: IssuePreviewView | undefined,
  ) => ReferenceTitleSlot;
  readonly previewKey: (request: IssueReferenceRequest) => string;
  useSelectView<T>(
    request: IssueReferenceRequest,
    select: (view: IssuePreviewView | undefined) => T,
  ): T;
  useLoad(): (
    request: IssueReferenceRequest,
  ) => Promise<IssuePreviewData | null>;
  useWatch(): (request: IssueReferenceRequest) => () => void;
  useEpoch(): number;
  useCatalog(enabled: boolean, projectId: string | null): IssueKeyCatalog;
}

export interface IssueReferenceRegistry {
  readonly trackers: readonly IssueReferenceTracker[];
  useCatalogs(
    isEnabled: (providerId: string) => boolean,
    projectId: string | null,
  ): ReadonlyMap<string, IssueKeyCatalog>;
  useChoice(projectId: string | null): IssueTrackerChoice | null;
}

export interface StoreIssueTrackerDefinition {
  readonly descriptor: IssueTrackerProviderDescriptor;
  readonly keyToken: RegExp;
  readonly Icon: ComponentType<IssueReferenceIconProps>;
  readonly freshMs: number;
  readonly perProject: boolean;
  readonly useStore: <T>(selector: (state: LinearPreviewStoreState) => T) => T;
}

export function createStoreIssueTracker(
  definition: StoreIssueTrackerDefinition,
): IssueReferenceTracker {
  const { descriptor, useStore, perProject } = definition;
  const id = descriptor.id;
  return {
    id,
    label: descriptor.label,
    Icon: definition.Icon,
    keyToken: definition.keyToken,
    isIssueIdentifier: (key) => descriptor.isIssueIdentifier(key),
    keyPrefixOf: (key) => descriptor.keyPrefixOf(key),
    parseLink: (href) =>
      parseIssueChipLink(href, (url) => descriptor.parseLink(url)),
    freshMs: definition.freshMs,
    titleSlot: issueTitleSlot,
    previewKey: (request) => issuePreviewKey(id, request),
    useSelectView: (request, select) =>
      useStore(
        useShallow((state) => select(issuePreviewViewOf(state, id, request))),
      ),
    useLoad: () => {
      const load = useStore((state) => state.loadIssue);
      return useCallback(
        (request: IssueReferenceRequest) => load(id, request),
        [load],
      );
    },
    useWatch: () => {
      const watch = useStore((state) => state.watchIssue);
      return useCallback(
        (request: IssueReferenceRequest) => watch(id, request),
        [watch],
      );
    },
    useEpoch: () => useStore((state) => issueEpochOf(state, id)),
    useCatalog: (enabled, projectId) => {
      const supported = useCapabilities().referencePreviews === true;
      const active = supported && enabled;
      const project = perProject ? projectId : null;
      const key = issueCatalogKey(id, project);
      const catalog = useStore((state) =>
        active ? issueKeyCatalogOf(state, id, key) : undefined,
      );
      const ensure = useStore((state) => state.ensureIssueCatalog);
      const idle = catalog === undefined || catalog.status === 'idle';
      useEffect(() => {
        if (!active) return undefined;
        return ensure(id, project);
      }, [active, ensure, idle, project]);
      const keys = catalog?.keys ?? null;
      const connected = catalog?.connected === true;
      const pending =
        active &&
        keys === null &&
        catalog?.settled !== true &&
        (catalog === undefined ||
          catalog.status === 'idle' ||
          catalog.status === 'loading');
      return useMemo(
        (): IssueKeyCatalog => ({ keys, connected, pending }),
        [keys, connected, pending],
      );
    },
  };
}

export const LINEAR_REFERENCE_TRACKER: IssueReferenceTracker =
  createStoreIssueTracker({
    descriptor: LINEAR_ISSUE_TRACKER,
    keyToken: LINEAR_ISSUE_KEY_TOKEN,
    Icon: LinearIcon,
    freshMs: LINEAR_PREVIEW_CACHE_LIMITS.freshMs,
    perProject: false,
    useStore: useLinearPreviewStore,
  });

export function useTrackerCatalogs(
  trackers: readonly IssueReferenceTracker[],
  isEnabled: (providerId: string) => boolean,
  projectId: string | null,
): ReadonlyMap<string, IssueKeyCatalog> {
  const catalogs = useSameItems(
    trackers.map((tracker) =>
      tracker.useCatalog(isEnabled(tracker.id), projectId),
    ),
  );
  return useMemo(
    () =>
      new Map(trackers.map((tracker, index) => [tracker.id, catalogs[index]])),
    [trackers, catalogs],
  );
}

function useSameItems<T>(items: readonly T[]): readonly T[] {
  const latest = useRef(items);
  if (
    latest.current.length !== items.length ||
    latest.current.some((item, index) => item !== items[index])
  ) {
    latest.current = items;
  }
  return latest.current;
}

export function resolveIssueKeys(
  keys: Iterable<string>,
  trackers: readonly IssueReferenceTracker[],
  catalogs: ReadonlyMap<string, IssueKeyCatalog>,
  choice: IssueTrackerChoice | null,
): ReadonlyMap<string, NonNullable<IssueReferenceResolution>> | null {
  if (trackers.some((tracker) => catalogs.get(tracker.id)?.pending === true)) {
    return null;
  }
  if (choice === null && trackers.length > 1) return null;
  const claimants = trackers.map((tracker) => ({
    id: tracker.id,
    isIssueIdentifier: tracker.isIssueIdentifier,
    keyPrefixOf: tracker.keyPrefixOf,
    keyPrefixes: catalogs.get(tracker.id)?.keys ?? null,
  }));
  const resolutions = new Map<string, NonNullable<IssueReferenceResolution>>();
  for (const key of keys) {
    const resolution = resolveIssueReference(
      { kind: 'key', key },
      claimants,
      choice ?? AUTOMATIC_ISSUE_TRACKER_CHOICE,
    );
    if (resolution) resolutions.set(key, resolution);
  }
  return resolutions;
}

export function connectedIssueTrackers(
  trackers: readonly IssueReferenceTracker[],
  catalogs: ReadonlyMap<string, IssueKeyCatalog>,
): readonly IssueReferenceTracker[] {
  return trackers.filter(
    (tracker) => catalogs.get(tracker.id)?.connected === true,
  );
}

function useAutomaticChoice(): IssueTrackerChoice {
  return AUTOMATIC_ISSUE_TRACKER_CHOICE;
}

export function issueTrackerRegistry(
  trackers: readonly IssueReferenceTracker[],
  useChoice: IssueReferenceRegistry['useChoice'] = useAutomaticChoice,
): IssueReferenceRegistry {
  for (const tracker of trackers) {
    if (!isPlainIssueKeyToken(tracker.keyToken)) {
      throw new Error(`Invalid issue key pattern for tracker: ${tracker.id}`);
    }
  }
  return {
    trackers,
    useCatalogs: (isEnabled, projectId) =>
      useTrackerCatalogs(trackers, isEnabled, projectId),
    useChoice,
  };
}

export const DEFAULT_ISSUE_REFERENCE_REGISTRY: IssueReferenceRegistry =
  issueTrackerRegistry([LINEAR_REFERENCE_TRACKER]);

const IssueReferenceRegistryContext = createContext<IssueReferenceRegistry>(
  DEFAULT_ISSUE_REFERENCE_REGISTRY,
);

export function IssueReferenceRegistryProvider({
  registry,
  children,
}: {
  readonly registry: IssueReferenceRegistry;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <IssueReferenceRegistryContext.Provider value={registry}>
      {children}
    </IssueReferenceRegistryContext.Provider>
  );
}

export function useIssueReferenceRegistry(): IssueReferenceRegistry {
  return useContext(IssueReferenceRegistryContext);
}

export function useIssueReferenceTracker(
  providerId: string,
): IssueReferenceTracker | null {
  const { trackers } = useIssueReferenceRegistry();
  return trackers.find((tracker) => tracker.id === providerId) ?? null;
}
