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

  test('live is lowered by a limit, never raised, and needs view', () => {
    const narrow = (
      base: NonNullable<CanopyCapabilities['sharedArtifacts']>,
      limit: NonNullable<CanopyCapabilities['sharedArtifacts']>,
    ): CanopyCapabilities['sharedArtifacts'] =>
      intersectCanopyCapabilities(withSharedArtifacts(base), {
        sharedArtifacts: limit,
      }).sharedArtifacts;
    const all = { view: true, create: true, live: true };
    expect(narrow(all, all)).toEqual(all);
    expect(narrow(all, { view: true, create: true })).toEqual(all);
    expect(narrow(all, { ...all, live: false })).toEqual({
      ...all,
      live: false,
    });
    expect(narrow(all, { ...all, view: false })).toEqual({
      view: false,
      create: false,
      live: false,
    });
    expect(narrow({ ...all, live: false }, all)).toEqual({
      ...all,
      live: false,
    });
    expect(narrow({ view: true, create: true }, all)?.live).toBeUndefined();
    expect(narrow({ view: false, create: false, live: true }, all)).toEqual({
      view: false,
      create: false,
      live: false,
    });
    expect(narrow({ view: true, create: false, live: true }, all)).toEqual({
      view: true,
      create: false,
      live: true,
    });
  });

  test('rename is lowered by a limit, never raised, and needs view (CAN-11170)', () => {
    const narrow = (
      base: NonNullable<CanopyCapabilities['sharedArtifacts']>,
      limit: NonNullable<CanopyCapabilities['sharedArtifacts']>,
    ): boolean | undefined =>
      intersectCanopyCapabilities(withSharedArtifacts(base), {
        sharedArtifacts: limit,
      }).sharedArtifacts?.rename;
    const all = { view: true, create: true, rename: true };
    expect(narrow(all, { view: true, create: true })).toBe(true);
    expect(narrow(all, { ...all, rename: false })).toBe(false);
    expect(narrow(all, { ...all, view: false })).toBe(false);
    expect(narrow({ ...all, rename: false }, all)).toBe(false);
    expect(narrow({ view: true, create: true }, all)).toBeUndefined();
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
    expect(
      intersectCanopyCapabilities(base, lowerView, lowerCreate).sharedArtifacts,
    ).toEqual(
      intersectCanopyCapabilities(base, lowerCreate, lowerView).sharedArtifacts,
    );
  });
});
