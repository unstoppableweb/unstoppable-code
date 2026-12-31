import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  ExternalProjectCandidate,
  ExternalProjectDiscoverResponse,
} from '@canopy/desktop-shared/types';
import type { SidebarPendingProject } from '@canopy/ui-app';
import {
  FIRST_RUN_DEFAULT_CHATS_WAIT_MS,
  waitForPersonalDefaultChats,
} from '@/components/home/homeSendTarget';
import { offerCursorRulesReview } from '@/lib/cursorRulesOffer';
import {
  captureProjectImportSubmission,
  openImportedProject,
} from '@/lib/importedProjectNavigation';
import {
  startProjectImportSubmission,
  type FirstRunImportVisit,
  type ImportScanState,
  type ProviderConnections,
} from '@/lib/projectImportTelemetry';
import { collapseInSidebar, importedWorkspaceIds } from '../first-run-import';
import {
  BOT_FIRST_ONBOARDING_MARKER,
  markFirstRunDone,
} from '../first-run-marker';
import { refreshBotFirstOnboarding } from '@/components/home/homeBotTarget';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { useNavigationStore } from '@/stores/navigationStore';

export const useOnboardingImportsStore = create<{
  readonly rows: readonly SidebarPendingProject[];
}>(() => ({ rows: [] }));

function setRows(
  update: (rows: readonly SidebarPendingProject[]) => SidebarPendingProject[],
): void {
  useOnboardingImportsStore.setState((state) => ({ rows: update(state.rows) }));
}

function dismiss(id: string): void {
  setRows((rows) => rows.filter((row) => row.id !== id));
}

function failedRow(
  id: string,
  name: string,
  retry?: () => void,
): SidebarPendingProject {
  return {
    id,
    name,
    status: 'failed',
    message: 'Couldn’t add this project',
    onRetry: retry,
    onDismiss: (): void => dismiss(id),
  };
}

function pickedSinceDone(generation: number): boolean {
  const composer = useHomeComposerStore.getState();
  return (
    composer.workspaceSelectionGeneration !== generation &&
    composer.workspaceSelectionExplicit
  );
}

interface UnsentPick {
  readonly id: string;
  readonly rootPath: string;
}

function hasRow(id: string): boolean {
  return useOnboardingImportsStore.getState().rows.some((row) => row.id === id);
}

async function retryImport(pick: UnsentPick): Promise<void> {
  const setRow = (
    update: (row: SidebarPendingProject) => SidebarPendingProject[],
  ): void => {
    setRows((rows) =>
      rows.flatMap((row) => (row.id === pick.id ? update(row) : [row])),
    );
  };
  setRow((row) => [{ ...row, retrying: true }]);
  try {
    const scan = await window.api.externalProjects.discover({
      customRoots: [pick.rootPath],
    });
    if (!hasRow(pick.id)) return;
    const candidate = scan.candidates.find(
      (item) => item.status === 'available' && item.rootPath === pick.rootPath,
    );
    if (!candidate) {
      setRow((row) => [
        failedRow(row.id, row.name, (): void => void retryImport(pick)),
      ]);
      return;
    }
    setRow((row) => [
      { id: row.id, name: row.name, status: 'cloning', statusText: 'Adding…' },
    ]);
    const response = await window.api.externalProjects.importProjects({
      scanId: scan.scanId,
      selections: [{ candidateId: candidate.id, importChats: false }],
    });
    const result = response.results.find(
      (item) => item.candidateId === candidate.id,
    );
    if (!result) return;
    setRow(() =>
      result.status === 'imported'
        ? []
        : [
            failedRow(
              pick.id,
              result.displayName,
              result.retryable ? (): void => void retryImport(pick) : undefined,
            ),
          ],
    );
  } catch (error: unknown) {
    reportClientAppError(error);
    setRow((row) => [
      failedRow(row.id, row.name, (): void => void retryImport(pick)),
    ]);
  }
}

export interface OnboardingFinish {
  readonly scan: ExternalProjectDiscoverResponse | null;
  readonly picked: readonly ExternalProjectCandidate[];
  readonly colors: ReadonlyMap<string, string>;
  readonly scanState: ImportScanState;
  readonly connections: ProviderConnections;
  readonly visit: FirstRunImportVisit;
}

export type OnboardingImportOutcome = 'none' | 'imported' | 'failed';

export interface FinishOnboardingOptions {
  readonly openImported?: boolean;
  readonly markers?: readonly string[];
}

export async function finishOnboarding(
  { scan, picked, colors, scanState, connections, visit }: OnboardingFinish,
  { openImported = true, markers = [] }: FinishOnboardingOptions = {},
): Promise<OnboardingImportOutcome> {
  const submission = captureProjectImportSubmission();
  const pageAtDone = useNavigationStore.getState().activePage;
  const selectionAtDone =
    useHomeComposerStore.getState().workspaceSelectionGeneration;
  const marked = markFirstRunDone(markers).then(
    (): void => {
      if (markers.includes(BOT_FIRST_ONBOARDING_MARKER))
        refreshBotFirstOnboarding();
    },
    (error: unknown): void => {
      reportClientAppError(error);
    },
  );
  setRows((rows) => [
    ...rows,
    ...picked.map((candidate): SidebarPendingProject => ({
      id: candidate.id,
      name: candidate.displayName,
      status: 'cloning',
      statusText: 'Adding…',
    })),
  ]);
  const selectedIds = picked.map((candidate) => candidate.id);
  const importing =
    scan !== null && picked.length > 0
      ? {
          tracking: startProjectImportSubmission({
            surface: { source: 'first_run', connections },
            scan: scanState,
            selectedIds,
            pickedFolder: visit.pickedFolder,
          }),
          request: window.api.externalProjects.importProjects({
            scanId: scan.scanId,
            selections: selectedIds.map((candidateId) => ({
              candidateId,
              importChats: false,
            })),
          }),
        }
      : null;
  const importOutcome =
    importing === null ? null : Promise.allSettled([importing.request]);
  const provisioned = await waitForPersonalDefaultChats(
    FIRST_RUN_DEFAULT_CHATS_WAIT_MS,
  );
  if (provisioned.status !== 'ready')
    reportClientAppError(
      new Error(
        `First run finished before the Chats workspace was set up (${provisioned.status}, CAN-7038)`,
      ),
    );
  let opened: string | undefined;
  let added: OnboardingImportOutcome = 'none';
  if (importing !== null && importOutcome !== null) {
    const { tracking } = importing;
    try {
      const [outcome] = await importOutcome;
      if (outcome.status === 'rejected') throw outcome.reason;
      const response = outcome.value;
      visit.recordSubmission(tracking.settle(response));
      const workspaceIds = importedWorkspaceIds(response, selectedIds);
      opened = workspaceIds[0];
      added = selectedIds.every((id) =>
        response.results.some(
          (result) => result.candidateId === id && result.status === 'imported',
        ),
      )
        ? 'imported'
        : 'failed';
      await Promise.all(
        response.results.map(async (result): Promise<void> => {
          const color = colors.get(result.candidateId);
          if (result.status !== 'imported' || !result.workspaceId || !color)
            return;
          await window.api
            .updateWorkspaceMetadata({ workspaceId: result.workspaceId, color })
            .catch((error: unknown): void => {
              reportClientAppError(error);
            });
        }),
      );
      const settled = new Map(
        response.results.map((result) => [result.candidateId, result]),
      );
      setRows((rows) =>
        rows.flatMap((row) => {
          const result = settled.get(row.id);
          if (!result) return [row];
          if (result.status === 'imported') return [];
          const pick: UnsentPick = { id: row.id, rootPath: result.rootPath };
          return [
            failedRow(
              row.id,
              result.displayName,
              result.retryable ? (): void => void retryImport(pick) : undefined,
            ),
          ];
        }),
      );
      await collapseInSidebar(workspaceIds).catch((error: unknown): void => {
        reportClientAppError(error);
      });
      void offerCursorRulesReview(
        response.results.flatMap((item) =>
          item.status === 'imported' && item.workspaceId
            ? [{ workspaceId: item.workspaceId, displayName: item.displayName }]
            : [],
        ),
        'first-run-import',
      );
    } catch (error: unknown) {
      added = 'failed';
      visit.recordSubmission(tracking.fail());
      reportClientAppError(error);
      const unsent = new Map(
        picked.map((candidate): [string, UnsentPick] => [
          candidate.id,
          { id: candidate.id, rootPath: candidate.rootPath },
        ]),
      );
      setRows((rows) =>
        rows.map((row) => {
          const pick = unsent.get(row.id);
          return pick
            ? failedRow(row.id, row.name, (): void => void retryImport(pick))
            : row;
        }),
      );
    }
  }
  visit.complete(scanState, connections);
  await marked;
  const stillWanted = (): boolean =>
    useNavigationStore.getState().activePage === pageAtDone &&
    !pickedSinceDone(selectionAtDone);
  if (openImported && opened !== undefined && stillWanted())
    await openImportedProject(submission, opened, stillWanted);
  return added;
}
