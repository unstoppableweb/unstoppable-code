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
} from './security-policy-block';
import {
  detectSecurityTools,
  runSecurityProbe,
  type SecurityToolDetection,
} from './security-tool-detection';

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

export function startSecurityToolDetection(
  health: Pick<
    ElectronDaemonHealth,
    'noteSecurityTools' | 'noteSecurityPolicyLikely' | 'onStatusChanged'
  >,
): () => void {
  const probe = (): void => {
    const host = getSecurityPolicyLaunchHost();
    const evidence = getSecurityPolicyBlockEvidence();
    if (!host || !evidence) return;
    health.noteSecurityPolicyLikely(isLikelySecurityPolicyBlock(evidence));
    if (detection) return;
    const current = detectSecurityTools(evidence, host).catch(() => ({
      tools: [],
      certain: false,
    }));
    detection = current;
    void current.then(({ tools, certain }) => {
      if (detection === current && tools.length > 0)
        health.noteSecurityTools(tools, certain);
    });
  };
  const stopReach = health.onStatusChanged((status) => {
    if (status.state !== 'ok') return;
    detection = undefined;
    clearSecurityPolicyBlockEvidence();
  });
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

async function readSigningIdentity(path: string): Promise<SigningIdentity> {
  const output = await runSecurityProbe('/usr/bin/codesign', [
    '-d',
    '--verbose=2',
    path,
  ]);
  if (output === null) return {};
  const identifier = /^Identifier=(.+)$/m.exec(output)?.[1]?.trim();
  const teamIdentifier = /^TeamIdentifier=(.+)$/m.exec(output)?.[1]?.trim();
  return {
    ...(identifier && { identifier }),
    ...(teamIdentifier && teamIdentifier !== 'not set' && { teamIdentifier }),
  };
}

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

export async function securityPolicyItDetails(): Promise<string | null> {
  const evidence = getSecurityPolicyBlockEvidence();
  const host = getSecurityPolicyLaunchHost();
  const helpUrl = securityPolicyHelpUrl();
  if (!evidence || !host) return null;
  const found = detection
    ? await detection
    : await detectSecurityTools(evidence, host).catch(() => ({
        tools: [],
        certain: false,
      }));
  const lines = [
    `${BRAND.displayName}: a security policy is blocking its background service`,
    `App version: ${app.getVersion()} (${host.platform} ${process.arch})`,
  ];
  if (host.platform === 'darwin') {
    const bundle = macAppBundle(process.execPath);
    const [appIdentity, daemonIdentity] = await Promise.all([
      bundle
        ? readSigningIdentity(bundle)
        : Promise.resolve<SigningIdentity>({}),
      readSigningIdentity(host.executable),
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
      `App path: ${process.execPath}`,
      `Background service path: ${host.executable}`,
    );
  }
  lines.push(
    `Observed error: ${describeSecurityPolicyEvidence(evidence)}`,
    toolLine(found.tools, found.certain),
    ...(helpUrl ? [`What IT needs to allow: ${helpUrl}`] : []),
  );
  return lines.join('\n');
}
