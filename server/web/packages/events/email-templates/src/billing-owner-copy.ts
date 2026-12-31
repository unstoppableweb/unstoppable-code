import { z } from 'zod';

import { collapseHeaderText, ellipsize } from './header-text';

export const billingOwnerSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('personal') }),
  z.strictObject({
    type: z.literal('organization'),
    name: z.string().nullable(),
  }),
]);

export type BillingOwner = z.infer<typeof billingOwnerSchema>;

export const billingUrlSchema = z
  .string()
  .refine((value) => isHttpUrl(value), { message: 'Expected an http(s) URL' })
  .nullable();

const UNNAMED_ORGANIZATION = 'your organization';
const ORGANIZATION_NAME_MAX_LENGTH = 60;

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function capitalize(value: string): string {
  return value.length === 0
    ? value
    : value.charAt(0).toUpperCase() + value.slice(1);
}

export type BillingOwnerCopy =
  | {
      kind: 'personal';
      accountLabel: string;
    }
  | {
      kind: 'organization';
      accountLabel: string;
      name: string;
      sentenceName: string;
      possessive: string;
      sentencePossessive: string;
      named: boolean;
      footer: string;
    };

export function billingOwnerCopy(
  owner: BillingOwner,
  brandDisplayName: string,
): BillingOwnerCopy {
  if (owner.type === 'personal') {
    return { kind: 'personal', accountLabel: 'Personal' };
  }
  const sanitized =
    owner.name === null
      ? ''
      : ellipsize(collapseHeaderText(owner.name), ORGANIZATION_NAME_MAX_LENGTH);
  const named = sanitized.length > 0;
  const name = named ? sanitized : UNNAMED_ORGANIZATION;
  const possessive = `${name}’s`;
  const brand = ellipsize(collapseHeaderText(brandDisplayName), 60);
  return {
    kind: 'organization',
    accountLabel: named ? name : 'Organization',
    name,
    sentenceName: capitalize(name),
    possessive,
    sentencePossessive: capitalize(possessive),
    named,
    footer: `You received this email because you’re an owner or admin of ${name} on ${brand}.`,
  };
}

export function billingCtaHref(
  billingUrl: string | null,
  fallbackUrl: string,
): string {
  if (billingUrl !== null && isHttpUrl(billingUrl)) {
    return billingUrl;
  }
  return isHttpUrl(fallbackUrl) ? fallbackUrl : '';
}
