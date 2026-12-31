# @canopy/core-platform

Selects the `PlatformServices` implementation for a host. The contract is
type-only, in `@canopy/core-runtime` (`src/platform/platform-services.ts`). This package is the only place that reads
`process.platform` for it (`check-platform-boundary`).

- `createPlatformServices(platform, endpoints, host)` composes services for
  `darwin`, `win32` or `linux`. `hostPlatformServices(endpoints, host)` does the
  same for the running host. Both fail closed with `PlatformServicesError` for
  another platform or a mismatched endpoint provider.
- Endpoint addresses, data roots, startup claims and helper paths are trusted
  inputs from the host adapter. Portable DTOs never carry them, and composition
  never discovers a path or starts a probe.
- A missing native addon or helper makes that one feature unavailable or
  unverifiable. It never falls back to a weaker check. A Windows host must pass
  `windowsProcessPath`, or every process inspection is `unverifiable`.

How the Windows addons and helpers are built, staged and qualified is in
[bundled runtime maintenance](../../docs/bundled-runtime-maintenance.md).

## Endpoints

- POSIX sockets bind under a temporary name and are published by hard link. A
  stale socket is removed only through `unlinkStale`, under a startup claim and
  an identity re-check.
- Windows pipes come from the addon in `native/windows-pipe`, which gives every
  instance an owner-only DACL from creation. Never use Node's own pipe server on
  Windows: its default DACL grants Everyone read access. Build the addon with
  `pnpm run build:windows-pipe-security` and test it with
  `pnpm run test:windows-pipe-security`, both on Windows only.

## Secure files

`secureFiles.permissions` checks a file or directory, and only `private` permits
use. On POSIX, `restrict` also sets 0600 or 0700 through a no-follow handle and
clears extended ACLs on macOS. Windows never repairs the owner or DACL, and
accepts only the user, SYSTEM and Administrators as trustees. Anything it cannot
read or parse fails closed.

- Each refusal has a closed `cause` that diagnostics may report. Its `reason`
  text can name a path or SID, so keep it out of telemetry and shared logs.
- `foreignTrustees: 'accept'` admits allow entries for other accounts on
  Windows. Only the app's own data root, `runtime/`, `secure-storage/` and the
  internal-root migration folder use it.
- Call `secureFiles.rename` only between private directories, because its checks do
  not rule out a race. Only `no-replace` keeps an existing target. `sourceState` is
  an observation, not permission to unlink the source later.
- `secureFiles.syncDirectory` flushes a folder. On Windows that is an API-level
  flush, with no verified guarantee after a power loss.

### Repair files owned by Administrators

The app, CLI and daemon make the user the default owner when they start. Files
that an older version created while elevated on Windows Server stay owned by
Administrators and are refused with `elevated_default_owner`, so the background
service does not start. Repair them once, from an elevated Windows PowerShell as
the user who runs the app. The script changes only what Administrators own and
skips reparse points:

```powershell
$root = "<data root>"
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$pending = [Collections.Generic.Stack[IO.FileSystemInfo]]::new()
$pending.Push((Get-Item -LiteralPath $root -Force -ErrorAction Stop))
while ($pending.Count) {
  $item = $pending.Pop()
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
  $acl = Get-Acl -LiteralPath $item.FullName
  if ($acl -and $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-32-544') {
    icacls.exe $item.FullName /setowner "*$me" > $null
    if ($LASTEXITCODE) { Write-Warning "Owner unchanged: $($item.FullName)" }
  }
  if ($item -is [IO.DirectoryInfo]) { Get-ChildItem -LiteralPath $item.FullName -Force | ForEach-Object { $pending.Push($_) } }
}
```

`<data root>` is the build's root under the user profile, for example
`$env:USERPROFILE\.canopy`. Every build and brand is listed in
[desktop persistence](../../docs/desktop-persistence.md).

## Child supervision

- `childEnvironment` is an allowlist. It never inherits PATH, credentials,
  loaders or locale. The Git hints it forwards (`CANOPY_GIT_EXECUTABLE`, and
  Program Files on Windows) are hints: Git selection still validates them.
- `killProcessTree` needs an owned, unreaped child, and never falls back to
  signalling a bare PID. `absent` describes only the root process.
- `inspectProcess` returns a versioned start identity, absence, or
  `unverifiable`. It identifies one incarnation. It is not authentication,
  permission to signal, or proof that the process is still alive.
- `readProcessTable` is for resource accounting only, and never returns process
  arguments.

## Processes a host owns

These factories are host-only, outside `PlatformServices`:

| Factory                          | Owns                                                                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `createOwnedChildServices`       | The daemon root during startup, so a failed launch rolls back. `commit()` lets it outlive the launcher.                |
| `createExecutionProcessServices` | Execution children, with metered stdio and one `outcome` after the tree ends and its output is delivered or discarded. |
| `./execution-host/shell`         | A host's memory budget, enforced from inside its process. Exit 251 is the heap limit and 252 the resident limit.       |

A tree is a process group on POSIX and a kill-on-close job without breakaway on
Windows. Once a POSIX group is seen empty, its ID is never signalled again,
because it may have been reused.

## Power

`power.preventSystemSleep({ reason })` returns an assertion, `unavailable` or
`failed`. It uses `caffeinate` on macOS, `systemd-inhibit` on Linux and
`SetThreadExecutionState` on Windows. `WakeLockPolicy` in `@canopy/core-runtime`
decides which work keeps the computer awake.

## Trash

`trash.trashItem(path)` resolves only once the OS reports the move. No backend
may fall back to a permanent delete, a copy then delete, or `rm`. A link is
trashed itself, never its target. Without a `trash` member, a Trash request
fails.

| Code          | Meaning                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------- |
| `unavailable` | No trash for this host or volume, or no backend. Nothing moved.                               |
| `failed`      | Nothing moved, or the path named no readable entry. Also the meaning of an uncoded rejection. |
| `unconfirmed` | The backend gave no reliable report and the entry is gone. Never report it as "not removed".  |

## W5 capture reads on Windows

`@canopy/core-platform/w5-confined-read` supplies the reader that W5 capture
needs on Windows, through the owned-child addon. It walks from the trusted root
one handle at a time and never follows a reparse point, so swapping a folder for
a junction cannot redirect a read. A changed or unavailable root refuses the
whole capture. Without the addon, capture refuses with
`confinement-unavailable`.

## Git hosts

`createGitReadHost` selects the Git executable and runs the daemon's read
commands. `createGitWriteHost` runs the fixed set of branch and remote writes
with the executable the read host selected.

- Only fixed command kinds exist. Neither host offers a generic command API, and
  the runner in `src/git-read/` is private.
- The environment is always explicit: a snapshot taken at startup, or the one a
  trusted caller forwards for that command. Ambient `process.env` is never read,
  and a bare command name is looked up only in that environment's PATH.
- Reads have a deadline that covers selection and every chunk. Writes have none
  and a caller's cancel never reaches them, except that the single-branch fetch
  is killed after 10 seconds.
- `cleanup_unconfirmed` means that a process may still be running. Do not treat
  it as an ordinary failure.
- Git output is classified, not returned. The one exception is a bounded tail
  for a local commit failure, so that hook output reaches the user.
- On Windows, `check-ignore` turns off `core.fsmonitor` only for audited Git for
  Windows versions
  ([audit](../../docs/bundled-runtime-maintenance.md#windows-check-ignore-fsmonitor-discharge)).
