import type {
  ProviderProcess,
  ProviderProcessOwner,
  ProviderProcessSpawner,
} from '../provider-process/spawn';
import { openAntigravityRuntime } from './runtime';
import { assertAntigravityExecutableIdentity } from './runtime-integrity';
import { antigravityEnvironment } from './runtime-resolution';

export function antigravityTerminalLoginArguments(profile: string): string[] {
  return ['acp', '--login', '--gemini-dir', profile, '--disable-telemetry'];
}

export function antigravitySignInLink(output: string): string | undefined {
  const match = /https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>]+/.exec(
    output,
  );
  return match?.[0];
}

export async function openAntigravityTerminalLogin(input: {
  cwd: string;
  profile: string;
  spawnProcess: ProviderProcessSpawner;
  assertEnabled?: () => void | Promise<void>;
  owner: ProviderProcessOwner;
  signal?: AbortSignal;
  managedRootDir?: string;
}): Promise<ProviderProcess> {
  const probe = await openAntigravityRuntime({
    cwd: input.cwd,
    profile: input.profile,
    spawnProcess: input.spawnProcess,
    assertEnabled: input.assertEnabled,
    owner: input.owner,
    signal: input.signal,
    managedRootDir: input.managedRootDir,
    onUpdate: () => undefined,
  });
  const { executable, executableIdentity } = probe;
  await probe.close();
  if (!executable || !executableIdentity)
    throw new Error('Google could not start.');
  input.signal?.throwIfAborted();
  await input.assertEnabled?.();
  await assertAntigravityExecutableIdentity(
    executable,
    executableIdentity,
    input.signal,
  );
  input.signal?.throwIfAborted();
  const env = antigravityEnvironment();
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  delete env.DBUS_SESSION_BUS_ADDRESS;
  delete env.XDG_CURRENT_DESKTOP;
  env.BROWSER = 'true';
  return input.spawnProcess({
    command: executable,
    args: antigravityTerminalLoginArguments(input.profile),
    cwd: input.cwd,
    env,
    owner: input.owner,
  });
}
