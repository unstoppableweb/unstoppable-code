import { WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT } from '@canopy/protocol/canopy-core';
import { ClaudeWorkerLaunchRefusedError } from '../../claude-worker-launch/types';
import { resolveClaudeWorkerConfigDir } from '../../claude-worker-runner/config-dir';
import {
  isValidStructuredOutputRootSchema,
  parseStructuredOutputSchema,
  validateStructuredOutputReport,
  validateStructuredOutputValue,
} from '../../claude-worker-runner/schema-validation';

export function registerClaudeWorkerSchemaConfigSuite(): void {
  describe('Claude worker runner hardening: ReportStructuredResult & CLAUDE_CONFIG_DIR', () => {
    it('aligns report size to 256 KiB wire limit and redacts payload-defined property names', () => {
      const schema = parseStructuredOutputSchema(
        JSON.stringify({
          type: 'object',
          properties: { body: { type: 'string' } },
          required: ['body'],
          additionalProperties: false,
        }),
      );
      expect(schema).not.toBeNull();
      if (!schema) return;

      const fortyKb = { body: 'a'.repeat(40_000) };
      expect(validateStructuredOutputReport(schema, fortyKb)).toEqual({
        ok: true,
        value: fortyKb,
      });

      const tooLarge = {
        body: 'x'.repeat(WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT),
      };
      expect(validateStructuredOutputReport(schema, tooLarge).ok).toBe(false);

      const extraKeyRes = validateStructuredOutputReport(schema, {
        body: 'ok',
        secretTokenHeader: '123',
      });
      expect(extraKeyRes.ok).toBe(false);
      if (!extraKeyRes.ok) {
        expect(extraKeyRes.error).not.toContain('secretTokenHeader');
        expect(extraKeyRes.error).toContain('<property>');
      }

      const mapSchema: Record<string, unknown> = {
        type: 'object',
        additionalProperties: { type: 'number' },
      };
      const badMapVal = validateStructuredOutputReport(mapSchema, {
        sensitivePayloadKey: 'not-a-number',
      });
      expect(badMapVal.ok).toBe(false);
      if (!badMapVal.ok) {
        expect(badMapVal.error).not.toContain('sensitivePayloadKey');
        expect(badMapVal.error).toContain('<property>');
      }
    });

    it('rejects root schemas rejected by MCP tools/list (array root, omitted type, boolean properties)', () => {
      for (const bad of [
        '[]',
        'true',
        JSON.stringify({ properties: { a: { type: 'string' } } }),
        JSON.stringify({ type: 'array', items: { type: 'string' } }),
        JSON.stringify({ type: ['object', 'null'] }),
        JSON.stringify({ type: 'object', properties: { a: true } }),
        JSON.stringify({ type: 'object', properties: { a: false } }),
      ]) {
        expect(parseStructuredOutputSchema(bad)).toBeNull();
      }
      expect(
        isValidStructuredOutputRootSchema({
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          additionalProperties: false,
        }),
      ).toBe(true);
    });

    it('gives up on a report that takes too much work to check, and counts text by characters', () => {
      const schema = (s: object): Record<string, unknown> => ({
        type: 'object',
        properties: { s: { type: 'string', ...s } },
      });
      const overBudget: unknown = expect.stringContaining(
        'work budget exceeded',
      );
      expect(
        validateStructuredOutputValue(
          schema({ minLength: 1 }),
          { s: 'a'.repeat(50_000) },
          20,
        ),
      ).toMatchObject({
        ok: false,
        error: overBudget,
      });
      const two = schema({ minLength: 2, maxLength: 2 });
      expect(validateStructuredOutputValue(two, { s: '😀' }).ok).toBe(false);
      expect(validateStructuredOutputValue(two, { s: '😀😀' }).ok).toBe(true);
    });

    it('forwards daemon CLAUDE_CONFIG_DIR, workspace profile, and HOME safely across platforms', () => {
      expect(
        resolveClaudeWorkerConfigDir({
          platform: 'linux',
          daemonEnv: {
            CLAUDE_CONFIG_DIR: '/srv/claude-profile',
            HOME: '/home/u',
          },
          defaultHomeDir: '/home/u',
        }),
      ).toEqual({
        claudeConfigDir: '/srv/claude-profile',
        effectiveConfigDir: '/srv/claude-profile',
        transcriptProjectsRoot: '/srv/claude-profile/projects',
        homeDirOverride: '/home/u',
      });

      expect(
        resolveClaudeWorkerConfigDir({
          platform: 'darwin',
          workspaceProfile: { homeDir: '/Users/ws-home' },
          daemonEnv: { CLAUDE_CONFIG_DIR: '/daemon/claude' },
        }),
      ).toEqual({
        claudeConfigDir: '/Users/ws-home/.claude',
        effectiveConfigDir: '/Users/ws-home/.claude',
        transcriptProjectsRoot: '/Users/ws-home/.claude/projects',
        homeDirOverride: '/Users/ws-home',
      });

      expect(
        resolveClaudeWorkerConfigDir({
          platform: 'linux',
          daemonEnv: { HOME: '/isolated/home' },
          defaultHomeDir: '/home/real',
        }),
      ).toEqual({
        claudeConfigDir: '/isolated/home/.claude',
        effectiveConfigDir: '/isolated/home/.claude',
        transcriptProjectsRoot: '/isolated/home/.claude/projects',
        homeDirOverride: '/isolated/home',
      });

      expect(
        resolveClaudeWorkerConfigDir({
          platform: 'linux',
          daemonEnv: { HOME: '/home/u', CLAUDE_CONFIG_DIR: '   ' },
          defaultHomeDir: '/home/u',
        }),
      ).toEqual({
        effectiveConfigDir: '/home/u/.claude',
        transcriptProjectsRoot: '/home/u/.claude/projects',
        homeDirOverride: '/home/u',
      });

      expect(
        resolveClaudeWorkerConfigDir({
          platform: 'win32',
          daemonEnv: { claude_config_dir: '\\\\fileserver\\share\\claude' },
        }),
      ).toEqual({
        claudeConfigDir: '\\\\fileserver\\share\\claude',
        effectiveConfigDir: '\\\\fileserver\\share\\claude',
        transcriptProjectsRoot: '\\\\fileserver\\share\\claude\\projects',
      });

      expect(
        resolveClaudeWorkerConfigDir({
          platform: 'win32',
          daemonEnv: {
            HOME: 'C:\\Users\\Alice',
            USERPROFILE: 'C:\\Users\\Other',
          },
          defaultHomeDir: 'C:\\Users\\Alice',
        }),
      ).toEqual({
        claudeConfigDir: 'C:\\Users\\Alice\\.claude',
        effectiveConfigDir: 'C:\\Users\\Alice\\.claude',
        transcriptProjectsRoot: 'C:\\Users\\Alice\\.claude\\projects',
        homeDirOverride: 'C:\\Users\\Alice',
      });

      for (const bad of [
        { platform: 'linux' as const, explicitConfigDir: '   ' },
        {
          platform: 'linux' as const,
          workspaceProfile: { claudeConfigDir: '' },
        },
        { platform: 'linux' as const, workspaceProfile: { homeDir: '  ' } },
        {
          platform: 'win32' as const,
          daemonEnv: { CLAUDE_CONFIG_DIR: '\\\\server' },
        },
        {
          platform: 'win32' as const,
          daemonEnv: { CLAUDE_CONFIG_DIR: '\\\\server\\' },
        },
        {
          platform: 'win32' as const,
          daemonEnv: { CLAUDE_CONFIG_DIR: '\\\\?\\C:\\claude' },
        },
        {
          platform: 'win32' as const,
          daemonEnv: { CLAUDE_CONFIG_DIR: '\\\\.\\C:\\claude' },
        },
        {
          platform: 'win32' as const,
          daemonEnv: {
            HOME: 'C:\\Users\\Alice',
            USERPROFILE: 'C:\\Users\\A',
            userprofile: 'C:\\Users\\B',
          },
        },
        {
          platform: 'win32' as const,
          daemonEnv: { CLAUDE_CONFIG_DIR: 'C:\\a', claude_config_dir: 'C:\\b' },
        },
        {
          platform: 'linux' as const,
          daemonEnv: { CLAUDE_CONFIG_DIR: 'relative/claude' },
        },
      ]) {
        expect(() => resolveClaudeWorkerConfigDir(bad)).toThrow(
          ClaudeWorkerLaunchRefusedError,
        );
      }
      expect(() => {
        Reflect.apply(resolveClaudeWorkerConfigDir, undefined, [
          { platform: 'linux', explicitConfigDir: null },
        ]);
      }).toThrow(ClaudeWorkerLaunchRefusedError);
    });
  });
}
