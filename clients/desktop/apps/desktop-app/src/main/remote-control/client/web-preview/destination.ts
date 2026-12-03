import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import {
  classifyAddress,
  isLoopbackName,
  parseAddressLiteral,
  type TunnelAddress,
} from '../../host/tunnel-policy';

/**
 * Where the preview proxy sends one request or CONNECT from a preview tab
 * (CAN-8742; docs/remote-control-protocol.md "Controller proxy"). The
 * partition sends every destination to the proxy, loopback included, so
 * this is the only place that decides what a preview tab reaches:
 *
 * - `localhost`, a name under it, `127.0.0.0/8` and `::1` are the paired
 *   computer's loopback: carried there as a tunnel stream of class
 *   `loopback`. `0.0.0.0` and `::`, which dev servers print, mean that
 *   computer too and travel as `127.0.0.1` and `::1`.
 * - Public addresses load directly from this computer, never through the
 *   paired computer, dialed at the address checked here so a later lookup
 *   can't move them. A name is looked up once; every answer must be public.
 * - Everything else is refused: a name whose lookup returns loopback,
 *   unspecified or private answers (so a name can't reach this computer's
 *   own loopback or network), link-local addresses (cloud metadata
 *   included), multicast, private and unique-local networks, `.local` and
 *   single-label names, and any public address this computer holds or that
 *   sits on one of its networks. LAN preview is CAN-7686.
 */
export type PreviewDestination =
  | { kind: 'tunnel'; host: string; port: number }
  | { kind: 'direct'; addresses: readonly TunnelAddress[]; port: number }
  | { kind: 'refuse'; reason: PreviewRefusal };

/** Why a destination is refused, which picks the page the tab shows. */
export type PreviewRefusal = 'local-network' | 'not-allowed' | 'not-found';

export interface PreviewDestinationDeps {
  /** Every answer for `name`, as `dns.lookup` with `all` gives them. */
  lookup(name: string): Promise<readonly TunnelAddress[]>;
  /** This computer's interfaces, as `os.networkInterfaces()` gives them. */
  interfaces(): NodeJS.Dict<NetworkInterfaceInfo[]>;
}

/** This computer's resolver and interfaces. */
export function previewDestinationDeps(): PreviewDestinationDeps {
  return {
    lookup: async (name) =>
      (await lookup(name, { all: true, order: 'verbatim' })).flatMap(
        (entry): TunnelAddress[] =>
          entry.family === 4 || entry.family === 6
            ? [{ address: entry.address, family: entry.family }]
            : [],
      ),
    interfaces: () => networkInterfaces(),
  };
}

/** Splits `host:port` (CONNECT) into its parts, or null when malformed. */
export function parseAuthority(
  authority: string,
): { host: string; port: number } | null {
  const match = /^(\[[0-9a-fA-F:.%]+\]|[^:[\]]+):(\d{1,5})$/.exec(authority);
  if (!match?.[1] || !match[2]) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { host: match[1], port };
}

/** The port a URL names, or its scheme's default. */
export function urlPort(url: URL): number | null {
  if (url.port !== '') return Number(url.port);
  switch (url.protocol) {
    case 'http:':
    case 'ws:':
      return 80;
    case 'https:':
    case 'wss:':
      return 443;
    default:
      return null;
  }
}

function withoutTrailingDots(name: string): string {
  return name.toLowerCase().replace(/\.+$/, '');
}

/**
 * The paired computer's loopback, decided from the name or literal alone,
 * without a lookup: what the tab's URL means, and what the request-origin
 * check keys on. Returns the host to send in `tunnel.open`, or null.
 */
export function pairedLoopbackHost(host: string): string | null {
  const literal = parseAddressLiteral(host);
  if (literal) {
    const kind = classifyAddress(literal);
    if (kind === 'loopback') return literal.address;
    if (literal.address === '0.0.0.0') return '127.0.0.1';
    if (literal.family === 6 && kind === 'unspecified') return '::1';
    return null;
  }
  return isLoopbackName(host) ? withoutTrailingDots(host) : null;
}

/** Whether an address is this computer's or on one of its networks. */
function onThisComputersNetwork(
  address: TunnelAddress,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
): boolean {
  const list = new BlockList();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.cidr === null) continue;
      const [network, prefix] = entry.cidr.split('/');
      const bits = Number(prefix);
      if (network === undefined || !Number.isInteger(bits)) continue;
      const type = entry.family === 'IPv4' ? 'ipv4' : 'ipv6';
      try {
        list.addSubnet(network.replace(/%.*$/, ''), bits, type);
        list.addAddress(entry.address.replace(/%.*$/, ''), type);
      } catch {
        // An entry Node can't parse names no network to compare against.
      }
    }
  }
  return list.check(address.address, address.family === 4 ? 'ipv4' : 'ipv6');
}

function publicAndOffNetwork(
  address: TunnelAddress,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
): boolean {
  return (
    classifyAddress(address) === 'public' &&
    !onThisComputersNetwork(address, interfaces)
  );
}

/** Decides where one destination goes; see {@link PreviewDestination}. */
export async function classifyPreviewDestination(
  host: string,
  port: number,
  deps: PreviewDestinationDeps,
): Promise<PreviewDestination> {
  const loopback = pairedLoopbackHost(host);
  if (loopback !== null) return { kind: 'tunnel', host: loopback, port };
  const literal = parseAddressLiteral(host);
  if (literal) {
    if (publicAndOffNetwork(literal, deps.interfaces()))
      return { kind: 'direct', addresses: [literal], port };
    return { kind: 'refuse', reason: refusalFor(literal) };
  }
  const name = withoutTrailingDots(host);
  if (!name.includes('.') || name.endsWith('.local'))
    return { kind: 'refuse', reason: 'local-network' };
  let answers: readonly TunnelAddress[];
  try {
    answers = await deps.lookup(name);
  } catch {
    return { kind: 'refuse', reason: 'not-found' };
  }
  if (answers.length === 0) return { kind: 'refuse', reason: 'not-found' };
  const interfaces = deps.interfaces();
  // One answer that isn't public refuses the name: a name that also
  // resolves to loopback or a private network must not be dialed at all.
  for (const answer of answers) {
    if (!publicAndOffNetwork(answer, interfaces))
      return { kind: 'refuse', reason: refusalFor(answer) };
  }
  return { kind: 'direct', addresses: answers, port };
}

function refusalFor(address: TunnelAddress): PreviewRefusal {
  switch (classifyAddress(address)) {
    case 'private':
    case 'public':
      return 'local-network';
    default:
      return 'not-allowed';
  }
}
