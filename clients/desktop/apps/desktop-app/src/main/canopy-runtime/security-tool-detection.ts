import { execFile } from 'node:child_process';
import {
  BACKGROUND_SERVICE_SECURITY_TOOLS_MAX,
  type BackgroundServiceSecurityTool,
} from '@canopy/desktop-shared/lib/background-service-status';
import {
  win32PolicyTool,
  type SecurityPolicyBlockEvidence,
  type SecurityPolicyLaunchHost,
} from './security-policy-block';

/** What the probe found: the tools, and whether one's own verdict named it. */
export interface SecurityToolDetection {
  readonly tools: readonly BackgroundServiceSecurityTool[];
  readonly certain: boolean;
}

const NONE: SecurityToolDetection = { tools: [], certain: false };

/**
 * Bundle ID prefixes of the security vendors' macOS system extensions,
 * matched case-insensitively. Bundle IDs, not team IDs: a vendor's bundle
 * prefix is public and stable across its extensions.
 */
const MACOS_EXTENSION_PREFIXES: ReadonlyArray<
  readonly [string, BackgroundServiceSecurityTool]
> = [
  ['com.crowdstrike.', 'crowdstrike_falcon'],
  ['com.sentinelone.', 'sentinelone'],
  ['com.jamf.protect', 'jamf_protect'],
  ['com.google.santa', 'santa'],
  ['com.northpolesec.santa', 'santa'],
  ['com.vmware.carbonblack', 'carbon_black'],
  ['com.carbonblack.', 'carbon_black'],
  ['com.broadcom.carbonblack', 'carbon_black'],
  ['com.microsoft.wdav', 'microsoft_defender'],
  ['com.sophos.', 'sophos'],
  ['com.paloaltonetworks.', 'cortex_xdr'],
  ['co.elastic.', 'elastic_defend'],
  ['com.elastic.', 'elastic_defend'],
  ['com.cisco.endpoint', 'cisco_secure_endpoint'],
  ['com.cisco.amp', 'cisco_secure_endpoint'],
  ['com.trendmicro.', 'trend_micro'],
  ['com.eset.', 'eset'],
  ['com.bitdefender.', 'bitdefender'],
  ['com.kaspersky.', 'kaspersky'],
  ['com.malwarebytes.', 'malwarebytes'],
  ['com.huntress.', 'huntress'],
  ['com.tanium.', 'tanium'],
];

const ENDPOINT_SECURITY_SECTION =
  'com.apple.system_extension.endpoint_security';
/** A bundle ID followed by its version, as `systemextensionsctl` prints it. */
const BUNDLE_ID = /(?:^|\s)([A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z0-9-]+)\s+\(/;

/**
 * Known security tools among the active system extensions that
 * `systemextensionsctl list` prints. Endpoint Security clients come first:
 * only they can deny an exec. Unknown extensions are never named.
 */
export function parseSystemExtensions(
  output: string,
): BackgroundServiceSecurityTool[] {
  const endpoint: BackgroundServiceSecurityTool[] = [];
  const other: BackgroundServiceSecurityTool[] = [];
  let inEndpointSection = false;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('---')) {
      inEndpointSection = line.includes(ENDPOINT_SECURITY_SECTION);
      continue;
    }
    // Only an enabled, activated extension can be blocking anything.
    if (!/\[activated enabled\]/.test(line)) continue;
    const bundleId = BUNDLE_ID.exec(line)?.[1]?.toLowerCase();
    if (bundleId === undefined) continue;
    const tool = MACOS_EXTENSION_PREFIXES.find(([prefix]) =>
      bundleId.startsWith(prefix),
    )?.[1];
    if (tool !== undefined) (inEndpointSection ? endpoint : other).push(tool);
  }
  return [...new Set([...endpoint, ...other])];
}

/**
 * Santa's own verdict on the daemon from `santactl fileinfo`: `blocked` or
 * `allowed` from its Rule line, `unknown` for anything else.
 */
export function parseSantaVerdict(
  output: string,
): 'blocked' | 'allowed' | 'unknown' {
  const rule = /^\s*Rule\s*:\s*(.+)$/im.exec(output)?.[1]?.trim() ?? '';
  if (/^blocked/i.test(rule)) return 'blocked';
  if (/^allowed/i.test(rule)) return 'allowed';
  return 'unknown';
}

/** Runs one probe. Bounded in time and output; never asks for admin rights. */
export type SecurityProbeRunner = (
  file: string,
  args: readonly string[],
) => Promise<string | null>;

const PROBE_TIMEOUT_MS = 3_000;
const PROBE_MAX_BYTES = 256 * 1024;

/** Absolute paths only: a probe never searches PATH. */
const SYSTEM_EXTENSIONS_CTL = '/usr/bin/systemextensionsctl';
/**
 * Santa's own binary inside its app bundle, which only an administrator can
 * replace; `/usr/local/bin/santactl` is only a link to it and can be
 * user-writable.
 */
const SANTACTL = '/Applications/Santa.app/Contents/MacOS/santactl';

export const runSecurityProbe: SecurityProbeRunner = (file, args) =>
  new Promise((resolve) => {
    try {
      execFile(
        file,
        [...args],
        {
          timeout: PROBE_TIMEOUT_MS,
          maxBuffer: PROBE_MAX_BYTES,
          encoding: 'utf8',
          windowsHide: true,
          // Probes read nothing from the person's environment.
          env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C' },
        },
        (error, stdout, stderr) => {
          // santactl reports some verdicts with a nonzero exit; keep its text.
          const text = `${stdout ?? ''}\n${stderr ?? ''}`;
          resolve(error && !text.trim() ? null : text);
        },
      );
    } catch {
      resolve(null);
    }
  });

/**
 * Names the security tool that likely blocked the daemon. Runs only after a
 * block was classified, never on the happy path. On macOS: the system
 * extension list, then Santa's verdict on the daemon when Santa is present.
 * On Windows the launch error alone names the policy.
 */
export async function detectSecurityTools(
  evidence: SecurityPolicyBlockEvidence,
  host: SecurityPolicyLaunchHost,
  run: SecurityProbeRunner = runSecurityProbe,
): Promise<SecurityToolDetection> {
  if (evidence.kind === 'launch_refused') {
    const named = win32PolicyTool(evidence.win32Error);
    return named ? { tools: [named.tool], certain: named.certain } : NONE;
  }
  if (host.platform !== 'darwin') return NONE;
  const listed = await run(SYSTEM_EXTENSIONS_CTL, ['list']);
  let tools = listed === null ? [] : parseSystemExtensions(listed);
  let certain = false;
  if (tools.includes('santa')) {
    const output = await run(SANTACTL, ['fileinfo', host.executable]);
    const verdict = output === null ? 'unknown' : parseSantaVerdict(output);
    if (verdict === 'blocked') {
      tools = ['santa'];
      certain = true;
    } else if (verdict === 'allowed') {
      // Santa allows it, so another tool is the likelier blocker.
      tools = tools.filter((tool) => tool !== 'santa');
    }
  }
  return {
    tools: tools.slice(0, BACKGROUND_SERVICE_SECURITY_TOOLS_MAX),
    certain: certain && tools.length > 0,
  };
}
