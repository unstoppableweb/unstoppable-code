import {
  localLabsChoicesFileSchema,
  LOCAL_SANDBOX_EXPERIMENT_ID,
  resolveLabsExperiment,
} from '@canopy/core-runtime/node/labs-choices';
import { isStorageOutcomeUnknownError } from '@canopy/core-runtime/storage';
import { join } from 'node:path';
import {
  LocalSandboxStateError,
  readSandboxJson,
  replaceSandboxJson,
  sandboxStateFile,
  sandboxStateOperation,
} from './state-files';

const choicePath = ['labs-experiments', 'choices.json'];
type DesktopChoices = ReturnType<
  typeof localLabsChoicesFileSchema.parse
>['desktop'];
type SandboxChoice = Readonly<{
  storedChoice: boolean | null;
  effectiveEnabled: boolean;
}>;
interface DesktopChoiceRead {
  choice: Promise<SandboxChoice>;
  enabled?: Promise<boolean>;
}
const desktopChoices = new Map<string, DesktopChoiceRead>();
const desktopAvailabilityWrites = new Map<string, Promise<void>>();

export class LocalLabsChoicesWriteUncertainError extends LocalSandboxStateError {
  constructor(
    readonly installed: { desktop: DesktopChoices } | undefined,
    cause: unknown,
  ) {
    super(
      'sandbox_state_unavailable',
      'Could not access local sandbox state.',
      cause,
    );
  }
}

function resolveSandboxChoice(desktop: DesktopChoices): SandboxChoice {
  const storedChoice = desktop?.[LOCAL_SANDBOX_EXPERIMENT_ID] ?? null;
  const { enabled } = resolveLabsExperiment({
    experimentId: LOCAL_SANDBOX_EXPERIMENT_ID,
    availability: desktop?.localSandboxAvailability ?? 'hidden',
    choice: storedChoice,
    earlyAccessEnabled: false,
    requiresEarlyAccess: false,
  });
  return { storedChoice, effectiveEnabled: enabled };
}

function cacheDesktopChoice(dataRoot: string, desktop: DesktopChoices): void {
  desktopChoices.set(dataRoot, {
    choice: Promise.resolve(resolveSandboxChoice(desktop)),
  });
}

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
      if (!(error instanceof LocalLabsChoicesWriteUncertainError))
        desktopChoices.delete(dataRoot);
    },
  );
}

export function localLabsChoicesPath(dataRoot: string): string {
  return join(dataRoot, ...choicePath);
}

export function writeLocalLabsChoices(
  dataRoot: string,
  value: unknown,
  options: { recoverByDisablingSandbox?: boolean } = {},
): Promise<void> {
  return sandboxStateOperation(async () => {
    const path = await sandboxStateFile(dataRoot, choicePath, true);
    const next = localLabsChoicesFileSchema.parse(value);
    const recover =
      options.recoverByDisablingSandbox &&
      next.desktop?.[LOCAL_SANDBOX_EXPERIMENT_ID] === false;
    const raw = await readSandboxJson(path, 512 * 1024).catch(
      (error: unknown) => {
        if (
          recover &&
          error instanceof LocalSandboxStateError &&
          error.code === 'invalid_sandbox_state'
        )
          return undefined;
        throw error;
      },
    );
    const installed = localLabsChoicesFileSchema.safeParse(raw);
    if (raw !== undefined && !installed.success && !recover)
      throw new LocalSandboxStateError(
        'invalid_sandbox_state',
        'Local Labs choices are invalid.',
      );
    const desktop = {
      ...installed.data?.desktop,
      [LOCAL_SANDBOX_EXPERIMENT_ID]: undefined,
      localSandboxAvailability: undefined,
      ...next.desktop,
    };
    const parsed = { ...installed.data, ...next, desktop };
    try {
      await replaceSandboxJson(path, parsed, 512 * 1024);
    } catch (error) {
      if (!isStorageOutcomeUnknownError(error)) throw error;
      const installed = await readDesktopChoices(dataRoot).then(
        (desktop) => ({ desktop }),
        () => undefined,
      );
      if (installed) cacheDesktopChoice(dataRoot, installed.desktop);
      else desktopChoices.delete(dataRoot);
      throw new LocalLabsChoicesWriteUncertainError(installed, error);
    }
    cacheDesktopChoice(dataRoot, parsed.desktop);
  });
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
  const cached = desktopChoices.get(dataRoot);
  if (cached) return cached;
  const read: DesktopChoiceRead = {
    choice: readLocalSandboxChoice(dataRoot).catch((error: unknown) => {
      if (desktopChoices.get(dataRoot) === read)
        desktopChoices.delete(dataRoot);
      throw error;
    }),
  };
  desktopChoices.set(dataRoot, read);
  return read;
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
