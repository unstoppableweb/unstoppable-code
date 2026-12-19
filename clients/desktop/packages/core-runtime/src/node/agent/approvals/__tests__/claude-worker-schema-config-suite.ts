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

      // Unknown payload keys must never be echoed back in error strings.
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

    it('propagates terminal work-budget exhaustion across oneOf, required, string scans, and code points', () => {
      const schema: Record<string, unknown> = {
        type: 'object',
        oneOf: [
          { type: 'object', properties: { k: { type: 'string' } } },
          {
            type: 'object',
            properties: {
              k: { type: 'string' },
              items: {
                type: 'array',
                items: { type: 'object', required: ['a', 'b', 'c'] },
              },
            },
          },
        ],
      };
      const value = {
        k: 'ok',
        items: Array.from({ length: 10 }, () => ({ a: 1, b: 2, c: 3 })),
      };
      expect(validateStructuredOutputValue(schema, value, 10_000).ok).toBe(
        false,
      );
      const tightRes = validateStructuredOutputValue(schema, value, 120);
      expect(tightRes.ok).toBe(false);
      if (!tightRes.ok) {
        expect(tightRes.error).toContain('work budget exceeded');
      }

      // Isolate per-entry `required` budget: identical payload passes WITHOUT `required`
      // at budget=140 and fails with budget exceeded WITH 20 `required` entries.
      const keys = Array.from({ length: 20 }, (_, i) => `k${i}`);
      const wideRow = Object.fromEntries(keys.map((k) => [k, 1]));
      const payload = { rows: [wideRow, wideRow] };
      const withoutReq: Record<string, unknown> = {
        type: 'object',
        properties: { rows: { type: 'array', items: { type: 'object' } } },
      };
      const withReq: Record<string, unknown> = {
        type: 'object',
        properties: {
          rows: {
            type: 'array',
            items: { type: 'object', required: keys },
          },
        },
      };
      expect(validateStructuredOutputValue(withoutReq, payload, 150).ok).toBe(
        true,
      );
      const reqExhausted = validateStructuredOutputValue(withReq, payload, 150);
      expect(reqExhausted.ok).toBe(false);
      if (!reqExhausted.ok) {
        expect(reqExhausted.error).toContain('work budget exceeded');
      }

      // Large string scan charges proportional budget before scanning.
      const bigStrSchema: Record<string, unknown> = {
        type: 'object',
        properties: { s: { type: 'string', minLength: 1 } },
      };
      const bigStrRes = validateStructuredOutputValue(
        bigStrSchema,
        { s: 'a'.repeat(50_000) },
        20,
      );
      expect(bigStrRes.ok).toBe(false);
      if (!bigStrRes.ok) {
        expect(bigStrRes.error).toContain('work budget exceeded');
      }

      // Unicode code-point counting: one emoji is 1 code point (not 2 UTF-16 units).
      const strSchema: Record<string, unknown> = {
        type: 'object',
        properties: { s: { type: 'string', minLength: 2, maxLength: 2 } },
        required: ['s'],
      };
      expect(validateStructuredOutputValue(strSchema, { s: '😀' }).ok).toBe(
        false,
      );
      expect(validateStructuredOutputValue(strSchema, { s: '😀😀' }).ok).toBe(
        true,
      );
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

      // Blank daemon env var is treated as unset; unrelocated default HOME omits pin.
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

      // Windows: case-insensitive env, valid UNC share, and HOME/USERPROFILE mismatch pins config dir.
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

      // Refusals: blank explicit/workspace overrides, incomplete UNC, device namespaces,
      // Windows USERPROFILE conflicts even when HOME is set, relative paths, and null.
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
