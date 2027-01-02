# @canopy/core-client

Client for the Canopy core daemon. The root entry is browser-safe and never
imports `./node`.

| Export                                | Use                                                                          |
| ------------------------------------- | ---------------------------------------------------------------------------- |
| `createCanopyClient`                  | Typed `query`, `instruction` and `openStream` on an authenticated connection |
| `createCanopyAuthorityRegistry`       | One client per authority, with exactly one primary                           |
| `createCanopyEventSubscription`       | Durable, acknowledged event delivery across reconnects                       |
| `deliverCanopy`                       | The one retry loop for calls to a core                                       |
| `createCanopyClientLease`             | Lease acquire, renew, replay and release                                     |
| `./node`: `connectCanopyClient`       | Connect, authenticate and initialize over a socket or pipe                   |
| `./node`: `attachOrStartCanopyDaemon` | Attach to a live daemon, or start it once                                    |

Calls are checked locally against the manifest received at connect time. Limits
and defaults are exported constants, not repeated here.

## Retries

- `deliverCanopy` owns every retry. Transport bindings and connectors send once,
  so do not add a retry inside them.
- A retry replays exactly what the error's directive allows. An unkeyed call
  whose reply was lost is never replayed.
- `cancelled`, `unauthenticated` and `permission_denied` are never retried.
- Adopt a result inside `accept`. After an `await`, the authority or connection
  may already have changed.
- A disconnected primary fails closed. There is no automatic failover.

## Streams

- Consume a stream by `onFrame` or by `frames`, not both.
- Drain or close every stream. One that ended but was never drained keeps its
  charge against the connection budget and can starve the others.
- An overflow or malformed frame ends only that stream. A reused active
  subscription ID closes the session.
- The protocol has no unsubscribe. Closing a stream locally releases client
  state, but the core keeps serving it until its handler ends or the connection
  closes.

## Event subscriptions

- `handle` must finish durable work before it resolves, and must tolerate
  redelivery.
- `snapshot` must apply canonical state together with a checkpoint from the same
  epoch.
- A stream's end cursor is never a handled checkpoint.
- Use one owner for each authority and filter in a shared store.

## Starting the daemon

- The startup claim only serializes startup, and is required outside Windows.
  Release it only when no child was created or its exit is confirmed.
- Nothing deletes a descriptor.
- Never route to a daemon from another build (`isAnotherCanopyBuild`), even when
  the operation versions match.
- Read refusals with `canopyDaemonRefusal` and failure facts with
  `canopyLaunchDetails`, which keeps only allowlisted values.
- Extend the W5 startup contract (`w5Host`, `beforeSpawn`, `probeCanopyDaemon`,
  `classifyCanopyDaemonCapability`) only additively. The desktop and the CLI
  share it.
