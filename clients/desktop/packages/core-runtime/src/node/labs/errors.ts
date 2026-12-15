import type { localLabsChoicesFileSchema } from '@canopy/protocol/experiments';

/** The installed choices.json `desktop` section (local Labs choices). */
export type LabsDesktopChoices = ReturnType<
  typeof localLabsChoicesFileSchema.parse
>['desktop'];

/**
 * A choices.json install whose outcome is unknown (the folder flush failed
 * after the rename). `installed` is the file read back, or undefined when it
 * could not be read. Its own module so core-platform's sandbox gate can test
 * for it without importing the Labs store (the admitted writer).
 */
export class LabsChoicesWriteUncertainError extends Error {
  readonly code = 'sandbox_state_unavailable';
  constructor(
    readonly installed: { desktop: LabsDesktopChoices } | undefined,
    cause: unknown,
  ) {
    super('Could not access local sandbox state.');
    this.name = 'LocalSandboxStateError';
    Object.defineProperty(this, 'cause', { value: cause });
  }
}
