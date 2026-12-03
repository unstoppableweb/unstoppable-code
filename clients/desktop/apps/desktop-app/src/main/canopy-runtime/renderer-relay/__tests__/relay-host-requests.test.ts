import {
  INTERFACE_RELAY_ALLOWLIST,
  type InterfaceRelayAccessMode,
  type InterfaceRelayOperationKind,
} from '../interface-allowlist.generated';
import { RENDERER_RELAY_SURFACES, relayAllows } from '../surface-allowlist';
import { RELAY_DEFINITIONS } from '../definitions';
import { RENDERER_RELAY_GRANTS } from '../../../ipc/canopy-core-relay';

// CAN-5771: the daemon owner's host request channel stays out of every
// renderer relay surface, so no renderer, Portal session or bridge client
// reaches it or sends an owner proof.
const HOST_REQUEST_OPERATIONS = [
  'worker.pipeline.hostRequests',
  'worker.pipeline.hostRequest.respond',
];
const MODES: readonly InterfaceRelayAccessMode[] = [
  'authority',
  'replica',
  'delegated-execution',
  'read-only',
  'owner',
];
const KINDS: readonly InterfaceRelayOperationKind[] = [
  'query',
  'instruction',
  'stream',
];

describe('renderer relay host requests (CAN-5771)', () => {
  it('no relay surface or access mode admits the host request operations', () => {
    const admitted: string[] = [];
    for (const surface of RENDERER_RELAY_SURFACES)
      for (const kind of KINDS)
        for (const mode of MODES)
          for (const name of HOST_REQUEST_OPERATIONS)
            if (relayAllows(surface, kind, name, mode))
              admitted.push(`${surface} ${kind} ${mode} ${name}`);
    expect(admitted).toEqual([]);
    const generated = JSON.stringify(INTERFACE_RELAY_ALLOWLIST);
    for (const name of HOST_REQUEST_OPERATIONS)
      expect(generated.includes(name)).toBe(false);
  });

  it("the relay never initializes on a renderer's behalf", () => {
    expect(relayAllows('main', 'query', 'core.runtime.initialize')).toBe(false);
  });
});

// CAN-7197: source-change apply adds the worktree lifecycle grant to its own
// calls only; the renderer relay, which derives its grants from the
// definitions it reaches, withholds it while keeping worker.git.write.
describe('renderer relay worktree lifecycle grant (CAN-7197)', () => {
  it('no renderer relay caller holds worker.git.worktree.write', () => {
    expect(
      RELAY_DEFINITIONS.instructions['worker.git.worktree.add']?.requiredGrants,
    ).toEqual(['worker.git.worktree.write']);
    expect(RENDERER_RELAY_GRANTS).not.toContain('worker.git.worktree.write');
    expect(RENDERER_RELAY_GRANTS).toContain('worker.git.write');
  });
});

// BOTS-10: the renderer reaches the Bot registry for display identity: the
// interface principal is admitted to exactly the two reads, on both renderer
// surfaces. BOTS-08: the main renderer alone also reaches the person's
// sidebar placement writes, in authority mode, under their own narrow grant;
// no renderer caller holds the generic Bot registry write grant. BOTS-56:
// the main renderer alone also reaches Archive and Unarchive under their own
// narrow grant, and the archive progress read. BOTS-21: the main renderer
// also lists Bot monitors and stops one under its own narrow grant, and so
// does App Advisor, the Bot window, for a Bot's chats and Workflows panel
// (CAN-8332).
describe('renderer relay Bot registry grant (BOTS-10, BOTS-08, BOTS-56, BOTS-21)', () => {
  const ADVISOR_BOT_READS = [
    'core.bots.get',
    'core.bots.list',
    'core.bots.monitors.list',
  ];
  const ADVISOR_BOT_WRITES = ['core.bots.monitors.stop'];
  const MAIN_BOT_READS = [
    'core.bots.archive.progress',
    'core.bots.get',
    'core.bots.list',
    'core.bots.monitors.list',
  ];
  const MAIN_BOT_WRITES = [
    'core.bots.archive',
    'core.bots.monitors.stop',
    'core.bots.placement.pins.set',
    'core.bots.placement.update',
    'core.bots.unarchive',
  ];
  // Interface-admitting modes (runtime-profiles accessModes); the others admit none.
  const INTERFACE_MODES = new Set<InterfaceRelayAccessMode>([
    'authority',
    'read-only',
  ]);
  const BOT_OPERATIONS = [
    ...Object.keys(RELAY_DEFINITIONS.queries),
    ...Object.keys(RELAY_DEFINITIONS.instructions),
    ...Object.keys(RELAY_DEFINITIONS.streams),
  ].filter((name) => name.startsWith('core.bots.'));
  const CASES = RENDERER_RELAY_SURFACES.flatMap((surface) =>
    MODES.flatMap((mode) =>
      KINDS.map((kind) => ({
        surface,
        mode,
        kind,
        expected:
          kind === 'query' && INTERFACE_MODES.has(mode)
            ? surface === 'main'
              ? MAIN_BOT_READS
              : ADVISOR_BOT_READS
            : kind === 'instruction' && mode === 'authority'
              ? surface === 'main'
                ? MAIN_BOT_WRITES
                : ADVISOR_BOT_WRITES
              : [],
      })),
    ),
  );

  it('knows every core.bots operation, including the eight writes', () => {
    expect([...BOT_OPERATIONS].sort()).toEqual([
      'core.bots.archive',
      'core.bots.archive.progress',
      'core.bots.create',
      'core.bots.delete',
      'core.bots.get',
      'core.bots.list',
      'core.bots.monitors.list',
      'core.bots.monitors.stop',
      'core.bots.pins.set',
      'core.bots.placement.pins.set',
      'core.bots.placement.update',
      'core.bots.unarchive',
      'core.bots.update',
    ]);
  });

  it.each(CASES)(
    '$surface $mode $kind admits exactly $expected',
    ({ surface, mode, kind, expected }) => {
      const admitted = BOT_OPERATIONS.filter((name) =>
        relayAllows(surface, kind, name, mode),
      ).sort();
      expect(admitted).toEqual(expected);
    },
  );

  it('no renderer relay caller holds core.bots.write', () => {
    expect(RENDERER_RELAY_GRANTS).toContain('core.bots.read');
    expect(RENDERER_RELAY_GRANTS).toContain('core.bots.placement.write');
    expect(RENDERER_RELAY_GRANTS).toContain('core.bots.archive.write');
    expect(RENDERER_RELAY_GRANTS).toContain('core.bots.monitors.write');
    expect(RENDERER_RELAY_GRANTS).not.toContain('core.bots.write');
  });
});

// CAN-8681: a Bot's page renders in App Advisor, the Bot window, and its
// activity Memory section learns which Bots main lists through
// core.memory.scopes.list. Both renderer surfaces reach that one read in the
// interface modes; App Advisor reaches no other relayed core.memory
// operation. Main still refuses it to an agent caller and lists no Bot with
// Bots off in Labs (bot-pinned-memory-golden).
describe('renderer relay memory scope list (CAN-8681)', () => {
  const MEMORY_OPERATIONS = [
    ...Object.keys(RELAY_DEFINITIONS.queries),
    ...Object.keys(RELAY_DEFINITIONS.instructions),
    ...Object.keys(RELAY_DEFINITIONS.streams),
  ].filter((name) => name.startsWith('core.memory.'));
  const INTERFACE_MODES = new Set<InterfaceRelayAccessMode>([
    'authority',
    'read-only',
  ]);

  it('knows core.memory.scopes.list', () => {
    expect(MEMORY_OPERATIONS).toContain('core.memory.scopes.list');
  });

  it.each(RENDERER_RELAY_SURFACES)(
    '%s admits core.memory.scopes.list as a query in the interface modes only',
    (surface) => {
      for (const mode of MODES)
        for (const kind of KINDS)
          expect(
            relayAllows(surface, kind, 'core.memory.scopes.list', mode),
          ).toBe(kind === 'query' && INTERFACE_MODES.has(mode));
    },
  );

  it('admits no other core.memory operation on the app-advisor surface', () => {
    const admitted = MODES.flatMap((mode) =>
      KINDS.flatMap((kind) =>
        MEMORY_OPERATIONS.filter((name) =>
          relayAllows('app-advisor', kind, name, mode),
        ),
      ),
    );
    expect([...new Set(admitted)]).toEqual(['core.memory.scopes.list']);
  });
});
