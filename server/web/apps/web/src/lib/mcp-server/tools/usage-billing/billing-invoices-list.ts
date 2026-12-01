import {
  getUserChargeHistory,
  getOrgChargeHistory,
} from '@/lib/billing/charge-history-service';
import { getOrgInvoices, getUserInvoices } from '@/lib/billing/invoice-service';
import { isCanonicalUuid } from '@/lib/uuid';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { defineTool } from '../../define-tool';
import { resolveOrganizationTarget } from '../../organization-target';
import { toolError, type ToolError } from '../../tool-errors';
import {
  BILLING_PAGE_DEFAULT_LIMIT,
  BILLING_PAGE_MAX_LIMIT,
  billingInvoicesListInputSchema,
  billingInvoicesListOutputSchema,
} from './billing-schemas';
import { decodeInvoiceCursor, encodeInvoiceCursor } from './invoice-cursor';

function billingServiceError(error: unknown): ToolError | null {
  if (!(error instanceof TeamServiceError)) return null;
  if (error.status === 400) {
    return toolError(
      'invalid_argument',
      'The billing history cursor is invalid.',
    );
  }
  if (error.status === 403) {
    return toolError(
      'role_required',
      'A higher organization role is required.',
    );
  }
  if (error.status === 404) {
    return toolError('not_found', 'The billing history cursor was not found.');
  }
  return null;
}

function internalError(): ToolError {
  return toolError('internal_error', 'Billing history could not be loaded.');
}

/** List customer-visible invoice periods or charge history for a billing owner. */
export const billingInvoicesList = defineTool({
  name: 'billing_invoices_list',
  server: 'account',
  title: 'Billing invoices and payment history',
  description:
    'Lists customer-facing invoices or payment history for your personal account or an explicitly selected organization.',
  group: 'billing',
  access: 'read',
  requiredScope: 'billing:read',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: ['billing'],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: BILLING_PAGE_DEFAULT_LIMIT,
    maxLimit: BILLING_PAGE_MAX_LIMIT,
    cursorType: 'UUID',
  },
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/usage-billing/billing.test.ts',
    testCase:
      'matches invoice and payment browser routes and denies organization pages below ADMIN',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: billingInvoicesListInputSchema,
  output: billingInvoicesListOutputSchema,
  run: async (input, context) => {
    let organizationId: string | undefined;
    if (input.organizationId !== undefined) {
      const resolved = await resolveOrganizationTarget(
        context,
        input.organizationId,
        { access: 'read', minRole: 'ADMIN' },
      );
      if (!resolved.ok) return resolved;
      if (resolved.organization.personal) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'Personal billing history is the default; omit organizationId to read it.',
          ),
        };
      }
      organizationId = resolved.organization.externalId;
    }

    const limit = input.limit ?? BILLING_PAGE_DEFAULT_LIMIT;

    if (input.kind === 'invoices') {
      const cursor =
        input.cursor === undefined
          ? undefined
          : decodeInvoiceCursor(input.cursor);
      if (input.cursor !== undefined && cursor === null) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'The invoice cursor is invalid.',
          ),
        };
      }

      try {
        const options = {
          limit,
          strictCursor: true,
          ...(cursor === undefined ? {} : { cursor }),
        };
        const page =
          organizationId === undefined
            ? await getUserInvoices({ id: context.user.id }, options)
            : await getOrgInvoices(
                { id: context.user.id },
                organizationId,
                options,
              );

        const items: Array<{
          invoiceId: string;
          number: string;
          issuedAt: string;
          periodStart: string;
          periodEnd: string;
          currency: string;
          status:
            | 'PAID'
            | 'REFUNDED'
            | 'PARTIALLY_REFUNDED'
            | 'NO_CHARGES'
            | 'DUE'
            | 'FREE_TRIAL';
          isCurrent: boolean;
          totalUsd: number;
          amountPaidUsd: number;
          amountRefundedUsd: number;
          lineItemCount: number;
          cardBrand: string | null;
          cardLast4: string | null;
        }> = [];
        for (const invoice of page.invoices) {
          const invoiceId = encodeInvoiceCursor(invoice.periodStart);
          if (invoiceId === null) {
            return { ok: false, error: internalError() };
          }
          items.push({
            invoiceId,
            number: invoice.number,
            issuedAt: invoice.issuedAt,
            periodStart: invoice.periodStart,
            periodEnd: invoice.periodEnd,
            currency: invoice.currency,
            status: invoice.status,
            isCurrent: invoice.isCurrent,
            totalUsd: invoice.totalUsd,
            amountPaidUsd: invoice.amountPaidUsd,
            amountRefundedUsd: invoice.amountRefundedUsd,
            lineItemCount: invoice.lineItemCount,
            cardBrand: invoice.cardBrand,
            cardLast4: invoice.cardLast4,
          });
        }

        const nextCursor =
          page.nextCursor === null
            ? null
            : encodeInvoiceCursor(page.nextCursor);
        if (page.nextCursor !== null && nextCursor === null) {
          return { ok: false, error: internalError() };
        }
        return {
          ok: true,
          output: { items, nextCursor },
          text: `Found ${items.length} invoice${items.length === 1 ? '' : 's'}.`,
        };
      } catch (error) {
        return {
          ok: false,
          error: billingServiceError(error) ?? internalError(),
        };
      }
    }

    try {
      const options = {
        limit,
        strictCursor: true,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      };
      const page =
        organizationId === undefined
          ? await getUserChargeHistory({ id: context.user.id }, options)
          : await getOrgChargeHistory(
              { id: context.user.id },
              organizationId,
              options,
            );
      if (page.nextCursor !== null && !isCanonicalUuid(page.nextCursor)) {
        return { ok: false, error: internalError() };
      }
      return {
        ok: true,
        output: { items: page.charges, nextCursor: page.nextCursor },
        text: `Found ${page.charges.length} payment${page.charges.length === 1 ? '' : 's'}.`,
      };
    } catch (error) {
      return {
        ok: false,
        error: billingServiceError(error) ?? internalError(),
      };
    }
  },
});
