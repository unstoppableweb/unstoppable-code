import { createHash } from 'node:crypto';
import { MAX_EMAIL_IDENTIFIER_LENGTH } from '@canopy/email-events';
import type { SharedItemKind } from '@canopy/protocol/shared-item-subscriptions';
import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';

const send = makeTransactionalEmailSender({
  log: loggerFor('shared-item-updates/email'),
});

/** The unsubscribe route. Its query carries the token. */
export const SHARED_ITEM_UNSUBSCRIBE_PATH = '/installed-updates/unsubscribe';

/**
 * The exact fields of the worker's strict `shared-item-updated` and
 * `shared-automation-update-available` schemas, in send order. The worker
 * drops a payload with any extra or missing field, permanently.
 */
export const SHARED_ITEM_UPDATE_EMAIL_FIELDS = [
  'itemName',
  'itemKind',
  'ownerName',
  'itemPath',
  'unsubscribeItemUrl',
  'unsubscribeAllUrl',
] as const;

export interface SharedItemUpdateEmailData {
  /** Display name, 1 to 256 characters after trimming. */
  itemName: string;
  itemKind: SharedItemKind;
  /** Who shipped the update, 1 to 256 characters after trimming. */
  ownerName: string;
  /** Same-origin app path to the item's latest detail page. */
  itemPath: string;
  /** Absolute URL that mutes this one item. */
  unsubscribeItemUrl: string;
  /** Absolute URL that turns every update email off. */
  unsubscribeAllUrl: string;
}

/** Automations ask the recipient to act. Every other kind is FYI. */
export function sharedItemUpdateTemplateKey(kind: SharedItemKind): string {
  return kind === 'automation'
    ? 'shared-automation-update-available'
    : 'shared-item-updated';
}

/**
 * `shared-item-update:<kind>:<itemExternalId>:<hash>:<userExternalId>`, which
 * gives each update and recipient a deterministic `eventId`. The pipeline does
 * not dedupe on it today (idempotency is tracked in CAN-1763). When it does, a
 * hash that returns after a different one (A to B to C to B) would reuse the
 * first B's `eventId` and be dropped, so that work must allow repeat hashes.
 * A hash long enough to push the key past the event identifier limit is
 * replaced by its SHA-256, which keeps the key unique and stable.
 */
export function sharedItemUpdateBusinessKey(input: {
  kind: SharedItemKind;
  itemExternalId: string;
  contentHash: string;
  userExternalId: string;
}): string {
  const build = (hash: string): string =>
    `shared-item-update:${input.kind}:${input.itemExternalId}:${hash}:${input.userExternalId}`;
  const key = build(input.contentHash);
  if (key.length <= MAX_EMAIL_IDENTIFIER_LENGTH) return key;
  return build(createHash('sha256').update(input.contentHash).digest('hex'));
}

export function sharedItemUnsubscribeUrl(
  baseUrl: string,
  token: string,
): string {
  return `${baseUrl}${SHARED_ITEM_UNSUBSCRIBE_PATH}?token=${encodeURIComponent(token)}`;
}

/** Publish one update email. Publish failures are logged by the sender. */
export async function sendSharedItemUpdateEmail(input: {
  email: string;
  businessKey: string;
  data: SharedItemUpdateEmailData;
}): Promise<void> {
  const { data } = input;
  // Built field by field so nothing outside the strict worker schema leaks in.
  const templateData: SharedItemUpdateEmailData = {
    itemName: data.itemName,
    itemKind: data.itemKind,
    ownerName: data.ownerName,
    itemPath: data.itemPath,
    unsubscribeItemUrl: data.unsubscribeItemUrl,
    unsubscribeAllUrl: data.unsubscribeAllUrl,
  };
  await send('generic-template', [{ email: input.email }], {
    templateKey: sharedItemUpdateTemplateKey(data.itemKind),
    templateDataJson: JSON.stringify(templateData),
    businessKey: input.businessKey,
  });
}
