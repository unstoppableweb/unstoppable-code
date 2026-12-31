import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function writeGhFixture(userDataDir, authStatus) {
  const authStatusJson = JSON.stringify(authStatus);
  if (authStatusJson.includes("'")) {
    throw new Error('gh fixture auth status must not contain a single quote');
  }
  mkdirSync(userDataDir, { recursive: true });
  const ghFixturePath = path.join(userDataDir, 'gh-fixture');
  writeFileSync(
    ghFixturePath,
    [
      '#!/bin/sh',
      'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
      `  printf '%s\\n' '${authStatusJson}'`,
      '  exit 0',
      'fi',
      'exit 1',
    ].join('\n'),
    'utf8',
  );
  chmodSync(ghFixturePath, 0o755);
  return ghFixturePath;
}

export function writeAuthenticatedGhFixture(userDataDir) {
  return writeGhFixture(userDataDir, {
    hosts: {
      'github.com': [
        {
          state: 'success',
          active: true,
          host: 'github.com',
          login: 'e2e-user',
          tokenSource: 'keyring',
          gitProtocol: 'https',
        },
      ],
    },
  });
}
