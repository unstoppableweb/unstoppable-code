import type { RuntimeModule } from '@canopy/core-runtime';
import { CORE_SHARE_SNAPSHOT_MAX_BYTES } from '@canopy/protocol/canopy-core';
import {
  applyCloudAccountHeader,
  hasCloudAccountCredential,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  ShareResolveSignedOut,
  createCoreShareModule,
} from '@canopy/core-runtime/node/share/resolve';
import { workspaceContextStoreOf } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  createDaemonCollectionResourceContextGuard,
  ownerOrganizationId,
  readResourceContextAccount,
} from './resource-context-ports';

/*
 * CAN-9913 L7: compose `core.share.resolve` for the daemon. Public shares go
 * out with no credential; team and organization shares with the daemon's own
 * cloud account, checked by its resource context guard over its workspace
 * context. Only the build's Cloud origin is ever contacted.
 */

const REQUEST_TIMEOUT_MS = 30_000;
/** No larger snapshot fits the answer frame, so none is read. */
const MAX_SNAPSHOT_BYTES = CORE_SHARE_SNAPSHOT_MAX_BYTES;

async function boundedJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_SNAPSHOT_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Share snapshot exceeds the size limit.');
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_SNAPSHOT_BYTES)
    throw new Error('Share snapshot exceeds the size limit.');
  try {
    return text.length > 0 ? (JSON.parse(text) as unknown) : null;
  } catch {
    // An error body that is not JSON carries no code; a 2xx one is refused.
    if (response.ok) throw new Error('Cloud returned invalid JSON.');
    return null;
  }
}

export function createDaemonShareModule(options: {
  readonly cloudAccount: DaemonCloudAccountServices;
  readonly cloud: DaemonCloudEndpoint;
  readonly workspaceContext: RuntimeModule;
  readonly dataRoot: string;
  readonly fetch?: typeof globalThis.fetch;
}): RuntimeModule | undefined {
  const { cloudAccount, cloud } = options;
  const store = workspaceContextStoreOf(options.workspaceContext);
  const guard = createDaemonCollectionResourceContextGuard(options);
  if (!store || !guard) return undefined;
  const fetcher = options.fetch ?? globalThis.fetch;
  return createCoreShareModule({
    apiNamespace: cloud.apiNamespace,
    async get(path, { account, headers: extra, signal }) {
      const headers = new Headers({ ...extra, Accept: 'application/json' });
      if (account) {
        const auth = await cloudAccount.authority.read();
        if (auth.kind === 'unavailable')
          throw new Error('Cloud account custody is unavailable.');
        if (
          auth.kind !== 'ok' ||
          !hasCloudAccountCredential(auth.record) ||
          auth.sessionExpired
        )
          throw new ShareResolveSignedOut();
        applyCloudAccountHeader(headers, auth.record.apiKey);
      }
      const response = await fetcher(`${cloud.baseUrl}${path}`, {
        method: 'GET',
        headers,
        // The credential never follows a redirect off the Cloud origin.
        redirect: 'error',
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ]),
      });
      return { status: response.status, body: await boundedJson(response) };
    },
    contextEnabled: () => store.organizationProjectsAvailable(),
    contextSnapshot: () => store.get(),
    assertOwner: (owner, before, signal) =>
      guard.assertRemoteOwner(owner, before, signal),
    // main's organizationSwitchFor: one of the reader's own organizations,
    // never the personal one, and not the one already active.
    async organizationSwitch(owner) {
      const organizationId = ownerOrganizationId(owner);
      if (organizationId === null) return null;
      const account = await readResourceContextAccount(cloudAccount);
      const { context, organizations } = await store.get();
      if (
        organizationId === account.entry?.personalOrganizationId ||
        (context.kind === 'organization' &&
          context.organizationId === organizationId)
      )
        return null;
      const membership = organizations.find(
        (organization) => organization.id === organizationId,
      );
      return membership === undefined
        ? null
        : { id: membership.id, name: membership.name };
    },
  });
}
