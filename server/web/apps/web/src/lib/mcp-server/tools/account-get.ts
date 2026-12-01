import { z } from 'zod';
import { defineTool } from '../define-tool';
import { toolError } from '../tool-errors';
import { getOrganizationStatusProjection } from './organization-status';

const outputSchema = z.strictObject({
  user: z.strictObject({
    userId: z.string().uuid(),
    name: z.string().max(512),
    // Output validation guards shape, not address syntax: a stored address
    // that is unusual but real must not turn into an internal error.
    email: z.string().max(320),
  }),
  personalOrganizationId: z.string().uuid().nullable(),
  organizations: z.array(
    z.strictObject({
      organizationId: z.string().uuid(),
      name: z.string().max(512),
      role: z.enum(['OWNER', 'ADMIN', 'MEMBER']),
      personal: z.boolean(),
      teamsEntitled: z.boolean(),
    }),
  ),
});

/** Returns the authenticated user's profile and current organization state. */
export const accountGet = defineTool({
  name: 'account_get',
  server: 'account',
  title: 'Account profile',
  description:
    'Returns your account identity and visible organization memberships, including each organization’s current Teams entitlement state.',
  group: 'account',
  access: 'read',
  requiredScope: 'account:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/account-get.test.ts',
    testCase:
      'projects account membership entitlements like the account response',
  },
  shippingPreconditions: [],
  shippingSlice: 'S1',
  input: z.strictObject({}),
  output: outputSchema,
  run: async (_input, context) => {
    const projection = await getOrganizationStatusProjection(context.user.id);
    if (!projection.user) {
      return {
        ok: false,
        error: toolError('not_found', 'The account could not be found.'),
      };
    }
    return {
      ok: true,
      output: {
        user: {
          userId: projection.user.userId,
          name: projection.user.name,
          email: projection.user.email,
        },
        personalOrganizationId: projection.user.personalOrganizationId,
        organizations: projection.organizations,
      },
      text: `Your account has ${projection.organizations.length} visible organization memberships.`,
    };
  },
});
