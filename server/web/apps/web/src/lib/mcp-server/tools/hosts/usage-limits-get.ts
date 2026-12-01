import { z } from 'zod';
import { REMOTE_CONTROL_CAPABILITY_PROVIDER_USAGE_LIMITS } from '@canopy/protocol/remote-control/shell';
import {
  UsageLimitsGetResultSchema,
  type UsageLimitsGetResult,
} from '@canopy/protocol/provider-usage';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import { hostIdSchema } from '../../host-wire';
import { toolError } from '../../tool-errors';
import { connectedUsageLimitsGetRoute } from '../remote/remote-usage-limits-get';

const usageLimitsGetInputSchema = z.strictObject({
  host: hostIdSchema,
  limit: z.number().int().min(1).max(100).default(20),
  cursor: z.uuid().optional(),
});

type UsageLimitsGetInput = z.infer<typeof usageLimitsGetInputSchema>;

const usageLimitsGetSpec: HostToolSpec<
  UsageLimitsGetInput,
  UsageLimitsGetResult
> = {
  name: 'usage_limits_get',
  title: 'Get usage limits',
  description:
    'Gets the last reported limits for connected provider accounts, including multi-account proxy accounts. It does not refresh limits or include AI credits or wallet balances.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'new',
  hostSupport: {
    managed: false,
    connected: true,
    action: 'Reading provider usage limits',
  },
  hostFeatureGates: {
    managed: [],
    connected: ['remote:control'],
  },
  requiredHostCapability: REMOTE_CONTROL_CAPABILITY_PROVIDER_USAGE_LIMITS,
  paging: {
    kind: 'cursor',
    defaultLimit: 20,
    maxLimit: 100,
    cursorType: 'UUID',
  },
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: true,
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
    path: 'apps/web/src/lib/mcp-server/__tests__/tasks-tools-golden.test.ts',
    testCase: 'registers usage_limits_get as a connected read-only Tasks tool',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: usageLimitsGetInputSchema,
  output: UsageLimitsGetResultSchema,
  connected: async (input, context, remote) => {
    const parsedInput = usageLimitsGetInputSchema.safeParse(input);
    if (!parsedInput.success) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'The provider usage limits request is invalid.',
        ),
      };
    }
    const outcome = await connectedUsageLimitsGetRoute.connected(
      parsedInput.data,
      context,
      remote,
    );
    if (!outcome.ok) return outcome;
    const parsedOutput = UsageLimitsGetResultSchema.safeParse(outcome.output);
    return parsedOutput.success
      ? { ...outcome, output: parsedOutput.data }
      : {
          ok: false,
          error: toolError(
            'internal_error',
            'The tool could not complete the call.',
          ),
        };
  },
};

export const usageLimitsGet = defineHostTool(usageLimitsGetSpec);
