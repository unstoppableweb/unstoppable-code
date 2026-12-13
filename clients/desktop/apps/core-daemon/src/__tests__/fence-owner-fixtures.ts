import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { CanopyClient } from '@canopy/core-client';
import { connectCanopyClient } from '@canopy/core-client/node';
import { CANOPY_RUNTIME_QUERY_DEFINITIONS } from '@canopy/core-runtime';
import { createCanopyOwnerProof } from '@canopy/core-transport';
import {
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_PUBLISH_SCHEMA_REVISION,
  CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  type CoreMutationFenceTarget,
} from '@canopy/protocol/canopy-core';
import type { RunningCanopyDaemon } from '../daemon';

const definitions = {
  queries: CANOPY_RUNTIME_QUERY_DEFINITIONS,
  instructions: {
    ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    ...CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  },
  streams: CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
};

/** The desktop owner as the daemon's mutation fence sees it (CAN-4730 E2-G). */
export interface FenceOwner {
  readonly client: CanopyClient<
    typeof definitions.queries,
    typeof definitions.instructions,
    typeof definitions.streams
  >;
  /** Takes the owner lease again and publishes a fresh snapshot. */
  republish(fenced?: readonly CoreMutationFenceTarget[]): Promise<void>;
  close(): Promise<void>;
}

/**
 * Connects as the desktop owner, with the owner-secret proof the daemon was
 * started with, publishes a revision 2 snapshot and holds the write activity
 * stream open, so the daemon admits Files writes (CAN-4730 E2 2b).
 */
export async function openFenceOwner(options: {
  readonly daemon: RunningCanopyDaemon;
  readonly dataRoot: string;
  readonly secret: Uint8Array;
  readonly fenced?: readonly CoreMutationFenceTarget[];
}): Promise<FenceOwner> {
  const dataRootHash = createHash('sha256')
    .update(options.dataRoot)
    .digest('hex');
  const client = await connectCanopyClient({
    endpoint: {
      kind: options.daemon.descriptor.endpoint.kind,
      path: options.daemon.descriptor.endpoint.path,
      auth: {
        secret: await readFile(options.daemon.descriptor.tokenRef, 'utf8'),
        dataRootHash,
      },
    },
    clientName: 'fence-owner',
    clientVersion: '0',
    definitions,
    ownerProof: (connectionId: string): string =>
      createCanopyOwnerProof(options.secret, connectionId, dataRootHash),
  });
  let epoch = 0;
  let activity: { close(): void } | undefined;
  const republish = async (
    fenced: readonly CoreMutationFenceTarget[] = [],
  ): Promise<void> => {
    await client.instruction('core.client.lease.acquire', {
      clientInstanceId: 'electron-main:owner',
      interfaceKind: 'desktop',
      label: 'Desktop owner',
      interactive: false,
      foreground: false,
      renewalIntervalMs: 15_000,
      _meta: { idempotencyKey: randomUUID() },
    });
    // As the desktop owner does on each lease: a lease that ended may have
    // taken its stream with it, so open one again.
    activity?.close();
    activity = await client.openStream(
      'core.mutationFence.activity',
      {},
      { onFrame: () => undefined },
    );
    epoch += 1;
    await client.instruction('core.mutationFence.publish', {
      kind: 'snapshot',
      epoch,
      fenced: [...fenced],
      revision: CORE_MUTATION_FENCE_PUBLISH_SCHEMA_REVISION,
    });
  };
  await republish(options.fenced);
  return { client, republish, close: () => client.close() };
}
