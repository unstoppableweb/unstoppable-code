import { z } from 'zod';
import { isCapabilityBundleDigest } from '@canopy/protocol/capability-bundle';
import {
  parseAdminBody,
  requireHostedOperationsAdminApi,
} from '@/lib/admin/route-support';
import {
  CapabilityBundleDeliveryResolutionError,
  resolveCapabilityBundleDelivery,
} from '@/lib/cloud/capability-bundle-delivery-lease';
import { adminRoute } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

const paramsSchema = z.object({ leaseId: z.string().uuid() }).strict();
export const capabilityBundleDeliveryResolutionBodySchema = z
  .object({
    outcome: z.enum(['accepted', 'not-accepted']),
    deliveredDigest: z
      .string()
      .refine(isCapabilityBundleDigest, 'Invalid capability bundle digest'),
  })
  .strict();

interface RouteContext {
  params: Promise<{ leaseId: string }>;
}

export const PATCH = adminRoute(
  'cloud/capability-deliveries/[leaseId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireHostedOperationsAdminApi(request);
    if (!auth.ok) return auth.response;

    const parsedParams = paramsSchema.safeParse(await params);
    if (!parsedParams.success) {
      return Response.json(
        { error: 'Invalid delivery lease id' },
        { status: 400 },
      );
    }
    const parsed = await parseAdminBody(
      request,
      capabilityBundleDeliveryResolutionBodySchema,
    );
    if (!parsed.ok) return parsed.response;

    try {
      return Response.json(
        await resolveCapabilityBundleDelivery(
          parsedParams.data.leaseId,
          parsed.data.deliveredDigest,
          parsed.data.outcome,
          auth.principal.id,
        ),
      );
    } catch (error) {
      if (error instanceof CapabilityBundleDeliveryResolutionError) {
        return Response.json(
          { error: error.message },
          { status: error.status },
        );
      }
      throw error;
    }
  },
);
