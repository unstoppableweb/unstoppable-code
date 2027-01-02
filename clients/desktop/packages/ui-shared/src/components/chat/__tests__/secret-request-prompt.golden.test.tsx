/** @jest-environment jsdom */
import { act, type ComponentProps } from 'react';
import { createDomHarness, type DomHarness } from '../../__tests__/domHarness';
import {
  SecretRequestPrompt,
  parseDotenvForSecrets,
  type SecretRequestPromptProps,
} from '../SecretRequestPrompt';
import {
  RequestSecretsRowLabel,
  isRequestSecretsToolName,
  parseRequestSecretsResult,
} from '../request-secrets-display';
import { stepKindOfToolCall } from '../step-words';
import {
  ChatSecretsChip,
  ChatSecretsRestartNotice,
  chatSecretsAmbientLine,
} from '../ChatSecretsChip';

const CANARY = 'canary-91d2-form-value';
const STRIPE = 'STRIPE_SECRET_KEY';
const GOOD = `sk_test_${CANARY}`;
let dom: DomHarness;
const submitted = jest.fn();
const declined = jest.fn();
const revoked = jest.fn();
const restarted = jest.fn();

beforeEach(() => {
  dom = createDomHarness();
  jest.clearAllMocks();
});
afterEach(() => dom.cleanup());

const id = (part: string): string => `chat-secret-request-${part}`;
const part = (name: string): HTMLElement => dom.byTestId(id(name));
const text = (name: string): string | null => part(name).textContent;
const press = (name: string): void => dom.click(part(name));
const page = (): string => document.body.textContent ?? '';

function ask(overrides: Partial<SecretRequestPromptProps> = {}): void {
  dom.render(
    <SecretRequestPrompt
      agentName="Claude"
      reason="Run the checkout tests."
      items={[
        {
          name: STRIPE,
          label: 'Stripe secret key',
          hint: { prefix: 'sk_test_' },
        },
        { name: 'DATABASE_URL', held: true },
        { name: 'SENTRY_DSN', required: false },
      ]}
      accessMode="ask"
      storage="encrypted"
      busy={null}
      errorKind={null}
      onSubmit={submitted}
      onDecline={declined}
      onClose={(): void => undefined}
      {...overrides}
    />,
  );
}
function field(name: string): HTMLInputElement | HTMLTextAreaElement {
  const element = part(`input-${name}`);
  if (
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement
  )
    return element;
  throw new Error('not a field');
}
function type(name: string, value: string): void {
  const element = field(name);
  act(() => {
    Reflect.set(Object.getPrototypeOf(element), 'value', value, element);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function paste(name: string, value: string): boolean {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { getData: (): string => value },
  });
  act(() => {
    field(name).dispatchEvent(event);
  });
  return event.defaultPrevented;
}
const forgotten = (): void => {
  for (const element of document.querySelectorAll('input, textarea'))
    expect(Reflect.get(element, 'value')).not.toContain(CANARY);
};

describe('an agent asking for secrets', () => {
  it('says who asks and why, hides what you type, sends it once and forgets it', () => {
    ask();
    expect(text('prompt')).toContain('Claude needs 3 secrets');
    expect(text('reason')).toContain('Run the checkout tests.');
    expect(page()).toContain('Optional');
    expect(field(STRIPE)).toMatchObject({
      type: 'password',
      autocomplete: 'off',
    });
    expect(field('DATABASE_URL')).toMatchObject({
      value: '',
      placeholder: 'Using your saved value',
    });
    expect(text('provide')).toBe('Provide');
    press('provide');
    expect(submitted).not.toHaveBeenCalled();
    expect(page()).toContain('Enter Stripe secret key.');

    type(STRIPE, GOOD);
    type('DATABASE_URL', '   ');
    expect(text('provide')).toBe('Provide 2');
    expect(page()).not.toContain(CANARY);
    press('provide');
    expect(submitted.mock.calls).toEqual([
      [{ values: { [STRIPE]: GOOD }, useHeld: ['DATABASE_URL'] }],
    ]);
    forgotten();

    type(STRIPE, GOOD);
    type('DATABASE_URL', 'postgres://replaced');
    press('provide');
    expect(submitted).toHaveBeenLastCalledWith({
      values: { [STRIPE]: GOOD, DATABASE_URL: 'postgres://replaced' },
      useHeld: [],
    });

    type(STRIPE, GOOD);
    press('decline');
    expect(declined).toHaveBeenCalledTimes(1);
    forgotten();
  });

  it('checks before it sends a value that looks wrong', () => {
    const wrong = `not-a-stripe-key-${CANARY}`;
    ask();
    type('SENTRY_DSN', 'cnr5x');
    expect(page()).toContain('Short values may not be redacted');
    expect(page()).not.toContain('cnr5x');
    type('SENTRY_DSN', '');
    type(STRIPE, wrong);
    expect(text(`field-${STRIPE}-error`)).toBe(
      'These values usually start with sk_test_.',
    );
    expect(text('provide')).toBe('Send anyway…');
    press('provide');
    expect(submitted).not.toHaveBeenCalled();
    expect(text('mismatch-dialog')).not.toContain(CANARY);
    press('mismatch-cancel');
    expect(dom.queryTestId(id('mismatch-dialog'))).toBeNull();
    expect(field(STRIPE).value).toBe(wrong);
    press('provide');
    press('mismatch-confirm');
    expect(submitted.mock.calls).toEqual([
      [{ values: { [STRIPE]: wrong }, useHeld: ['DATABASE_URL'] }],
    ]);
    forgotten();
  });

  it('takes a key of several lines whole, and one that is too short not at all', () => {
    ask({
      items: [{ name: 'KEY', kind: 'multiline', hint: { minLength: 12 } }],
    });
    expect(page()).toContain('Claude needs a secret');
    expect(field('KEY').parentElement?.className).toContain('secret-text-mask');
    type('KEY', 'too-short');
    press('provide');
    expect(submitted).not.toHaveBeenCalled();
    expect(page()).toContain('Use at least 12 characters.');
    const pem = '-----BEGIN KEY-----\nfake\n-----END KEY-----';
    type('KEY', pem);
    press('provide');
    expect(submitted.mock.calls).toEqual([
      [{ values: { KEY: pem }, useHeld: [] }],
    ]);
  });

  it('fills the fields it asked for from a pasted .env file, and ignores the rest', () => {
    ask();
    expect(
      paste('SENTRY_DSN', `OTHER=${CANARY}\n${STRIPE}="sk_test_fake_value"`),
    ).toBe(true);
    expect(field(STRIPE).value).toBe('sk_test_fake_value');
    expect(field('SENTRY_DSN').value).toBe('');
    expect(page()).toContain('Filled 1 of 3 fields from the pasted text.');
    forgotten();
    expect(paste('SENTRY_DSN', 'https://plain@sentry.example/1')).toBe(false);

    const names = ['A', 'B', 'C', 'D', 'E', 'F'];
    expect(
      parseDotenvForSecrets(
        [
          '# a comment',
          'export A=plain # trailing',
          "B='single quoted'",
          'C="double \\"quoted\\"\\nline"',
          'D=',
          'E="quoted" # say "hi"',
          "F='single' # it's 'here'",
          'UNKNOWN=ignored',
          '\r',
        ].join('\r\n'),
        names,
      ),
    ).toEqual({
      A: 'plain',
      B: 'single quoted',
      C: 'double "quoted"\nline',
      E: 'quoted',
      F: 'single',
    });
  });

  it.each<[string, Partial<SecretRequestPromptProps>, string]>([
    [
      'the connection is lost',
      { disconnected: true },
      'Reconnect to continue.',
    ],
    [
      'the computer is offline',
      { computerOffline: true },
      "Your computer is offline. Secrets go straight to it, so provide them once it's back online.",
    ],
    [
      'the viewer may not answer',
      { readOnlyHint: 'Log in to provide secrets.' },
      'Log in to provide secrets.',
    ],
    [
      'the request ended',
      { settled: 'ended', errorKind: 'submit', errorMessage: 'Other.' },
      'This request has ended. Nothing was sent.',
    ],
    [
      'the request was answered',
      { settled: 'answered', errorKind: 'submit', errorMessage: 'Other.' },
      'This request was already answered. Nothing was sent.',
    ],
  ])('locks and says why when %s', (_case, state, notice) => {
    ask();
    press(`toggle-${STRIPE}`);
    expect(field(STRIPE)).toMatchObject({ type: 'text' });
    ask(state);
    expect(text('notice')).toContain(notice);
    expect(field(STRIPE)).toMatchObject({ type: 'password', disabled: true });
    press('provide');
    expect(submitted).not.toHaveBeenCalled();
    if (state.settled) {
      press('decline');
      expect(declined).not.toHaveBeenCalled();
      expect(part('notice').getAttribute('role')).not.toBe('alert');
      return;
    }
    ask();
    expect(field(STRIPE)).toMatchObject({ type: 'password', disabled: false });
  });

  it('explains a failed answer, and keeps Decline in reach under a long reason', () => {
    ask({ busy: 'submit' });
    expect(field(STRIPE).disabled).toBe(true);
    ask({ errorKind: 'submit', errorMessage: 'No longer waiting.' });
    expect(text('notice')).toContain(
      'No longer waiting. Enter the values again.',
    );
    ask({ errorKind: 'decline' });
    expect(text('notice')).toBe(
      "Couldn't decline. The request is still waiting.",
    );
    ask({
      reason: 'A long reason. '.repeat(80),
      errorKind: 'decline',
      errorMessage: "Couldn't reach this chat. Try again.",
    });
    expect(text('notice')).toBe("Couldn't reach this chat. Try again.");
    press('decline');
    expect(declined).toHaveBeenCalledTimes(1);
    const scrolled = part('reason').closest('[class*="max-h-"]');
    expect(scrolled?.contains(part(`field-${STRIPE}`))).toBe(true);
    for (const fixed of [
      'footer',
      'login-helper',
      'close',
      'notice',
      'decline',
      'provide',
    ])
      expect([fixed, scrolled?.contains(part(fixed))]).toEqual([fixed, false]);
  });

  it('focuses the first field only when that does not scroll the page', () => {
    const focus = jest.spyOn(HTMLElement.prototype, 'focus');
    ask();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    focus.mockClear();
    const rects = jest
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement): DOMRect {
        const y = this instanceof HTMLInputElement ? 400 : 0;
        return DOMRect.fromRect({ x: 0, y, width: 300, height: 200 });
      });
    dom.cleanup();
    dom = createDomHarness();
    ask();
    expect(focus).not.toHaveBeenCalled();
    rects.mockRestore();
    focus.mockRestore();
  });

  it.each([
    ['ask', 'Hidden from the agent and command output, except in Full access.'],
    ['full', "In Full access, the agent's commands can print this value."],
    ['cloud', "Sent to this chat's cloud workspace and stored encrypted."],
  ] as const)('says where values go in %s mode', (accessMode, footer) => {
    ask({ accessMode, storage: 'session', items: [{ name: 'KEY' }] });
    expect(text('footer')).toBe(footer);
    expect(dom.queryTestId(id('session-storage'))).not.toBeNull();
  });
});

describe('the secrets of a chat', () => {
  const chip = (
    overrides: Partial<ComponentProps<typeof ChatSecretsChip>>,
  ): void =>
    dom.render(
      <ChatSecretsChip secrets={[]} onRevoke={revoked} {...overrides} />,
    );

  it('are listed by name with their last use, and can be revoked', () => {
    chip({});
    expect(dom.queryTestId('chat-secrets-chip')).toBeNull();
    chip({
      secrets: [
        { name: 'API_KEY', lastUsedAt: null },
        { name: 'DATABASE_URL', lastUsedAt: '2026-11-16T05:00:00.000Z' },
      ],
      now: Date.parse('2026-11-16T05:02:00.000Z'),
    });
    expect(dom.byTestId('chat-secrets-chip').textContent).toContain(
      '2 secrets',
    );
    dom.click(dom.byTestId('chat-secrets-chip'));
    const rows = [
      ...document.querySelectorAll('[data-testid="chat-secrets-row"]'),
    ];
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/API_KEY.*Chat · not used yet/),
      expect.stringMatching(/DATABASE_URL.*Chat · used 2m ago/),
    ]);
    for (const row of rows)
      for (const element of [row, ...row.querySelectorAll('*')])
        for (const { value } of element.attributes)
          expect(value).not.toMatch(/API_KEY|DATABASE_URL/);
    dom.click(dom.select('[data-testid="chat-secrets-revoke"]'));
    expect(revoked.mock.calls).toEqual([['API_KEY']]);
  });

  it("say what the agent's own commands get, and offer the restart that applies them", () => {
    chip({
      secrets: [{ name: 'API_KEY', lastUsedAt: null }],
      ambient: 'restart',
      agentName: 'Codex',
      onRestart: restarted,
    });
    dom.click(dom.byTestId('chat-secrets-chip'));
    expect(dom.byTestId('chat-secrets-ambient').textContent).toBe(
      'Codex started before some of these. Restart to apply them to its own commands.',
    );
    dom.click(dom.byTestId('chat-secrets-restart'));
    expect(chatSecretsAmbientLine('live', 'Claude')).toBe(
      "In Full access, the agent's commands can print these.",
    );
    expect(chatSecretsAmbientLine('none', 'Claude')).toBe(
      'Hidden from the agent and command output.',
    );
    expect(chatSecretsAmbientLine('restart-pending', 'Codex')).toBe(
      "Codex restarts when it's idle, or at your next message.",
    );

    const notice = (pending: boolean): string | null => {
      dom.render(
        <ChatSecretsRestartNotice
          agentName="Codex"
          pending={pending}
          onRestart={restarted}
        />,
      );
      return dom.byTestId('chat-secrets-restart-notice').textContent;
    };
    expect(notice(false)).toContain(
      "Codex's own commands get them after a restart. The conversation is kept.",
    );
    dom.click(dom.byTestId('chat-secrets-restart-notice-button'));
    expect(restarted).toHaveBeenCalledTimes(2);
    expect(notice(true)).toContain('Codex will restart');
    expect(dom.queryTestId('chat-secrets-restart-notice-button')).toBeNull();
  });

  it("say on the chip itself that the agent's commands get a new one from the next message, with nothing to restart", () => {
    chip({
      secrets: [{ name: 'API_KEY', lastUsedAt: null }],
      ambient: 'next-message',
      agentName: 'Codex',
      onRestart: restarted,
    });
    expect(dom.byTestId('chat-secrets-chip').textContent).toBe(
      '1 secret · from your next message',
    );
    dom.click(dom.byTestId('chat-secrets-chip'));
    expect(dom.byTestId('chat-secrets-ambient').textContent).toBe(
      "Codex's own commands get these from your next message.",
    );
    expect(dom.queryTestId('chat-secrets-restart')).toBeNull();
  });

  it('show in the transcript as provided or skipped, for every provider', () => {
    for (const name of [
      'RequestSecrets',
      'mcp__canopy_ui__RequestSecrets',
      'canopy_request_secrets',
      'canopy_ui: RequestSecrets',
      'mcp__harness-tools__RequestSecrets',
    ])
      expect([name, isRequestSecretsToolName(name)]).toEqual([name, true]);
    expect(isRequestSecretsToolName('mcp__other__AskUserQuestion')).toBe(false);
    expect(
      stepKindOfToolCall({
        toolName: 'mcp__canopy_ui__RequestSecrets',
        family: 'canopy',
        input: '{}',
      }),
    ).toBe('secrets');
    const provided = { state: 'provided', scope: 'chat' };
    dom.render(
      <RequestSecretsRowLabel
        input="{}"
        resultText={JSON.stringify({
          status: 'partial',
          secrets: [
            { name: 'DATABASE_URL', ...provided, source: 'chat' },
            { name: 'AWS_ACCESS_KEY_ID', ...provided, source: 'entered' },
            { name: 'SENTRY_DSN', state: 'skipped' },
          ],
        })}
      />,
    );
    const row = dom.byTestId('request-secrets-row').textContent;
    for (const shown of ['Provided 2 of 3', 'DATABASE_URL', 'saved', 'skipped'])
      expect(row).toContain(shown);
    expect(parseRequestSecretsResult('not json')).toBeNull();
    const nothing = { status: 'declined', secrets: [] };
    expect(parseRequestSecretsResult(JSON.stringify(nothing))).toEqual(nothing);
  });
});
