import { classifyError } from '@canopy/protocol/app-errors/classification';
import { CURSOR_LOGIN_EXPIRED_MESSAGE } from '@canopy/desktop-shared/node/cursor/acp-failure';

/**
 * A verified loss of authentication revokes cached model availability. It is
 * the person's to fix, not a defect, so it presents as an expired sign-in.
 */
export class CursorModelAuthenticationError extends Error {
  constructor() {
    super(CURSOR_LOGIN_EXPIRED_MESSAGE);
    this.name = 'CursorModelAuthenticationError';
    classifyError(this, 'external.sign_in_required');
  }
}
