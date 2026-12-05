import type { WebhookTokenCreateRefusal } from '@canopy/protocol/settings/account-webhook-tokens';

// The Webhook row and its dialogs in Settings → Connections → Messaging apps
// (CAN-9006), as the design review approved them on 2026-12-03 (mockups
// A1, A2, C1–C3, D4 and E3).

export const WEBHOOK_TITLE = 'Webhook';
export const WEBHOOK_NOT_CONNECTED_TEXT =
  'Send messages from Shortcuts, n8n, Zapier or scripts';
export const WEBHOOK_CREATE_TOKEN_LABEL = 'Create token';
export const WEBHOOK_MANAGE_TOKENS_LABEL = 'Manage tokens';

export const WEBHOOK_MANAGE_TITLE = 'Webhook tokens';
export const WEBHOOK_MANAGE_TEXT =
  "Anything holding a token can send messages to its computer. A token can't do anything else.";

export const WEBHOOK_CREATE_TITLE = 'Create webhook token';
export const WEBHOOK_CREATE_TEXT = "Name it after where you'll use it.";
export const WEBHOOK_NAME_LABEL = 'Name';
export const WEBHOOK_NO_COMPUTER_TEXT =
  'No computer is set up for agents yet. Allow your other devices to control a computer, then create a token for it.';

export const WEBHOOK_CREATED_TITLE = 'Token created';
export const WEBHOOK_CREATED_TEXT = "Copy it now. It won't be shown again.";
export const WEBHOOK_EXAMPLE_LABEL = 'Example';
export const WEBHOOK_COPY_TOKEN_LABEL = 'Copy token';
export const WEBHOOK_COPIED_LABEL = 'Copied';

export const WEBHOOK_REVOKE_LABEL = 'Revoke';
export const WEBHOOK_REVOKE_TEXT =
  "Anything using this token stops working right away. You can't undo this.";

/** Revoke's confirmation title, naming the token. */
export function webhookRevokeTitle(name: string): string {
  return `Revoke "${name}"?`;
}

function ago(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

/** When a token was last used, in everyday words. */
export function webhookLastUsedText(
  lastUsedAt: string | null,
  now: number = Date.now(),
): string {
  if (lastUsedAt === null) return 'never used';
  const then = new Date(lastUsedAt).getTime();
  if (!Number.isFinite(then) || then <= 0) return 'never used';
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) return 'last used just now';
  if (minutes < 60) return `last used ${ago(minutes, 'minute')}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `last used ${ago(hours, 'hour')}`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'last used yesterday';
  if (days < 31) return `last used ${ago(days, 'day')}`;
  return `last used ${new Date(lastUsedAt).toLocaleDateString()}`;
}

/** The row's one line: "2 tokens · last used 3 hours ago". */
export function webhookTokensStateText(
  count: number,
  lastUsedAt: string | null,
  now?: number,
): string {
  return `${count} ${count === 1 ? 'token' : 'tokens'} · ${webhookLastUsedText(lastUsedAt, now)}`;
}

export function webhookCreateRefusalText(
  reason: WebhookTokenCreateRefusal,
): string {
  switch (reason) {
    case 'computer_not_paired':
      return "That computer isn't set up for agents anymore. Choose another.";
    case 'too_many_tokens':
      return 'You already have 20 tokens. Revoke one to create another.';
  }
}

/** The shown-once dialog's example request; the token stays elided. */
export function webhookCurlExample(sendUrl: string): string {
  return [
    `curl -X POST ${sendUrl} \\`,
    '  -H "Authorization: Bearer cwh_…" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '{"text":"Summarize my open PRs"}'`,
  ].join('\n');
}
