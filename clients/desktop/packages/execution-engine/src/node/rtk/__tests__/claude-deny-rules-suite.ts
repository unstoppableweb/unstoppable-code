import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { HookJSONOutput, Options } from '@anthropic-ai/claude-agent-sdk';
import { setBrandEnv } from '../../../brand/env';
import { buildQueryOptions } from '../../../builtin-actions/agent-prompt/logic';
import {
  claudeManagedSettings,
  mayHoldClaudeRules,
  mayRunClaudeCommandsUnasked,
} from '../../claude/claude-settings';
import { runRtkRewrite } from '../rewrite';
import { buildRtkClaudeHooks } from '../claude-hooks';

const posix = process.platform === 'win32' ? describe.skip : describe;

const FAKE_RTK = `#!/bin/sh
printf 'rtk %s\\n' "$2"
exit 3
`;
const AS_WRITTEN: HookJSONOutput = { continue: true };
const shortened = (command: string): HookJSONOutput => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    updatedInput: { command: `rtk ${command}` },
  },
});
const deny = (...rules: string[]): unknown => ({
  permissions: { deny: rules },
});
const ask = (...rules: string[]): unknown => ({
  permissions: { ask: rules },
});

async function save(file: string, content: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    typeof content === 'string' ? content : JSON.stringify(content),
  );
}

export function registerClaudeDenyRulesSuite(): void {
  describe('CAN-9909: Claude settings rules with RTK on', () => {
    let dir = '';
    let chat = '';
    let home = '';
    beforeEach(async () => {
      dir = await realpath(await mkdtemp(join(tmpdir(), 'can9909-deny-')));
      chat = join(dir, 'chat');
      home = join(dir, 'home');
      await mkdir(chat);
      await mkdir(home);
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    posix('RTK on the agent command PATH', () => {
      const rewrite = (path: string): Promise<string | undefined> =>
        runRtkRewrite(
          'git status',
          {
            rtkBinaryPath: join(dir, 'rtk'),
            env: { PATH: dir },
            commandEnv: { PATH: path },
          },
          new AbortController().signal,
        );

      beforeEach(async () => {
        await writeFile(
          join(dir, 'rtk'),
          `#!/bin/sh
if [ "$1" = rewrite ]; then
  printf 'rtk %s\\n' "$2"
  exit 3
fi
printf 'ran: %s\\n' "$*"
`,
          { mode: 0o755 },
        );
      });

      it('runs the rewritten command on the agent PATH', async () => {
        const command = await rewrite(dir);
        expect(command).toBe('rtk git status');
        expect(
          execFileSync('/bin/sh', ['-c', command ?? ''], {
            cwd: chat,
            env: { PATH: dir },
            encoding: 'utf8',
          }),
        ).toBe('ran: git status\n');
      });

      it('keeps the original command when only the rewriter can find rtk', async () => {
        await expect(rewrite(chat)).resolves.toBeUndefined();
      });

      it('skips rewriting when a different rtk is first on the agent PATH', async () => {
        await writeFile(join(chat, 'rtk'), FAKE_RTK, { mode: 0o755 });
        await expect(rewrite([chat, dir].join(':'))).resolves.toBeUndefined();
      });
    });

    posix('the command Claude checks', () => {
      const main = (): string => join(dir, 'main');
      const linkToMain = async (): Promise<void> => {
        const gitDir = join(main(), '.git', 'worktrees', 'linked');
        await save(join(gitDir, 'commondir'), '../..\n');
        await save(join(chat, '.git'), `gitdir: ${gitDir}\n`);
      };
      const saveRtk = async (): Promise<string> => {
        const file = join(dir, 'rtk');
        await writeFile(file, FAKE_RTK, { mode: 0o755 });
        return file;
      };
      const callHook = async (
        hooks: Options['hooks'],
        command: string,
        cwd: string,
      ): Promise<HookJSONOutput | undefined> =>
        await hooks?.PreToolUse?.[0]?.hooks[0]?.(
          {
            hook_event_name: 'PreToolUse',
            tool_name: 'Bash',
            tool_input: { command },
            tool_use_id: 'call',
            session_id: 'session',
            transcript_path: join(dir, 'transcript.jsonl'),
            cwd,
          },
          'call',
          { signal: new AbortController().signal },
        );
      const run = async (
        command: string,
        cwd = chat,
        answersAskRules = false,
      ): Promise<HookJSONOutput | undefined> =>
        callHook(
          buildRtkClaudeHooks({
            rtkBinaryPath: await saveRtk(),
            cwd: chat,
            answersAskRules,
            env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: undefined },
            timeoutMs: 20_000,
          }),
          command,
          cwd,
        );

      it.each<[string, string, string, unknown]>([
        [
          'the project has a rule for reading the file',
          'cat .env',
          'chat/.claude/settings.json',
          deny('Read(./.env)'),
        ],
        [
          'the project has a rule for the command',
          'FOO=1 git push origin main',
          'chat/.claude/settings.json',
          deny('Bash(git push:*)'),
        ],
        [
          "only the main checkout's local settings hold the rule",
          'git push origin main',
          'main/.claude/settings.local.json',
          deny('Bash(git push:*)'),
        ],
        [
          "the person's own settings hold the rule",
          'cat .env',
          'home/.claude/settings.json',
          deny('Read(./.env)'),
        ],
        [
          'a settings file cannot be parsed',
          'ls',
          'chat/.claude/settings.local.json',
          '{ "permissions": ',
        ],
        [
          'a settings file cannot be read',
          'ls',
          'chat/.claude/settings.json/folder',
          '',
        ],
      ])(
        'is the one the agent wrote once %s',
        async (_name, command, file, content) => {
          await linkToMain();
          await expect(run(command)).resolves.toEqual(shortened(command));
          await save(join(dir, file), content);
          await expect(run(command)).resolves.toEqual(AS_WRITTEN);
        },
        40_000,
      );

      it('is the short form when no settings hold a rule, in a linked worktree too', async () => {
        await save(join(chat, '.claude/settings.json'), {
          permissions: { allow: ['Bash(ls:*)'], deny: [] },
        });
        await expect(run('ls')).resolves.toEqual(shortened('ls'));
        await linkToMain();
        await save(join(main(), '.claude/settings.local.json'), {
          model: 'opus',
        });
        await expect(run('ls')).resolves.toEqual(shortened('ls'));
      }, 40_000);

      it("follows the rules of the chat's folder and of the folder the command runs in", async () => {
        const other = join(dir, 'other');
        const rules = join(other, '.claude/settings.json');
        await save(rules, deny('Read(./.env)'));
        await expect(run('cat .env')).resolves.toEqual(shortened('cat .env'));
        await expect(run('cat .env', other)).resolves.toEqual(AS_WRITTEN);
        await rm(rules);
        await expect(run('cat .env', other)).resolves.toEqual(
          shortened('cat .env'),
        );
        await save(join(chat, '.claude/settings.json'), deny('Read(./.env)'));
        await expect(run('cat .env', other)).resolves.toEqual(AS_WRITTEN);
      }, 40_000);

      it("follows the rules of a workflow step's own folder from a nested repository", async () => {
        const savedEnv = { ...process.env };
        try {
          process.env.HOME = home;
          delete process.env.CLAUDE_CONFIG_DIR;
          delete process.env.USERPROFILE;
          setBrandEnv(process.env, 'PREF_RTK_ENABLED', 'true');
          setBrandEnv(process.env, 'RTK_BINARY_PATH', await saveRtk());
          const nested = join(chat, 'nested');
          await mkdir(join(nested, '.git'), { recursive: true });
          const { hooks } = buildQueryOptions({
            cwd: chat,
            maxTurns: 1,
            permissionPreset: 'dangerous_all',
          });
          const push = 'git push origin main';
          await expect(callHook(hooks, push, nested)).resolves.toEqual(
            shortened(push),
          );
          const rules = join(chat, '.claude/settings.json');
          await save(rules, deny('Bash(git push:*)'));
          await expect(callHook(hooks, push, nested)).resolves.toEqual(
            AS_WRITTEN,
          );
          await save(rules, ask('Bash(git push:*)'));
          await expect(callHook(hooks, push, nested)).resolves.toEqual(
            AS_WRITTEN,
          );
        } finally {
          process.env = savedEnv;
        }
      }, 40_000);

      it('follows rules that ask, unless the chat answers them itself', async () => {
        const push = 'git push origin main';
        const rules = join(chat, '.claude/settings.json');
        await save(rules, ask());
        await expect(run(push)).resolves.toEqual(shortened(push));
        await save(rules, ask('Bash(git push:*)'));
        await expect(run(push)).resolves.toEqual(AS_WRITTEN);
        await expect(run(push, chat, true)).resolves.toEqual(shortened(push));
        await save(rules, { permissions: { ask: 'Bash(git push:*)' } });
        await expect(run(push)).resolves.toEqual(AS_WRITTEN);
      }, 40_000);

      it("is the one the agent wrote when it names the app's secrets folder", async () => {
        await expect(
          run('cat "/data/agent-secrets/ambient/chat/values.sh"'),
        ).resolves.toEqual(AS_WRITTEN);
        await expect(run('cat "/data/notes.sh"')).resolves.toEqual(
          shortened('cat "/data/notes.sh"'),
        );
      }, 40_000);
    });

    describe('settings files that hold a rule', () => {
      const held = (): Promise<boolean> =>
        mayHoldClaudeRules({
          cwds: [chat],
          env: { HOME: home, CLAUDE_CONFIG_DIR: join(dir, 'config') },
          lists: ['deny'],
          managed: {
            files: [join(dir, 'managed', 'managed-settings.json')],
            folder: join(dir, 'managed', 'drop-ins'),
          },
        });

      it.each<[string, string | null, boolean]>([
        ['nothing', null, false],
        ['the managed file', 'managed/managed-settings.json', true],
        ['a file in the managed folder', 'managed/drop-ins/10-team.json', true],
        ['a hidden file there', 'managed/drop-ins/.10-team.json', false],
        ["the person's settings", 'home/.claude/settings.json', true],
        ['a second config folder', 'config/settings.json', true],
        ["the organization's copy", 'config/remote-settings.json', true],
        ["the project's settings", 'chat/.claude/settings.json', true],
        ['the local settings', 'chat/.claude/settings.local.json', true],
        ['another project', 'other/.claude/settings.json', false],
      ])('a rule in %s', async (_name, file, expected) => {
        if (file !== null) await save(join(dir, file), deny('Read(./.env)'));
        await expect(held()).resolves.toBe(expected);
      });

      it.each<[string, string, unknown, boolean]>([
        [
          "an administrator's program that supplies them",
          'managed/managed-settings.json',
          { policyHelper: { path: '/opt/team/settings' } },
          true,
        ],
        [
          "an administrator's list of such programs",
          'managed/managed-settings.json',
          { policyHelpers: [] },
          true,
        ],
        [
          'settings that refuse instead of asking',
          'chat/.claude/settings.json',
          {
            permissions: {
              ask: ['Bash(git push:*)'],
              denyInsteadOfPrompting: true,
            },
          },
          true,
        ],
        [
          "the organization's second copy",
          'config/state/hybrid-settings.json',
          { settings: {} },
          true,
        ],
        [
          'a file of 2 MB',
          'chat/.claude/settings.json',
          '{}'.padEnd(2 * 1024 * 1024),
          false,
        ],
        [
          'a file over 2 MB',
          'chat/.claude/settings.json',
          '{}'.padEnd(2 * 1024 * 1024 + 1),
          true,
        ],
      ])('checks %s', async (_name, file, content, expected) => {
        await save(join(dir, file), content);
        await expect(held()).resolves.toBe(expected);
      });

      it.each<[string, string, boolean, boolean]>([
        ["the person's settings", 'home/.claude/settings.json', true, false],
        ["the project's settings", 'chat/.claude/settings.json', true, false],
        [
          "an administrator's settings",
          'managed/managed-settings.json',
          true,
          true,
        ],
        ["the organization's copy", 'config/remote-settings.json', true, true],
      ])(
        '%s that are no JSON may hold a rule, and may allow commands only when an organization sets them',
        async (_whose, file, holds, allows) => {
          await save(join(dir, file), '{');
          await expect(held()).resolves.toBe(holds);
          await expect(
            mayRunClaudeCommandsUnasked({
              cwds: [chat],
              env: { HOME: home, CLAUDE_CONFIG_DIR: join(dir, 'config') },
              managed: {
                files: [join(dir, 'managed', 'managed-settings.json')],
                folder: join(dir, 'managed', 'drop-ins'),
              },
            }),
          ).resolves.toBe(allows);
        },
      );

      posix('a settings file that is not a regular file', () => {
        it('checks a named pipe without waiting for it', async () => {
          const pipe = join(chat, '.claude/settings.json');
          await mkdir(dirname(pipe));
          execFileSync('mkfifo', [pipe]);
          const writer = spawn('sh', ['-c', 'printf "{}" >"$1"', 'sh', pipe], {
            stdio: 'ignore',
          });
          try {
            await expect(held()).resolves.toBe(true);
          } finally {
            writer.kill('SIGKILL');
          }
        });
      });

      it("looks where Claude looks for an administrator's settings on each system", () => {
        expect(claudeManagedSettings('linux', 'person')).toEqual({
          files: ['/etc/claude-code/managed-settings.json'],
          folder: '/etc/claude-code/managed-settings.d',
        });
        expect(claudeManagedSettings('darwin', 'person')).toEqual({
          files: [
            '/Library/Application Support/ClaudeCode/managed-settings.json',
            '/Library/Managed Preferences/com.anthropic.claudecode.plist',
            '/Library/Managed Preferences/person/com.anthropic.claudecode.plist',
          ],
          folder: '/Library/Application Support/ClaudeCode/managed-settings.d',
        });
        expect(claudeManagedSettings('win32', 'person')).toEqual({
          files: ['C:\\Program Files\\ClaudeCode\\managed-settings.json'],
          folder: 'C:\\Program Files\\ClaudeCode\\managed-settings.d',
        });
      });
    });
  });
}
