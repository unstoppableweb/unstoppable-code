import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function configureArchiveFixture(userDataDir, workspaceId) {
  const configPath = path.join(
    userDataDir,
    'workspaces',
    workspaceId,
    'workspace.json',
  );
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.scripts = {
    ...config.scripts,
    teardown: {
      command: 'echo Archive fixture teardown',
      shell: { windows: 'cmd' },
    },
  };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}
