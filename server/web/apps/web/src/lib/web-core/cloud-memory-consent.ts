import 'server-only';
import {
  CORE_CLOUD_MEMORY_CONSENT_QUERIES as Q,
  CORE_CLOUD_MEMORY_CONSENT_INSTRUCTIONS as I,
} from '@canopy/protocol/canopy-core';
import {
  cloudMemoryUseEnabled,
  readCloudMemoryConsent,
  setCloudMemoryConsent,
} from '@/lib/memory-sync/cloud-use-consent';
import { withTransactionalIdempotency } from './idempotency';
import {
  defineWebCoreOperation,
  refuse,
  WEB_CORE_KEYED_META,
} from './operations';
import type { WebCoreSession } from './connections';

async function available(session: WebCoreSession): Promise<boolean> {
  return (
    session.auth.kind === 'browser' &&
    !session.user.isAnonymous &&
    (await cloudMemoryUseEnabled(session.user.id))
  );
}

async function requireAvailable(session: WebCoreSession): Promise<void> {
  if (!(await available(session)))
    throw refuse(
      'capability_unavailable',
      'Cloud memory consent is unavailable.',
    );
}

const GET = Q['core.memory.cloudConsent.get'];
const SET = I['core.memory.cloudConsent.set'];

export const WEB_CORE_CLOUD_MEMORY_CONSENT_OPERATIONS = {
  'core.memory.cloudConsent.get': defineWebCoreOperation(
    'core.memory.cloudConsent.get',
    GET,
    async ({ session }) => {
      await requireAvailable(session);
      return readCloudMemoryConsent(session.user.id);
    },
    available,
  ),
  'core.memory.cloudConsent.set': defineWebCoreOperation(
    'core.memory.cloudConsent.set',
    { ...SET, params: SET.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      await requireAvailable(session);
      return withTransactionalIdempotency(
        session,
        { name: 'core.memory.cloudConsent.set', result: SET.result },
        params._meta.idempotencyKey,
        params,
        (tx) =>
          setCloudMemoryConsent(
            tx,
            session.user.id,
            params.expectedRevision,
            params.allowed,
          ),
      );
    },
    available,
  ),
};
