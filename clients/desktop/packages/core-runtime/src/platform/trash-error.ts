import type { PlatformTrashErrorCode } from './platform-services';

export class PlatformTrashError extends Error {
  override readonly name = 'PlatformTrashError';
  readonly code: PlatformTrashErrorCode;

  constructor(code: PlatformTrashErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
