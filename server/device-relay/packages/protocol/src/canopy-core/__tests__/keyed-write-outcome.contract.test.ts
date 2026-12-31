import {
  CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS,
  isRebuildAdmissionRefusal,
  isUnknownKeyedWriteOutcome,
  KEYED_WRITE_OUTCOME_SHAPES,
  NOT_ADMITTED_MARKS,
  NOT_APPLIED_MARKS,
  type CanopyErrorPayload,
} from '..';
import { registerPreferenceSaveRuleTableSuite } from './preference-save-rules-suite';

registerPreferenceSaveRuleTableSuite();

const sameKey = (
  extra: Partial<CanopyErrorPayload> = {},
): CanopyErrorPayload => ({
  kind: 'unavailable',
  message: 'Answered.',
  retry: { kind: 'same_idempotency_key' },
  ...extra,
});

describe('keyed write outcomes (CAN-7196)', () => {
  it.each(KEYED_WRITE_OUTCOME_SHAPES.map((each) => [each.name, each] as const))(
    'reads %s as its table says',
    (_name, each) => {
      expect(isUnknownKeyedWriteOutcome(each.payload)).toBe(each.unknown);
    },
  );

  it('names the producer of every shape, and reads each not-applied mark as a refusal', () => {
    for (const each of KEYED_WRITE_OUTCOME_SHAPES)
      expect(each.source.length).toBeGreaterThan(0);
    for (const mark of NOT_APPLIED_MARKS)
      expect(
        isUnknownKeyedWriteOutcome(
          sameKey({ kind: 'resource_exhausted', code: mark.code }),
        ),
      ).toBe(false);
  });

  it("reads only a running rebuild's exact code as its refusal before any post", () => {
    const rebuild = sameKey({
      details: {
        reason: 'cloud_refused',
        cloudCode: 'cloud-worktree-recovery-in-progress',
      },
    });
    expect(isRebuildAdmissionRefusal(rebuild)).toBe(true);
    expect(isUnknownKeyedWriteOutcome(rebuild)).toBe(false);
    for (const cloudCode of [
      'cloud-worktree-recovery-in-progress-later',
      'cloud-worktree-recovery-needed',
    ]) {
      const other = sameKey({ details: { cloudCode } });
      expect(isRebuildAdmissionRefusal(other)).toBe(false);
      expect(isUnknownKeyedWriteOutcome(other)).toBe(true);
    }
  });

  it('reads the operation ledger’s unavailable answer as nothing applied (CAN-6986 L3b G10)', () => {
    expect(NOT_APPLIED_MARKS.map((mark) => mark.code)).toContain(
      'core.operationLedger.unavailable',
    );
    expect(
      isUnknownKeyedWriteOutcome(
        sameKey({ code: 'core.operationLedger.unavailable' }),
      ),
    ).toBe(false);
  });

  it('reads only the exact not-admitted codes as refusals of an unavailable, never-retried answer (CAN-9199 S27a)', () => {
    const never = (code?: CanopyErrorPayload['code']): CanopyErrorPayload => ({
      kind: 'unavailable',
      message: 'Answered.',
      retry: { kind: 'never' },
      ...(code !== undefined && { code }),
    });
    expect(NOT_ADMITTED_MARKS.map((mark) => mark.code)).toEqual([
      'core.chat.scope.storageUnresolved',
    ]);
    expect(
      isUnknownKeyedWriteOutcome(never('core.chat.scope.storageUnresolved')),
    ).toBe(false);
    expect(isUnknownKeyedWriteOutcome(never())).toBe(true);
    expect(isUnknownKeyedWriteOutcome(never('core.chat.hostQuitting'))).toBe(
      true,
    );
    expect(
      isUnknownKeyedWriteOutcome(
        sameKey({ code: 'core.chat.scope.storageUnresolved' }),
      ),
    ).toBe(true);
  });
});

describe('core.catalog.claudeMods.surfaceCommand (CAN-9911)', () => {
  const definition =
    CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS[
      'core.catalog.claudeMods.surfaceCommand'
    ];

  it('accepts a bounded command for one chat and refuses a path, extra fields, a cursor past the text and an empty pane', () => {
    const args = {
      projectId: 'ws',
      worktreeId: 'wt',
      chatId: 'chat',
      command: {
        kind: 'composer-answer',
        requestId: 'request',
        answer: { kind: 'read', text: 'a', cursor: 1 },
      },
    };
    const resize = {
      kind: 'pane-resize',
      paneId: 'one',
      columns: 80,
      rows: 20,
    };
    expect(definition.params.parse(args)).toEqual(args);
    expect(
      definition.params.safeParse({ ...args, command: resize }).success,
    ).toBe(true);
    for (const [refused, params] of Object.entries({
      'a chatId that is a path': { ...args, chatId: '../other' },
      'an unknown field': { ...args, client: 'desktop' },
      'an unknown command field': {
        ...args,
        command: { kind: 'resend', requestId: 'extra' },
      },
      'a cursor past the text': {
        ...args,
        command: {
          ...args.command,
          answer: { ...args.command.answer, cursor: 2 },
        },
      },
      'a pane with 0 columns': { ...args, command: { ...resize, columns: 0 } },
    }))
      expect([refused, definition.params.safeParse(params).success]).toEqual([
        refused,
        false,
      ]);
  });

  it('never lets an error ask for the command to be sent again', () => {
    const answered = (retry: CanopyErrorPayload['retry']): boolean =>
      definition.error.safeParse(sameKey({ retry })).success;
    expect(definition.idempotency).toBe('none');
    expect(answered({ kind: 'never' })).toBe(true);
    expect(answered({ kind: 'same_request' })).toBe(false);
    expect(answered({ kind: 'same_idempotency_key' })).toBe(false);
  });
});
