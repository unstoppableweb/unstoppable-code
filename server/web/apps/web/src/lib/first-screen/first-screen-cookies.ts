/** Account-scoped cloud selection cookie shared by the server and browser. */
import { isUuid } from '@/lib/uuid';

export const SELECTION_COOKIE = 'canopy-chat-selection';

/** Value limits; a longer value is treated as absent. */
export const SELECTION_COOKIE_MAX_LENGTH = 256;

const VERSION = '1';
const FIELD = '~';
const ACCOUNT_KEY = /^[A-Za-z0-9_-]{1,128}$/;

export interface ChatSelectionCookie {
  readonly accountKey: string;
  readonly workspaceExternalId: string;
  readonly taskChatExternalId?: string;
}

/** The value's fields after the version, or `null` when it is not ours. */
function fieldsOf(
  raw: string | undefined,
  maxLength: number,
  accountKey: string,
): readonly string[] | null {
  if (raw === undefined || raw.length === 0 || raw.length > maxLength) {
    return null;
  }
  const [version, account, ...rest] = raw.split(FIELD);
  if (version !== VERSION || account === undefined) return null;
  if (!ACCOUNT_KEY.test(account) || account !== accountKey) return null;
  return rest;
}

/** `null` when the account key cannot be carried by the cookie. */
export function encodeSelectionCookie(
  selection: ChatSelectionCookie,
): string | null {
  if (!ACCOUNT_KEY.test(selection.accountKey)) return null;
  if (!isUuid(selection.workspaceExternalId)) return null;
  const fields = [VERSION, selection.accountKey, selection.workspaceExternalId];
  if (selection.taskChatExternalId !== undefined) {
    if (!isUuid(selection.taskChatExternalId)) return null;
    fields.push(selection.taskChatExternalId);
  }
  return fields.join(FIELD);
}

/** The selection for `accountKey`, or `null` when absent, foreign or invalid. */
export function decodeSelectionCookie(
  raw: string | undefined,
  accountKey: string,
): ChatSelectionCookie | null {
  const fields = fieldsOf(raw, SELECTION_COOKIE_MAX_LENGTH, accountKey);
  if (fields === null || fields.length < 1 || fields.length > 2) return null;
  const [workspace, chat] = fields;
  if (workspace === undefined || !isUuid(workspace)) return null;
  if (chat !== undefined && !isUuid(chat)) return null;
  return {
    accountKey,
    workspaceExternalId: workspace.toLowerCase(),
    ...(chat === undefined ? {} : { taskChatExternalId: chat.toLowerCase() }),
  };
}

/** `document.cookie` attributes for the selection cookie. */
export function firstScreenCookieAttributes(secure: boolean): string {
  // A year: the localStorage state the cookies mirror never expires.
  return `; Path=/; Max-Age=31536000; SameSite=Lax${secure ? '; Secure' : ''}`;
}
