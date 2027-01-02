# @canopy/core-runtime

The typed in-process dispatcher, portable kernel and execution engines behind
the core daemon and Electron main. It depends on `@canopy/protocol` and Node
built-ins only. Hosts supply processes, paths, platform facts and transports
through ports. Package code never reads the platform or names a host.

Read the [daemon-first backend policy](../../docs/daemon-first-backend-policy.md)
before adding an operation here.

## Entry points

There are over a hundred entries, listed in `package.json`. The main ones are
below. `/node` is the general barrel. Modules that load `node:sqlite`, or that not
every host needs, have their own entry and are never re-exported from it, so a
host that imports only the barrel stays free of them.

| Entry                           | Holds                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------- |
| `.`                             | Dispatcher, journal, operation manifest, service container, shutdown runner     |
| `/storage`                      | Manifest-backed writer policy and backup record shape                           |
| `/node`                         | Filesystem watch and entry engines, workspace commands                          |
| `/node/w5/commit-log`           | The W5 commit log and its worker body                                           |
| `/node/w5/commit-log-host`      | Worker-thread host: queue, admission, timeouts and shutdown                     |
| `/node/w5/workspace-metadata/*` | Policy for the W5 workspace commands                                            |
| `/node/vault`                   | Legacy-store migration sessions. Composed only by disabled qualification wiring |
| `/node/annotations`             | `core.annotation.*`                                                             |
| `/node/terminal`                | Terminal engine                                                                 |
| `/node/operations`              | `core.operation.*`; `/node/operations/ledger` loads SQLite                      |
| `/node/script/execution`        | Worker and core sides of script runs                                            |
| `/node/initiated-work`          | Work that a source starts on its own, such as hooks                             |

## Writes

- Every durable write names its principal. The writer policy refuses a principal
  that does not own the namespace.
- The filesystem engines check containment by real path and re-check the parent
  right before the effect. A symlink is moved or removed as a link.
- A replace writes in place on a pinned handle after comparing versions, so the
  inode and mode stay. It is not atomic. A create is exclusive and never makes
  parent folders.
- An option an engine cannot honour fails as `capability_unavailable` before any
  lookup. It is never ignored.

## Operation ledger

The ledger keeps one durable record per accepted unit of execution work. Admit
work before acknowledging it. A lost reply is resolved from the worker's
executor receipt, and the instruction is never sent twice.

Where the daemon owns the ledger, its first open makes a verified copy under
`<data>/backups/operation-ledger/`, then an owner record. Any other owner record
refuses the open.

- To give it back to the app, stop the daemon and run `returnOperationLedger`
  with the copy's record and `owner: 'legacy'`. It refuses when the ledger is
  newer than the copy, unless a person confirms the loss.
- To return it to the daemon, stop both and run `reclaimDaemonOperationLedger`.

## Runtime composition

- `createCanopyRuntime` owns `core.runtime.health.get` and
  `core.runtime.events`. A host definition that reuses those names is rejected.
- The operation registry rejects duplicate, missing and unknown owners.
- Shutdown runs phases 1 to 7 in order. Each has a deadline, but a hook must
  honour its abort signal to release its resources. Phases: refuse new
  instructions, publish `stopping`, end streams, schedulers, processes, flush,
  then databases and transports.
- Journal cursors carry an epoch. A foreign, evicted or future cursor returns
  `snapshot_required`, and the client must refresh its snapshot.
- In a bundled `core+worker` profile the core reaches worker operations only
  through the binding. There is no direct-call fallback, and closing the binding
  fails pending calls as `unavailable`.
