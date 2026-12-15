// ---------------------------------------------------------------------------
// Web core organization defaults and project setups (CAN-6236, CAN-6237).
//
// `core.catalog.organizationDefaults.*` and `core.catalog.projectSetup.*`
// call the capability setup service over its Prisma store; the service owns
// permissions, revisions and validation. A write and the outcome its
// idempotency key replays commit in one transaction.
// The desktop core does not serve these: desktop main reads them here.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { z, ZodType } from 'zod';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';
import { signedIn } from '@/lib/web-core/catalogs/operations';
import type {
  CapabilitySetupError,
  CapabilitySetupStore,
} from '@/lib/capability-setup/service';

/** Loaded on first call, as the other catalog operations load theirs. */
async function loadSetup() {
  const [service, store, idempotency] = await Promise.all([
    import('@/lib/capability-setup/service'),
    import('@/lib/capability-setup/prisma-store'),
    import('@/lib/web-core/idempotency'),
  ]);
  return { ...service, ...store, ...idempotency };
}

let storeOverride: CapabilitySetupStore | null = null;

/** Tests run the handlers over another store. */
export function setCapabilitySetupStoreForTests(
  store: CapabilitySetupStore | null,
): void {
  storeOverride = store;
}

function refusalOf(error: CapabilitySetupError) {
  switch (error.code) {
    case 'notFound':
      return refuse('not_found', error.message, {
        code: 'core.catalog.capabilitySetup.notFound',
      });
    case 'permissionDenied':
      return refuse('permission_denied', error.message);
    case 'invalidItem':
      return refuse('invalid_argument', error.message, {
        code: 'core.catalog.capabilitySetup.invalidItem',
      });
    case 'revisionConflict':
      return refuse('conflict', error.message, {
        code: 'core.catalog.capabilitySetup.revisionConflict',
        retry: {
          kind: 'after_refresh',
          resource: 'core.catalog.capabilitySetup',
        },
      });
  }
}

type Setup = Awaited<ReturnType<typeof loadSetup>>;

/** Runs `call` with the shared store, its setup refusals as typed errors. */
async function withStore<T>(
  call: (store: CapabilitySetupStore, setup: Setup) => Promise<T>,
): Promise<T> {
  const setup = await loadSetup();
  try {
    return await call(storeOverride ?? setup.prismaCapabilitySetupStore, setup);
  } catch (error) {
    if (error instanceof setup.CapabilitySetupError) throw refusalOf(error);
    throw error;
  }
}

/**
 * A keyed write: the setup write, its revision and the outcome the key
 * replays commit in one transaction, so a committed write always replays and
 * a failed one leaves nothing behind.
 */
function keyedWrite<Result extends ZodType>(
  session: WebCoreSession,
  operation: { readonly name: string; readonly result: Result },
  key: string,
  params: Readonly<Record<string, unknown>>,
  write: (
    store: CapabilitySetupStore,
    setup: Setup,
  ) => Promise<z.output<Result>>,
): Promise<z.output<Result>> {
  return withStore((_store, setup) =>
    setup.withTransactionalIdempotency(
      session,
      operation,
      key,
      setup.capabilitySetupDigestInput(params, session.brandId),
      (tx) =>
        write(
          storeOverride ?? setup.createPrismaCapabilitySetupStore(tx),
          setup,
        ),
    ),
  );
}

const userId = (session: WebCoreSession) => session.user.id;

const ORGANIZATION_DEFAULTS_GET = 'core.catalog.organizationDefaults.get';
const ORGANIZATION_DEFAULTS_UPDATE = 'core.catalog.organizationDefaults.update';
const PROJECT_SETUP_GET = 'core.catalog.projectSetup.get';
const PROJECT_SETUP_UPDATE = 'core.catalog.projectSetup.update';
const SUGGESTED_BOTS_HIDE = 'core.catalog.suggestedBots.hide';

const organizationDefaultsUpdateDefinition =
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[
    ORGANIZATION_DEFAULTS_UPDATE
  ];
const projectSetupUpdateDefinition =
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[PROJECT_SETUP_UPDATE];
const suggestedBotsHideDefinition =
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[SUGGESTED_BOTS_HIDE];

export const WEB_CORE_CAPABILITY_SETUP_HANDLERS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  [ORGANIZATION_DEFAULTS_GET]: defineWebCoreOperation(
    ORGANIZATION_DEFAULTS_GET,
    CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS[ORGANIZATION_DEFAULTS_GET],
    ({ session, params }) =>
      withStore((store, { getOrganizationCapabilityDefaults }) =>
        getOrganizationCapabilityDefaults(
          store,
          userId(session),
          params.organizationId,
          session.brandId,
        ),
      ),
    signedIn,
  ),
  [ORGANIZATION_DEFAULTS_UPDATE]: defineWebCoreOperation(
    ORGANIZATION_DEFAULTS_UPDATE,
    organizationDefaultsUpdateDefinition,
    ({ session, params }) =>
      // The key stores a receipt without Bot details (CAN-9817); each answer,
      // fresh or replayed, describes the suggested Bots from a live read.
      withStore(async (store, setup) =>
        setup.organizationDefaultsUpdateResult(
          store,
          userId(session),
          await keyedWrite(
            session,
            {
              name: ORGANIZATION_DEFAULTS_UPDATE,
              result: setup.OrganizationDefaultsUpdateReceiptSchema,
            },
            params._meta.idempotencyKey,
            params,
            (txStore, txSetup) =>
              txSetup.updateOrganizationCapabilityDefaults(
                txStore,
                userId(session),
                params,
                session.brandId,
              ),
          ),
        ),
      ),
    signedIn,
  ),
  // A member's own Hide of a suggested Bot (CAN-9818). It opens nothing
  // beyond what the defaults read above serves, so it has the same gate.
  [SUGGESTED_BOTS_HIDE]: defineWebCoreOperation(
    SUGGESTED_BOTS_HIDE,
    suggestedBotsHideDefinition,
    ({ session, params }) =>
      keyedWrite(
        session,
        {
          name: SUGGESTED_BOTS_HIDE,
          result: suggestedBotsHideDefinition.result,
        },
        params._meta.idempotencyKey,
        params,
        (store, setup) =>
          setup.hideSuggestedBot(store, userId(session), params),
      ),
    signedIn,
  ),
  [PROJECT_SETUP_GET]: defineWebCoreOperation(
    PROJECT_SETUP_GET,
    CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS[PROJECT_SETUP_GET],
    ({ session, params }) =>
      withStore((store, { getProjectCapabilitySetup }) =>
        getProjectCapabilitySetup(
          store,
          userId(session),
          params.projectId,
          session.brandId,
        ),
      ),
    signedIn,
  ),
  [PROJECT_SETUP_UPDATE]: defineWebCoreOperation(
    PROJECT_SETUP_UPDATE,
    projectSetupUpdateDefinition,
    ({ session, params }) =>
      keyedWrite(
        session,
        {
          name: PROJECT_SETUP_UPDATE,
          result: projectSetupUpdateDefinition.result,
        },
        params._meta.idempotencyKey,
        params,
        (store, setup) =>
          setup.updateProjectCapabilitySetup(
            store,
            userId(session),
            params,
            session.brandId,
          ),
      ),
    signedIn,
  ),
};
