// Golden: the Antigravity manifest in the root package.json is the single
// source of the managed runtime's url, hashes and version, pinned to
// ANTIGRAVITY_RUNTIME_VERSION.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAntigravityRuntimeRootDir } from '@canopy/execution-engine/pipelines/config-paths';
import {
  ANTIGRAVITY_MANAGED_EXECUTABLE_NAME,
  getAntigravityRuntimeArtifact,
  isAntigravityPlatformSupported,
  managedAntigravityExecutable,
} from '../runtime-artifacts';
import { ANTIGRAVITY_RUNTIME_VERSION } from '../runtime-metadata';

const BASE =
  'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.17';

describe('Antigravity runtime artifacts', () => {
  it('manifest version equals ANTIGRAVITY_RUNTIME_VERSION', () => {
    expect(getAntigravityRuntimeArtifact('darwin', 'arm64')?.version).toBe(
      ANTIGRAVITY_RUNTIME_VERSION,
    );
    expect(getAntigravityRuntimeArtifact('darwin', 'x64')?.version).toBe(
      ANTIGRAVITY_RUNTIME_VERSION,
    );
    expect(getAntigravityRuntimeArtifact('linux', 'x64')?.version).toBe(
      ANTIGRAVITY_RUNTIME_VERSION,
    );
    expect(getAntigravityRuntimeArtifact('linux', 'arm64')?.version).toBe(
      ANTIGRAVITY_RUNTIME_VERSION,
    );
  });

  it('returns the darwin-arm64 artifact with the pinned url, integrity, archiveBytes and executableSha256', () => {
    expect(getAntigravityRuntimeArtifact('darwin', 'arm64')).toEqual({
      version: '1.5.17',
      url: `${BASE}/agy_cli_mac_arm64.tar.gz`,
      integrity:
        'sha512-IJ5tLpOPLC65CNbU/9ahMKBYsy6XqhbPTn4pzAzToIhnxq9FIr1B63YqflBe7kGECaiIfCzi0k2KvWbiRra5cg==',
      archiveBytes: 85162736,
      executableSha256:
        'e6cabc85878e5beaaac911993751abe314f6c1d89ebfd30a4fc578b7703638eb',
    });
  });

  it('returns the darwin-x64 artifact', () => {
    expect(getAntigravityRuntimeArtifact('darwin', 'x64')).toEqual({
      version: '1.5.17',
      url: `${BASE}/agy_cli_mac_x64.tar.gz`,
      integrity:
        'sha512-Ygbq74KWkgg5dp23qEL5WbfVi0dRkp6A8nz7CH3ZC6SJbM/sQVek4F47neUelj9MNEzQCnfH3jHAhifbtHpjCA==',
      archiveBytes: 90729669,
      executableSha256:
        '696eaf0a0008d21178939c535c54d856e2a105386be4eb096b1274cd62505221',
    });
  });

  // CAN-6718: Linux has no OS signature to check, so its launch check
  // compares the executable with these digests. They are Google's glibc
  // builds from the same 1.5.17 GitHub release.
  it('returns the linux-x64 artifact', () => {
    expect(getAntigravityRuntimeArtifact('linux', 'x64')).toEqual({
      version: '1.5.17',
      url: `${BASE}/agy_cli_linux_x64.tar.gz`,
      integrity:
        'sha512-calnqhbgq12HGWvNZ3ITC9q1Wy/XaM0k0hsdpAH/n2AoC5dsrT3BSi1kYjOw6vjK+HxJDu1zBE1UVQy7PY1n0g==',
      archiveBytes: 102886235,
      executableSha256:
        'f3f384bd2c15a74a036ebc3b0a2f48695cc6e56523ba0f9524fb6e4c4adb3baa',
    });
  });

  it('returns the linux-arm64 artifact', () => {
    expect(getAntigravityRuntimeArtifact('linux', 'arm64')).toEqual({
      version: '1.5.17',
      url: `${BASE}/agy_cli_linux_arm64.tar.gz`,
      integrity:
        'sha512-5PCG0HMLMlz9Q46pA5bueOsjoxEO9/eSgkyIF7jQQyRit7X5Gz2TP8GTKm9Lpz3lBeLpb0REjJ+yQnKS6tcW9w==',
      archiveBytes: 93662528,
      executableSha256:
        'ea65d564db41f7f16b6efc423ab9abe7b0778c1da0157167b5284b5563131b47',
    });
  });

  it('resolves the pinned Windows executable from the vendor ZIP', () => {
    const artifact = getAntigravityRuntimeArtifact('win32', 'x64');
    expect(artifact).toEqual({
      version: '1.5.17',
      url: 'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.17/agy_cli_windows_x64.zip',
      integrity:
        'sha512-lUp9kOY2j22nOY4Hlh1uNeZU7I4c0S2kLd3hNOtrmZFbMbaTyN6rxuszS/h9tDfZHhYCEA8D9qvrs67FGFCwqg==',
      archiveBytes: 84908914,
      executableSha256:
        'f3b6f4bf4ef2ec1807cc64a496e4ba310dc3939bfbf496ed822ad57ba9b8bfa6',
    });
    if (!artifact) throw new Error('missing Windows artifact');
    expect(managedAntigravityExecutable('root', artifact)).toBe(
      join('root', '1.5.17', 'antigravity.exe'),
    );
  });

  it('returns undefined for unpinned architectures', () => {
    expect(getAntigravityRuntimeArtifact('win32', 'arm64')).toBeUndefined();
    expect(getAntigravityRuntimeArtifact('linux', 'ia32')).toBeUndefined();
    expect(getAntigravityRuntimeArtifact('linux', 'arm')).toBeUndefined();
    expect(getAntigravityRuntimeArtifact('darwin', 'ia32')).toBeUndefined();
  });

  it('supports exactly the hosts with a pinned artifact', () => {
    expect(isAntigravityPlatformSupported('darwin', 'arm64')).toBe(true);
    expect(isAntigravityPlatformSupported('darwin', 'x64')).toBe(true);
    expect(isAntigravityPlatformSupported('linux', 'x64')).toBe(true);
    expect(isAntigravityPlatformSupported('linux', 'arm64')).toBe(true);
    expect(isAntigravityPlatformSupported('win32', 'x64')).toBe(true);
    expect(isAntigravityPlatformSupported('win32', 'arm64')).toBe(false);
    expect(isAntigravityPlatformSupported('linux', 'arm')).toBe(false);
  });

  it('managedAntigravityExecutable returns the versioned path when present', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-root-'));
    const artifact = getAntigravityRuntimeArtifact('darwin', 'arm64');
    if (!artifact) throw new Error('missing artifact');
    mkdirSync(join(root, '1.5.17'), { recursive: true });
    writeFileSync(join(root, '1.5.17', 'antigravity'), '');
    expect(ANTIGRAVITY_MANAGED_EXECUTABLE_NAME).toBe('antigravity');
    expect(managedAntigravityExecutable(root, artifact)).toBe(
      join(root, '1.5.17', 'antigravity'),
    );
  });

  it('getAntigravityRuntimeRootDir ends with antigravity-runtime under the data dir', () => {
    expect(getAntigravityRuntimeRootDir().endsWith('antigravity-runtime')).toBe(
      true,
    );
  });
});
