import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  CORE_WORKSPACE_PROJECT_FACTS_MAX_IDS,
  type CoreWorkspaceProjectFactsReadResult,
} from '@canopy/protocol/canopy-core';
import type { PairedComputerLocalProjectFacts } from '@canopy/desktop-shared/types';
import { readLocalProjectFactsInDaemon } from '../../lib/workspace-reference-repo';
import { validateId } from '../../lib/validation';

/**
 * What the main window needs to match this computer's projects with a paired
 * computer's copies (CAN-7766, over CAN-7762's `localProjectCopy`): each
 * project's cloud binding and its repositories' addresses. The window's
 * project list carries neither, so it asks here once its project list
 * changes, never on every sidebar update.
 *
 * CAN-9912: main keeps only the native-window/one-window shell gate and
 * request validation; `core-daemon` serves `core.workspace.projectFacts.read`
 * over its own W5 manifests and Git read host, caching each repository's
 * normalized credential-free `origin` address (`https://<host>/<path>.git`).
 */

/** The most projects one ask may name; the window sends the ones it lists. */
export const MAX_PROJECT_FACTS_IDS = CORE_WORKSPACE_PROJECT_FACTS_MAX_IDS;

export interface LocalProjectFactsReader {
  read(
    projectIds: unknown,
    signal?: AbortSignal,
  ): Promise<Record<string, PairedComputerLocalProjectFacts>>;
}

export interface LocalProjectFactsDeps {
  readonly readFacts: (
    workspaceIds: readonly string[],
    signal?: AbortSignal,
  ) => Promise<CoreWorkspaceProjectFactsReadResult>;
}

function parseProjectIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_PROJECT_FACTS_IDS)
    throw new Error('Invalid project IDs.');
  const ids = new Set<string>();
  for (const id of value) {
    validateId(id, 'project ID');
    ids.add(id);
  }
  return Array.from(ids);
}

/** Validates `projectIds` and queries `core.workspace.projectFacts.read` on core-daemon. */
export async function readLocalProjectFacts(
  projectIds: unknown,
  signal?: AbortSignal,
): Promise<Record<string, PairedComputerLocalProjectFacts>> {
  const ids = parseProjectIds(projectIds);
  const { facts } = await readLocalProjectFactsInDaemon(ids, signal);
  return facts;
}

export function createLocalProjectFactsReader(
  deps?: LocalProjectFactsDeps,
): LocalProjectFactsReader {
  return {
    async read(value, signal) {
      if (!deps) return readLocalProjectFacts(value, signal);
      const ids = parseProjectIds(value);
      const { facts } = await deps.readFacts(ids, signal);
      return facts;
    },
  };
}

export interface LocalProjectFactsGate<Sender> {
  /** main's own-window check (`ownWindowCheck`): not a bridge, not another computer's window. */
  readonly isOwnWindow: (sender: Sender) => boolean;
  /** main's read of the one-window switch. */
  readonly isOneWindowEnabled: () => boolean;
  readonly reader?: LocalProjectFactsReader;
}

/**
 * `remote-control:computer-project-facts`: this computer's own windows only,
 * and only while the one-window switch is on, so nothing reads these for a
 * paired computer acting here or while the one-window work is off.
 */
export function localProjectFactsHandler<Sender>(
  gate: LocalProjectFactsGate<Sender>,
): (
  sender: Sender,
  projectIds: unknown,
  signal?: AbortSignal,
) => Promise<Record<string, PairedComputerLocalProjectFacts>> {
  return async (sender, projectIds, signal) =>
    handleLocalProjectFacts(gate, sender, projectIds, signal);
}

/** Direct handler entry for `remote-control:computer-project-facts`. */
export async function handleLocalProjectFacts<Sender>(
  gate: LocalProjectFactsGate<Sender>,
  sender: Sender,
  projectIds: unknown,
  signal?: AbortSignal,
): Promise<Record<string, PairedComputerLocalProjectFacts>> {
  if (!gate.isOwnWindow(sender) || !gate.isOneWindowEnabled())
    throw classifyError(
      new Error("Only this computer's main window reads these."),
      'input.not_accepted',
    );
  return gate.reader
    ? gate.reader.read(projectIds, signal)
    : readLocalProjectFacts(projectIds, signal);
}
