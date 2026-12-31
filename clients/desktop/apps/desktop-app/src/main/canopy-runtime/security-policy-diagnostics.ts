import { app } from 'electron';
import { BRAND } from '@canopy/brand/current';
import { marketplaceShareOrigin } from '@canopy/protocol/marketplace';
import { getCanopyCloudBaseUrl } from '../canopy-cloud/config';
import {
  BACKGROUND_SERVICE_SECURITY_POLICY_HELP_PATH,
  securityToolName,
  type BackgroundServiceSecurityTool,
} from '@canopy/desktop-shared/lib/background-service-status';
import type { ElectronDaemonHealth } from './electron-daemon-health';
import {
  clearSecurityPolicyBlockEvidence,
  describeSecurityPolicyEvidence,
  getSecurityPolicyBlockEvidence,
  getSecurityPolicyLaunchHost,
  isLikelySecurityPolicyBlock,
  onSecurityPolicyBlock,
  type SecurityPolicyLaunchHost,
} from './security-policy-block';
import {
  detectSecurityTools,
  runSecurityProbe,
  type SecurityProbeRunner,
  type SecurityToolDetection,
} from './security-tool-detection';

/**
 * The support article IT reads, on the web origin this build talks to, as
 * the Terms and Privacy links are, reduced to an https origin exactly as the
 * renderer's link is. None in a local-only build.
 */
export function securityPolicyHelpUrl(): string | undefined {
  try {
    const origin = marketplaceShareOrigin(getCanopyCloudBaseUrl());
    return origin === null
      ? undefined
      : `${origin}${BACKGROUND_SERVICE_SECURITY_POLICY_HELP_PATH}`;
  } catch {
    return undefined;
  }
}

let detection: Promise<SecurityToolDetection> | undefined;

/**
 * Reports each security policy block's confidence to the health record at
 * once, then starts the one bounded tool probe for it and reports what that
 * found. Never runs while the service starts normally. A reach forgets the
 * block, its probe and its tools, so a later block is probed afresh.
 * Returns its unsubscribe.
 */
export function startSecurityToolDetection(
  health: Pick<
    ElectronDaemonHealth,
    'noteSecurityTools' | 'noteSecurityPolicyLikely' | 'onStatusChanged'
  >,
  run: SecurityProbeRunner = runSecurityProbe,
): () => void {
  const probe = (): void => {
    const host = getSecurityPolicyLaunchHost();
    const evidence = getSecurityPolicyBlockEvidence();
    if (!host || !evidence) return;
    // Before the block's own `unreachable` event, so its copy hedges at once.
    health.noteSecurityPolicyLikely(isLikelySecurityPolicyBlock(evidence));
    if (detection) return;
    const current = detectSecurityTools(evidence, host, run).catch(() => ({
      tools: [],
      certain: false,
    }));
    detection = current;
    void current.then(({ tools, certain }) => {
      // A reach meanwhile ended this block; its tools no longer apply.
      if (detection === current && tools.length > 0)
        health.noteSecurityTools(tools, certain);
    });
  };
  const stopReach = health.onStatusChanged((status) => {
    if (status.state !== 'ok') return;
    detection = undefined;
    clearSecurityPolicyBlockEvidence();
  });
  // A startup handoff can be blocked before this registers.
  probe();
  const stopBlock = onSecurityPolicyBlock(probe);
  return (): void => {
    stopBlock();
    stopReach();
  };
}

interface SigningIdentity {
  readonly identifier?: string | undefined;
  readonly teamIdentifier?: string | undefined;
}

/** `codesign -d` on one path, bounded like the tool probes. */
async function readSigningIdentity(
  path: string,
  run: SecurityProbeRunner,
): Promise<SigningIdentity> {
  const output = await run('/usr/bin/codesign', ['-d', '--verbose=2', path]);
  if (output === null) return {};
  const identifier = /^Identifier=(.+)$/m.exec(output)?.[1]?.trim();
  const teamIdentifier = /^TeamIdentifier=(.+)$/m.exec(output)?.[1]?.trim();
  return {
    ...(identifier && { identifier }),
    ...(teamIdentifier && teamIdentifier !== 'not set' && { teamIdentifier }),
  };
}

/** The `.app` bundle that holds the running executable, on macOS. */
function macAppBundle(executablePath: string): string | undefined {
  const index = executablePath.indexOf('.app/Contents/');
  return index < 0 ? undefined : executablePath.slice(0, index + 4);
}

function toolLine(
  tools: readonly BackgroundServiceSecurityTool[],
  certain: boolean,
): string {
  if (tools.length === 0) return 'Security software found: none recognized';
  const names = tools.map(securityToolName).join(', ');
  return certain
    ? `Blocked by: ${names}`
    : `Security software found (appears to be the cause): ${names}`;
}

export interface SecurityPolicyItDetailsInput {
  readonly host: SecurityPolicyLaunchHost | undefined;
  readonly appName: string;
  readonly appVersion: string;
  readonly arch: string;
  readonly executablePath: string;
  readonly helpUrl: string | undefined;
  readonly run: SecurityProbeRunner;
}

/**
 * Copy details for IT: what an administrator needs to write an allow rule.
 * Local text only, read on request; `null` until a block was seen.
 */
export async function securityPolicyItDetails(
  input: SecurityPolicyItDetailsInput = {
    host: getSecurityPolicyLaunchHost(),
    appName: BRAND.displayName,
    appVersion: app.getVersion(),
    arch: process.arch,
    executablePath: process.execPath,
    helpUrl: securityPolicyHelpUrl(),
    run: runSecurityProbe,
  },
): Promise<string | null> {
  const evidence = getSecurityPolicyBlockEvidence();
  const { host } = input;
  if (!evidence || !host) return null;
  const found = detection
    ? await detection
    : await detectSecurityTools(evidence, host, input.run).catch(() => ({
        tools: [],
        certain: false,
      }));
  const lines = [
    `${input.appName}: a security policy is blocking its background service`,
    `App version: ${input.appVersion} (${host.platform} ${input.arch})`,
  ];
  if (host.platform === 'darwin') {
    const bundle = macAppBundle(input.executablePath);
    const [appIdentity, daemonIdentity] = await Promise.all([
      bundle
        ? readSigningIdentity(bundle, input.run)
        : Promise.resolve<SigningIdentity>({}),
      readSigningIdentity(host.executable, input.run),
    ]);
    const team =
      daemonIdentity.teamIdentifier ?? appIdentity.teamIdentifier ?? 'not set';
    lines.push(
      ...(bundle ? [`App path: ${bundle}`] : []),
      `Background service path: ${host.executable}`,
      `Apple Team ID: ${team}`,
      `App signing identifier: ${appIdentity.identifier ?? 'unknown'}`,
      `Background service signing identifier: ${daemonIdentity.identifier ?? 'unknown'}`,
    );
  } else {
    lines.push(
      `App path: ${input.executablePath}`,
      `Background service path: ${host.executable}`,
    );
  }
  lines.push(
    `Observed error: ${describeSecurityPolicyEvidence(evidence)}`,
    toolLine(found.tools, found.certain),
    ...(input.helpUrl ? [`What IT needs to allow: ${input.helpUrl}`] : []),
  );
  return lines.join('\n');
}
