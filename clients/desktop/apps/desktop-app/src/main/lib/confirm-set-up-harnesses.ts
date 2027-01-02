import type { HarnessCompatibilityHarness } from '@canopy/protocol/plugins';
import { MCP_INSTALL_HARNESSES } from '@canopy/protocol/mcp-servers';
import { logMainProcessWarn } from './main-process-logging';

export interface ConfirmedSetUpHarnesses {
  readonly confirmed: readonly HarnessCompatibilityHarness[];
  readonly pending: readonly HarnessCompatibilityHarness[];
}

const HARNESS_CONFIRM_TIMEOUT_MS = 15_000;

type HarnessCheck = 'ready' | 'absent' | 'pending';

async function checkHarness(
  check: () => Promise<boolean | 'pending'>,
): Promise<HarnessCheck> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      check().then((ready): HarnessCheck =>
        ready === 'pending' ? 'pending' : ready ? 'ready' : 'absent',
      ),
      new Promise<HarnessCheck>((resolve) => {
        timer = setTimeout(
          () => resolve('pending'),
          HARNESS_CONFIRM_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (error) {
    logMainProcessWarn(
      '[harness-installs]',
      `A harness setup check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 'pending';
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function confirmSetUpHarnesses(): Promise<ConfirmedSetUpHarnesses> {
  const [cursorModule, copilot, opencode, auth, supplied] = await Promise.all([
    import('../cursor/runtime-availability'),
    import('../copilot/connection'),
    import('../opencode/connection'),
    import('../auth/provider-auth-state'),
    import('../agents/user-supplied-credential'),
  ]);
  const signedIn = (
    provider: 'claude' | 'codex',
    status: () => Promise<{ authenticated: boolean; probeFailed?: boolean }>,
  ): Promise<HarnessCheck> =>
    checkHarness(async () => {
      if (supplied.hasUserSuppliedProviderCredential(provider)) return true;
      const result = await status();
      if (result.authenticated) return true;
      return result.probeFailed === true ? 'pending' : false;
    });
  const [claude, codex, cursor, copilotCheck, opencodeCheck] =
    await Promise.all([
      signedIn('claude', () =>
        auth.getCachedClaudeAuthStatusObserved('mcp-harness-install'),
      ),
      signedIn('codex', () =>
        auth.getCachedCodexAuthStatusObserved('mcp-harness-install'),
      ),
      checkHarness(async () => {
        const status = await cursorModule.probeCursorRuntimeStatus();
        return status.supported && status.enabled && status.installed;
      }),
      checkHarness(async () => {
        const status = await copilot.copilotConnectionStatus();
        return (
          status.supported &&
          status.installed &&
          status.enabled &&
          Boolean(status.account)
        );
      }),
      checkHarness(async () => {
        const status = await opencode.opencodeConnectionStatus();
        return status.supported && status.installed && status.enabled;
      }),
    ]);
  const checks: Record<HarnessCompatibilityHarness, HarnessCheck> = {
    claude,
    codex,
    cursor,
    copilot: copilotCheck,
    opencode: opencodeCheck,
  };
  return {
    confirmed: MCP_INSTALL_HARNESSES.filter(
      (harness) => checks[harness] === 'ready',
    ),
    pending: MCP_INSTALL_HARNESSES.filter(
      (harness) => checks[harness] === 'pending',
    ),
  };
}
