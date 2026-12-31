import { classifyError } from '@canopy/protocol/app-errors/classification';
import { CURSOR_LOGIN_EXPIRED_MESSAGE } from '@canopy/desktop-shared/node/cursor/acp-failure';

export class CursorModelAuthenticationError extends Error {
  constructor() {
    super(CURSOR_LOGIN_EXPIRED_MESSAGE);
    this.name = 'CursorModelAuthenticationError';
    classifyError(this, 'external.sign_in_required');
  }
}
