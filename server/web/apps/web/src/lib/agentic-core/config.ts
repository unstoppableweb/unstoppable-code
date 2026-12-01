// ---------------------------------------------------------------------------
// Env config for the agentic-core facade (Cloud POC). Server-only: the auth
// token is the raw Kong key-auth bearer for the /agentic-core route and must
// never reach the browser. It remains configured for URL-only rollback but is
// not sent to the cluster-local Service. All three vars are required for the
// cloud surface and intentionally absent from the boot check's required set:
// the rest of the app boots fine without them.
// ---------------------------------------------------------------------------

import { readOriginListSetting } from '@/lib/config/strict-list';
import { loggerFor } from '@/lib/logger';

const log = loggerFor('agentic-core/config');

export interface AgenticCoreConfig {
  /** Base URL of the agentic-core public API (no trailing slash). */
  readonly baseUrl: string;
  /** Raw Kong key-auth bearer, sent unless the URL is the Service origin. */
  readonly authToken: string;
  /** Agent definition id (or slug) of the Cloud assistant persona. */
  readonly cloudAgentId: string;
}

/** Core sandbox spend multiplier; malformed/discount values fail safe to 1x. */
export function getSandboxSpendMarkup(): number {
  const raw = process.env.AGENTIC_CORE_SANDBOX_SPEND_MARKUP?.trim();
  if (!raw) return 1.2;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) {
    log.error(
      'invalid AGENTIC_CORE_SANDBOX_SPEND_MARKUP; sandbox settlement will use 1',
      { raw },
    );
    return 1;
  }
  return parsed;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(
      `${name} is not set. The cloud surface needs AGENTIC_CORE_BASE_URL, ` +
        'AGENTIC_CORE_AUTH_TOKEN, and AGENTIC_CORE_CLOUD_AGENT_ID (see .env.example).',
    );
  }
  return value;
}

/**
 * The chart's `agenticCore.enabled` toggle, injected as `AGENTIC_CORE_ENABLED`
 * (a managed deployment always sets it, on the web and worker pods alike).
 *
 * The chart cannot un-render `extraEnv` or un-mount the CSI secret per feature,
 * so `agenticCore.enabled: false` used to leave a fully usable cloud runtime
 * behind and the toggle only validated. Reading it here makes it a real kill
 * switch: an environment that flips it off degrades exactly like one that never
 * configured cloud (`cloudRoute` 404s, unattended jobs no-op), rather than
 * crashing the pod.
 *
 * Absent means no chart is managing this runtime — local dev, tests, scripts —
 * and leaves the decision to the three AGENTIC_CORE_* values below.
 */
export function isAgenticCoreEnabledByDeployment(): boolean {
  const raw = process.env.AGENTIC_CORE_ENABLED?.trim().toLowerCase();
  if (raw === undefined || raw === '') return true;
  return raw !== 'false' && raw !== '0' && raw !== 'off' && raw !== 'no';
}

/**
 * Whether `origin` is a direct Agentic Core origin that bypasses Kong
 * (`AGENTIC_CORE_DIRECT_ORIGINS`, CAN-7958). Exact origins only; a malformed
 * entry is dropped with a boot warning and never widens the match.
 */
export function isAgenticCoreDirectOrigin(origin: string): boolean {
  return readOriginListSetting('AGENTIC_CORE_DIRECT_ORIGINS').values.includes(
    origin,
  );
}

/**
 * Whether the cloud surface is enabled AND configured. Lets unattended jobs
 * no-op cleanly in environments that never enabled cloud, instead of throwing
 * from `getAgenticCoreConfig()` on every run.
 */
export function isAgenticCoreConfigured(): boolean {
  return (
    isAgenticCoreEnabledByDeployment() &&
    Boolean(process.env.AGENTIC_CORE_BASE_URL?.trim()) &&
    Boolean(process.env.AGENTIC_CORE_AUTH_TOKEN?.trim()) &&
    Boolean(process.env.AGENTIC_CORE_CLOUD_AGENT_ID?.trim())
  );
}

export function getAgenticCoreConfig(): AgenticCoreConfig {
  if (!isAgenticCoreEnabledByDeployment()) {
    throw new Error(
      'AGENTIC_CORE_ENABLED is false. This environment has the cloud surface ' +
        'switched off in Helm (agenticCore.enabled), so the agentic-core ' +
        'runtime config must not be used even though it is present.',
    );
  }
  return {
    baseUrl: requiredEnv('AGENTIC_CORE_BASE_URL').replace(/\/$/, ''),
    authToken: requiredEnv('AGENTIC_CORE_AUTH_TOKEN'),
    cloudAgentId: requiredEnv('AGENTIC_CORE_CLOUD_AGENT_ID'),
  };
}
