export const DEFAULT_PIPELINE_RELAY_PORT = 8080;
export const MIN_PIPELINE_RELAY_TOKEN_SECRET_LENGTH = 32;

export interface PipelineRelayConfig {
  port: number;
  tokenSecret: string;
}

export class PipelineRelayConfigError extends Error {
  override readonly name = 'PipelineRelayConfigError';
}

function parsePort(value: string | undefined): number {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === '')
    return DEFAULT_PIPELINE_RELAY_PORT;
  if (!/^\d+$/.test(trimmed) || Number(trimmed) > 65_535)
    throw new PipelineRelayConfigError('PORT must be between 0 and 65535.');
  return Number(trimmed);
}

/**
 * The pipeline relay's own environment. Its secret is never the device
 * relay's: the two relays share no tokens (ADR 31).
 */
export function parsePipelineRelayEnvironment(
  environment: NodeJS.ProcessEnv,
): PipelineRelayConfig {
  // Trimmed exactly like the web core's signing side.
  const tokenSecret = environment.PIPELINE_RELAY_TOKEN_SECRET?.trim() ?? '';
  if (tokenSecret.length < MIN_PIPELINE_RELAY_TOKEN_SECRET_LENGTH)
    throw new PipelineRelayConfigError(
      `PIPELINE_RELAY_TOKEN_SECRET must be at least ${MIN_PIPELINE_RELAY_TOKEN_SECRET_LENGTH} characters.`,
    );
  if (tokenSecret === environment.DEVICE_RELAY_TOKEN_SECRET?.trim())
    throw new PipelineRelayConfigError(
      'PIPELINE_RELAY_TOKEN_SECRET must differ from DEVICE_RELAY_TOKEN_SECRET.',
    );
  return { port: parsePort(environment.PORT), tokenSecret };
}
