import {
  BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
  BOT_APPROVAL_QUERY_DEFINITIONS,
  BOT_GRANTS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  WORKER_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  effectiveRuntimeOperations,
  type EffectiveRuntimeOperationsInput,
} from '../runtime-profile-manifest';
import { RUNTIME_PROFILE_DOMAINS } from '../runtime-profile-policy.generated';

it('restricts the manifest to the principal access mode and held grants', () => {
  const input: EffectiveRuntimeOperationsInput = {
    profile: 'core+worker',
    principal: 'interface',
    grants: ['core.runtime.read', 'worker.filesystem.read'],
    definitions: {
      queries: {
        'core.runtime.health.get':
          CORE_TRANSPORT_QUERY_DEFINITIONS['core.runtime.health.get'],
        'worker.filesystem.roots.list':
          WORKER_QUERY_DEFINITIONS['worker.filesystem.roots.list'],
      },
      instructions: {},
      streams: {},
    },
  };
  const names = (
    overrides: Partial<EffectiveRuntimeOperationsInput>,
  ): string[] =>
    effectiveRuntimeOperations({ ...input, ...overrides }).map(
      ({ name }) => name,
    );

  expect(names({})).toEqual([
    'core.runtime.health.get',
    'worker.filesystem.roots.list',
  ]);
  expect(names({ principal: 'delegating-primary' })).toEqual([
    'worker.filesystem.roots.list',
  ]);
  expect(names({ grants: ['core.runtime.read'] })).toEqual([
    'core.runtime.health.get',
  ]);
  expect(names({ grants: [] })).toEqual([]);
  expect(names({ principal: null })).toEqual([]);
});

describe('turn steer and turn control fence (CAN-9115)', () => {
  it('fences worker.agent.turn.steer and worker.agent.turn.control from interface principals (CAN-9115)', () => {
    for (const profile of ['core+worker', 'worker'] as const) {
      const { modes } = RUNTIME_PROFILE_DOMAINS[profile]['worker.agent'];
      expect(modes.authority).toEqual(
        expect.arrayContaining([
          '!worker.agent.turn.run',
          '!worker.agent.turn.steer',
          '!worker.agent.turn.control',
        ]),
      );
    }
  });
});

describe('Bot mode approvals reach the desktop owner only (CAN-10921)', () => {
  const approvals = (
    principal: EffectiveRuntimeOperationsInput['principal'],
  ): string[] =>
    effectiveRuntimeOperations({
      profile: 'core+worker',
      principal,
      grants: [BOT_GRANTS.read, BOT_GRANTS.write],
      definitions: {
        queries: BOT_APPROVAL_QUERY_DEFINITIONS,
        instructions: BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
    }).map(({ name }) => name);

  it('serves core.bots.approvals.* to the owning core, where the Bot tool check has no other route', () => {
    expect(approvals('owning-core')).toEqual([
      'core.bots.approvals.answer',
      'core.bots.approvals.checkTool',
      'core.bots.approvals.claim',
      'core.bots.approvals.list',
      'core.bots.approvals.resolve',
    ]);
  });

  it('keeps them from interface connections (D0 R10)', () => {
    expect(approvals('interface')).toEqual([]);
  });
});
