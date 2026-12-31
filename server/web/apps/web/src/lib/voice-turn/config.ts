import 'server-only';

export const VOICE_TURN_SECRET_MIN_LENGTH = 32;

export interface VoiceTurnConfig {
  readonly host: string;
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
