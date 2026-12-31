import type { CoreEventRecord, EventJournal } from '@canopy/core-runtime';
import { buildFeatureFlagTargetingContext } from '@canopy/core-runtime/feature-flag';
import {
  hasCloudAccountCredential,
  isGuestCloudAccount,
  type CloudAccountRecord,
  type DaemonCloudAccountServices,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { FeatureFlagEvaluator } from '@canopy/core-runtime/node/feature-flag';
import {
  CORE_CONFIG_COMMITTED_EVENT,
  CORE_CONFIG_INVALIDATED_EVENT,
  CORE_CONFIG_USAGE_DATA_POLICY_CHANGED_EVENT,
  FeatureFlagTargetingContextSchema,
  type FeatureFlagTargetingContext,
} from '@canopy/protocol/canopy-core';
import type { UsageDataPolicySnapshot } from '@canopy/protocol/usage-data';

const DESKTOP_GRACE_MS = 15_000;
const RETRY_FIRST_MS = 5_000;
const RETRY_MAX_MS = 300_000;

const POLICY_EVENTS: ReadonlySet<string> = new Set([
  CORE_CONFIG_COMMITTED_EVENT,
  CORE_CONFIG_INVALIDATED_EVENT,
  CORE_CONFIG_USAGE_DATA_POLICY_CHANGED_EVENT,
]);

export interface DaemonAccountTargetingOptions {
  readonly evaluator: FeatureFlagEvaluator;
  readonly clientSideId: string;
  readonly appVersion: string;
  readonly operatingSystem: string;
  readonly account: {
    readonly authority: Pick<DaemonCloudAccountServices['authority'], 'read'>;
    readonly requests: Pick<
      DaemonCloudAccountServices['requests'],
      'onAccountChanged'
    >;
  };
  readonly readPolicy: () => Promise<UsageDataPolicySnapshot>;
  readonly journal: Pick<EventJournal<CoreEventRecord>, 'head' | 'subscribe'>;
  readonly desktopAttached: boolean;
  readonly desktopGraceMs?: number;
}

export interface DaemonAccountTargeting {
  desktopPresence(attached: boolean): void;
  stop(): void;
}

function idsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const id: unknown =
      typeof entry === 'object' && entry !== null
        ? Reflect.get(entry, 'id')
        : undefined;
    return typeof id === 'string' ? [id.trim()] : [];
  });
}

function daemonAccountTargetingContext(
  record: CloudAccountRecord,
  build: { readonly appVersion: string; readonly operatingSystem: string },
): FeatureFlagTargetingContext | null {
  const { accountId, entry } = record;
  if (accountId === null) return null;
  const email: unknown = Reflect.get(Object(entry['account']), 'email');
  const parsed = FeatureFlagTargetingContextSchema.safeParse(
    buildFeatureFlagTargetingContext({
      anonymousKey: '',
      operatingSystem: build.operatingSystem,
      architecture: process.arch,
      appVersion: build.appVersion,
      github: { id: null, username: null, email: null },
      claude: { email: null },
      codex: { email: null },
      canopy: {
        userIds: [accountId],
        emails: typeof email === 'string' ? [email] : [],
        organizationIds: idsOf(entry['organizations']),
        teamIds: idsOf(entry['teams']),
      },
    }),
  );
  return parsed.success ? parsed.data : null;
}

export function startDaemonAccountTargeting(
  options: DaemonAccountTargetingOptions,
): DaemonAccountTargeting {
  const { evaluator, account } = options;
  const graceMs = options.desktopGraceMs ?? DESKTOP_GRACE_MS;
  let attached = options.desktopAttached;
  let waitingForDesktop = false;
  let accountUnconfirmed = false;
  let stopped = false;
  let pass = 0;
  let retryMs = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (ms: number): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      waitingForDesktop = false;
      run();
    }, ms);
    timer.unref?.();
  };
  const retry = (): void => {
    if (stopped || attached || waitingForDesktop) return;
    retryMs = Math.min(retryMs * 2 || RETRY_FIRST_MS, RETRY_MAX_MS);
    schedule(retryMs);
  };
  const run = (): void => void sync().catch(retry);

  async function sync(): Promise<void> {
    const mine = ++pass;
    const read = await account.authority.read().catch(() => null);
    const policy = await options.readPolicy().catch(() => null);
    if (stopped || attached || mine !== pass) return;
    if (read === null || read.kind === 'unavailable') {
      const optedOut =
        policy !== null &&
        (policy.consentPending === true ||
          policy.prohibitedBy.featureFlagIdentity?.preferencesUnreadable ===
            true ||
          !policy.preferences.featureFlagIdentity);
      if (accountUnconfirmed || optedOut) await evaluator.clearTargeting();
      if (mine === pass) retry();
      return;
    }
    accountUnconfirmed = false;
    const record =
      read.kind === 'ok' && hasCloudAccountCredential(read.record)
        ? read.record
        : null;
    const identified = policy?.effective.featureFlagIdentity === true;
    const accountId = record?.accountId ?? null;
    const policyUnresolved =
      policy === null ||
      policy.prohibitedBy.featureFlagIdentity?.organizationName === null;
    if (policyUnresolved) retry();
    else if (!waitingForDesktop) {
      retryMs = 0;
      clearTimeout(timer);
    }
    if (evaluator.holdsPublishedTargeting(accountId, identified)) return;
    const context =
      record && identified
        ? daemonAccountTargetingContext(record, options)
        : null;
    if (context === null || accountId === null || waitingForDesktop) {
      await evaluator.clearTargeting();
      return;
    }
    evaluator.publishAccountTargeting({
      clientSideId: options.clientSideId,
      context,
      custodyAccountId: accountId,
      ...(record && { custodyGuest: isGuestCloudAccount(record) }),
    });
  }

  const awaitDesktop = (): void => {
    waitingForDesktop = true;
    schedule(graceMs);
  };
  const changed = (): void => {
    if (!stopped && !attached) run();
  };
  const offAccount = account.requests.onAccountChanged(() => {
    accountUnconfirmed = true;
    changed();
  });
  const policyEvents = options.journal.subscribe(
    options.journal.head(),
    ({ event }) => {
      if (POLICY_EVENTS.has(event.name)) changed();
    },
  );
  if (!attached) awaitDesktop();

  return {
    desktopPresence(next: boolean): void {
      if (stopped) return;
      attached = next;
      pass += 1;
      retryMs = 0;
      if (!next) {
        awaitDesktop();
        run();
        return;
      }
      clearTimeout(timer);
      waitingForDesktop = false;
    },
    stop(): void {
      stopped = true;
      clearTimeout(timer);
      offAccount();
      if (policyEvents.kind === 'subscribed') policyEvents.unsubscribe();
    },
  };
}
