import { z } from 'zod';

/**
 * Web Account → Appearance (CAN-9860): the account a row was loaded for. The
 * read answers with it and every save sends it back, so a page loaded for one
 * account never saves to another signed in since. The server refuses a save
 * for another account with `409` and {@link ACCOUNT_CHANGED_SERVER_CODE}
 * before it writes anything.
 */
export const loadedAccountSchema = z.string().min(1).max(64);

export const ACCOUNT_CHANGED_SERVER_CODE = 'account_changed';
