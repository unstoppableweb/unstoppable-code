import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { resolveBuildStoragePaths } from '@canopy/core-runtime/node/secure-data-dir';
// Named imports so bundlers keep only the two keys read below, not the whole
// brand.json files.
import {
  id as canopyBrandId,
  storage as canopyBrandStorage,
} from '../../../../brands/canopy/brand.json';
import {
  id as unstoppableCodeBrandId,
  storage as unstoppableCodeBrandStorage,
} from '../../../../brands/unstoppable-code/brand.json';

const sandboxBrands = [
  { id: canopyBrandId, storage: canopyBrandStorage },
  { id: unstoppableCodeBrandId, storage: unstoppableCodeBrandStorage },
];

export function nativeBrowserPartitionsDir(sessionDataDir: string): string {
  return resolve(sessionDataDir, 'Partitions');
}

const homeCredentialLocations = [
  '.ssh',
  '.aws',
  '.kube',
  '.config',
  '.codex',
  '.claude',
  '.canopy',
  '.netrc',
  '.npmrc',
  '.docker',
  '.gnupg',
  'Library/Keychains',
  '.mozilla/firefox',
  '.var/app/org.mozilla.firefox',
  'snap/firefox/common/.mozilla',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Chromium',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Firefox',
  'Library/Safari',
  'Library/Containers/com.apple.Safari',
  'AppData/Local/Google/Chrome/User Data',
  'AppData/Local/Chromium/User Data',
  'AppData/Local/Microsoft/Edge/User Data',
  'AppData/Local/BraveSoftware',
  'AppData/Roaming/Mozilla/Firefox',
];

export function sandboxPathContains(
  parent: string,
  candidate: string,
): boolean {
  const caseSensitive = process.platform === 'linux';
  const offset = relative(
    caseSensitive ? parent : parent.toLowerCase(),
    caseSensitive ? candidate : candidate.toLowerCase(),
  );
  return (
    offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)
  );
}

function overlaps(candidate: string, location: string): boolean {
  return (
    sandboxPathContains(candidate, location) ||
    sandboxPathContains(location, candidate)
  );
}

export function isSandboxCredentialLocation(
  candidate: string,
  options: {
    homeDir: string;
    homeLocations?: readonly string[];
    additionalLocations: readonly string[];
  },
): boolean {
  if (
    (
      options.homeLocations ?? sandboxHomeCredentialLocations(options.homeDir)
    ).some((location) => overlaps(candidate, location)) ||
    options.additionalLocations.some((location) =>
      overlaps(candidate, location),
    )
  ) {
    return true;
  }

  for (
    let current = candidate;
    current !== dirname(current);
    current = dirname(current)
  ) {
    if (
      /^(?:\.env.*|.*\.(?:pem|key)|auth\.json|credentials|\.npmrc|\.netrc)$/i.test(
        basename(current),
      )
    )
      return true;
  }
  return false;
}

export function sandboxHomeCredentialLocations(homeDir: string): string[] {
  const builds = ['stable', 'internal', 'rc', 'dev'] as const;
  return [
    ...homeCredentialLocations.map((location) => join(homeDir, location)),
    ...sandboxBrands.flatMap((brand) => [
      ...builds.map(
        (build) =>
          resolveBuildStoragePaths({
            home: homeDir,
            brand,
            identity: { brandId: brand.id, build },
          }).dataRoot,
      ),
      ...Object.values(brand.storage.secureDataDirNames).map((name) =>
        join(homeDir, name),
      ),
    ]),
  ];
}
