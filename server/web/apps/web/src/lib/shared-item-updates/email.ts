import { createHash } from 'node:crypto';
import { MAX_EMAIL_IDENTIFIER_LENGTH } from '@canopy/email-events';
import type { SharedItemKind } from '@canopy/protocol/shared-item-subscriptions';
import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';

const send = makeTransactionalEmailSender({
  log: loggerFor('shared-item-updates/email'),
});

export const SHARED_ITEM_UNSUBSCRIBE_PATH = '/installed-updates/unsubscribe';

export const SHARED_ITEM_UPDATE_EMAIL_FIELDS = [
  'itemName',
  'itemKind',
  'ownerName',
  'itemPath',
  'unsubscribeItemUrl',
  'unsubscribeAllUrl',
] as const;

export interface SharedItemUpdateEmailData {
  itemName: string;
  itemKind: SharedItemKind;
  ownerName: string;
  itemPath: string;
  unsubscribeItemUrl: string;
  unsubscribeAllUrl: string;
}

export function sharedItemUpdateTemplateKey(kind: SharedItemKind): string {
  return kind === 'automation'
    ? 'shared-automation-update-available'
    : 'shared-item-updated';
}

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

export async function sendSharedItemUpdateEmail(input: {
  email: string;
  businessKey: string;
  data: SharedItemUpdateEmailData;
}): Promise<void> {
  const { data } = input;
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
