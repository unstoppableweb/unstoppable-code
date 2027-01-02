import { session } from 'electron';
import { speechModelDownloadOrigins } from '@canopy/core-runtime/dictation';
import {
  SpeechModelProxySchema,
  type SpeechModelProxy,
  type SpeechModelProxyHop,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';

const PROXY_KINDS: ReadonlyMap<
  string,
  Exclude<SpeechModelProxyHop['kind'], 'direct'>
> = new Map([
  ['PROXY', 'http'],
  ['HTTPS', 'https'],
  ['SOCKS', 'socks4'],
  ['SOCKS4', 'socks4'],
  ['SOCKS5', 'socks5'],
]);
const MAX_HOPS = 16;

function proxyHop(entry: string): SpeechModelProxyHop | null {
  const [name = '', address = ''] = entry.trim().split(/\s+/);
  if (name.toUpperCase() === 'DIRECT') return { kind: 'direct' };
  const kind = PROXY_KINDS.get(name.toUpperCase());
  const parts = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(address);
  const host = parts?.[1] ?? parts?.[2];
  if (kind === undefined || host === undefined) return null;
  return { kind, host, port: Number(parts?.[3]) };
}

export function parseProxyRules(
  origin: string,
  rules: string,
): SpeechModelProxy | null {
  const hops = rules.split(';').flatMap((entry) => {
    const hop = proxyHop(entry);
    return hop === null ? [] : [hop];
  });
  const parsed = SpeechModelProxySchema.safeParse({
    origin,
    hops: hops.slice(0, MAX_HOPS),
  });
  return parsed.success ? parsed.data : null;
}

export async function resolveSpeechDownloadProxies(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<readonly SpeechModelProxy[]> {
  const resolved = await Promise.all(
    speechModelDownloadOrigins(env).map(async (origin) => {
      try {
        return parseProxyRules(
          origin,
          await session.defaultSession.resolveProxy(`${origin}/`),
        );
      } catch {
        logMainProcessWarn('The proxy for a speech model download is unknown', {
          origin,
        });
        return null;
      }
    }),
  );
  return resolved.flatMap((proxy) => (proxy === null ? [] : [proxy]));
}
