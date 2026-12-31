import { writeToolInput } from '@canopy/desktop-shared/node/cursor/tool-input';
import { extractProposedPlan } from '@canopy/execution-engine/codex-plan-mode';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, test as nodeTest, type TestContext } from 'node:test';
import { isRecord } from '../lib/type-guards';
import type { CursorHookOutcome } from '@canopy/desktop-shared/node/cursor/hook-transport';
import {
  getCursorProfileDirectory,
  prepareCursorProfileDirectory,
} from '@canopy/desktop-shared/node/cursor/profile-directory';
import { encodeCursorProjectDir } from '@canopy/desktop-shared/node/cursor/project-dir';
import { verifyCursorRuntimeVersion } from '@canopy/desktop-shared/node/cursor/runtime-process';
import {
  runCursorTurn,
  type CursorTurnGates,
  type CursorTurnHost,
  type CursorTurnRequest,
} from '@canopy/desktop-shared/node/cursor/turn-driver';
import {
  startOwnedProviderProcessHost,
  type OwnedProviderProcessHost,
} from './helpers/owned-provider-process-host';

// Cursor turns whose CLI runs under the provider process host, launched over
// the owned-process port, against the deterministic ACP fixture. The fixture
// answers `--version`, speaks ACP, and runs the private hooks.json command it
// discovers under CURSOR_DATA_DIR, so these scenarios exercise the driver end
// to end through the host: spawn, hook transport, session creation, prompt,
// and teardown.
const FIXTURE = path.resolve(
  __dirname,
  '../../../tests/electron/fixtures/cursor-acp-agent.mjs',
);
const FIXTURE_VERSION = '2026.09.08-6caf4ff';
const run = promisify(execFile);

function test(
  name: string,
  scenario: (context: TestContext) => Promise<void>,
): void {
  // Node's runner owns completion and reports rejected scenarios to the parent.
  void nodeTest(name, scenario);
}

function host(
  decide: (payload: unknown) => CursorHookOutcome,
  events: Record<string, unknown>[],
): CursorTurnHost {
  return {
    clientName: 'turn-driver-test',
    planMode: false,
    authorizeNative: (payload) => Promise.resolve(decide(payload)),
    authorizeMcp: () => Promise.resolve({ decision: 'deny' }),
    prepareMcp: () =>
      Promise.resolve({
        servers: [],
        notes: [],
        notices: [],
        appToolsAvailable: false,
        pluginServerNames: [],
      }),
    beforePrompt: () => Promise.resolve({ instructions: '' }),
    emit: (event): void => {
      events.push(event);
    },
  };
}

// An MCP-capable host: the driver only routes a permission request to
// `authorizeMcp` when the tool's server is one `prepareMcp` declared, so the
// ACP decision path is unreachable through `host()` above (which denies MCP and
// declares no servers). Used by the ACP anchor scenarios.
function mcpHost(
  decide: () => 'allow' | 'deny',
  calls: { permissions: number; nativeHooks: number },
  http = false,
): CursorTurnHost {
  return {
    clientName: 'turn-driver-test',
    planMode: false,
    authorizeNative: (): Promise<CursorHookOutcome> => {
      calls.nativeHooks += 1;
      return Promise.resolve({ decision: 'allow' });
    },
    authorizeMcp: (): Promise<{ decision: 'allow' | 'deny' }> => {
      calls.permissions += 1;
      return Promise.resolve({ decision: decide() });
    },
    prepareMcp: () =>
      Promise.resolve({
        servers: [
          http
            ? {
                type: 'http' as const,
                name: 'fixture-mcp',
                url: 'http://127.0.0.1:1/',
                headers: [],
              }
            : {
                name: 'fixture-mcp',
                command: process.execPath,
                args: [],
                env: [],
              },
        ],
        notes: [],
        notices: [],
        appToolsAvailable: false,
        pluginServerNames: ['fixture-mcp'],
        observesHttpDispatch: (): boolean => http,
      }),
    beforePrompt: () => Promise.resolve({ instructions: '' }),
    emit: (): void => {},
  };
}

async function directories(context: TestContext): Promise<{
  cwd: string;
  profileDir: string;
}> {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cursor-turn-cwd-'));
  const profileDir = await mkdtemp(path.join(tmpdir(), 'cursor-turn-profile-'));
  context.after(async () => {
    await rm(cwd, { recursive: true, force: true });
    await rm(profileDir, { recursive: true, force: true });
  });
  return { cwd, profileDir };
}

function present(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && Reflect.get(error, 'code') === 'EPERM';
  }
}

async function until(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Starts a hanging turn and resolves once it has streamed a patch. */
function hangingTurn(
  harness: OwnedProviderProcessHost,
  directory: { cwd: string; profileDir: string },
  controller: AbortController,
): { pending: ReturnType<typeof runCursorTurn>; streaming: Promise<void> } {
  const events: Record<string, unknown>[] = [];
  let streamed: () => void = () => undefined;
  const streaming = new Promise<void>((resolve) => {
    streamed = resolve;
  });
  const recording = host(() => ({ decision: 'allow' }), events);
  const pending = runCursorTurn(
    request(harness, directory, 'CURSOR_CHAT_E2E_HANG', controller.signal),
    {
      ...recording,
      emit: (event): void => {
        void recording.emit(event);
        if (event.type === 'canopy_assistant_patch') streamed();
      },
    },
  );
  return { pending, streaming };
}

async function fixturePid(directory: { profileDir: string }): Promise<number> {
  return Number(
    await readFile(path.join(directory.profileDir, 'fixture-pid.txt'), 'utf8'),
  );
}

function request(
  harness: OwnedProviderProcessHost,
  directory: { cwd: string; profileDir: string },
  text: string,
  signal: AbortSignal = new AbortController().signal,
): CursorTurnRequest {
  return {
    cwd: directory.cwd,
    text,
    launch: { command: process.execPath, prefix: [FIXTURE] },
    providerProcess: {
      spawner: harness.client.spawn,
      owner: { kind: 'turn', id: 'cursor-turn-host' },
    },
    env: {
      ...process.env,
      CURSOR_CONFIG_DIR: directory.profileDir,
      CANOPY_E2E_CURSOR_ACCOUNT_DIR: directory.profileDir,
    },
    hookRuntime: process.execPath,
    profileDir: directory.profileDir,
    rawModelId: 'default[]',
    signal,
  };
}

function scenarios(harness: OwnedProviderProcessHost): void {
  test('refuses an unavailable exact model before a prompt can run on a fallback', async (t) => {
    const directory = await directories(t);
    const events: Record<string, unknown>[] = [];
    const result = await runCursorTurn(
      {
        ...request(harness, directory, 'create the result file'),
        rawModelId: 'withdrawn-model[]',
      },
      host(() => ({ decision: 'allow' }), events),
    );
    assert.equal(result.isError, true);
    assert.equal(result.cancelled, false);
    assert.match(result.message, /model is unavailable/i);
    assert.equal(result.responseText, '');
    await assert.rejects(
      readFile(path.join(directory.cwd, 'result.txt'), 'utf8'),
      { code: 'ENOENT' },
    );
  });

  for (const scenario of [
    'CONFIRMED',
    'REPEATED',
    'THEN_SUCCESS',
    'MISMATCH',
    'SERVICE_ERROR',
    'NO_DECISION',
  ]) {
    test(`Cursor web denial: ${scenario}`, async (t) => {
      const directory = await directories(t);
      const events: Record<string, unknown>[] = [];
      const result = await runCursorTurn(
        request(harness, directory, 'CURSOR_WEB_DENIAL_' + scenario),
        host(() => ({ decision: 'deny' }), events),
      );
      if (scenario === 'CONFIRMED' || scenario === 'REPEATED') {
        assert.equal(result.isError, false, result.message);
        assert.equal(result.responseText, 'Continued locally.');
        const toolErrors = events.flatMap((event) =>
          Array.isArray(event.patches)
            ? event.patches
                .filter(isRecord)
                .filter(
                  (patch) =>
                    isRecord(patch.block) &&
                    patch.block.type === 'tool_result' &&
                    patch.block.isError === true,
                )
            : [],
        );
        assert.equal(toolErrors.length, scenario === 'REPEATED' ? 4 : 2);
      } else {
        assert.equal(result.failureKind, 'unapproved_tool');
      }
    });
  }

  for (const policy of ['headless', 'empty', 'allow named', 'deny named']) {
    test(`native lint completion with ${policy} policy`, async (t) => {
      const directory = await directories(t);
      const named = policy.endsWith('named');
      const checked: string[] = [];
      const result = await runCursorTurn(
        request(
          harness,
          directory,
          named
            ? 'CURSOR_NATIVE_LINT_REPORT_NAMED'
            : 'CURSOR_NATIVE_LINT_REPORT',
        ),
        {
          ...host(() => ({ decision: 'deny' }), []),
          ...(policy === 'headless'
            ? {}
            : {
                async allowsNativeLintPaths(
                  paths: readonly string[],
                ): Promise<boolean> {
                  await new Promise<void>((resolve) => setTimeout(resolve, 5));
                  checked.push(...paths);
                  return policy === 'allow named';
                },
              }),
        },
      );
      assert.deepEqual(checked, named ? ['fixture.ts'] : []);
      if (policy === 'empty' || policy === 'allow named') {
        assert.equal(result.isError, false, result.message);
        assert.equal(result.responseText, 'Continued after lint.');
      } else {
        assert.equal(result.failureKind, 'unapproved_tool');
        assert.equal(result.responseText, '');
      }
    });
  }

  test('error-only named lint output requires approval evidence', async (t) => {
    const directory = await directories(t);
    const result = await runCursorTurn(
      request(harness, directory, 'CURSOR_NATIVE_LINT_REPORT_NAMED_ERROR'),
      {
        ...host(() => ({ decision: 'deny' }), []),
        allowsNativeLintPaths: () => Promise.resolve(true),
      },
    );
    assert.equal(result.failureKind, 'unapproved_tool');
    assert.equal(result.responseText, '');
  });

  test('streams response text into the projection and the result', async (t) => {
    const directory = await directories(t);
    const events: Record<string, unknown>[] = [];
    const result = await runCursorTurn(
      request(harness, directory, 'CURSOR_CHAT_E2E_TEXT'),
      host(() => ({ decision: 'allow' }), events),
    );
    assert.equal(result.isError, false);
    assert.ok(result.responseText.includes('Cursor chat works.'));
    assert.ok(
      events.some((event) => event.type === 'canopy_assistant_patch'),
      'expected the projection to emit assistant patches',
    );
  });

  test('two approved large Writes deliver their full ACP diffs and finish the turn', async (context) => {
    const directory = await directories(context);
    const before = 'x'.repeat(4 * 1024 * 1024);
    for (const filename of ['large-a.txt', 'large-b.txt'])
      await writeFile(path.join(directory.cwd, filename), before);
    const events: Record<string, unknown>[] = [];
    const result = await runCursorTurn(
      request(harness, directory, 'CURSOR_CHAT_E2E_LARGE_DIFFS'),
      host(() => ({ decision: 'allow' }), events),
    );
    assert.equal(result.isError, false, result.message);
    assert.equal(result.cancelled, false);
    assert.equal(result.responseText, 'Both large edits completed.');
    for (const filename of ['large-a.txt', 'large-b.txt']) {
      assert.equal(
        await readFile(path.join(directory.cwd, filename), 'utf8'),
        before + 'CURSOR_CHAT_OK',
      );
    }
    // Both snapshots must reach the transcript, not be silently discarded.
    const output = events.map((event) => JSON.stringify(event)).join('\n');
    assert.equal(output.includes(before + 'CURSOR_CHAT_OK'), true);
    assert.equal(output.includes('large-b.txt'), true);
  });

  test('writes the file when the host allows the Write hook', async (t) => {
    const directory = await directories(t);
    const events: Record<string, unknown>[] = [];
    const result = await runCursorTurn(
      request(harness, directory, 'create the result file'),
      host(() => ({ decision: 'allow' }), events),
    );
    assert.equal(result.isError, false);
    assert.equal(result.cancelled, false);
    assert.equal(
      await readFile(path.join(directory.cwd, 'result.txt'), 'utf8'),
      'CURSOR_APPROVAL_OK\n',
    );
    assert.ok(events.some((event) => event.type === 'system'));
  });

  test('leaves the file absent when the host denies Write', async (t) => {
    const directory = await directories(t);
    const events: Record<string, unknown>[] = [];
    const result = await runCursorTurn(
      request(harness, directory, 'create the result file'),
      host(
        (payload) =>
          typeof payload === 'object' &&
          payload !== null &&
          'tool_name' in payload &&
          payload.tool_name === 'Write'
            ? { decision: 'deny', message: 'blocked' }
            : { decision: 'allow' },
        events,
      ),
    );
    assert.equal(result.isError, false);
    await assert.rejects(
      readFile(path.join(directory.cwd, 'result.txt'), 'utf8'),
    );
  });

  test('stops a reused MCP tool id whose second call was never re-approved', async (t) => {
    // The MCP half of the same lifecycle rule. An MCP call has no native hook,
    // so its recorded ACP decision is its only exemption; that decision
    // belonged to the first invocation and must not carry over to a second
    // one the host never saw.
    const directory = await directories(t);
    const calls = { permissions: 0, nativeHooks: 0 };
    const result = await runCursorTurn(
      request(harness, directory, 'CURSOR_CHAT_E2E_REUSED_ACP_DECISION'),
      mcpHost(() => 'allow', calls),
    );
    assert.equal(calls.permissions, 1);
    assert.equal(calls.nativeHooks, 0);
    assert.equal(result.isError, true);
    assert.match(String(result.integrityFailure), /approval/i);
  });

  test('accepts a reused MCP tool id whose second call was approved again', async (t) => {
    // Control: two permission requests, two decisions, ordinary behaviour.
    const directory = await directories(t);
    const calls = { permissions: 0, nativeHooks: 0 };
    const result = await runCursorTurn(
      request(harness, directory, 'CURSOR_CHAT_E2E_REAPPROVED_ACP_DECISION'),
      mcpHost(() => 'allow', calls),
    );
    assert.equal(calls.permissions, 2);
    assert.equal(calls.nativeHooks, 0);
    assert.equal(result.isError, false);
    assert.equal(result.integrityFailure, undefined);
  });

  test('continues after approved stdio MCP invocations have completed', async (t) => {
    const directory = await directories(t);
    const calls = { permissions: 0, nativeHooks: 0 };
    const result = await runCursorTurn(
      {
        ...request(harness, directory, 'CURSOR_CHAT_E2E_HTTP2_AFTER_STDIO'),
        resumeInterruptedChat: true,
      },
      mcpHost(() => 'allow', calls),
    );
    assert.equal(calls.permissions, 2);
    assert.equal(result.isError, false);
    assert.match(result.responseText, /Finished the remaining work/);
  });

  test('asks the user to verify a failed approved stdio call before continuing', async (t) => {
    const directory = await directories(t);
    const calls = { permissions: 0, nativeHooks: 0 };
    const result = await runCursorTurn(
      {
        ...request(harness, directory, 'CURSOR_CHAT_E2E_HTTP2_FAILED_STDIO'),
        resumeInterruptedChat: true,
      },
      mcpHost(() => 'allow', calls),
    );
    assert.equal(calls.permissions, 1);
    assert.equal(result.isError, true);
    assert.match(result.message ?? '', /verify its outcome/i);
    assert.equal(
      await readFile(
        path.join(directory.profileDir, 'fixture-prompt-count'),
        'utf8',
      ),
      '1',
    );
  });

  test('continues after an approved HTTP MCP call fails before using the proxy', async (t) => {
    const directory = await directories(t);
    const calls = { permissions: 0, nativeHooks: 0 };
    const result = await runCursorTurn(
      {
        ...request(
          harness,
          directory,
          'CURSOR_CHAT_E2E_HTTP2_AFTER_HTTP_FAILURE',
        ),
        resumeInterruptedChat: true,
      },
      mcpHost(() => 'allow', calls, true),
    );
    assert.equal(calls.permissions, 1);
    assert.equal(result.isError, false);
    assert.match(result.responseText, /Finished the remaining work/);
  });

  test('a continuation starts a fresh approval attempt before a reused ACP id is checked', async (t) => {
    const directory = await directories(t);
    const base = mcpHost(() => 'deny', { permissions: 0, nativeHooks: 0 });
    const checks: { id: string; continued: boolean; args: unknown }[] = [];
    let continued = false;
    const result = await runCursorTurn(
      {
        ...request(
          harness,
          directory,
          'CURSOR_CHAT_E2E_PROVIDER_ERROR_HTTP2_RECEIPTS',
        ),
        resumeInterruptedChat: true,
      },
      {
        ...base,
        onContinuation() {
          continued = true;
        },
        authorizeMcp(call, context) {
          checks.push({ id: context.toolCallId, continued, args: call.args });
          return Promise.resolve({ decision: 'deny' });
        },
      },
    );
    assert.equal(result.isError, false);
    assert.deepEqual(checks, [
      { id: 'same-id', continued: false, args: { command: 'first' } },
      { id: 'same-id', continued: true, args: { command: 'second' } },
    ]);
  });
  for (const [scenario, permissions, expectedDispatches, recover] of [
    ['OVERLAPPING_HTTP', 2, [true, true], true],
    ['OVERLAPPING_HTTP_FAILURE', 2, [true, false], false],
    ['LATER_PROXY_DENIAL', 2, [true, false], false],
    ['OVERLAPPING_HTTP_DENIAL', 3, [true, true, false], false],
    ['UNSETTLED_HTTP', 1, [true], false],
    ['UNSETTLED_FALLBACK_max_tokens', 0, [false], false],
    ['UNSETTLED_FALLBACK_max_turn_requests', 0, [false], false],
    ['PENDING_PROXY', 1, [], false],
    ['PROVIDER_HTTP_FAILURE', 1, [], false],
    ['LOST_HTTP_REPLY_max_tokens', 1, [true], false],
    ['LOST_HTTP_REPLY_max_turn_requests', 1, [true], false],
    ['AMENDED_HTTP_ERROR', 1, [true], false],
    ['AMENDED_FALLBACK_ERROR', 0, [false], false],
    ['COMPLETED_HTTP_ERROR', 1, [true], false],
    ['COMPLETED_FALLBACK_ERROR', 0, [false], false],
    ['LOST_HTTP_REPLY', 1, [true], false],
    ['LOST_FALLBACK_REPLY', 0, [false], false],
    ['REFUSED_HTTP', 1, [true], true],
    ['REFUSED_FALLBACK', 0, [false], true],
    ['REJECTED_FOLLOWUP', 0, [false], false],
  ] as const) {
    test('HTTP/2 recovery after proxy dispatch: ' + scenario, async (t) => {
      const directory = await directories(t);
      const calls = { permissions: 0, nativeHooks: 0 };
      const base = mcpHost(() => 'allow', calls, true);
      let gate: CursorTurnGates | undefined;
      const dispatches: boolean[] = [];
      let sawSiblingResult = false;
      const prompts: Partial<Record<string, string>> = {
        REFUSED_HTTP: 'CURSOR_CHAT_E2E_HTTP2_LOST_HTTP_REPLY',
        REFUSED_FALLBACK: 'CURSOR_CHAT_E2E_HTTP2_LOST_FALLBACK_REPLY',
        REJECTED_FOLLOWUP:
          'CURSOR_CHAT_E2E_PROVIDER_ERROR_HTTP2_REJECTED_FOLLOWUP',
        PENDING_PROXY: 'CURSOR_CHAT_E2E_HTTP2_AFTER_HTTP_FAILURE',
        PROVIDER_HTTP_FAILURE: 'CURSOR_CHAT_E2E_HTTP2_LOST_HTTP_REPLY',
      };
      const result = await runCursorTurn(
        {
          ...request(
            harness,
            directory,
            prompts[scenario] ?? 'CURSOR_CHAT_E2E_HTTP2_' + scenario,
          ),
          resumeInterruptedChat: true,
        },
        {
          ...base,
          async prepareMcp(capabilities, gates) {
            gate = gates;
            return {
              ...(await base.prepareMcp(capabilities, gates)),
              observesHttpDispatch: (): boolean =>
                scenario !== 'PROVIDER_HTTP_FAILURE',
              hasPendingHttpRequests: (): boolean =>
                scenario === 'PENDING_PROXY',
            };
          },
          emit(event) {
            if (JSON.stringify(event).includes('confirmed-sibling-result'))
              sawSiblingResult = true;
            // The fixture marks each simulated proxy dispatch in the ordered ACP stream.
            if (
              !gate ||
              dispatches.length >= expectedDispatches.length ||
              !JSON.stringify(event).includes(
                'proxy-dispatch-overlap-' + (dispatches.length + 1),
              )
            )
              return;
            const identity = gate.pluginCallIdentity('fixture-mcp', 'check', {
              value: 'same',
            });
            const mayHaveDispatched = (): boolean =>
              !scenario.startsWith('REFUSED_');
            const allowed = gate.consumeAllowance(identity, mayHaveDispatched);
            dispatches.push(allowed);
            if (!allowed)
              gate.recordGateDecision(
                identity,
                scenario === 'OVERLAPPING_HTTP_DENIAL' ||
                  scenario === 'LATER_PROXY_DENIAL'
                  ? 'deny'
                  : 'allow',
                mayHaveDispatched,
              );
          },
        },
      );
      assert.equal(calls.permissions, permissions);
      assert.deepEqual(dispatches, expectedDispatches);
      if (scenario === 'LATER_PROXY_DENIAL') {
        assert.equal(result.integrityFailure, undefined);
        assert.equal(sawSiblingResult, true);
      }
      assert.equal(result.isError, !recover);
      if (scenario === 'REJECTED_FOLLOWUP')
        assert.match(result.message ?? '', /couldn't finish this reply/i);
      if (!recover) assert.match(result.message ?? '', /verify its outcome/i);
      assert.equal(
        result.responseText.includes('Finished the remaining work'),
        recover,
      );
      assert.equal(
        await readFile(
          path.join(directory.profileDir, 'fixture-prompt-count'),
          'utf8',
        ),
        recover || scenario === 'REJECTED_FOLLOWUP' ? '2' : '1',
      );
    });
  }
  for (const scenario of [
    'RECOVER',
    'RESET_TWICE',
    'FAILED_SHELL',
    'NONZERO_SHELL',
    'UPDATED_SHELL',
    'PENDING_FOLLOWUP',
    'FOLLOWUP_SHELL',
    'STOP',
    'UNFINISHED',
    'UNFINISHED_REUSED',
    'QUOTED',
    'LATER_OUTPUT',
    'PLAN_SPLIT',
    'PLAN_UNICODE',
    'PLAN_REPLACE',
    'PLAN_COMPLETE',
    'ABORT',
  ]) {
    test(`interactive HTTP/2 recovery: ${scenario}`, async (t) => {
      const directory = await directories(t);
      const controller = new AbortController();
      const failedShell = [
        'FAILED_SHELL',
        'NONZERO_SHELL',
        'UPDATED_SHELL',
      ].includes(scenario);
      const unfinished = scenario.startsWith('UNFINISHED');
      const isPlan = scenario.startsWith('PLAN_');
      const expectContinuation = [
        'RECOVER',
        'RESET_TWICE',
        'PENDING_FOLLOWUP',
        'FOLLOWUP_SHELL',
        'PLAN_SPLIT',
        'PLAN_UNICODE',
        'PLAN_REPLACE',
        'PLAN_COMPLETE',
      ].includes(scenario);
      const recoveryHost = host(
        (payload) => ({
          decision:
            ((failedShell || scenario === 'FOLLOWUP_SHELL') &&
              isRecord(payload) &&
              payload.tool_name === 'Shell') ||
            (isRecord(payload) &&
              payload.tool_name === 'Write' &&
              isRecord(payload.tool_input) &&
              writeToolInput(payload.tool_input))
              ? 'allow'
              : 'deny',
        }),
        [],
      );
      const result = await runCursorTurn(
        {
          ...request(
            harness,
            directory,
            'CURSOR_CHAT_E2E_PROVIDER_ERROR_HTTP2_' + scenario,
            controller.signal,
          ),
          resumeInterruptedChat: true,
        },
        {
          ...recoveryHost,
          planMode: isPlan,
          emit(event) {
            if (
              scenario === 'ABORT' &&
              event.role === 'system' &&
              JSON.stringify(event).includes('Continuing in this chat')
            )
              controller.abort();
            return recoveryHost.emit(event);
          },
        },
      );
      assert.equal(
        result.cancelled,
        scenario === 'STOP' || scenario === 'ABORT',
      );
      assert.equal(
        result.isError,
        scenario === 'RESET_TWICE' ||
          failedShell ||
          scenario === 'PENDING_FOLLOWUP' ||
          unfinished,
      );
      if (failedShell)
        assert.match(result.message ?? '', /verify its outcome/i);
      if (scenario === 'PENDING_FOLLOWUP')
        assert.match(result.message ?? '', /unfinished tool/i);
      if (isPlan) {
        assert.equal(
          extractProposedPlan(result.planResponseText ?? result.responseText),
          scenario === 'PLAN_SPLIT'
            ? 'First part, second part.'
            : scenario === 'PLAN_COMPLETE'
              ? 'Old proposal'
              : 'New proposal',
        );
      } else assert.match(result.responseText, /Starting the request/);
      assert.equal(
        Number(
          await readFile(
            path.join(directory.profileDir, 'fixture-prompt-count'),
            'utf8',
          ),
        ),
        expectContinuation ? 2 : 1,
      );
      assert.equal(
        result.responseText.includes('Finished the remaining work.'),
        scenario === 'RECOVER' || scenario === 'FOLLOWUP_SHELL',
      );
      if (scenario === 'RECOVER') {
        assert.equal(
          await readFile(
            path.join(directory.cwd, 'before-interruption.txt'),
            'utf8',
          ),
          'once',
        );
      }
      const lastPrompt = await readFile(
        path.join(directory.profileDir, 'fixture-prompt.txt'),
        'utf8',
      );
      assert.equal(
        lastPrompt.includes('CURSOR_CHAT_E2E_'),
        !expectContinuation,
      );
    });
  }

  for (const stopped of [false, true]) {
    test(`reports an HTTP/2 stream cancellation when the CLI returns ${stopped ? 'cancelled' : 'end_turn'}`, async (t) => {
      const directory = await directories(t);
      const result = await runCursorTurn(
        request(
          harness,
          directory,
          stopped
            ? 'CURSOR_CHAT_E2E_PROVIDER_ERROR_HTTP2_STOP'
            : 'CURSOR_CHAT_E2E_PROVIDER_ERROR_HTTP2',
        ),
        host(() => ({ decision: 'deny' }), []),
      );
      assert.equal(result.cancelled, stopped);
      assert.equal(result.isError, !stopped);
      assert.match(result.responseText, /Starting the request/);
      if (stopped) assert.equal(result.message, 'Turn cancelled');
      else assert.match(result.message, /interrupted.*try again/i);
    });
  }

  test('reports cancellation when the signal aborts mid-turn', async (t) => {
    // Aborted only once the turn is provably running: the fixture has been
    // spawned, prompted, and has streamed text for a turn that never finishes
    // on its own.
    const directory = await directories(t);
    const controller = new AbortController();
    const { pending, streaming } = hangingTurn(harness, directory, controller);
    await streaming;
    const pid = await fixturePid(directory);
    controller.abort();
    const result = await pending;
    assert.equal(result.cancelled, true);
    assert.equal(result.isError, false);
    assert.ok(result.responseText.includes('Working on it'));
    // The spawned runtime is gone, not left running behind a settled turn.
    await until(() => !present(pid), 5_000);
  });

  test('reports a child that never spawns as a failure, not a cancellation', async (t) => {
    // Only the CALLER's own signal may produce a cancellation; a spawn
    // failure reported by the host is an infrastructure failure.
    const directory = await directories(t);
    const events: Record<string, unknown>[] = [];
    const failing = request(harness, directory, 'never runs');
    const result = await runCursorTurn(
      {
        ...failing,
        launch: {
          command: path.join(directory.cwd, 'no-such-cursor-binary'),
          prefix: [],
        },
      },
      host(() => ({ decision: 'allow' }), events),
    );
    assert.equal(result.cancelled, false);
    assert.equal(result.isError, true);
    assert.notEqual(result.message, 'Turn cancelled');
  });

  test('refuses a resume whose session is gone without running a fresh turn', async (t) => {
    const directory = await directories(t);
    const events: Record<string, unknown>[] = [];
    const result = await runCursorTurn(
      {
        ...request(harness, directory, 'create the result file'),
        sessionId: 'missing-fixture-session',
        requireExistingSession: true,
      },
      host(() => ({ decision: 'allow' }), events),
    );
    assert.equal(result.isError, true);
    assert.equal(result.contextLost, true);
    // The whole point: no fresh, write-capable turn ran in place of the resume.
    await assert.rejects(
      readFile(path.join(directory.cwd, 'result.txt'), 'utf8'),
    );
  });

  test('a continued turn loads the saved session and a lost one falls back with contextLost', async (t) => {
    const directory = await directories(t);
    const events: Record<string, unknown>[] = [];
    const first = await runCursorTurn(
      request(harness, directory, 'CURSOR_CHAT_E2E_TEXT'),
      host(() => ({ decision: 'allow' }), events),
    );
    assert.equal(first.isError, false, first.message);
    const saved = first.sessionId;
    assert.ok(saved);
    const continued = await runCursorTurn(
      {
        ...request(harness, directory, 'CURSOR_CHAT_E2E_TEXT'),
        sessionId: saved,
      },
      host(() => ({ decision: 'allow' }), events),
    );
    assert.equal(continued.isError, false, continued.message);
    assert.equal(continued.sessionId, saved);
    assert.equal(continued.contextLost, false);
    assert.equal(
      await readFile(
        path.join(directory.profileDir, 'fixture-loaded.txt'),
        'utf8',
      ),
      saved,
    );
    let cleared = 0;
    const fallback = await runCursorTurn(
      {
        ...request(harness, directory, 'CURSOR_CHAT_E2E_TEXT'),
        sessionId: 'missing-fixture-session',
      },
      {
        ...host(() => ({ decision: 'allow' }), events),
        onSessionCleared: (): void => {
          cleared += 1;
        },
      },
    );
    assert.equal(fallback.contextLost, true);
    assert.ok(fallback.sessionId);
    assert.notEqual(fallback.sessionId, 'missing-fixture-session');
    assert.equal(cleared, 1);
  });

  test('the Cursor CLI is a child of the provider process host, not of this process', async (t) => {
    const directory = await directories(t);
    const controller = new AbortController();
    const { pending, streaming } = hangingTurn(harness, directory, controller);
    await streaming;
    const pid = await fixturePid(directory);
    const { stdout } = await run('ps', ['-o', 'ppid=', '-p', String(pid)]);
    const parent = Number(stdout.trim());
    assert.equal(parent, harness.hostPid());
    assert.notEqual(parent, process.pid);
    controller.abort();
    await pending;
  });

  test('a host that dies mid-turn fails the turn instead of cancelling it', async (t) => {
    const directory = await directories(t);
    const controller = new AbortController();
    const { pending, streaming } = hangingTurn(harness, directory, controller);
    await streaming;
    const pid = await fixturePid(directory);
    harness.killHost();
    const result = await pending;
    assert.equal(result.isError, true);
    assert.equal(result.cancelled, false);
    assert.match(result.message, /Provider process host exited/);
    await until(() => !present(pid), 8_000);
    const events: Record<string, unknown>[] = [];
    const next = await runCursorTurn(
      request(harness, directory, 'CURSOR_CHAT_E2E_TEXT'),
      host(() => ({ decision: 'allow' }), events),
    );
    assert.equal(next.isError, false, next.message);
  });

  test('the version probe runs under the host', async () => {
    const providerProcess = {
      spawner: harness.client.spawn,
      owner: { kind: 'turn', id: 'probe' },
    } as const;
    const launch = { command: process.execPath, prefix: [FIXTURE] };
    await verifyCursorRuntimeVersion(
      providerProcess,
      launch,
      process.env,
      new AbortController().signal,
      FIXTURE_VERSION,
    );
    await assert.rejects(
      verifyCursorRuntimeVersion(
        providerProcess,
        launch,
        process.env,
        new AbortController().signal,
        '0.0.0',
      ),
      /Cursor CLI 0\.0\.0 is required\./,
    );
  });
}

const harness = startOwnedProviderProcessHost();
after(() => harness.dispose());
if (process.platform !== 'win32') scenarios(harness);

test('a saved Cowork session migrates and checks approval after restart', async (t) => {
  const { cwd, profileDir: root } = await directories(t);
  const profileId = 'c'.repeat(64);
  const legacySuffix = path.join(
    'worktree-data',
    'b'.repeat(36),
    'cursor-sessions',
    profileId,
  );
  const hookSuffix = path.join('projects', encodeCursorProjectDir(cwd));
  // Reproduce the reported 259-unit hook cwd independently of the runner's temp root.
  const padding = Math.max(
    0,
    258 - path.join(root, legacySuffix, hookSuffix).length,
  );
  const legacy = path.join(root, 'u'.repeat(padding), legacySuffix);
  const owner = path.dirname(path.dirname(legacy));
  assert.ok(path.join(legacy, hookSuffix).length >= 248);

  // A previous build could save history before any tool needed PowerShell.
  // Seed it in a launchable directory, then place that profile in the old layout.
  const seed = path.join(root, 'seed');
  const first = await runCursorTurn(
    request(harness, { cwd, profileDir: seed }, 'CURSOR_CHAT_E2E_TEXT'),
    host(() => ({ decision: 'deny' }), []),
  );
  assert.equal(first.isError, false, first.message);
  assert.ok(first.sessionId);
  await mkdir(path.dirname(legacy), { recursive: true });
  await rename(seed, legacy);

  const calls: string[] = [];
  const observed = (decision: 'allow' | 'deny'): CursorTurnHost =>
    host((payload) => {
      assert.ok(
        payload && typeof payload === 'object' && 'tool_name' in payload,
      );
      calls.push(String(payload.tool_name));
      return { decision };
    }, []);
  const { directory: profileDir, confirmResume } =
    await prepareCursorProfileDirectory(owner, profileId, cwd, {
      platform: 'win32',
      sessionId: first.sessionId,
    });
  assert.equal(
    profileDir,
    getCursorProfileDirectory(owner, profileId, 'win32'),
  );
  assert.ok(path.join(profileDir, hookSuffix).length < 248);
  assert.ok((await lstat(path.join(legacy, 'home'))).isFile());
  assert.ok(confirmResume);

  const resume = (profile: string): CursorTurnRequest => ({
    ...request(harness, { cwd, profileDir: profile }, 'create the result file'),
    sessionId: first.sessionId,
    requireExistingSession: true,
  });
  const unavailable = path.join(profileDir, 'fixture-forget-sessions');
  await writeFile(unavailable, '');
  const refused = await runCursorTurn(resume(profileDir), observed('deny'));
  assert.equal(refused.isError, true);
  assert.equal(refused.sessionId, first.sessionId);
  assert.deepEqual(calls, []);
  for (const sessionId of [undefined, 'another-session']) {
    const fresh = await prepareCursorProfileDirectory(owner, profileId, cwd, {
      platform: 'win32',
      sessionId,
    });
    assert.equal(fresh.confirmResume, undefined);
  }
  const retry = await prepareCursorProfileDirectory(owner, profileId, cwd, {
    platform: 'win32',
    sessionId: first.sessionId,
  });
  assert.ok(retry.confirmResume);
  await rm(unavailable);
  const denied = await runCursorTurn(resume(profileDir), observed('deny'));
  assert.equal(denied.isError, false, denied.message);
  assert.equal(denied.sessionId, first.sessionId);
  assert.equal(denied.contextLost, false);
  assert.deepEqual(calls, ['Read', 'Write']);
  await assert.rejects(readFile(path.join(cwd, 'result.txt')), {
    code: 'ENOENT',
  });

  calls.length = 0;
  await confirmResume();
  const { directory: reopened, confirmResume: pending } =
    await prepareCursorProfileDirectory(owner, profileId, cwd, {
      platform: 'win32',
      sessionId: first.sessionId,
    });
  assert.equal(pending, undefined);
  const allowed = await runCursorTurn(resume(reopened), observed('allow'));
  assert.equal(allowed.isError, false, allowed.message);
  assert.equal(allowed.contextLost, false);
  assert.equal(allowed.sessionId, first.sessionId);
  assert.deepEqual(calls, ['Read', 'Write']);
  assert.equal(
    await readFile(path.join(reopened, 'fixture-loaded.txt'), 'utf8'),
    first.sessionId,
  );
  assert.equal(
    await readFile(path.join(cwd, 'result.txt'), 'utf8'),
    'CURSOR_APPROVAL_OK\n',
  );
  const restored = await prepareCursorProfileDirectory(
    root,
    'restored-chat',
    cwd,
    {
      platform: 'win32',
      sessionId: first.sessionId,
    },
  );
  assert.equal(restored.confirmResume, undefined);
  const fresh = await runCursorTurn(
    {
      ...request(
        harness,
        { cwd, profileDir: restored.directory },
        'CURSOR_CHAT_E2E_TEXT',
      ),
      sessionId: 'missing-fixture-session',
      requireExistingSession: Boolean(restored.confirmResume),
    },
    host(() => ({ decision: 'deny' }), []),
  );
  assert.equal(fresh.isError, false, fresh.message);
  assert.equal(fresh.contextLost, true);
  assert.notEqual(fresh.sessionId, 'missing-fixture-session');
  await rm(owner, { recursive: true });
  await assert.rejects(lstat(profileDir), { code: 'ENOENT' });
});

test('an interrupted profile move blocks the old Windows launch before publishing native history', async (t) => {
  const { cwd, profileDir: owner } = await directories(t);
  const id = 'saved';
  const legacy = getCursorProfileDirectory(owner, id, 'darwin');
  const profile = getCursorProfileDirectory(owner, id, 'win32');
  const stage = profile + '.moving';
  // A staged HOME and a source HOME conflict. Preparation must freeze the
  // old launch and preserve both copies until the conflict has been resolved.
  await mkdir(path.join(legacy, 'home'), { recursive: true });
  await mkdir(path.join(stage, 'home'), { recursive: true });
  await writeFile(
    profile + '.json',
    JSON.stringify({ version: 1, profileId: id }) + '\n',
  );
  await writeFile(path.join(legacy, 'store.db'), 'existing history');
  await assert.rejects(
    prepareCursorProfileDirectory(owner, id, cwd, { platform: 'win32' }),
    /conflict/,
  );
  const config = path.join(
    legacy,
    'projects',
    encodeCursorProjectDir(cwd),
    '.cursor',
    'hooks.json',
  );
  if (process.platform === 'win32') {
    await assert.rejects(writeFile(config, '{}'), /EPERM|EACCES/);
  }
  assert.equal(
    await readFile(path.join(legacy, 'store.db'), 'utf8'),
    'existing history',
  );
  await assert.rejects(lstat(profile), { code: 'ENOENT' });
  // Replay a journaled rename followed by an older build recreating its HOME.
  const sourceHome = path.join(legacy, 'home');
  const stagedHome = path.join(stage, 'home');
  await rm(stagedHome, { recursive: true });
  await writeFile(path.join(sourceHome, 'original.txt'), 'original HOME');
  const stat = await lstat(sourceHome, { bigint: true });
  await writeFile(stage + '.home-id', `${stat.dev}:${stat.ino}`);
  await rename(sourceHome, stagedHome);
  await mkdir(sourceHome);
  await writeFile(path.join(sourceHome, 'later.txt'), 'recreated HOME');
  await prepareCursorProfileDirectory(owner, id, cwd, { platform: 'win32' });
  await assert.rejects(mkdir(sourceHome, { recursive: true }));
  assert.equal(
    await readFile(path.join(profile, 'home', 'original.txt'), 'utf8'),
    'original HOME',
  );
  const recovered = (await readdir(path.dirname(profile))).filter((name) =>
    name.startsWith(path.basename(stage) + '.recreated-home-'),
  );
  assert.equal(recovered.length, 1);
  assert.equal(
    await readFile(
      path.join(path.dirname(profile), recovered[0], 'later.txt'),
      'utf8',
    ),
    'recreated HOME',
  );
  await assert.rejects(lstat(stage + '.home-id'), { code: 'ENOENT' });
  assert.equal(
    await readFile(path.join(profile, 'store.db'), 'utf8'),
    'existing history',
  );
});
