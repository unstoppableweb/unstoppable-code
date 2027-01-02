#!/usr/bin/env node
import { isMigrationRolePackageEligible } from '../../packages/core-platform/src/migration-package-eligibility.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  sealedDaemonResource,
  teamIdentifierRequirement,
  teamRequirement,
} from '../../packages/core-platform/src/peer-identity/static-requirements.ts';
import { MIGRATION_SIGNING_PATTERNS } from '../../packages/core-runtime/src/node/vault/migration-evidence.ts';
import { MIGRATION_RELEASE_FLAVORS } from '../../packages/core-runtime/src/node/vault/migration-ports.ts';
import {
  brandBuildIdentity,
  buildIdentityDefines,
  daemonName,
} from '../../packages/protocol/src/brand.ts';
import { listBrandIds, loadBrand } from '../brand/load-brand.mjs';
import { PEER_IDENTITY_FILE } from '../build-peer-identity.mjs';
import { compiledSigningTeamId } from './signing-team.mjs';

export { compiledSigningTeamId };

const RELEASE_FLAVORS = Object.freeze({
  stable: { suffix: '', secureMode: 'prod' },
  rc: { suffix: '.rc', secureMode: 'rc' },
  internal: { suffix: '.dev', secureMode: 'internal' },
});

const BUILD_NUMBER_PATTERN = /^[1-9]\d{0,8}$/;

export const DEVELOPMENT_FLAVOR = 'development';

export function migrationFlavorIdentity(brand, flavor) {
  if (!Object.hasOwn(RELEASE_FLAVORS, flavor))
    throw new Error(`Unsupported release flavor: ${flavor}`);
  const { suffix, secureMode } = RELEASE_FLAVORS[flavor];
  return Object.freeze({
    flavor,
    identifier: `${brand.appId}${suffix}`,
    secureMode,
  });
}

export function daemonBuildIdentity({ brand, version, env = process.env }) {
  const base = {
    brandId: brand.id,
    version,
    productIdentity: brandBuildIdentity(
      brand.id,
      env.CANOPY_RELEASE_FLAVOR ?? 'dev',
    ),
    testDataOverrides:
      env.CANOPY_E2E_BUILD === '1' || env.CANOPY_TEST_DATA_OVERRIDES === '1',
  };
  const buildId = env.CANOPY_BUILD_ID ?? '';
  if (buildId === '')
    return Object.freeze({
      ...base,
      flavor: DEVELOPMENT_FLAVOR,
      buildId: '',
      identifier: '',
      secureMode: '',
      teamId: '',
      buildNumber: '',
    });
  if (!MIGRATION_SIGNING_PATTERNS.buildId.test(buildId))
    throw new Error(
      `CANOPY_BUILD_ID must match ${MIGRATION_SIGNING_PATTERNS.buildId}; found ${JSON.stringify(buildId)}.`,
    );
  if (env.CANOPY_RELEASE_FLAVOR === undefined)
    throw new Error('CANOPY_BUILD_ID needs an explicit CANOPY_RELEASE_FLAVOR.');
  const teamId = compiledSigningTeamId(env);
  const buildNumber = env.CANOPY_BUILD_NUMBER ?? '';
  if (buildNumber !== '' && !BUILD_NUMBER_PATTERN.test(buildNumber))
    throw new Error(
      `CANOPY_BUILD_NUMBER must match ${BUILD_NUMBER_PATTERN}; found ${JSON.stringify(buildNumber)}.`,
    );
  return Object.freeze({
    ...base,
    buildId,
    ...migrationFlavorIdentity(brand, env.CANOPY_RELEASE_FLAVOR),
    teamId,
    buildNumber,
  });
}

export function daemonIdentityDefines(identity) {
  return {
    ...buildIdentityDefines(
      identity.productIdentity.brandId,
      identity.productIdentity.build,
      identity.testDataOverrides,
    ),
    __CANOPY_DAEMON_BUILD_ID__: JSON.stringify(identity.buildId),
    __CANOPY_DAEMON_BUILD_FLAVOR__: JSON.stringify(identity.flavor),
    __CANOPY_DAEMON_BUILD_LAUNCHER_IDENTIFIER__: JSON.stringify(
      identity.identifier,
    ),
    __CANOPY_DAEMON_BUILD_SECURE_MODE__: JSON.stringify(identity.secureMode),
    __CANOPY_DAEMON_BUILD_TEAM_ID__: JSON.stringify(identity.teamId),
    __CANOPY_DAEMON_BUILD_NUMBER__: JSON.stringify(identity.buildNumber),
  };
}

export function daemonIdentityPath(executablePath) {
  return `${executablePath}.identity.json`;
}

export const ELECTRON_FUSES = Object.freeze([
  'runAsNode',
  'enableCookieEncryption',
  'enableNodeOptionsEnvironmentVariable',
  'enableNodeCliInspectArguments',
  'enableEmbeddedAsarIntegrityValidation',
  'onlyLoadAppFromAsar',
  'loadBrowserProcessSpecificV8Snapshot',
  'grantFileProtocolExtraPrivileges',
]);

const MIGRATION_FUSE_REQUIREMENTS = Object.freeze({
  runAsNode: 'off',
  enableNodeOptionsEnvironmentVariable: 'off',
  enableNodeCliInspectArguments: 'off',
  enableEmbeddedAsarIntegrityValidation: 'on',
  onlyLoadAppFromAsar: 'on',
});

const FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'latin1');
const FUSE_STATES = { 0x30: 'off', 0x31: 'on', 0x72: 'removed' };

export function readFuseWire(bytes) {
  const wires = [];
  for (
    let at = bytes.indexOf(FUSE_SENTINEL);
    at !== -1;
    at = bytes.indexOf(FUSE_SENTINEL, at + 1)
  ) {
    const start = at + FUSE_SENTINEL.length;
    if (bytes[start] !== 1)
      throw new Error(`Unsupported Electron fuse wire version ${bytes[start]}`);
    const end = start + 2 + bytes[start + 1];
    if (end > bytes.length) throw new Error('Truncated Electron fuse wire');
    wires.push(bytes.subarray(start + 2, end).toString('latin1'));
  }
  if (wires.length === 0) throw new Error('No Electron fuse wire found');
  if (new Set(wires).size !== 1)
    throw new Error('Electron fuse wires differ between slices');
  return Object.fromEntries(
    ELECTRON_FUSES.map((name, index) => [
      name,
      index < wires[0].length
        ? (FUSE_STATES[wires[0].charCodeAt(index)] ?? 'unknown')
        : 'absent',
    ]),
  );
}

export const FORBIDDEN_DAEMON_ENTITLEMENTS = Object.freeze([
  'com.apple.security.cs.disable-library-validation',
  'com.apple.security.cs.allow-dyld-environment-variables',
]);

export const MIGRATION_DAEMON_ENTITLEMENTS = Object.freeze([
  'com.apple.security.cs.allow-jit',
  'com.apple.security.cs.allow-unsigned-executable-memory',
]);

const FORBIDDEN_TEAM_APP_ENTITLEMENTS = Object.freeze([
  ...FORBIDDEN_DAEMON_ENTITLEMENTS,
  'com.apple.security.get-task-allow',
]);

function plistJson(input, path) {
  return JSON.parse(
    execFileSync('plutil', ['-convert', 'json', '-o', '-', path], {
      encoding: 'utf8',
      ...(input === undefined ? {} : { input }),
    }),
  );
}

function readPlist(path) {
  return plistJson(undefined, path);
}

export function readCodeSignEntitlements(path, arch) {
  const xml = execFileSync(
    'codesign',
    [
      '-d',
      '--entitlements',
      '-',
      '--xml',
      ...(arch ? ['--arch', arch] : []),
      path,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return xml.length === 0 ? {} : plistJson(xml, '-');
}

export function readCodeSignTeamId(path) {
  const result = spawnSync('codesign', ['-d', '--verbose=2', path], {
    encoding: 'utf8',
  });
  if (result.status !== 0) return null;
  const team = /^TeamIdentifier=(.+)$/m.exec(
    `${result.stdout}${result.stderr}`,
  )?.[1];
  return team === undefined || team === 'not set' ? null : team;
}

export function bundleFlavors(identifier, brands) {
  return brands.flatMap((brand) =>
    Object.keys(RELEASE_FLAVORS)
      .map((flavor) => ({
        brandId: brand.id,
        ...migrationFlavorIdentity(brand, flavor),
      }))
      .filter((identity) => identity.identifier === identifier),
  );
}

function loadBrands() {
  return listBrandIds().map((id) => loadBrand(id));
}

function findStagedDaemons(appPath, brands) {
  const names = new Set(brands.map((brand) => daemonName(brand)));
  return readdirSync(join(appPath, 'Contents'), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && names.has(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

const IDENTITY_FIELDS = ['buildId', 'flavor', 'identifier'];

function readDaemonIdentity(path, violations) {
  if (!existsSync(path)) return null;
  let value;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    violations.push(`daemon identity is unreadable: ${error.message}`);
    return undefined;
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    IDENTITY_FIELDS.every((field) => typeof value[field] === 'string')
  )
    return value;
  violations.push(`daemon identity is malformed: ${path}`);
  return undefined;
}

function inspectDaemon(
  path,
  bundle,
  { readEntitlements, readTeamId, appTeamId, signingTeamId, readSealed },
  disabled,
  violations,
) {
  let entitlements;
  let seal = null;
  try {
    entitlements = readEntitlements(path);
  } catch (error) {
    violations.push(`daemon entitlements are unreadable: ${error.message}`);
    entitlements = {};
  }
  for (const key of FORBIDDEN_DAEMON_ENTITLEMENTS)
    if (Object.hasOwn(entitlements, key))
      violations.push(`daemon carries the main-app entitlement ${key}`);

  const identity = readDaemonIdentity(daemonIdentityPath(path), violations);
  if (
    signingTeamId !== '' &&
    (identity === null || identity?.flavor === DEVELOPMENT_FLAVOR)
  )
    violations.push(
      "this build's signing team needs a release daemon identity",
    );
  if (identity === null) disabled.push('daemon:identity-missing');
  else if (identity?.flavor === DEVELOPMENT_FLAVOR)
    disabled.push('daemon:development-build');
  else if (identity !== undefined) {
    if (identity.identifier !== bundle.identifier)
      violations.push(
        `daemon expects launcher ${identity.identifier} (${identity.flavor}); bundle is ${bundle.identifier}`,
      );
    if (bundle.buildId === null) disabled.push('bundle:no-build-id');
    else if (identity.buildId !== bundle.buildId)
      violations.push(
        `daemon build ${identity.buildId} differs from bundle build ${bundle.buildId}`,
      );
    const claimed = identity.teamId ?? '';
    if (isMigrationIdentity(identity)) {
      if (!identity.buildNumber) disabled.push('daemon:no-build-number');
      for (const key of MIGRATION_DAEMON_ENTITLEMENTS)
        if (entitlements[key] !== true)
          violations.push(`migration daemon needs ${key}`);
    }
    if (typeof claimed !== 'string')
      violations.push('daemon identity teamId is not a string');
    else if (
      claimed !== '' ||
      signingTeamId !== '' ||
      (MIGRATION_RELEASE_FLAVORS.includes(bundle.flavor?.flavor) &&
        appTeamId() !== null)
    ) {
      if (appTeamId() !== claimed)
        violations.push(
          "daemon's compiled signing team is not the team that signed the app",
        );
      const addon = join(dirname(path), PEER_IDENTITY_FILE);
      if (signingTeamId === '')
        violations.push(
          'trusted signing team not configured (set CANOPY_SIGNING_TEAM_ID with CANOPY_BUILD_ID)',
        );
      else if (claimed !== signingTeamId)
        violations.push(
          "daemon's compiled signing team is not this build's signing team",
        );
      else if (!existsSync(addon))
        violations.push('peer-identity addon is missing beside the daemon');
      else if (readTeamId(addon) !== signingTeamId)
        violations.push(
          "peer-identity addon is not signed by the daemon's team",
        );
      else {
        try {
          seal = readSealed(addon, signingTeamId, basename(path));
        } catch (error) {
          seal = { state: 'refused', reason: error.message };
        }
        if (seal.state !== 'satisfied')
          violations.push(
            `the app's seal does not vouch for the staged daemon: ${seal.reason}`,
          );
      }
    }
  }
  return {
    path,
    entitlements: Object.keys(entitlements).sort(),
    identity: identity ?? null,
    seal,
  };
}

export function readSealedDaemonCdhash({ appPath, addon, team, identifier }) {
  const verified = spawnSync('codesign', [
    '--verify',
    '--strict',
    '-R',
    `=${teamRequirement(team)}`,
    addon,
  ]);
  if (verified.status !== 0)
    return { state: 'refused', reason: 'addon signature', ms: 0 };
  const module = { exports: {} };
  process.dlopen(module, addon);
  const started = performance.now();
  const result = module.exports.sealedDaemonCdhash?.(
    appPath,
    sealedDaemonResource(identifier),
    teamRequirement(team),
    teamIdentifierRequirement(team, identifier),
  ) ?? { state: 'refused', reason: 'unavailable' };
  return {
    state: result.state,
    reason: result.reason,
    ms: Math.round(performance.now() - started),
  };
}

export function inspectMigrationRolePackage({
  appPath,
  fuses,
  brands = loadBrands(),
  readInfoPlist = readPlist,
  readEntitlements = readCodeSignEntitlements,
  readTeamId = readCodeSignTeamId,
  readSealedCdhash = readSealedDaemonCdhash,
  signingTeamId = compiledSigningTeamId(),
}) {
  const info = readInfoPlist(join(appPath, 'Contents', 'Info.plist'));
  const appTeamId = readTeamId(appPath);
  const identifier = String(info.CFBundleIdentifier ?? '');
  const flavors = bundleFlavors(identifier, brands);
  const bundle = {
    identifier,
    buildId: typeof info.CanopyBuildId === 'string' ? info.CanopyBuildId : null,
    flavor: flavors.length === 1 ? flavors[0] : null,
  };
  const disabled = [];
  const violations = [];
  if (flavors.length === 0) disabled.push('bundle:unknown-flavor');
  if (flavors.length > 1) disabled.push('bundle:ambiguous-flavor');

  for (const [name, required] of Object.entries(MIGRATION_FUSE_REQUIREMENTS))
    if (fuses.states[name] !== required) disabled.push(`fuse:${name}`);

  if (appTeamId !== null) {
    let main = {};
    try {
      main = readEntitlements(appPath);
    } catch (error) {
      violations.push(`app entitlements are unreadable: ${error.message}`);
    }
    for (const key of FORBIDDEN_TEAM_APP_ENTITLEMENTS)
      if (Object.hasOwn(main, key))
        violations.push(`team-signed app carries ${key}`);
  }

  const staged = findStagedDaemons(appPath, brands);
  if (staged.length > 1)
    violations.push(`more than one staged daemon: ${staged.join(', ')}`);
  const daemon =
    staged.length === 0
      ? null
      : inspectDaemon(
          staged[0],
          bundle,
          {
            readEntitlements,
            readTeamId,
            appTeamId: () => readTeamId(appPath),
            signingTeamId,
            readSealed: (addon, team, identifier) =>
              readSealedCdhash({ appPath, addon, team, identifier }),
          },
          disabled,
          violations,
        );
  if (daemon === null) disabled.push('daemon:not-staged');

  return {
    appPath,
    bundle,
    appTeamId,
    fuses,
    daemon,
    migrationRole:
      disabled.length === 0 && violations.length === 0
        ? 'eligible'
        : 'disabled',
    disabledReasons: disabled,
    violations,
  };
}

export function inspectFinishedApp(appPath, options = {}) {
  const framework = join(
    appPath,
    'Contents/Frameworks/Electron Framework.framework/Electron Framework',
  );
  return inspectMigrationRolePackage({
    ...options,
    appPath,
    fuses: { source: 'binary', states: readFuseWire(readFileSync(framework)) },
  });
}

export function formatMigrationRoleReport(report) {
  const { bundle, fuses, daemon } = report;
  const flavor = bundle.flavor
    ? `${bundle.flavor.flavor}, secure mode ${bundle.flavor.secureMode}`
    : 'unknown flavor';
  return [
    `Migration role: ${report.migrationRole}`,
    `  bundle: ${bundle.identifier} (${flavor}), build ${bundle.buildId ?? 'none'}`,
    `  fuses (${fuses.source}): ${ELECTRON_FUSES.map((name) => `${name}=${fuses.states[name]}`).join(' ')}`,
    `  daemon: ${daemon ? `${daemon.path}; entitlements [${daemon.entitlements.join(', ')}]` : 'not staged'}`,
    ...(daemon?.seal
      ? [
          `  daemon seal: ${daemon.seal.state}${daemon.seal.reason ? ` (${daemon.seal.reason})` : ''}${daemon.seal.ms === undefined ? '' : ` in ${daemon.seal.ms} ms`}`,
        ]
      : []),
    ...report.disabledReasons.map((reason) => `  disabled: ${reason}`),
    ...report.violations.map((violation) => `  violation: ${violation}`),
  ].join('\n');
}

export function assertMigrationRolePackageEligible(report) {
  if (!isMigrationRolePackageEligible(report))
    throw new Error('Migration-role package is not eligible.');
}

export function assertMigrationRolePackage(report) {
  if (report.violations.length > 0)
    throw new Error(
      `Migration-role package check failed:\n${report.violations.map((v) => `- ${v}`).join('\n')}`,
    );
}

function isMigrationIdentity(identity) {
  return (
    MIGRATION_RELEASE_FLAVORS.includes(identity?.flavor) &&
    typeof identity.teamId === 'string' &&
    identity.teamId !== ''
  );
}

export function assertSignedMigrationPackage(report) {
  assertMigrationRolePackage(report);
  if (
    !isMigrationIdentity({
      flavor: report.bundle.flavor?.flavor,
      teamId: report.appTeamId,
    })
  )
    return;
  const identity = report.daemon?.identity;
  if (isMigrationIdentity(identity) && identity.buildNumber === '') return;
  if (!isMigrationRolePackageEligible(report))
    throw new Error(
      `Migration build is not migration-eligible:\n${report.disabledReasons.map((reason) => `- ${reason}`).join('\n')}`,
    );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const appPath = process.argv[2] ? resolve(process.argv[2]) : '';
    if (!appPath.endsWith('.app')) throw new Error('Usage: <App.app>');
    const report = inspectFinishedApp(appPath);
    console.log(formatMigrationRoleReport(report));
    assertSignedMigrationPackage(report);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
