import 'server-only';

/**
 * TURN relay configuration for phone voice calls (CAN-8781). Both values are
 * optional at boot: when either is missing or invalid the web core does not
 * offer `core.voice.turnCredentials.issue` and nothing else changes. See
 * docs/web-secrets-and-config.md ("Phone call TURN credentials").
 */

/** Shortest accepted coturn `static-auth-secret`, in characters. */
export const VOICE_TURN_SECRET_MIN_LENGTH = 32;

export interface VoiceTurnConfig {
  /** The coturn host, a bare lowercase hostname (no scheme or port). */
  readonly host: string;
  /** coturn's `static-auth-secret` (`use-auth-secret`). Never leaves the server. */
  readonly secret: string;
}

type RuntimeEnvironment = Readonly<Record<string, string | undefined>>;

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOSTNAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`, 'u');

export function readVoiceTurnConfig(
  env: RuntimeEnvironment = process.env,
): VoiceTurnConfig | null {
  const host = env.VOICE_TURN_HOST?.trim() ?? '';
  const secret = env.VOICE_TURN_SECRET?.trim() ?? '';
  if (host.length === 0 || host.length > 253 || !HOSTNAME.test(host))
    return null;
  if (secret.length < VOICE_TURN_SECRET_MIN_LENGTH) return null;
  return { host, secret };
}
