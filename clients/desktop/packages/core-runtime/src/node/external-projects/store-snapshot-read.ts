import type { StoreReadRunner } from './store-read-runner';
import type { StoreReadRequest } from './store-read-contract';
import type { DiscoveryDiagnostic } from './types';

export type SnapshotResult<T> =
  | { kind: 'ok'; snapshot: T }
  | { kind: 'absent' }
  | { kind: 'failed'; diagnostic: DiscoveryDiagnostic };

export interface StoreSnapshotSpec<T> {
  source: string;
  label: string;
  productName: string;
  signal: AbortSignal;
  guard: (value: unknown) => value is T;
}

export async function readStoreSnapshot<T>(
  runner: StoreReadRunner,
  request: StoreReadRequest,
  spec: StoreSnapshotSpec<T>,
): Promise<SnapshotResult<T>> {
  const { source, label, guard } = spec;
  let response;
  try {
    response = await runner.read(request, spec.signal);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      kind: 'failed',
      diagnostic: {
        source,
        message: `The ${label} store could not be read (${reason}).`,
      },
    };
  }
  if (response.ok) {
    return guard(response.data)
      ? { kind: 'ok', snapshot: response.data }
      : {
          kind: 'failed',
          diagnostic: {
            source,
            message: `The ${label} store returned data in an unexpected shape.`,
          },
        };
  }
  if (response.code === 'missing') return { kind: 'absent' };
  if (response.code === 'schema') {
    return {
      kind: 'failed',
      diagnostic: {
        source: `${source}-schema`,
        message: `This version of ${label} stores chats in a layout ${spec.productName} cannot read. Update ${label} and scan again. ${response.message}`,
      },
    };
  }
  return { kind: 'failed', diagnostic: { source, message: response.message } };
}
