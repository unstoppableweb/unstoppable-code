import type { localLabsChoicesFileSchema } from '@canopy/protocol/experiments';

export type LabsDesktopChoices = ReturnType<
  typeof localLabsChoicesFileSchema.parse
>['desktop'];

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
