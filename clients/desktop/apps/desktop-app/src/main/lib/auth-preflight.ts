import { getCachedAccountMcpConnection } from '../canopy-cloud/mcp-connections';
import { lookupMcpAccountIndexEntry } from '../mcp/account-routing';
// ---------------------------------------------------------------------------
// Send-time authentication preflight (CAN-1814 PR 5).
//
// Refuses a turn whose REQUIRED dependencies are already known to be
// unauthenticated, before anything about that turn is persisted. It mirrors the
// billing/model-policy preflight in `portal/adapters/chat-adapter.ts`: same
// placement (before the user message and tab are written), same failure mode
// (refuse, never substitute), and the same rule that only a PROVABLE dead end
// refuses while everything unknown falls through to dispatch's own error.
//
// ## Zero network I/O — the load-bearing constraint
//
// Every read below is local: the encrypted MCP OAuth token store, the
// device MCP servers as this computer's background service reads them
// (CAN-10371), the preferences file, and the chat's own persisted
// selections. Nothing here POSTs, spawns, or opens a browser.
//
//   - CAN-399. `plugins/mcp-inventory.ts` infers whether an HTTP MCP server
//     needs OAuth by POSTing `initialize` upstream
//     (`probeMcpHttpOAuthRequirement`). Running that passively produced
//     repeated Linear auth prompts on window focus. A send preflight runs far
//     more often than a window focus, so it must never call it — which is
//     exactly why a server with no declared `oauth` block is left alone here
//     rather than probed (see `resolveMcpBlockers`).
//   - CAN-492. Unattended paths that reached an interactive login opened a
//     surprise browser. Nothing in a preflight may start an OAuth flow.
//
// A stale cache therefore yields a mid-turn failure instead of a refusal. That
// is the intended trade: PR 1/2/6 already turn a mid-turn auth failure into the
// same named recovery card and stop the turn, so being late is cheap while a
// probe storm on every keystroke-to-send is not.
// ---------------------------------------------------------------------------

import type {
  AuthDependencyFailure,
  AuthFailureClass,
} from '@canopy/protocol/auth-recovery';
import type {
  AgentProviderType,
  ChatSendAuthRefusal,
  ChatTabPluginSelections,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import type {
  McpHttpAuthHandler,
  McpServerFileView,
  McpServersIndexFile,
} from '@canopy/execution-engine/types/mcp-servers';
import { chatSurfaceUsesGlobalPluginDefaults } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  getMcpHttpAuthDefault,
  getMcpHttpAuthHandler,
} from '@canopy/execution-engine/lib/mcp-http-auth';
import { toAuthDiagnosticDetail } from '@canopy/execution-engine/agent-failures/auth-diagnostic-detail';
import { TurnAuthPreflightBlockedError } from './auth-preflight-error';
import {
  MCP_SERVER_READ_DEADLINE_MS,
  MCP_SERVER_VIEW_READ_CONCURRENCY,
  isDaemonReadableServerId,
  readMcpServerIndexFromDaemon,
  readMcpServerViewFromDaemon,
  type McpServerIndexRead,
} from './daemon-mcp-server-route';
import { mapWithConcurrency } from './concurrency';
import { readPreferencesFile } from './preferences-store';
import {
  getMcpOAuthAuthStatus,
  type McpOAuthAuthStatusResult,
} from '../mcp/oauth-token-store';
import { resolveEffectiveChatPluginContext } from '../plugins/global-plugin-overlay';
import { resolveEffectivePluginSelectionRefs } from '../plugins/plugin-resolver';
import { MCP_ACCOUNT_RECONNECT_DETAIL } from '../mcp/account-copy';

export interface TurnAuthPreflightTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  /** An automation's turn, judged on what it loads (CAN-10104). */
  accountResolution?: 'unattended';
}

export interface TurnAuthPreflightInput {
  target: TurnAuthPreflightTarget;
  /**
   * The selections the TURN will run with — i.e. whatever the caller is about
   * to hand `dispatchWorktreeChatTurn`, not the tab's stored value.
   *
   * Judging a different set from the one dispatch resolves is the trap the
   * billing preflight documents at length (it once judged the `claude` lane
   * while dispatch ran `ollama`). The global default-plugin overlay is applied
   * here for the same reason: `worktree-chat-turn.ts` passes
   * `applyGlobalPluginDefaults: chatSurfaceUsesGlobalPluginDefaults(projectId)`
   * into the session, so a globally-defaulted MCP server is genuinely required
   * by the turn even though it appears nowhere in the tab's own selections.
   */
  pluginSelections?: ChatTabPluginSelections;
  /**
   * The provider the turn will run on, when the caller knows it.
   *
   * Used to exclude extensions that the provider cannot load. It does not
   * establish provider sign-in or billing eligibility.
   */
  providerType?: AgentProviderType;
  /**
   * Whether global and project default selections join the turn. Defaults to
   * the chat surface rule; a pipeline step runs only its own selections.
   */
  applyGlobalPluginDefaults?: boolean;
}

/**
 * Thrown by {@link assertTurnAuthDependencies} when a turn's required
 * dependencies are already known-unauthenticated. Defined in a leaf module so
 * `chat-queue-service.ts` can recognize it without importing this one — see
 * `auth-preflight-error.ts`.
 */
export { TurnAuthPreflightBlockedError } from './auth-preflight-error';

/**
 * Translate a thrown preflight refusal into the typed IPC result, or `null`
 * when the error is anything else.
 *
 * `null` is load-bearing: an IPC handler that gets it must RETHROW. Only a
 * proven auth dead end becomes a refusal result; a dispatch failure, a
 * validation error, or an org-policy block keeps rejecting, so widening this
 * translator would silently convert unrelated errors into a reconnect card.
 */
export function describeTurnAuthRefusal(
  error: unknown,
): ChatSendAuthRefusal | null {
  if (!(error instanceof TurnAuthPreflightBlockedError)) return null;
  return { message: error.message, failures: [...error.failures] };
}

/**
 * Map a cached MCP OAuth token state onto a failure class, or `null` when the
 * state is not a confirmed authentication problem.
 *
 * `unsupported` / `not_configured` never appear for the servers this module
 * inspects (it filters to HTTP servers with a declared `oauth` block), and
 * `connected` is the healthy case.
 *
 * Of the three remaining, only `not_connected` and `error` are unconditional
 * dead ends — for those Canopy genuinely holds no usable credential, and both
 * are fixed by the same inline `mcp_oauth` reconnect, which is what makes them
 * safe to refuse on.
 *
 * `expired` IS CONDITIONAL, and treating it like the other two was a real
 * defect (CAN-1814 review). `getMcpOAuthAuthStatus` derives it from
 * `expiresAt <= Date.now()` alone; the resolver the proxy actually uses,
 * `getValidMcpAccessToken`, treats the same record as recoverable and performs
 * a `grant_type: 'refresh_token'` exchange that succeeds. Short-lived access
 * tokens plus refresh tokens are the MCP spec's recommended pattern, so
 * refusing on `expired` alone made every chat selecting such a server
 * unsendable roughly once per token lifetime — the exact repeated-reconnect
 * experience CAN-399 (this module's header) exists to prevent.
 *
 * So an expired token blocks only when NO refresh credential is stored, which
 * `canRefresh` reports off the record this read already decrypted — still a
 * cached-only read with zero network I/O.
 *
 * A terminal grant/client rejection writes `lastError`, so the next send
 * blocks via `reauthorization_required`. Temporary failures retain the grant
 * and back off; the proxy reports service unavailability instead of asking
 * the user to sign in again. The unrefreshable case is kept as a
 * blocker precisely because it never self-escalates that way —
 * `getValidMcpAccessToken` returns `null` without recording anything when
 * `refreshToken` is absent, so nothing would ever promote it to `error`.
 */
function mcpAuthFailureClass(
  auth: McpOAuthAuthStatusResult,
): AuthFailureClass | null {
  switch (auth.status) {
    case 'not_connected':
      return 'unauthenticated';
    case 'expired':
      return auth.canRefresh === true ? null : 'expired';
    case 'error':
      // A stored `lastError` is written by `recordMcpOAuthTokenError` when
      // acquisition or refresh requires reauthorization. A resource-server
      // 401 only expires the access token, leaving renewal available.
      return 'reauthorization_required';
    case 'connected':
    case 'unsupported':
    case 'not_configured':
      return null;
  }
}

/**
 * Read one server's redacted view through the daemon's lock-free `get`
 * (CAN-10371). This runs once per selected MCP server on every send, so it
 * stays async and off the event loop. Still purely local — see the
 * zero-network note in this module's header.
 */
async function readMcpServerView(
  serverId: string,
  deadline: AbortSignal,
): Promise<McpServerFileView | null> {
  try {
    const read = await readMcpServerViewFromDaemon(serverId, {
      signal: deadline,
    });
    return read.kind === 'found' ? read.file : null;
  } catch {
    // Unknown is not broken: an outage or an unreadable server contributes
    // no blocker. `plugin-resolver.ts` warns and skips an unreadable server,
    // so the turn is not blocked on it either.
    return null;
  }
}

/**
 * Blockers contributed by the standalone MCP servers this chat has selected.
 *
 * This is the ONLY axis that can produce a blocker today, because it is the
 * only one where Canopy both owns the credential and can read its state
 * without touching the network:
 *
 *   - `command`/stdIO servers have no auth axis at all (`unsupported`).
 *   - HTTP servers whose effective handler is `provider` are authenticated by
 *     Claude/Codex against their own OAuth client; Canopy holds nothing to
 *     judge.
 *   - HTTP servers with NO declared `oauth` block might still require OAuth,
 *     but the only way to find out is the upstream `initialize` probe that
 *     caused CAN-399. They are left alone; the legacy regex fallback in
 *     `chatConnectionErrors.ts` remains their only signal, exactly as before.
 *   - A disabled config is skipped by `resolvePlugins`, so the turn does not
 *     require it and it must not block.
 *
 * Plugin-declared MCP servers are excluded for the same reason: their
 * credentials live in plugin config/env or with the provider, so there is no
 * Canopy-owned cached state to consult.
 */
/**
 * The blocker one selected MCP ref contributes, or `null` when it contributes
 * none. Every `null` below is a deliberate "cannot be proven broken from
 * cache", not an oversight — see {@link resolveMcpBlockers}.
 */
function enabledHttpConfig(
  file: McpServerFileView | null,
  configId: string,
): McpServerFileView['server']['configs'][number] | null {
  if (!file || file.server.definition.type !== 'http') return null;
  const config = file.server.configs.find((entry) => entry.id === configId);
  return config?.enabled ? config : null;
}

async function resolveMcpBlockerForRef(
  file: McpServerFileView | null,
  ref: { serverId: string; configId: string },
  selections: ChatTabPluginSelections,
  defaultHandler: McpHttpAuthHandler,
  index: McpServerIndexRead,
): Promise<AuthDependencyFailure | null> {
  const config = enabledHttpConfig(file, ref.configId);
  if (!file || !config) return null;
  const { definition } = file.server;

  // An index the daemon couldn't classify, with no row for this server,
  // leaves its handler and binding unknown, and unknown is not broken.
  const lookup = lookupMcpAccountIndexEntry(index, definition.id);
  if (lookup.kind === 'unknown') return null;
  const indexEntry = lookup.kind === 'row' ? lookup.fields : undefined;
  const { handler } = getMcpHttpAuthHandler(
    selections,
    { kind: 'standalone', serverId: definition.id, configId: config.id },
    getMcpHttpAuthDefault(definition, indexEntry, defaultHandler),
  );
  if (handler === 'account') {
    const connection = await getCachedAccountMcpConnection({
      curatedKey: definition.curated?.key,
      accountConnectionId: indexEntry?.accountConnectionId,
      configId: config.id,
    });
    // Unknown cloud state is verified (or skipped) by the resolver. Never launch
    // local OAuth, even if the local definition also contains OAuth metadata.
    // A connection the user turned off is skipped there too; no sign-in fixes it.
    if (
      !connection ||
      connection.status === 'CONNECTED' ||
      connection.enabled === false
    )
      return null;
    return {
      dependencyClass: 'mcp',
      dependencyId: `${definition.id}:${config.id}`,
      displayName: definition.name,
      failureClass:
        connection.status === 'REAUTH_REQUIRED'
          ? 'reauthorization_required'
          : 'unauthenticated',
      recovery: {
        kind: 'settings_deeplink',
        target: { page: 'mcp-servers', serverId: definition.id },
      },
      detail: MCP_ACCOUNT_RECONNECT_DETAIL,
    };
  }
  if (handler === 'provider') return null;
  if (config.authToken || !definition.oauth) return null;

  // Purely local: reads the encrypted token store off disk. The `ForDefinition`
  // variant is deliberately NOT used — it CLEARS a token bound to a stale
  // upstream URL, and a read-only preflight must not mutate credential state as
  // a side effect of inspecting it. That case falls through to the mid-turn
  // path instead.
  const auth = await getMcpOAuthAuthStatus(definition.id, config.id).catch(
    (): McpOAuthAuthStatusResult => ({
      status: 'connected',
    }),
  );
  const failureClass = mcpAuthFailureClass(auth);
  if (!failureClass) return null;

  return {
    dependencyClass: 'mcp',
    dependencyId: `${definition.id}:${config.id}`,
    displayName: definition.name,
    failureClass,
    recovery: {
      kind: 'mcp_oauth',
      serverId: definition.id,
      configId: config.id,
    },
    ...(auth.lastError
      ? { detail: toAuthDiagnosticDetail(auth.lastError) }
      : {}),
  };
}

type McpRef = { serverId: string; configId: string };

/**
 * The refs the index doesn't rule out: a command server, or a selected
 * config it lists as disabled, can't contribute a blocker. Skipping only
 * ever drops a blocker, so a row that lags its server file costs at worst
 * the mid-turn failure this module accepts (see header). A ref with no row
 * is kept.
 */
function refsIndexAllows<T extends McpRef>(
  index: McpServersIndexFile,
  refs: readonly T[],
): T[] {
  const rows = new Map(index.servers.map((row) => [row.id, row]));
  return refs.filter((ref) => {
    const row = rows.get(ref.serverId);
    return (
      !row ||
      (row.type === 'http' &&
        !row.configs.some(
          (config) => config.id === ref.configId && !config.enabled,
        ))
    );
  });
}

/**
 * The views of the servers `refs` name that the index allows and `known`
 * lacks. Concurrent, not sequential: these are independent local reads on
 * the send path. Bounded, so a large selection can't exhaust the shared
 * daemon session. Once `deadline` passes nothing more is read, and an
 * unread view is unknown.
 */
async function readViewsIndexAllows(
  index: McpServersIndexFile,
  refs: readonly McpRef[],
  known: ReadonlyMap<string, McpServerFileView | null>,
  deadline: AbortSignal,
): Promise<Map<string, McpServerFileView | null>> {
  const serverIds = Array.from(
    new Set(refsIndexAllows(index, refs).map((ref) => ref.serverId)),
  ).filter((serverId) => !known.has(serverId));
  const read = await mapWithConcurrency(
    serverIds,
    MCP_SERVER_VIEW_READ_CONCURRENCY,
    async (serverId): Promise<[string, McpServerFileView | null]> => [
      serverId,
      deadline.aborted ? null : await readMcpServerView(serverId, deadline),
    ],
  );
  return new Map([...known, ...read]);
}

interface DeviceServerReads {
  readonly index: McpServerIndexRead;
  readonly views: Map<string, McpServerFileView | null>;
}

/** `null` when the index can't be read: unknown, and unknown is not broken. */
function readDeviceIndex(
  deadline: AbortSignal,
): Promise<McpServerIndexRead | null> {
  return readMcpServerIndexFromDaemon({ signal: deadline }).catch(
    (): null => null,
  );
}

/** The index, then the views it allows; `null` as {@link readDeviceIndex}. */
async function readDeviceServers(
  refs: readonly McpRef[],
  deadline: AbortSignal,
): Promise<DeviceServerReads | null> {
  const index = await readDeviceIndex(deadline);
  if (!index) return null;
  return {
    index,
    views: await readViewsIndexAllows(index.index, refs, new Map(), deadline),
  };
}

async function resolveMcpBlockers(
  selections: ChatTabPluginSelections,
  overlayPreferences: PreferencesData | undefined,
): Promise<AuthDependencyFailure[]> {
  // One deadline for every daemon read below, so a slow service holds the
  // send for one read deadline at most, not one per batch of reads.
  const batch = new AbortController();
  const timer = setTimeout(() => batch.abort(), MCP_SERVER_READ_DEADLINE_MS);
  try {
    return await resolveMcpBlockersBy(
      selections,
      overlayPreferences,
      batch.signal,
    );
  } finally {
    clearTimeout(timer);
    // A prefetch an early return discarded sends no further read.
    batch.abort();
  }
}

async function resolveMcpBlockersBy(
  selections: ChatTabPluginSelections,
  overlayPreferences: PreferencesData | undefined,
  deadline: AbortSignal,
): Promise<AuthDependencyFailure[]> {
  // Started from the selected device refs while the effective refs resolve,
  // which takes longer; a ref the effective set adds (from a Collection) is
  // read after. The only waste is a read for a ref the policy turns off.
  // An id no device file can have (an account-only server) has no view, so
  // it can't block and needs no device read at all.
  const selected = (selections.mcpServerRefs ?? []).filter(
    (ref) =>
      ref.owner?.type !== 'organization' &&
      isDaemonReadableServerId(ref.serverId),
  );
  const prefetched =
    selected.length > 0 ? readDeviceServers(selected, deadline) : undefined;
  const refs = await resolveEffectivePluginSelectionRefs(selections);

  const seen = new Set<string>();
  const uniqueRefs = refs.mcpServerRefs.filter((ref) => {
    if (!isDaemonReadableServerId(ref.serverId)) return false;
    const dependencyId = `${ref.serverId}:${ref.configId}`;
    if (seen.has(dependencyId)) return false;
    seen.add(dependencyId);
    return true;
  });
  if (uniqueRefs.length === 0) return [];

  // The overlay already read preferences for the surfaces it applies to; only
  // the app-managed surfaces it skips pay for a read here, and only when there
  // is actually a server to judge.
  const preferences =
    overlayPreferences ?? (await readPreferencesFile().catch(() => null));
  const defaultHandler = preferences?.mcpHttpAuthDefaultHandler ?? 'canopy';

  const device = await (prefetched ?? readDeviceServers(uniqueRefs, deadline));
  if (!device) return [];
  const views = await readViewsIndexAllows(
    device.index.index,
    uniqueRefs,
    device.views,
    deadline,
  );
  // Blockers keep the selection's order, which keeps the checklist's
  // primary row stable.
  const blockersOf = async (
    refsToJudge: readonly McpRef[],
    index: McpServerIndexRead,
    current: ReadonlyMap<string, McpServerFileView | null>,
  ): Promise<Array<{ ref: McpRef; blocker: AuthDependencyFailure }>> => {
    const allowed = refsIndexAllows(index.index, refsToJudge);
    const judged = await Promise.all(
      allowed.map((ref) =>
        resolveMcpBlockerForRef(
          current.get(ref.serverId) ?? null,
          ref,
          selections,
          defaultHandler,
          index,
        ),
      ),
    );
    return allowed.flatMap((ref, at) => {
      const blocker = judged[at];
      return blocker ? [{ ref, blocker }] : [];
    });
  };
  const first = await blockersOf(uniqueRefs, device.index, views);
  if (!prefetched || first.length === 0) {
    return first.map(({ blocker }) => blocker);
  }
  // A blocker counts only on reads started after the refs resolved: a
  // rebind, a re-enable or a token saved meanwhile clears it. So the index
  // and the prefetched views of the blocking servers are read again,
  // together, under the same deadline; an unblocked send reads nothing more.
  const blockingRefs = first.map(({ ref }) => ref);
  const staleIds = Array.from(
    new Set(
      blockingRefs
        .map((ref) => ref.serverId)
        .filter((serverId) => device.views.has(serverId)),
    ),
  );
  const [index, reread] = await Promise.all([
    readDeviceIndex(deadline),
    mapWithConcurrency(
      staleIds,
      MCP_SERVER_VIEW_READ_CONCURRENCY,
      async (serverId): Promise<[string, McpServerFileView | null]> => [
        serverId,
        deadline.aborted ? null : await readMcpServerView(serverId, deadline),
      ],
    ),
  ]);
  if (!index) return [];
  const settled = await blockersOf(
    blockingRefs,
    index,
    new Map([...views, ...reread]),
  );
  return settled.map(({ blocker }) => blocker);
}

/**
 * Every dependency this turn is KNOWN to require and KNOWN to be unable to
 * authenticate, read from cache only.
 *
 * "Known to require" is the whole guard. A disconnected dependency the turn
 * does not need must never block it, so an axis that cannot be proven from
 * local state contributes nothing:
 *
 *   - PROVIDER. A signed-out Claude/Codex is not a dead end. A chat that
 *     chose credits, or any routing mode except `off`, routes it through AI Credits,
 *     so "not natively authenticated" is the normal, working state of every
 *     credits-only account — refusing on it here would break those users. In
 *     `off` mode with no credits choice the session resolver refuses the turn
 *     itself with `no_billing_source` (CAN-7062), using tab routing and mode
 *     inputs this module does not have. The one state that IS a dead end (no native lane
 *     AND no credits lane) is a BILLING verdict already owned by
 *     `resolveConcreteModelDispatchability`, and reaching it requires the
 *     provider CLI probe this module may not run. So no provider blocker is
 *     emitted here. `input.providerType` only excludes unloaded extension
 *     dependencies; it is not an authentication signal.
 *   - INTEGRATIONS. Nothing declares that a chat turn needs GitHub or Linear —
 *     the GitHub token and the Linear key (read from the daemon's vault
 *     under owned custody, CAN-10593) are consumed only by pipeline
 *     `secretEnv` — so no turn can be *known* to require them.
 *     Guessing here would be exactly the unrelated-dependency block this
 *     preflight forbids. (`resolveGitHubTokenWithSource` also shells out to
 *     `gh` on a cold cache, which this module may not do.)
 *
 *     CAN-1814 PR 4 settled the other half: integration blockers are detected
 *     MID-TURN, from the tool call that actually needed the integration, not
 *     ahead of it. GitHub has exactly one first-party chat surface —
 *     `WatchGitHubItems` — and its `not_authenticated` result is a structured
 *     verdict, so `canopy-tools/core.ts` publishes an `integration` failure
 *     from there. Linear has NO first-party chat surface at all: there is no
 *     Linear injected tool, and in a chat Linear is reached as an MCP server,
 *     which the `mcp` blockers above and the PR 1/2 mid-turn path already
 *     cover end to end. Do not add a Linear branch here or a first-party
 *     Linear chat detector; there is nothing for either to observe.
 */
export async function resolveTurnAuthBlockers(
  input: TurnAuthPreflightInput,
): Promise<AuthDependencyFailure[]> {
  const context = await resolveEffectiveChatPluginContext(
    input.pluginSelections,
    input.target,
    input.applyGlobalPluginDefaults ??
      chatSurfaceUsesGlobalPluginDefaults(input.target.projectId),
  );
  return resolveMcpBlockers(context.selections, context.preferences);
}

/**
 * Refuse the send when a required dependency is already known-broken.
 *
 * Call BEFORE the tab, the user message, or any queue row is written — the
 * point of refusing at all is to not durably record a prompt that provably
 * cannot run. Failures inside the preflight itself are swallowed by the
 * individual reads above, so this throws only on a confirmed blocker.
 */
export async function assertTurnAuthDependencies(
  input: TurnAuthPreflightInput,
): Promise<void> {
  const failures = await resolveTurnAuthBlockers(input);
  if (failures.length === 0) return;
  throw new TurnAuthPreflightBlockedError(failures);
}
