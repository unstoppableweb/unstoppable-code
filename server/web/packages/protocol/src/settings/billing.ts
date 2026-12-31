import {
  isBillingCapability,
  type BillingCapability,
  type BillingPresentation,
  type EntitlementSource,
} from '../billing/index';
import type { OrgTeamsLapseReason } from './organization';
import type {
  AiCreditsLedgerEntry,
  AiCreditsLedgerPage,
  AiCreditsOrgPoolFunding,
  AiCreditsSource,
} from '../llm-gateway/index';

export const ACCOUNT_BILLING_READ_ROUTES = {
  summary: '/account/billing',
  history: '/account/billing/history',
  invoices: '/account/billing/invoices',
  credits: '/account/billing/credits',
  creditsLedger: '/account/billing/credits/ledger',
} as const;

function pagedPath(
  base: string,
  opts?: { limit?: number; cursor?: string | null },
): string {
  const params = new URLSearchParams();
  if (opts?.limit !== undefined) {
    params.set('limit', String(opts.limit));
  }
  if (opts?.cursor) {
    params.set('cursor', opts.cursor);
  }
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

export function billingHistoryPath(opts?: {
  limit?: number;
  cursor?: string | null;
}): string {
  return pagedPath(ACCOUNT_BILLING_READ_ROUTES.history, opts);
}

export function billingInvoicesPath(opts?: {
  limit?: number;
  cursor?: string | null;
}): string {
  return pagedPath(ACCOUNT_BILLING_READ_ROUTES.invoices, opts);
}

export type BillingModel = 'FLAT' | 'PER_SEAT';

export type BillingLiveStatus = 'TRIALING' | 'ACTIVE' | 'PAST_DUE' | 'CANCELED';

export interface BillingSummaryPlan {
  key: string;
  displayName: string;
  billingModel: BillingModel;
}

export interface BillingSummaryPaymentMethod {
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

export interface BillingSummaryTrial {
  active: boolean;
  endsAt: string;
}

export interface AccountBillingOrg {
  id: string;
  name: string;
  canManageBilling: boolean;
}

export interface PendingCancellation {
  effectiveAt: string;
  requestedAt: string | null;
}

export interface BillingSummary {
  plan: BillingSummaryPlan | null;
  status: BillingLiveStatus | null;
  trial: BillingSummaryTrial | null;
  nextBillingDate: string | null;
  nextBillingAmountUsd: number | null;
  upgradeChargeUsd?: number | null;
  seatCount: number | null;
  paymentMethod: BillingSummaryPaymentMethod | null;
  walletBalanceUsd: number;
  capabilities: BillingCapability[];
  coverageNotes: string[];
  pendingCancellation?: PendingCancellation | null;
  complimentary?: boolean;
  trialEndedAt?: string | null;
  lapseReason?: OrgTeamsLapseReason | null;
}

export interface ChargeHistoryItem {
  id: string;
  kind: string;
  status: string;
  amountUsd: number;
  amountRefundedUsd?: number | null;
  currency: string;
  description: string | null;
  seatCount: number | null;
  periodStart: string | null;
  periodEnd: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  createdAt: string;
}

export interface ChargePage {
  charges: ChargeHistoryItem[];
  nextCursor: string | null;
}

export const INVOICE_STATUSES = [
  'PAID',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
  'NO_CHARGES',
  'DUE',
  'FREE_TRIAL',
] as const;

export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export function isInvoiceStatus(value: unknown): value is InvoiceStatus {
  return INVOICE_STATUSES.some((status) => status === value);
}

export interface InvoiceListItem {
  id: string;
  number: string;
  issuedAt: string;
  periodStart: string;
  periodEnd: string;
  currency: string;
  status: InvoiceStatus;
  isCurrent: boolean;
  totalUsd: number;
  amountPaidUsd: number;
  amountRefundedUsd?: number | null;
  lineItemCount: number;
  cardBrand: string | null;
  cardLast4: string | null;
}

export interface InvoicePage {
  invoices: InvoiceListItem[];
  nextCursor: string | null;
}

export interface InvoiceLineItem {
  id: string;
  kind: string;
  status: string;
  description: string | null;
  quantity: number | null;
  unitPriceUsd: number | null;
  amountUsd: number;
  amountRefundedUsd: number;
  servicePeriodStart: string | null;
  servicePeriodEnd: string | null;
  chargedAt: string;
  cardBrand: string | null;
  cardLast4: string | null;
}

export interface InvoiceBillTo {
  kind: 'user' | 'organization';
  name: string;
  email: string | null;
}

export interface InvoiceCreditUsageGroup {
  key: string;
  label: string;
  reason: string;
  modelVersion: string | null;
  entryCount: number;
  creditsUsed: number;
}

export interface InvoiceCreditAddedGroup {
  transactionType: string;
  label: string;
  entryCount: number;
  creditsAdded: number;
}

export interface InvoiceCreditActivity {
  usageGroups: InvoiceCreditUsageGroup[];
  totalUsedCredits: number;
  addedGroups: InvoiceCreditAddedGroup[];
  totalAddedCredits: number;
}

export interface InvoiceDetail {
  id: string;
  number: string;
  issuedAt: string;
  periodStart: string;
  periodEnd: string;
  currency: string;
  status: InvoiceStatus;
  isCurrent: boolean;
  billTo: InvoiceBillTo;
  lineItems: InvoiceLineItem[];
  subtotalUsd: number;
  taxUsd: number;
  totalUsd: number;
  amountPaidUsd: number;
  amountRefundedUsd: number;
  credits: InvoiceCreditActivity;
}

export interface BillingChrome {
  planDisplayName: string | null;
  trial: { active: boolean; endsAt: string } | null;
  hasPaymentMethod: boolean;
  planKey?: string | null;
  source?: EntitlementSource;
  displayPlan?: {
    key: string;
    displayName: string;
    source: EntitlementSource;
  } | null;
  billingPresentation?: BillingPresentation | null;
  pendingCancellation?: PendingCancellation | null;
  freeAccess?: boolean;
}

export interface PaymentMethodSummary {
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
}

export interface CreditsConsumptionSplit {
  dripCredits: string;
  allotmentCredits: string;
  purchasedCredits: string;
}

export interface CreditsAutoTopUpSettings {
  enabled: boolean;
  amountUsd: number | null;
  thresholdCredits: number | null;
  maxMonthlyUsd: number | null;
  disabledReason: string | null;
}

export const CREDITS_USAGE_PERIOD_KINDS = [
  'billing-cycle',
  'calendar-month',
  'rolling-30-days',
] as const;

export type CreditsUsagePeriodKind =
  (typeof CREDITS_USAGE_PERIOD_KINDS)[number];

export interface CreditsSummary {
  balanceCredits: number;
  balanceUsd: number;
  creditPriceUsd?: number;
  split: CreditsConsumptionSplit;
  allotmentTotalCredits: number;
  dailyDripCapCredits: number;
  nextRefillAt: string | null;
  nextAllotmentAt: string | null;
  autoTopUp: CreditsAutoTopUpSettings;
  monthlySpentUsd: number;
  usedThisCycleCredits: number;
  usagePeriodStart: string;
  usagePeriodEnd: string | null;
  usagePeriodKind: CreditsUsagePeriodKind;
  monthlyResetAt: string;
  activeSource: AiCreditsSource;
  udLinked: boolean;
  orgPool?: AiCreditsOrgPoolFunding | null;
  seatCount?: number;
  perSeatAllotmentCredits?: number;
}

export type CreditsLedgerPage = AiCreditsLedgerPage;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || typeof value === 'number';
}

function isOptionalNumber(value: unknown): value is number | null | undefined {
  return value == null || typeof value === 'number';
}

function isBillingSummaryPlan(value: unknown): value is BillingSummaryPlan {
  return (
    isRecord(value) &&
    typeof value.key === 'string' &&
    typeof value.displayName === 'string' &&
    (value.billingModel === 'FLAT' || value.billingModel === 'PER_SEAT')
  );
}

function isBillingSummaryPaymentMethod(
  value: unknown,
): value is BillingSummaryPaymentMethod {
  return (
    isRecord(value) &&
    typeof value.brand === 'string' &&
    typeof value.last4 === 'string' &&
    typeof value.expMonth === 'number' &&
    typeof value.expYear === 'number'
  );
}

const BILLING_LIVE_STATUSES: ReadonlySet<string> = new Set([
  'TRIALING',
  'ACTIVE',
  'PAST_DUE',
  'CANCELED',
]);

export function isBillingLiveStatus(
  value: unknown,
): value is BillingLiveStatus {
  return typeof value === 'string' && BILLING_LIVE_STATUSES.has(value);
}

function isBillingSummaryTrial(value: unknown): value is BillingSummaryTrial {
  return (
    isRecord(value) &&
    typeof value.active === 'boolean' &&
    typeof value.endsAt === 'string'
  );
}

function isPendingCancellation(value: unknown): value is PendingCancellation {
  return (
    isRecord(value) &&
    typeof value.effectiveAt === 'string' &&
    isNullableString(value.requestedAt)
  );
}

export function isBillingSummary(value: unknown): value is BillingSummary {
  return (
    isRecord(value) &&
    (value.pendingCancellation === undefined ||
      value.pendingCancellation === null ||
      isPendingCancellation(value.pendingCancellation)) &&
    (value.plan === null || isBillingSummaryPlan(value.plan)) &&
    (value.status === null || isBillingLiveStatus(value.status)) &&
    (value.trial === null || isBillingSummaryTrial(value.trial)) &&
    isNullableString(value.nextBillingDate) &&
    isNullableNumber(value.nextBillingAmountUsd) &&
    (value.upgradeChargeUsd === undefined ||
      isNullableNumber(value.upgradeChargeUsd)) &&
    (value.complimentary === undefined ||
      typeof value.complimentary === 'boolean') &&
    isNullableNumber(value.seatCount) &&
    (value.paymentMethod === null ||
      isBillingSummaryPaymentMethod(value.paymentMethod)) &&
    typeof value.walletBalanceUsd === 'number' &&
    Array.isArray(value.capabilities) &&
    value.capabilities.every(isBillingCapability) &&
    Array.isArray(value.coverageNotes) &&
    value.coverageNotes.every((n) => typeof n === 'string')
  );
}

function isChargeHistoryItem(value: unknown): value is ChargeHistoryItem {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.status === 'string' &&
    typeof value.amountUsd === 'number' &&
    isOptionalNumber(value.amountRefundedUsd) &&
    typeof value.currency === 'string' &&
    isNullableString(value.description) &&
    isNullableNumber(value.seatCount) &&
    isNullableString(value.periodStart) &&
    isNullableString(value.periodEnd) &&
    isNullableString(value.cardBrand) &&
    isNullableString(value.cardLast4) &&
    typeof value.createdAt === 'string'
  );
}

export function isChargePage(value: unknown): value is ChargePage {
  return (
    isRecord(value) &&
    Array.isArray(value.charges) &&
    value.charges.every(isChargeHistoryItem) &&
    isNullableString(value.nextCursor)
  );
}

function isInvoiceListItem(value: unknown): value is InvoiceListItem {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.number === 'string' &&
    typeof value.issuedAt === 'string' &&
    typeof value.periodStart === 'string' &&
    typeof value.periodEnd === 'string' &&
    typeof value.currency === 'string' &&
    isInvoiceStatus(value.status) &&
    typeof value.isCurrent === 'boolean' &&
    typeof value.totalUsd === 'number' &&
    typeof value.amountPaidUsd === 'number' &&
    isOptionalNumber(value.amountRefundedUsd) &&
    typeof value.lineItemCount === 'number' &&
    isNullableString(value.cardBrand) &&
    isNullableString(value.cardLast4)
  );
}

export function isInvoicePage(value: unknown): value is InvoicePage {
  return (
    isRecord(value) &&
    Array.isArray(value.invoices) &&
    value.invoices.every(isInvoiceListItem) &&
    isNullableString(value.nextCursor)
  );
}

export function isPaymentMethodSummary(
  value: unknown,
): value is PaymentMethodSummary {
  return (
    isRecord(value) &&
    isNullableString(value.brand) &&
    isNullableString(value.last4) &&
    isNullableNumber(value.expMonth) &&
    isNullableNumber(value.expYear)
  );
}

function isAiCreditsSource(value: unknown): value is AiCreditsSource {
  return value === 'unstoppable' || value === 'canopy';
}

function isCreditsConsumptionSplit(
  value: unknown,
): value is CreditsConsumptionSplit {
  return (
    isRecord(value) &&
    typeof value.dripCredits === 'string' &&
    typeof value.allotmentCredits === 'string' &&
    typeof value.purchasedCredits === 'string'
  );
}

function isCreditsAutoTopUpSettings(
  value: unknown,
): value is CreditsAutoTopUpSettings {
  return (
    isRecord(value) &&
    typeof value.enabled === 'boolean' &&
    isNullableNumber(value.amountUsd) &&
    isNullableNumber(value.thresholdCredits) &&
    isNullableNumber(value.maxMonthlyUsd) &&
    isNullableString(value.disabledReason)
  );
}

function isCreditsUsagePeriodKind(
  value: unknown,
): value is CreditsUsagePeriodKind {
  return CREDITS_USAGE_PERIOD_KINDS.some((kind) => kind === value);
}

export function isCreditsSummary(value: unknown): value is CreditsSummary {
  return (
    isRecord(value) &&
    typeof value.balanceCredits === 'number' &&
    typeof value.balanceUsd === 'number' &&
    (value.creditPriceUsd === undefined ||
      typeof value.creditPriceUsd === 'number') &&
    isCreditsConsumptionSplit(value.split) &&
    typeof value.allotmentTotalCredits === 'number' &&
    typeof value.dailyDripCapCredits === 'number' &&
    isNullableString(value.nextRefillAt) &&
    isNullableString(value.nextAllotmentAt) &&
    isCreditsAutoTopUpSettings(value.autoTopUp) &&
    typeof value.monthlySpentUsd === 'number' &&
    typeof value.usagePeriodStart === 'string' &&
    isNullableString(value.usagePeriodEnd) &&
    isCreditsUsagePeriodKind(value.usagePeriodKind) &&
    typeof value.monthlyResetAt === 'string' &&
    isAiCreditsSource(value.activeSource) &&
    typeof value.udLinked === 'boolean' &&
    (value.orgPool === undefined ||
      value.orgPool === null ||
      (isRecord(value.orgPool) &&
        typeof value.orgPool.orgId === 'string' &&
        typeof value.orgPool.orgName === 'string')) &&
    (value.seatCount === undefined || typeof value.seatCount === 'number') &&
    (value.perSeatAllotmentCredits === undefined ||
      typeof value.perSeatAllotmentCredits === 'number')
  );
}

export function isCreditsAutoTopUpSettingsResponse(
  value: unknown,
): value is CreditsAutoTopUpSettings {
  return isCreditsAutoTopUpSettings(value);
}

function isCreditsLedgerEntry(value: unknown): value is AiCreditsLedgerEntry {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.credits === 'number' &&
    (value.source === undefined || typeof value.source === 'string') &&
    (value.description === undefined || typeof value.description === 'string')
  );
}

export function isCreditsLedgerPage(
  value: unknown,
): value is CreditsLedgerPage {
  return (
    isRecord(value) &&
    typeof value.email === 'string' &&
    Array.isArray(value.entries) &&
    value.entries.every(isCreditsLedgerEntry) &&
    (value.nextCursor === undefined || typeof value.nextCursor === 'string')
  );
}
