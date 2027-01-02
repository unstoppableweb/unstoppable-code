import { classifyError } from '@canopy/protocol/app-errors/classification';
import { CORE_WORKSPACE_PROJECT_FACTS_MAX_IDS } from '@canopy/protocol/canopy-core';
import type { PairedComputerLocalProjectFacts } from '@canopy/desktop-shared/types';
import { readLocalProjectFactsInDaemon } from '../../lib/workspace-reference-repo';
import { validateId } from '../../lib/validation';

export const MAX_PROJECT_FACTS_IDS = CORE_WORKSPACE_PROJECT_FACTS_MAX_IDS;

export interface LocalProjectFactsReader {
  read(
    projectIds: unknown,
    signal?: AbortSignal,
  ): Promise<Record<string, PairedComputerLocalProjectFacts>>;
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

export async function readLocalProjectFacts(
  projectIds: unknown,
  signal?: AbortSignal,
): Promise<Record<string, PairedComputerLocalProjectFacts>> {
  const ids = parseProjectIds(projectIds);
  const { facts } = await readLocalProjectFactsInDaemon(ids, signal);
  return facts;
}

export interface LocalProjectFactsGate<Sender> {
  readonly isOwnWindow: (sender: Sender) => boolean;
  readonly isOneWindowEnabled: () => boolean;
  readonly reader?: LocalProjectFactsReader;
}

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
