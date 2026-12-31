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

/**
 * The projects first run is adding after its dialog closed, as the sidebar's
 * pending project rows: "Adding…" until each project's own row arrives, or
 * why it couldn't be added.
 */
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
    // The name is the row's own (masked) title; the line stays generic.
    message: 'Couldn’t add this project',
    onRetry: retry,
    onDismiss: (): void => dismiss(id),
  };
}

/**
 * The person chose a project in Home's composer since `generation`: an
 * explicit choice, not one Home made itself (`workspaceSelectionExplicit`).
 */
function pickedSinceDone(generation: number): boolean {
  const composer = useHomeComposerStore.getState();
  return (
    composer.workspaceSelectionGeneration !== generation &&
    composer.workspaceSelectionExplicit
  );
}

/**
 * A picked project kept to try again: its whole import was turned down, or
 * main marked its own failure retryable (its folder was missing, say).
 */
interface UnsentPick {
  readonly id: string;
  readonly rootPath: string;
}

function hasRow(id: string): boolean {
  return useOnboardingImportsStore.getState().rows.some((row) => row.id === id);
}

/**
 * Try again for a pick whose import request was turned down (its scan may
 * have expired): search its folder again, then import it from that fresh
 * scan. Each row retries only its own pick, so a dismissed row is never
 * imported. A pick the search doesn't find (its folder still missing) or a
 * retryable failure keeps Try again; any other failure offers Dismiss only.
 */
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
    // Dismissed while its folder was searched: leave it out.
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
  /** The scan the picks came from, or `null` when nothing was found. */
  readonly scan: ExternalProjectDiscoverResponse | null;
  /** The picked projects, most recent first. */
  readonly picked: readonly ExternalProjectCandidate[];
  /** The color each project showed in the list, to keep once added. */
  readonly colors: ReadonlyMap<string, string>;
  readonly scanState: ImportScanState;
  readonly connections: ProviderConnections;
  readonly visit: FirstRunImportVisit;
}

/**
 * How the picked projects' import went: `none` when nothing was picked,
 * `failed` when any picked project was not added.
 */
export type OnboardingImportOutcome = 'none' | 'imported' | 'failed';

export interface FinishOnboardingOptions {
  /**
   * Open the most recent added project once the import ends, as the
   * projects step's Done does. The first-job step opens the bot instead.
   */
  readonly openImported?: boolean;
  /**
   * Markers this run earned beside first run's own, saved with it
   * (bot-first onboarding's, CAN-10444).
   */
  readonly markers?: readonly string[];
}

/**
 * First run's last step, after the dialog has closed. The work goes on in
 * the app, never in a busy dialog:
 * - Personal's Chats is set up first, so Home can send (CAN-7038). The wait
 *   is capped; a slower setup is finished by Home.
 * - The picked projects are imported with their folders left in place, and
 *   no chats yet (as the first-run page does). Each shows in the sidebar as
 *   "Adding…" until its row arrives; one that fails says so there.
 * - First run is marked done, with any `markers` this run earned, and the
 *   import sent at once; once it ends the most recent imported project
 *   opens (`openImported`), unless the person has moved on.
 *
 * Resolves to how the import went, for the first-job step's handoff.
 */
export async function finishOnboarding(
  { scan, picked, colors, scanState, connections, visit }: OnboardingFinish,
  { openImported = true, markers = [] }: FinishOnboardingOptions = {},
): Promise<OnboardingImportOutcome> {
  // Where the person was when they pressed Done: opening the added project
  // later is skipped if they have moved on since (`openImportedProject`).
  const submission = captureProjectImportSubmission();
  // The page the person was on: if they move on while the import runs, the
  // added project doesn't pull them back.
  const pageAtDone = useNavigationStore.getState().activePage;
  // Home's composer can change its project without leaving Home: one the
  // person picked while the import ran wins over opening the imported
  // project. Home's own choices (Chats seeded as the default) don't count.
  const selectionAtDone =
    useHomeComposerStore.getState().workspaceSelectionGeneration;
  // First run is done at Done, before the import: the flag applies live, and
  // Home must not take a finished person back to the old first-run page while
  // the projects are still being added. A failed import shows in the sidebar.
  const marked = markFirstRunDone(markers).then(
    (): void => {
      // A save from this window sends it no broadcast: Home, already
      // mounted, reads the bot-first marker again (CAN-10441).
      if (markers.includes(BOT_FIRST_ONBOARDING_MARKER))
        refreshBotFirstOnboarding();
    },
    (error: unknown): void => {
      reportClientAppError(error);
    },
  );
  setRows((rows) => [
    ...rows,
    ...picked.map(
      (candidate): SidebarPendingProject => ({
        id: candidate.id,
        name: candidate.displayName,
        status: 'cloning',
        statusText: 'Adding…',
      }),
    ),
  ]);
  // The import is sent at Done, with the marker, so the picks are with main
  // at once rather than only in this window while Chats is set up.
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
              // As on the first-run page: projects only, until import keeps
              // each chat's worktree and uncommitted changes.
              importChats: false,
            })),
          }),
        }
      : null;
  // Held as settled so a failure waits for the handling below, once Chats
  // is set up, instead of rejecting with nothing listening.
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
      // Each project keeps the color it showed in the dialog.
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
      // The real rows are on their way: the sidebar refreshes on import.
      const settled = new Map(
        response.results.map((result) => [result.candidateId, result]),
      );
      setRows((rows) =>
        rows.flatMap((row) => {
          const result = settled.get(row.id);
          if (!result) return [row];
          if (result.status === 'imported') return [];
          // One main marks retryable (a folder missing just then) can be
          // tried again from its row, once the folder is back.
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
      // Cosmetic: the projects are in even if the sidebar can't fold them.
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
      // The whole request was turned down, not one project: each row offers
      // Try again, which searches that project's folder again first.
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
  // Asked again right before the project opens: moving on while the switch
  // to Personal is pending wins too.
  const stillWanted = (): boolean =>
    useNavigationStore.getState().activePage === pageAtDone &&
    !pickedSinceDone(selectionAtDone);
  if (openImported && opened !== undefined && stillWanted())
    await openImportedProject(submission, opened, stillWanted);
  return added;
}
