import { readOriginListSetting } from '@/lib/config/strict-list';
import { loggerFor } from '@/lib/logger';

const log = loggerFor('agentic-core/config');

export interface AgenticCoreConfig {
  readonly baseUrl: string;
  readonly authToken: string;
  readonly cloudAgentId: string;
}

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

export function isAgenticCoreEnabledByDeployment(): boolean {
  const raw = process.env.AGENTIC_CORE_ENABLED?.trim().toLowerCase();
  if (raw === undefined || raw === '') return true;
  return raw !== 'false' && raw !== '0' && raw !== 'off' && raw !== 'no';
}

export function isAgenticCoreDirectOrigin(origin: string): boolean {
  return readOriginListSetting('AGENTIC_CORE_DIRECT_ORIGINS').values.includes(
    origin,
  );
}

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
