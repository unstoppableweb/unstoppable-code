import { rmSync } from 'node:fs';
import path from 'node:path';
import { NATIVE_VAULT_FILE } from '../../../../../packages/core-platform/src/secret-protection/catalog.ts';
import { prepareLaneDaemon } from '../global-setup.mjs';
import { DAEMON_LANE_RUNTIME_ROOT_ENV } from '../launchCanopy.mjs';

export default function setup() {
  const lane = prepareLaneDaemon({
    smoke: () =>
      process.stdout.write(
        '[quit-check] The daemon smoke is not run here, because it saves extra keys in the login keychain.\n',
      ),
  });
  if (lane.source !== 'artifact') {
    lane.cleanup?.();
    throw new Error(
      'The stand-in check needs the staged test daemon. Run: node scripts/lib/e2e-core-daemon-artifact.mjs stage',
    );
  }
  if (process.env.CANOPY_QUIT_CHECK_NO_VAULT === '1')
    rmSync(path.join(path.dirname(lane.executable), NATIVE_VAULT_FILE));
  process.env[DAEMON_LANE_RUNTIME_ROOT_ENV] = lane.runtimeRoot;
  return () => {
    delete process.env[DAEMON_LANE_RUNTIME_ROOT_ENV];
    lane.cleanup();
  };
}
