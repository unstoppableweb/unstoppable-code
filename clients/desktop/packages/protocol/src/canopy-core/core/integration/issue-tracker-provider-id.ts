import { z } from 'zod';

export {
  ISSUE_TRACKER_CONNECTIONS_MAX,
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  issueTrackerCredentialEnvSuffix,
} from './issue-tracker-descriptor';

export const ISSUE_TRACKER_PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const ISSUE_TRACKER_RESERVED_PROVIDER_IDS = Object.freeze([
  'github',
  'github-pat',
] as const);

export function isReservedIssueTrackerProviderId(providerId: string): boolean {
  return ISSUE_TRACKER_RESERVED_PROVIDER_IDS.some((id) => id === providerId);
}

export const IssueTrackerProviderIdSchema = z
  .string()
  .regex(ISSUE_TRACKER_PROVIDER_ID_PATTERN)
  .refine((providerId) => !isReservedIssueTrackerProviderId(providerId), {
    message: 'This id is reserved and names no issue tracker provider.',
  })
  .describe('A registered issue tracker provider, such as `linear`.')
  .meta({ not: { enum: [...ISSUE_TRACKER_RESERVED_PROVIDER_IDS] } });

export type IssueTrackerProviderId = z.output<
  typeof IssueTrackerProviderIdSchema
>;

export const IssueTrackerConnectionSchema = z.strictObject({
  providerId: IssueTrackerProviderIdSchema,
  site: z
    .string()
    .min(1)
    .max(256)
    .nullable()
    .describe(
      'The workspace or site; null when the provider has not named it.',
    ),
});

export type IssueTrackerConnection = z.output<
  typeof IssueTrackerConnectionSchema
>;

export function isIssueTrackerConnection(
  value: unknown,
): value is IssueTrackerConnection {
  return IssueTrackerConnectionSchema.safeParse(value).success;
}

export function issueTrackerCredentialKind<
  const ProviderId extends IssueTrackerProviderId,
>(providerId: ProviderId): `${ProviderId}.apiToken` {
  return `${providerId}.apiToken`;
}

export type IssueTrackerCredentialWrite =
  | { readonly kind: 'set'; readonly secret: string }
  | { readonly kind: 'clear' };

export function issueTrackerCredentialWriteOf(
  input: string,
): IssueTrackerCredentialWrite {
  const secret = input.trim();
  return secret.length === 0 ? { kind: 'clear' } : { kind: 'set', secret };
}
