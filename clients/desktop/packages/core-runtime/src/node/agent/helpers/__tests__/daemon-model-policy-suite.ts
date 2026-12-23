import type { WorkerAgentHostActionRequest } from '@canopy/protocol/canopy-core';
import {
  createDaemonModelPolicyHandler,
  DAEMON_MODEL_POLICY_REFUSALS,
  MODEL_POLICY_MAX_AGE_MS,
  UNAVAILABLE_MODEL_POLICY_FACTS,
  type ModelPolicyFactsPort,
  type ModelPolicyFactsRead,
  type ModelPolicyFactsSnapshot,
  type RecordedWorkOwnership,
} from '../../host-requests';

/*
 * CAN-10760: `helper.policy.check` answered by the daemon itself. The fake
 * facts port below stands in for the Cloud account's owner; every way the
 * facts can be missing, old or moving has to refuse, never allow.
 */

type PolicyRequest = Extract<
  WorkerAgentHostActionRequest,
  { kind: 'helper.policy.check' }
>;

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const organization = (organizationId = ORG): RecordedWorkOwnership => ({
  kind: 'organization',
  organizationId,
});
const refused = (
  reason: keyof typeof DAEMON_MODEL_POLICY_REFUSALS,
): object => ({
  status: 'failure',
  message: DAEMON_MODEL_POLICY_REFUSALS[reason],
});
const answered = (blocked: boolean): object => ({ status: 'policy', blocked });

function snapshot(
  account: Partial<ModelPolicyFactsSnapshot['account']> = {},
  modelPolicy: Partial<
    NonNullable<ModelPolicyFactsSnapshot['modelPolicy']>
  > | null = {},
): ModelPolicyFactsSnapshot {
  return {
    account: {
      kind: 'oauth',
      read: 'ok',
      storage: { state: 'secure', writeAvailable: true },
      sessionExpired: false,
      accountId: 'account-1',
      personalOrganizationId: null,
      organizations: [{ organizationId: ORG, name: 'Org', role: 'MEMBER' }],
      capabilities: [],
      ...account,
    },
    modelPolicy: modelPolicy && {
      confirmedAtMs: NOW - 60_000,
      organizations: [
        {
          organizationId: ORG,
          policies: [
            { blockedModelIds: ['denied'], reviewedModelIds: ['ok', 'denied'] },
          ],
        },
      ],
      ...modelPolicy,
    },
  };
}

class FakeFacts implements ModelPolicyFactsPort {
  readonly listeners = new Set<() => void>();
  reads = 0;
  constructor(
    public answer: (signal: AbortSignal) => Promise<ModelPolicyFactsRead>,
  ) {}
  static of(value: ModelPolicyFactsSnapshot): FakeFacts {
    return new FakeFacts(() =>
      Promise.resolve({ kind: 'ok', snapshot: value }),
    );
  }
  read(signal: AbortSignal): Promise<ModelPolicyFactsRead> {
    this.reads += 1;
    return this.answer(signal);
  }
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  change(): void {
    for (const listener of this.listeners) listener();
  }
}

function check(
  facts: ModelPolicyFactsPort,
  options: {
    model?: string;
    /** `hang`: the owner is never read. */
    recorded?: RecordedWorkOwnership | Error | 'hang';
    request?: Partial<PolicyRequest>;
    signal?: AbortSignal;
    onRefused?: (message: string) => void;
  } = {},
): Promise<unknown> {
  const recorded = options.recorded ?? organization();
  return createDaemonModelPolicyHandler({
    facts,
    ownership: () => {
      if (recorded === 'hang') return new Promise(() => undefined);
      return recorded instanceof Error
        ? Promise.reject(recorded)
        : Promise.resolve(recorded);
    },
    governedModelId: (model) => {
      if (model === 'unmapped') throw new Error(model);
      return model.startsWith('local-') ? undefined : model;
    },
    now: () => NOW,
    ...(options.onRefused && { onRefused: options.onRefused }),
  })(
    {
      kind: 'helper.policy.check',
      model: options.model ?? 'ok',
      workspaceId: 'ws-1',
      ...options.request,
    },
    options.signal ?? new AbortController().signal,
  );
}

export function registerDaemonModelPolicySuite(): void {
  describe('helper.policy.check answered by the daemon (CAN-10760)', () => {
    it.each([
      ['a reviewed model', 'ok', false],
      ['a denied model', 'denied', true],
      ['a model nobody reviewed', 'new', true],
      ['an on-device model', 'local-1', false],
    ])('answers organization work for %s', async (_case, model, blocked) => {
      const facts = FakeFacts.of(snapshot());
      await expect(check(facts, { model })).resolves.toEqual(answered(blocked));
      expect(facts.listeners.size).toBe(0);
    });

    it('allows any model for an organization confirmed to restrict none', async () => {
      const facts = FakeFacts.of(
        snapshot(
          {},
          { organizations: [{ organizationId: ORG, policies: [] }] },
        ),
      );
      await expect(check(facts, { model: 'new' })).resolves.toEqual(
        answered(false),
      );
    });

    it('refuses organization work on a model with no policy id', async () => {
      const unrestricted = snapshot(
        {},
        { organizations: [{ organizationId: ORG, policies: [] }] },
      );
      const model = 'unmapped';
      await expect(
        check(FakeFacts.of(unrestricted), { model }),
      ).resolves.toEqual(refused('facts'));
      await expect(
        check(FakeFacts.of(unrestricted), {
          model,
          recorded: { kind: 'personal' },
        }),
      ).resolves.toEqual(answered(false));
    });

    it('blocks when any of the organization’s policies does', async () => {
      const facts = FakeFacts.of(
        snapshot(
          {},
          {
            organizations: [
              {
                organizationId: ORG,
                policies: [
                  { blockedModelIds: [], reviewedModelIds: ['ok'] },
                  { blockedModelIds: ['ok'], reviewedModelIds: ['ok'] },
                ],
              },
            ],
          },
        ),
      );
      await expect(check(facts)).resolves.toEqual(answered(true));
    });

    it.each<[string, ModelPolicyFactsSnapshot]>([
      ['signed out', snapshot({ kind: 'none', accountId: null })],
      ['a guest', snapshot({ kind: 'guest' })],
      ['an unidentified account', snapshot({ accountId: null })],
      ['an expired session', snapshot({ sessionExpired: true })],
      ['an unreadable account', snapshot({ read: 'error' })],
      ['an unavailable account', snapshot({ read: 'unavailable' })],
      ...(['locked', 'unavailable', 'unknown'] as const).map(
        (state): [string, ModelPolicyFactsSnapshot] => [
          `a vault that is ${state}`,
          snapshot({ storage: { state, writeAvailable: false } }),
        ],
      ),
      ['no membership', snapshot({ organizations: [] })],
      ['no policy answer', snapshot({}, null)],
      ['no row for the organization', snapshot({}, { organizations: [] })],
      [
        'a stale policy',
        snapshot({}, { confirmedAtMs: NOW - MODEL_POLICY_MAX_AGE_MS - 1 }),
      ],
      ['a policy from the future', snapshot({}, { confirmedAtMs: NOW + 1 })],
      ['an unreadable policy time', snapshot({}, { confirmedAtMs: NaN })],
    ])('refuses organization work for %s', async (_case, value) => {
      for (const model of ['ok', 'denied', 'local-1'])
        await expect(check(FakeFacts.of(value), { model })).resolves.toEqual(
          refused('facts'),
        );
    });

    it('refuses organization work without an account source', async () => {
      await expect(check(UNAVAILABLE_MODEL_POLICY_FACTS)).resolves.toEqual(
        refused('facts'),
      );
    });

    it('accepts a policy exactly at the age limit', async () => {
      const facts = FakeFacts.of(
        snapshot({}, { confirmedAtMs: NOW - MODEL_POLICY_MAX_AGE_MS }),
      );
      await expect(check(facts)).resolves.toEqual(answered(false));
    });

    it('refuses when the account changes during the check', async () => {
      const facts = FakeFacts.of(snapshot());
      facts.answer = (): Promise<ModelPolicyFactsRead> => {
        facts.change();
        return Promise.resolve({ kind: 'ok', snapshot: snapshot() });
      };
      await expect(check(facts)).resolves.toEqual(refused('facts'));
      expect(facts.listeners.size).toBe(0);
    });

    it('refuses with fixed text when the port throws or rejects', async () => {
      const secret = new Error('/home/me/.vault token=abc');
      const rejecting = new FakeFacts(() => Promise.reject(secret));
      const throwing = new FakeFacts(() => {
        throw secret;
      });
      for (const facts of [rejecting, throwing]) {
        await expect(check(facts)).resolves.toEqual(refused('facts'));
        expect(facts.listeners.size).toBe(0);
      }
      await expect(
        check({
          read: (signal) => FakeFacts.of(snapshot()).read(signal),
          onChange: () => {
            throw secret;
          },
        }),
      ).resolves.toEqual(refused('facts'));
    });

    it('settles and unsubscribes when the caller withdraws a hung read', async () => {
      const facts = new FakeFacts(() => new Promise(() => undefined));
      const caller = new AbortController();
      const answer = check(facts, { signal: caller.signal });
      await new Promise((resolve) => setImmediate(resolve));
      expect(facts.listeners.size).toBe(1);
      caller.abort();
      await expect(answer).resolves.toEqual(refused('facts'));
      expect(facts.listeners.size).toBe(0);
    });

    it('tells its log each refusal in fixed text, and nothing for an answer or a cancel', async () => {
      const told: string[] = [];
      const onRefused = (message: string): void => {
        told.push(message);
      };
      const secret = new Error('/home/me/.vault token=abc');
      // Refusals, each with the text it answers.
      for (const [facts, recorded, model] of [
        [FakeFacts.of(snapshot()), { kind: 'unknown' }, 'ok'],
        [FakeFacts.of(snapshot()), secret, 'ok'],
        [new FakeFacts(() => Promise.reject(secret)), organization(), 'ok'],
        [FakeFacts.of(snapshot()), organization(), 'unmapped'],
      ] as const) {
        const answer = await check(facts, { recorded, model, onRefused });
        expect(answer).toMatchObject({ status: 'failure' });
        expect(told).toEqual([(answer as { message: string }).message]);
        expect(told[0]).not.toMatch(/vault|token|unmapped/);
        told.length = 0;
      }
      // Answers, allowed or blocked, are not refusals.
      for (const [recorded, model] of [
        [{ kind: 'personal' }, 'denied'],
        [organization(), 'ok'],
        [organization(), 'denied'],
      ] as const)
        await check(FakeFacts.of(snapshot()), { recorded, model, onRefused });
      expect(told).toEqual([]);
      // A caller that cancels is told no; the log is not.
      const caller = new AbortController();
      const cancelled = check(
        new FakeFacts(() => new Promise(() => undefined)),
        { signal: caller.signal, onRefused },
      );
      await new Promise((resolve) => setImmediate(resolve));
      caller.abort();
      await expect(cancelled).resolves.toEqual(refused('facts'));
      expect(told).toEqual([]);
      // A check that ran out of time is told once, and never as a wrong owner.
      const slow = new FakeFacts(() => new Promise(() => undefined));
      for (const recorded of ['hang', organization()] as const) {
        await expect(
          check(slow, {
            recorded,
            signal: AbortSignal.timeout(20),
            onRefused,
          }),
        ).resolves.toEqual(refused('deadline'));
        expect(told).toEqual([
          'The model policy could not be checked in time.',
        ]);
        told.length = 0;
      }
    });

    it('allows recorded Personal work without reading any account fact', async () => {
      const facts = new FakeFacts(() => Promise.reject(new Error('down')));
      for (const request of [{}, { workOwner: { kind: 'personal' } }] as const)
        await expect(
          check(facts, {
            model: 'denied',
            recorded: { kind: 'personal' },
            request,
          }),
        ).resolves.toEqual(answered(false));
      expect(facts.reads).toBe(0);
    });

    it.each<
      [string, RecordedWorkOwnership | Error, Partial<PolicyRequest>, object]
    >([
      ['an unknown record', { kind: 'unknown' }, {}, refused('owner')],
      ['a record read that throws', new Error('io'), {}, refused('owner')],
      [
        'an unknown record with a Personal claim',
        { kind: 'unknown' },
        { workOwner: { kind: 'personal' } },
        refused('owner'),
      ],
      [
        'a caller that says the owner is unknown',
        { kind: 'personal' },
        { workOwner: null },
        refused('owner'),
      ],
      [
        'a Personal claim with no workspace to check',
        { kind: 'personal' },
        { workspaceId: undefined, workOwner: { kind: 'personal' } },
        refused('owner'),
      ],
      [
        'no owner and no workspace',
        { kind: 'personal' },
        { workspaceId: undefined },
        refused('owner'),
      ],
      [
        'a claim for another organization than the record',
        organization(OTHER_ORG),
        { workOwner: { kind: 'organization', organizationId: ORG } },
        refused('owner'),
      ],
      [
        'a Personal claim on organization work',
        organization(),
        { workOwner: { kind: 'personal' } },
        answered(true),
      ],
      [
        'an organization claim on Personal work',
        { kind: 'personal' },
        { workOwner: { kind: 'organization', organizationId: ORG } },
        answered(true),
      ],
      [
        'the recorded organization in another case',
        organization(),
        {
          workOwner: {
            kind: 'organization',
            organizationId: ORG.toUpperCase(),
          },
        },
        answered(true),
      ],
      [
        'an organization id that is not one',
        organization('not-a-uuid'),
        {},
        refused('facts'),
      ],
    ])('settles %s', async (_case, recorded, request, expected) => {
      await expect(
        check(FakeFacts.of(snapshot()), { model: 'denied', recorded, request }),
      ).resolves.toEqual(expected);
    });
  });
}
