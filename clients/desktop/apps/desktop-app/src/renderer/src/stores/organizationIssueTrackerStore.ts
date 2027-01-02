import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import {
  isIssueTrackerConnection,
  type IssueTrackerConnection,
} from '@canopy/protocol/canopy-core/core/integration/issue-tracker-provider-id';
import {
  SettingsOperationError,
  type SettingsWriteMap,
  type SettingsWriteName,
} from '@canopy/protocol/settings';
import { isRemoteWindow, query, valueOf } from '@/client/relay-call';
import { isWebCoreScope } from '@/lib/chat-authority';
import { isJiraOffered, useJiraEnabled } from '@/lib/offeredIssueTrackers';

type OrganizationProject = Pick<SidebarItem, 'id' | 'owner'>;

export interface OrganizationIssueTrackerState {
  readonly byProject: Readonly<Record<string, IssueTrackerConnection | null>>;
  readonly unreadable: Readonly<Record<string, true>>;
}

export const useOrganizationIssueTrackerStore =
  create<OrganizationIssueTrackerState>(() => ({
    byProject: {},
    unreadable: {},
  }));

const RECENT_FOR_MS = 10_000;
const READS_AT_ONCE = 6;
const RECHECK_UNCERTAIN_SAVE_AFTER_MS = [15_000, 65_000];

const reads = new Map<string, Promise<void>>();
const readAt = new Map<string, number>();
const waitingReads: (() => void)[] = [];
let runningReads = 0;
let readGeneration = 0;
let accountSubscribed = false;
let choiceOffered = false;
let uncertainSaveRecheck: ReturnType<typeof setTimeout> | undefined;
let uncertainSaves = 0;

function dropRunningReads(): void {
  readGeneration += 1;
  reads.clear();
}

function forgetOnAccountChange(): void {
  if (accountSubscribed) return;
  accountSubscribed = true;
  window.addEventListener?.(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, () => {
    dropRunningReads();
    useOrganizationIssueTrackerStore.setState({
      byProject: {},
      unreadable: {},
    });
  });
}

function forgetOnOfferChange(): void {
  const offered = isJiraOffered();
  if (offered === choiceOffered) return;
  choiceOffered = offered;
  dropRunningReads();
  useOrganizationIssueTrackerStore.setState({ byProject: {}, unreadable: {} });
}

function trackerInReply(reply: unknown): IssueTrackerConnection | null {
  if (typeof reply !== 'object' || reply === null || !('inEffect' in reply))
    throw new Error('The issue tracker reply is unreadable.');
  const { inEffect } = reply;
  if (typeof inEffect !== 'object' || inEffect === null)
    throw new Error('The issue tracker reply is unreadable.');
  if ('kind' in inEffect && inEffect.kind === 'automatic') return null;
  const tracker = {
    providerId: 'providerId' in inEffect ? inEffect.providerId : undefined,
    site: 'site' in inEffect ? (inEffect.site ?? null) : null,
  };
  if (!isIssueTrackerConnection(tracker))
    throw new Error('The issue tracker reply is unreadable.');
  return tracker;
}

function isReadableHere(project: OrganizationProject): boolean {
  return (
    project.owner?.type === 'organization' &&
    !isWebCoreScope(project.id) &&
    !isPairedComputerId(project.id) &&
    !isRemoteWindow()
  );
}

function isSameTracker(
  a: IssueTrackerConnection | null | undefined,
  b: IssueTrackerConnection | null,
): boolean {
  return a === null || a === undefined || b === null
    ? a === b
    : a.providerId === b.providerId && a.site === b.site;
}

function rememberTracker(
  projectId: string,
  tracker: IssueTrackerConnection | null,
): void {
  useOrganizationIssueTrackerStore.setState((state) => {
    if (isSameTracker(state.byProject[projectId], tracker)) return state;
    const unreadable = Object.fromEntries(
      Object.entries(state.unreadable).filter(([id]) => id !== projectId),
    );
    return {
      byProject: { ...state.byProject, [projectId]: tracker },
      unreadable,
    };
  });
}

function rememberUnreadable(projectId: string): void {
  useOrganizationIssueTrackerStore.setState((state) =>
    projectId in state.byProject || projectId in state.unreadable
      ? state
      : { unreadable: { ...state.unreadable, [projectId]: true } },
  );
}

async function inTurn(read: () => Promise<void>): Promise<void> {
  if (runningReads < READS_AT_ONCE) runningReads += 1;
  else await new Promise<void>((resolve) => waitingReads.push(resolve));
  try {
    await read();
  } finally {
    const next = waitingReads.shift();
    if (next) next();
    else runningReads -= 1;
  }
}

async function queryTracker(projectId: string): Promise<unknown> {
  const method = 'core.integration.issueTracker.inEffect.get';
  if (choiceOffered) {
    const reply = await query(method, {
      projectId,
      trackerChoiceOffered: true,
    });
    if (reply.ok || reply.error.kind !== 'invalid_argument')
      return valueOf(reply);
  }
  return valueOf(await query(method, { projectId }));
}

async function readTracker(projectId: string): Promise<void> {
  const generation = readGeneration;
  try {
    const tracker = trackerInReply(await queryTracker(projectId));
    if (generation !== readGeneration) return;
    rememberTracker(projectId, tracker);
  } catch (error) {
    reportClientAppError(error);
    if (generation !== readGeneration) return;
    rememberUnreadable(projectId);
  }
  readAt.set(projectId, Date.now());
}

function readShared(projectId: string): Promise<void> {
  const running = reads.get(projectId);
  if (running) return running;
  const read = inTurn(() => readTracker(projectId)).finally(() => {
    if (reads.get(projectId) === read) reads.delete(projectId);
  });
  reads.set(projectId, read);
  return read;
}

function isKnownRecently(projectId: string): boolean {
  const { byProject, unreadable } = useOrganizationIssueTrackerStore.getState();
  return (
    (projectId in byProject || projectId in unreadable) &&
    Date.now() - (readAt.get(projectId) ?? 0) < RECENT_FOR_MS
  );
}

export async function loadOrganizationIssueTrackers(
  projects: readonly OrganizationProject[],
  reuse: 'recent' | 'none' = 'recent',
): Promise<void> {
  forgetOnAccountChange();
  forgetOnOfferChange();
  await Promise.all(
    projects
      .filter(isReadableHere)
      .filter(({ id }) => reuse === 'none' || !isKnownRecently(id))
      .map(({ id }) => readShared(id)),
  );
}

export function isOrganizationIssueTrackerPending(
  project: OrganizationProject,
  { byProject, unreadable } = useOrganizationIssueTrackerStore.getState(),
): boolean {
  return (
    isReadableHere(project) &&
    !(project.id in byProject) &&
    !(project.id in unreadable)
  );
}

export function useOrganizationIssueTrackerReads(
  projects: readonly OrganizationProject[],
): void {
  const offered = useJiraEnabled();
  const latestProjects = useRef(projects);
  latestProjects.current = projects;
  const owned = JSON.stringify(
    projects
      .filter(({ owner }) => owner?.type === 'organization')
      .map(({ id, owner }) => ({ id, owner })),
  );
  useEffect(() => {
    const load = (reuse: 'recent' | 'none'): void =>
      void loadOrganizationIssueTrackers(latestProjects.current, reuse);
    const reload = (): void => load('none');
    load('recent');
    window.addEventListener('focus', reload);
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, reload);
    return (): void => {
      window.removeEventListener('focus', reload);
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, reload);
    };
  }, [owned, offered]);
}

async function rereadAfterSave(): Promise<void> {
  const { byProject, unreadable } = useOrganizationIssueTrackerStore.getState();
  const projectIds = new Set([
    ...Object.keys(byProject),
    ...Object.keys(unreadable),
    ...reads.keys(),
  ]);
  dropRunningReads();
  await Promise.all([...projectIds].map(readShared));
}

async function rereadAfterUncertainSave(
  delays: readonly number[] = RECHECK_UNCERTAIN_SAVE_AFTER_MS,
): Promise<void> {
  clearTimeout(uncertainSaveRecheck);
  const save = ++uncertainSaves;
  await rereadAfterSave();
  const [delay, ...later] = delays;
  if (save !== uncertainSaves || delay === undefined) return;
  uncertainSaveRecheck = setTimeout(
    () => void rereadAfterUncertainSave(later),
    delay,
  );
}

function mayHaveSaved(error: unknown): boolean {
  return (
    !(error instanceof SettingsOperationError) ||
    error.code === 'uncertain' ||
    error.code === 'invalid_response'
  );
}

const TRACKER_WRITES: readonly SettingsWriteName[] = [
  'organization.projects.setup.update',
  'organization.settings.projectDefaults.update',
];

export function withOrganizationIssueTrackerRefresh(
  client: AccountOrganizationSettingsClient,
): AccountOrganizationSettingsClient {
  return {
    read: (operation, input) => client.read(operation, input),
    async write<K extends SettingsWriteName>(
      operation: K,
      input: SettingsWriteMap[K]['input'],
    ): Promise<SettingsWriteMap[K]['result']> {
      const savesTracker =
        TRACKER_WRITES.includes(operation) && 'issueTracker' in input;
      try {
        const result = await client.write(operation, input);
        if (savesTracker) void rereadAfterSave();
        return result;
      } catch (error) {
        if (savesTracker && mayHaveSaved(error))
          void rereadAfterUncertainSave();
        throw error;
      }
    },
    subscribe: (scope, listener) => client.subscribe(scope, listener),
  };
}
