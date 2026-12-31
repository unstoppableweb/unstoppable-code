import { z } from 'zod';
import { ORGANIZATION_SETTINGS_NAV_TABS } from './navigation';
import { settingsRouteIdSchema } from './routes';

export const SETTINGS_BOOTSTRAP_VERSION = 1;

export const settingsOrganizationRoleSchema = z.enum([
  'OWNER',
  'ADMIN',
  'MEMBER',
]);

export type SettingsOrganizationRole = z.infer<
  typeof settingsOrganizationRoleSchema
>;

export const settingsOrganizationMembershipSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  logoUrl: z.string().nullable().optional(),
  role: settingsOrganizationRoleSchema,
  isPersonal: z.boolean(),
});

export type SettingsOrganizationMembership = z.infer<
  typeof settingsOrganizationMembershipSchema
>;

export const settingsOrganizationLapseSchema = z.looseObject({
  trialEndedAt: z.string().nullable(),
  lapseReason: z.string().nullable(),
  requiredPlanName: z.string().nullable(),
});

const organizationNavTabSchema = z.enum(ORGANIZATION_SETTINGS_NAV_TABS);

export const settingsOrganizationBootstrapSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  viewerRole: settingsOrganizationRoleSchema,
  isPersonal: z.boolean(),
  visibleTabs: z.array(organizationNavTabSchema),
  disabledTabs: z.array(organizationNavTabSchema),
  billingNeedsAttention: z.boolean(),
  aiGatewayEnabled: z.boolean().optional(),
  billingEnabled: z.boolean(),
  memoryEnabled: z.boolean(),
  digestsEnabled: z.boolean(),
  projectsEnabled: z.boolean(),
  canViewUsageStats: z.boolean(),
  freeAccess: z.boolean(),
  githubConnected: z.boolean().optional(),
  transcriptsEnabled: z.boolean().optional(),
  lapse: settingsOrganizationLapseSchema.nullable(),
});

export type SettingsOrganizationBootstrap = z.infer<
  typeof settingsOrganizationBootstrapSchema
>;

export const settingsBootstrapSchema = z.looseObject({
  version: z.literal(SETTINGS_BOOTSTRAP_VERSION),
  viewer: z.looseObject({
    id: z.string().min(1),
    email: z.string(),
    name: z.string().nullable(),
    image: z.string().nullable().optional(),
  }),
  account: z.looseObject({
    aiGatewayEnabled: z.boolean().optional(),
    billingEnabled: z.boolean(),
    digestsEnabled: z.boolean(),
    integrationsEnabled: z.boolean(),
    gitEnabled: z.boolean().optional(),
    delegationEnabled: z.boolean().optional(),
    providerApiKeys: z.boolean().optional(),
    freeAccess: z.boolean(),
  }),
  organizations: z.array(settingsOrganizationMembershipSchema),
  organization: settingsOrganizationBootstrapSchema.nullable(),
});

export type SettingsBootstrap = z.infer<typeof settingsBootstrapSchema>;

export const settingsBootstrapInputSchema = z.strictObject({
  organizationId: settingsRouteIdSchema.optional(),
});

export type SettingsBootstrapInput = z.infer<
  typeof settingsBootstrapInputSchema
>;

export function settingsBootstrapHasOrganization(
  bootstrap: Pick<SettingsBootstrap, 'organizations'>,
  organizationId: string,
): boolean {
  return bootstrap.organizations.some(
    (organization) => organization.id === organizationId,
  );
}
