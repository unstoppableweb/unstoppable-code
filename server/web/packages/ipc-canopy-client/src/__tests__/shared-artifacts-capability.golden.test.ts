/**
 * Golden (CAN-8018): the shared artifacts capability only narrows. Shared
 * UI renders the Share control and the artifact lists from
 * `capabilities.sharedArtifacts` alone, so a controller whose limits could
 * add the capability, raise `view` or `create`, or keep `create` without
 * `view` would offer creation on a host that can't publish, such as Remote
 * Control, or show lists on a host that can't read them.
 */
import type { CanopyCapabilities } from '@canopy/app-core';
import { intersectCanopyCapabilities } from '../index';

const BASE: CanopyCapabilities = {
  localExecution: true,
  terminalPty: true,
  fileSystemAccess: 'read-write',
  voice: false,
  settingsScope: 'full',
  pipelines: 'execute',
  routing: 'in-memory',
  overviewNotifications: false,
};

function withSharedArtifacts(
  sharedArtifacts: NonNullable<CanopyCapabilities['sharedArtifacts']>,
): CanopyCapabilities {
  return { ...BASE, sharedArtifacts };
}

describe('shared artifacts capability narrowing', () => {
  test('a base without the capability stays without it under any limit', () => {
    for (const limit of [
      { sharedArtifacts: { view: true, create: true } },
      { sharedArtifacts: { view: false, create: false } },
      {},
    ]) {
      expect(
        intersectCanopyCapabilities(BASE, limit).sharedArtifacts,
      ).toBeUndefined();
    }
  });

  test('a limit never raises view or create', () => {
    expect(
      intersectCanopyCapabilities(
        withSharedArtifacts({ view: true, create: false }),
        { sharedArtifacts: { view: true, create: true } },
      ).sharedArtifacts,
    ).toEqual({ view: true, create: false });
    expect(
      intersectCanopyCapabilities(
        withSharedArtifacts({ view: false, create: false }),
        { sharedArtifacts: { view: true, create: true } },
      ).sharedArtifacts,
    ).toEqual({ view: false, create: false });
  });

  test('view false forces create false', () => {
    expect(
      intersectCanopyCapabilities(
        withSharedArtifacts({ view: true, create: true }),
        { sharedArtifacts: { view: false, create: true } },
      ).sharedArtifacts,
    ).toEqual({ view: false, create: false });
  });

  test('create false leaves view', () => {
    expect(
      intersectCanopyCapabilities(
        withSharedArtifacts({ view: true, create: true }),
        { sharedArtifacts: { view: true, create: false } },
      ).sharedArtifacts,
    ).toEqual({ view: true, create: false });
  });

  test('a limit that names no member keeps the base', () => {
    expect(
      intersectCanopyCapabilities(
        withSharedArtifacts({ view: true, create: true }),
        {},
        { fileSystemAccess: 'read' },
      ).sharedArtifacts,
    ).toEqual({ view: true, create: true });
  });

  test('several limits compose to the lowest', () => {
    const base = withSharedArtifacts({ view: true, create: true });
    const lowerCreate = { sharedArtifacts: { view: true, create: false } };
    const lowerView = { sharedArtifacts: { view: false, create: true } };
    expect(
      intersectCanopyCapabilities(base, lowerCreate, {}).sharedArtifacts,
    ).toEqual({ view: true, create: false });
    expect(
      intersectCanopyCapabilities(base, {}, lowerCreate, lowerView)
        .sharedArtifacts,
    ).toEqual({ view: false, create: false });
    // Order does not matter.
    expect(
      intersectCanopyCapabilities(base, lowerView, lowerCreate).sharedArtifacts,
    ).toEqual(
      intersectCanopyCapabilities(base, lowerCreate, lowerView).sharedArtifacts,
    );
  });
});
