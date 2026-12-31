import {
  personalAiGatewayConfigSchema,
  personalAiGatewayUseInCloudChatsSchema,
  personalAiGatewayKindSchema,
} from '../model-gateway';
import { CoreIntegrationProviderKeyListResultSchema } from '../canopy-core/core/integration/provider-key';
import { z } from 'zod';
import type { SettingsRoute } from './routes';
import { SOCIAL_PROVIDER_IDS, type PublicProfileSettings } from './account';
import type {
  AccountDigestDetail,
  DigestArchiveItem,
  DigestProfileAudience,
  DigestRequestCredits,
} from './account-digests';
import type {
  AccountBillingOrg,
  BillingChrome,
  InvoiceDetail,
} from './billing';
import { settingsDtoSchema } from './operation-definition';

export const ACCOUNT_PAGE_DATA_KINDS = [
  'account.account',
  'account.profile',
  'account.digests',
  'account.digest',
  'account.notifications',
  'account.integrations',
  'account.git',
  'account.plugins',
  'account.mcp',
  'account.delegation',
  'account.security',
  'account.model-providers',
  'account.cloud-chats',
  'account.ai-gateway',
  'account.billing',
  'account.invoice',
  'account.labs',
  'account.appearance',
] as const;

export type AccountPageDataKind = (typeof ACCOUNT_PAGE_DATA_KINDS)[number];

const nullableString = z.string().nullable();

export const accountAccountPageDataSchema = z.looseObject({
  kind: z.literal('account.account'),
  data: z.looseObject({
    initialName: z.string(),
    initialImage: nullableString,
    role: z.string(),
    email: z.string(),
  }),
});

export const accountProfilePageDataSchema = z.looseObject({
  kind: z.literal('account.profile'),
  data: z.looseObject({
    initialSettings: settingsDtoSchema<PublicProfileSettings | null>(
      z
        .looseObject({
          username: nullableString,
          enabled: z.boolean(),
          bio: nullableString,
          links: z.array(
            z.looseObject({ platform: z.string(), url: z.string() }),
          ),
          showCost: z.boolean(),
          showHeatmap: z.boolean(),
        })
        .nullable(),
    ),
    displayName: z.string(),
    avatarUrl: nullableString,
  }),
});

const digestArchiveItemShape = z.looseObject({
  externalId: z.string(),
  cadence: z.string(),
  periodStart: z.string(),
  periodEnd: z.string(),
  headline: nullableString,
  variant: z.string(),
  status: z.string(),
  createdAt: z.string(),
});

export const accountDigestsPageDataSchema = z.looseObject({
  kind: z.literal('account.digests'),
  data: z.looseObject({
    digests: settingsDtoSchema<DigestArchiveItem[]>(
      z.array(digestArchiveItemShape),
    ),
    billing: z.discriminatedUnion('status', [
      z.looseObject({
        status: z.literal('ok'),
        billing: settingsDtoSchema<DigestRequestCredits>(
          z.looseObject({
            spendable: z.boolean(),
            balanceCredits: z.number(),
            fundingKey: z.number(),
            fundingLabel: nullableString,
          }),
        ),
      }),
      z.looseObject({ status: z.literal('unavailable') }),
    ]),
  }),
});

export const accountDigestPageDataSchema = z.looseObject({
  kind: z.literal('account.digest'),
  data: z.looseObject({
    digest: settingsDtoSchema<AccountDigestDetail>(
      z.looseObject({
        externalId: z.string(),
        subjectType: z.string(),
        cadence: z.string(),
        periodStart: z.string(),
        periodEnd: z.string(),
        headline: nullableString,
        executiveSummaryMarkdown: nullableString,
        bodyMarkdown: nullableString,
        variant: z.string(),
      }),
    ),
    audiences: settingsDtoSchema<DigestProfileAudience[]>(
      z.array(
        z.looseObject({
          organizationId: z.string(),
          organizationName: z.string(),
          featured: z.boolean(),
          lapsed: z.boolean(),
        }),
      ),
    ),
    neighbors: z.looseObject({
      olderDigestId: nullableString,
      newerDigestId: nullableString,
    }),
  }),
});

export const accountNotificationsPageDataSchema = z.looseObject({
  kind: z.literal('account.notifications'),
  data: z.looseObject({}),
});

export const accountLabsPageDataSchema = z.looseObject({
  kind: z.literal('account.labs'),
  data: z.looseObject({}),
});

export const accountPluginsPageDataSchema = z.looseObject({
  kind: z.literal('account.plugins'),
  data: z.looseObject({}),
});

export const accountMcpPageDataSchema = z.looseObject({
  kind: z.literal('account.mcp'),
  data: z.looseObject({}),
});

export const accountAppearancePageDataSchema = z.looseObject({
  kind: z.literal('account.appearance'),
  data: z.looseObject({}),
});

export const accountDelegationPageDataSchema = z.looseObject({
  kind: z.literal('account.delegation'),
  data: z.looseObject({}),
});

export const accountIntegrationsPageDataSchema = z.looseObject({
  kind: z.literal('account.integrations'),
  data: z.looseObject({
    userId: z.string().min(1),
    githubCloud: z.boolean().optional(),
    gitPage: z.boolean().optional(),
    slack: z.boolean().optional(),
    messagingChannels: z.array(z.string()).optional(),
  }),
});

export const accountGitPageDataSchema = z.looseObject({
  kind: z.literal('account.git'),
  data: z.looseObject({
    userId: z.string().min(1),
  }),
});

export const accountSecurityPageDataSchema = z.looseObject({
  kind: z.literal('account.security'),
  data: z.looseObject({
    brandDisplayName: z.string(),
    emailPasswordAuthEnabled: z.boolean(),
    linkableProviders: z
      .array(z.string())
      .transform((ids) =>
        SOCIAL_PROVIDER_IDS.filter((provider) => ids.includes(provider)),
      )
      .optional(),
  }),
});

export const accountBillingPageDataSchema = z.looseObject({
  kind: z.literal('account.billing'),
  data: z.looseObject({
    orgs: settingsDtoSchema<AccountBillingOrg[]>(
      z.array(
        z.looseObject({
          id: z.string(),
          name: z.string(),
          canManageBilling: z.boolean(),
        }),
      ),
    ),
    orgCovered: z.boolean(),
    chrome: settingsDtoSchema<BillingChrome | null>(
      z
        .looseObject({
          planDisplayName: nullableString,
          trial: z
            .looseObject({ active: z.boolean(), endsAt: z.string() })
            .nullable(),
          hasPaymentMethod: z.boolean(),
        })
        .nullable(),
    ),
    freeAccess: z.boolean(),
  }),
});

export const accountInvoicePageDataSchema = z.looseObject({
  kind: z.literal('account.invoice'),
  data: z.looseObject({
    invoice: settingsDtoSchema<InvoiceDetail>(
      z.looseObject({
        id: z.string(),
        number: z.string(),
        issuedAt: z.string(),
        periodStart: z.string(),
        periodEnd: z.string(),
        currency: z.string(),
        status: z.string(),
        isCurrent: z.boolean(),
        billTo: z.looseObject({
          kind: z.enum(['user', 'organization']),
          name: z.string(),
          email: nullableString,
        }),
        lineItems: z.array(z.looseObject({ id: z.string() })),
        subtotalUsd: z.number(),
        taxUsd: z.number(),
        totalUsd: z.number(),
        amountPaidUsd: z.number(),
        amountRefundedUsd: z.number(),
        credits: z.looseObject({
          usageGroups: z.array(z.looseObject({})),
          totalUsedCredits: z.number(),
          addedGroups: z.array(z.looseObject({})),
          totalAddedCredits: z.number(),
        }),
      }),
    ),
  }),
});

export const accountModelProvidersPageDataSchema = z.looseObject({
  kind: z.literal('account.model-providers'),
  data: CoreIntegrationProviderKeyListResultSchema,
});
export type AccountModelProvidersPageData = z.infer<
  typeof accountModelProvidersPageDataSchema
>;

export const accountCloudChatsPageDataSchema = z.looseObject({
  kind: z.literal('account.cloud-chats'),
  data: z.looseObject({
    providerKeys: CoreIntegrationProviderKeyListResultSchema.nullable(),
    delegation: z.boolean(),
  }),
});
export type AccountCloudChatsPageData = z.infer<
  typeof accountCloudChatsPageDataSchema
>;

export const accountAiGatewayPageDataSchema = z.looseObject({
  kind: z.literal('account.ai-gateway'),
  data: z.looseObject({
    organizationId: z.uuid(),
    gateway: personalAiGatewayConfigSchema.nullable(),
    useInCloudChats: personalAiGatewayUseInCloudChatsSchema,
    gatewayKind: personalAiGatewayKindSchema,
  }),
});
export type AccountAiGatewayPageData = z.infer<
  typeof accountAiGatewayPageDataSchema
>;

export const accountPageDataSchema = z.discriminatedUnion('kind', [
  accountAccountPageDataSchema,
  accountProfilePageDataSchema,
  accountDigestsPageDataSchema,
  accountDigestPageDataSchema,
  accountNotificationsPageDataSchema,
  accountIntegrationsPageDataSchema,
  accountGitPageDataSchema,
  accountPluginsPageDataSchema,
  accountMcpPageDataSchema,
  accountDelegationPageDataSchema,
  accountSecurityPageDataSchema,
  accountModelProvidersPageDataSchema,
  accountCloudChatsPageDataSchema,
  accountAiGatewayPageDataSchema,
  accountBillingPageDataSchema,
  accountInvoicePageDataSchema,
  accountLabsPageDataSchema,
  accountAppearancePageDataSchema,
]);

export type AccountAccountPageData = z.infer<
  typeof accountAccountPageDataSchema
>;
export type AccountProfilePageData = z.infer<
  typeof accountProfilePageDataSchema
>;
export type AccountDigestsPageData = z.infer<
  typeof accountDigestsPageDataSchema
>;
export type AccountDigestPageData = z.infer<typeof accountDigestPageDataSchema>;
export type AccountNotificationsPageData = z.infer<
  typeof accountNotificationsPageDataSchema
>;
export type AccountIntegrationsPageData = z.infer<
  typeof accountIntegrationsPageDataSchema
>;
export type AccountGitPageData = z.infer<typeof accountGitPageDataSchema>;
export type AccountPluginsPageData = z.infer<
  typeof accountPluginsPageDataSchema
>;
export type AccountMcpPageData = z.infer<typeof accountMcpPageDataSchema>;
export type AccountDelegationPageData = z.infer<
  typeof accountDelegationPageDataSchema
>;
export type AccountSecurityPageData = z.infer<
  typeof accountSecurityPageDataSchema
>;
export type AccountBillingPageData = z.infer<
  typeof accountBillingPageDataSchema
>;
export type AccountInvoicePageData = z.infer<
  typeof accountInvoicePageDataSchema
>;
export type AccountLabsPageData = z.infer<typeof accountLabsPageDataSchema>;
export type AccountAppearancePageData = z.infer<
  typeof accountAppearancePageDataSchema
>;
export type AccountPageData = z.infer<typeof accountPageDataSchema>;

export function accountPageDataKindForRoute(
  route: SettingsRoute,
): AccountPageDataKind | null {
  if (route.scope !== 'account') return null;
  switch (route.page) {
    case 'account':
      return 'account.account';
    case 'profile':
      return 'account.profile';
    case 'digests':
      return route.digestId === undefined
        ? 'account.digests'
        : 'account.digest';
    case 'notifications':
      return 'account.notifications';
    case 'integrations':
      return 'account.integrations';
    case 'git':
      return 'account.git';
    case 'plugins':
      return 'account.plugins';
    case 'mcp':
      return 'account.mcp';
    case 'delegation':
      return 'account.delegation';
    case 'security':
      return 'account.security';
    case 'model-providers':
      return 'account.model-providers';
    case 'cloud-chats':
      return 'account.cloud-chats';
    case 'ai-gateway':
      return 'account.ai-gateway';
    case 'billing':
      return route.invoiceId === undefined
        ? 'account.billing'
        : 'account.invoice';
    case 'labs':
      return 'account.labs';
    case 'appearance':
      return 'account.appearance';
  }
}
