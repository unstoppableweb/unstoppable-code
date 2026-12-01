/**
 * Owner-aware copy shared by the AI credit top-up generic templates.
 *
 * Every billing email names the account it concerns (Personal or the
 * organization's display name), explains why the recipient got it, and links to
 * that account's billing page. Keeping those pieces here keeps the three
 * top-up definitions consistent.
 */
import { z } from 'zod';

import { collapseHeaderText, ellipsize } from './header-text';

/** Owner the email is about, as published by the web producer. */
export const billingOwnerSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('personal') }),
  z.strictObject({
    type: z.literal('organization'),
    name: z.string().nullable(),
  }),
]);

export type BillingOwner = z.infer<typeof billingOwnerSchema>;

/** A billing link must be an absolute http(s) URL, or null to use the default. */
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
      /** Account detail row value. */
      accountLabel: string;
    }
  | {
      kind: 'organization';
      /** Account detail row value. */
      accountLabel: string;
      /** Sanitized org name, or "your organization" when it is unknown. */
      name: string;
      /** Sentence-start form of `name`. */
      sentenceName: string;
      /** `name` in possessive form. */
      possessive: string;
      /** Sentence-start form of `possessive`. */
      sentencePossessive: string;
      /** Whether the organization name is known. */
      named: boolean;
      /** Why an org owner or admin received this email. */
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

/** The account's billing page, falling back to the worker's configured link. */
export function billingCtaHref(
  billingUrl: string | null,
  fallbackUrl: string,
): string {
  if (billingUrl !== null && isHttpUrl(billingUrl)) {
    return billingUrl;
  }
  return isHttpUrl(fallbackUrl) ? fallbackUrl : '';
}
