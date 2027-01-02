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

export interface SecurityToolDetection {
  readonly tools: readonly BackgroundServiceSecurityTool[];
  readonly certain: boolean;
}

const NONE: SecurityToolDetection = { tools: [], certain: false };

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
const BUNDLE_ID = /(?:^|\s)([A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z0-9-]+)\s+\(/;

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

export function parseSantaVerdict(
  output: string,
): 'blocked' | 'allowed' | 'unknown' {
  const rule = /^\s*Rule\s*:\s*(.+)$/im.exec(output)?.[1]?.trim() ?? '';
  if (/^blocked/i.test(rule)) return 'blocked';
  if (/^allowed/i.test(rule)) return 'allowed';
  return 'unknown';
}

const PROBE_TIMEOUT_MS = 3_000;
const PROBE_MAX_BYTES = 256 * 1024;

const SYSTEM_EXTENSIONS_CTL = '/usr/bin/systemextensionsctl';
const SANTACTL = '/Applications/Santa.app/Contents/MacOS/santactl';

export const runSecurityProbe = (
  file: string,
  args: readonly string[],
): Promise<string | null> =>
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
          env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C' },
        },
        (error, stdout, stderr) => {
          const text = `${stdout ?? ''}\n${stderr ?? ''}`;
          resolve(error && !text.trim() ? null : text);
        },
      );
    } catch {
      resolve(null);
    }
  });

export async function detectSecurityTools(
  evidence: SecurityPolicyBlockEvidence,
  host: SecurityPolicyLaunchHost,
): Promise<SecurityToolDetection> {
  if (evidence.kind === 'launch_refused') {
    const named = win32PolicyTool(evidence.win32Error);
    return named ? { tools: [named.tool], certain: named.certain } : NONE;
  }
  if (host.platform !== 'darwin') return NONE;
  const listed = await runSecurityProbe(SYSTEM_EXTENSIONS_CTL, ['list']);
  let tools = listed === null ? [] : parseSystemExtensions(listed);
  let certain = false;
  if (tools.includes('santa')) {
    const output = await runSecurityProbe(SANTACTL, [
      'fileinfo',
      host.executable,
    ]);
    const verdict = output === null ? 'unknown' : parseSantaVerdict(output);
    if (verdict === 'blocked') {
      tools = ['santa'];
      certain = true;
    } else if (verdict === 'allowed') {
      tools = tools.filter((tool) => tool !== 'santa');
    }
  }
  return {
    tools: tools.slice(0, BACKGROUND_SERVICE_SECURITY_TOOLS_MAX),
    certain: certain && tools.length > 0,
  };
}
