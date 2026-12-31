import { localLabsChoicesFileSchema } from '@canopy/core-runtime/node/labs-choices';
import { LabsChoicesWriteUncertainError } from '@canopy/core-runtime/node/labs/errors';
import { join } from 'node:path';
import {
  desktopChoices,
  resolveSandboxChoice,
  type DesktopChoiceRead,
  type DesktopChoices,
  type SandboxChoice,
} from './labs-choice-cache';
import {
  LocalSandboxStateError,
  readSandboxJson,
  sandboxStateFile,
  sandboxStateOperation,
} from './state-files';

const choicePath = ['labs-experiments', 'choices.json'];
const desktopAvailabilityWrites = new Map<string, Promise<void>>();

export function trackDesktopLocalSandboxAvailabilityWrite(
  dataRoot: string,
  write: Promise<void>,
): void {
  desktopAvailabilityWrites.set(dataRoot, write);
  void write.then(
    () => {
      if (desktopAvailabilityWrites.get(dataRoot) === write)
        desktopAvailabilityWrites.delete(dataRoot);
    },
    (error: unknown) => {
      if (desktopAvailabilityWrites.get(dataRoot) !== write) return;
      desktopAvailabilityWrites.delete(dataRoot);
      if (!(error instanceof LabsChoicesWriteUncertainError))
        desktopChoices.delete(dataRoot);
    },
  );
}

export function localLabsChoicesPath(dataRoot: string): string {
  return join(dataRoot, ...choicePath);
}

export function readDesktopLocalSandboxChoice(
  dataRoot: string,
): Promise<SandboxChoice> {
  return desktopChoiceRead(dataRoot).choice;
}

function desktopChoiceRead(dataRoot: string): DesktopChoiceRead {
  const pending = desktopAvailabilityWrites.get(dataRoot);
  if (pending)
    return {
      choice: pending.then(
        () => readDesktopLocalSandboxChoice(dataRoot),
        () => readDesktopLocalSandboxChoice(dataRoot),
      ),
    };
  // Only this process's own writes are cached. Core-daemon writes the file
  // from another process (CAN-9905), so every other read goes to disk and an
  // admission is ordered by that write's atomic replace, not by a snapshot.
  return (
    desktopChoices.get(dataRoot) ?? { choice: readLocalSandboxChoice(dataRoot) }
  );
}

export function readDesktopLocalSandboxEnabled(
  dataRoot: string,
): Promise<boolean> {
  const read = desktopChoiceRead(dataRoot);
  return (read.enabled ??= read.choice.then(
    ({ effectiveEnabled }) => effectiveEnabled,
  ));
}

export async function readLocalSandboxEnabled(
  dataRoot: string,
): Promise<boolean> {
  return (await readLocalSandboxChoice(dataRoot)).effectiveEnabled;
}

async function readLocalSandboxChoice(
  dataRoot: string,
): Promise<SandboxChoice> {
  return resolveSandboxChoice(await readDesktopChoices(dataRoot));
}

function readDesktopChoices(dataRoot: string): Promise<DesktopChoices> {
  return sandboxStateOperation(async () => {
    const path = await sandboxStateFile(dataRoot, choicePath);
    const value = await readSandboxJson(path, 512 * 1024);
    if (value === undefined) return undefined;
    const parsed = localLabsChoicesFileSchema.safeParse(value);
    if (!parsed.success)
      throw new LocalSandboxStateError(
        'invalid_sandbox_state',
        'Local Labs choices are invalid.',
      );
    return parsed.data.desktop;
  });
}
