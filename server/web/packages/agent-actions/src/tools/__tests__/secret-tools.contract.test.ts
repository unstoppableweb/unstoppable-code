/**
 * The agent secret request tools are a contract with Agentic Core: desktop
 * offers request_secrets, run_with_secrets and write_secrets_file from these
 * schemas, and Core offers the same tools to cloud chats with the same
 * names, inputs and fixed texts, so an agent's call means the same thing on
 * either side. A value must never fit where a name goes: every name field
 * takes only environment-variable-shaped secret names, and paths stay inside
 * the worktree.
 */
import Ajv from 'ajv';
import { buildInjectedToolNamesForBrand } from '@canopy/protocol/brand';
import {
  AGENT_SECRET_TOOL_DISPLAY_NAMES,
  REQUEST_SECRETS_DECLINED_TEXT,
  REQUEST_SECRETS_JSON_SCHEMA,
  REQUEST_SECRETS_USAGE_TEXT,
  requestSecretsInputSchema,
  requestSecretsUsageText,
  RUN_WITH_SECRETS_JSON_SCHEMA,
  runWithSecretsInputSchema,
  WRITE_SECRETS_FILE_JSON_SCHEMA,
  writeSecretsFileInputSchema,
} from '../secrets';

const ajv = new Ajv({ strict: true });

const TOOLS = [
  {
    key: 'request_secrets',
    zod: requestSecretsInputSchema,
    json: ajv.compile(REQUEST_SECRETS_JSON_SCHEMA),
    accepted: [
      { reason: 'Run migrations', secrets: [{ name: 'DATABASE_URL' }] },
      {
        reason: 'Deploy',
        secrets: [
          {
            name: 'STRIPE_SECRET_KEY',
            label: 'Stripe secret key',
            description: 'Dashboard, Developers, API keys',
            kind: 'token',
            required: false,
            hint: { prefix: 'sk_live_', minLength: 20 },
          },
          { name: '_PEM', kind: 'multiline' },
        ],
      },
    ],
    refused: [
      { reason: '', secrets: [{ name: 'A' }] },
      { reason: 'r'.repeat(301), secrets: [{ name: 'A' }] },
      { reason: 'r', secrets: [] },
      {
        reason: 'r',
        secrets: Array.from({ length: 11 }, (_, i) => ({ name: `S${i}` })),
      },
      { reason: 'r', secrets: [{ name: 'lower_case' }] },
      { reason: 'r', secrets: [{ name: '9START' }] },
      { reason: 'r', secrets: [{ name: 'A'.repeat(65) }] },
      { reason: 'r', secrets: [{ name: 'A', value: 'hunter2' }] },
      { reason: 'r', secrets: [{ name: 'A', kind: 'pin' }] },
    ],
  },
  {
    key: 'run_with_secrets',
    zod: runWithSecretsInputSchema,
    json: ajv.compile(RUN_WITH_SECRETS_JSON_SCHEMA),
    accepted: [
      { command: 'psql "$PGURL"', env: { PGURL: 'DATABASE_URL' } },
      {
        command: 'npm publish',
        env: { NPM_TOKEN: 'NPM_TOKEN' },
        stdin: 'OTP',
        cwd: 'packages/app',
        timeoutMs: 600_000,
      },
      { command: 'make', env: { A: 'A' }, cwd: '.' },
    ],
    refused: [
      { command: '', env: { A: 'A' } },
      { command: 'x', env: {} },
      { command: 'x', env: { A: 'hunter2 value' } },
      { command: 'x', env: { 'not-env': 'A' } },
      { command: 'x', env: { A: 'A' }, cwd: '../outside' },
      { command: 'x', env: { A: 'A' }, cwd: '/etc' },
      { command: 'x', env: { A: 'A' }, timeoutMs: 999 },
      { command: 'x', env: { A: 'A' }, timeoutMs: 600_001 },
      { command: 'x', env: { A: 'A' }, values: { A: 'hunter2' } },
    ],
  },
  {
    key: 'write_secrets_file',
    zod: writeSecretsFileInputSchema,
    json: ajv.compile(WRITE_SECRETS_FILE_JSON_SCHEMA),
    accepted: [
      { path: '.env.local', format: 'dotenv', entries: { DB: 'DATABASE_URL' } },
      {
        path: 'config/creds.json',
        format: 'json',
        entries: { 'db-url': 'DATABASE_URL' },
        mode: 'replace',
      },
      { path: 'key.pem', format: 'raw', entries: { key: 'PRIVATE_KEY' } },
    ],
    refused: [
      { path: '../.env', format: 'dotenv', entries: { A: 'A' } },
      { path: '/tmp/.env', format: 'dotenv', entries: { A: 'A' } },
      { path: '.env', format: 'yaml', entries: { A: 'A' } },
      { path: '.env', format: 'dotenv', entries: {} },
      { path: '.env', format: 'dotenv', entries: { A: 'a value' } },
    ],
  },
] as const;

describe('agent secret request tools shared with Core', () => {
  it('have the same names on every provider', () => {
    const names = buildInjectedToolNamesForBrand({
      tools: { namespace: 'canopy' },
    });
    expect(AGENT_SECRET_TOOL_DISPLAY_NAMES).toEqual({
      request_secrets: 'RequestSecrets',
      run_with_secrets: 'RunWithSecrets',
      write_secrets_file: 'WriteSecretsFile',
    });
    expect([
      names.claude.requestSecrets,
      names.claude.runWithSecrets,
      names.claude.writeSecretsFile,
      names.codex.requestSecrets,
      names.codex.runWithSecrets,
      names.codex.writeSecretsFile,
    ]).toEqual([
      'mcp__canopy_ui__RequestSecrets',
      'mcp__canopy__RunWithSecrets',
      'mcp__canopy__WriteSecretsFile',
      'canopy_request_secrets',
      'canopy_run_with_secrets',
      'canopy_write_secrets_file',
    ]);
  });

  for (const tool of TOOLS) {
    it(`${tool.key} accepts the contract's inputs in both its schema and its advertised JSON schema`, () => {
      for (const input of tool.accepted) {
        expect([tool.zod.safeParse(input).success, tool.json(input)]).toEqual([
          true,
          true,
        ]);
      }
    });
    it(`${tool.key} refuses inputs outside the contract, including values where names go`, () => {
      for (const input of tool.refused) {
        expect([tool.zod.safeParse(input).success, tool.json(input)]).toEqual([
          false,
          false,
        ]);
      }
    });
  }

  it('refuses duplicate names, a raw file of two secrets and unsafe dotenv keys', () => {
    expect(
      requestSecretsInputSchema.safeParse({
        reason: 'r',
        secrets: [{ name: 'A' }, { name: 'A' }],
      }).success,
    ).toBe(false);
    for (const input of [
      { path: 'k', format: 'raw', entries: { a: 'A', b: 'B' } },
      { path: 'k', format: 'raw', entries: { a: 'A' }, mode: 'merge' },
      { path: '.env', format: 'dotenv', entries: { 'A=1\nB': 'A' } },
    ]) {
      expect(writeSecretsFileInputSchema.safeParse(input).success).toBe(false);
    }
  });

  it('tells the agent to use names and never to ask in chat', () => {
    expect(requestSecretsUsageText('provided')).toBe(
      REQUEST_SECRETS_USAGE_TEXT,
    );
    expect(requestSecretsUsageText('partial')).toBe(REQUEST_SECRETS_USAGE_TEXT);
    for (const status of ['declined', 'expired', 'cancelled'] as const) {
      expect(requestSecretsUsageText(status)).toBe(
        `${REQUEST_SECRETS_USAGE_TEXT} ${REQUEST_SECRETS_DECLINED_TEXT}`,
      );
    }
    expect(REQUEST_SECRETS_USAGE_TEXT).toBe(
      'Values are hidden from you. Use RunWithSecrets or WriteSecretsFile with these names. Never ask the person to paste a secret into chat.',
    );
    expect(REQUEST_SECRETS_DECLINED_TEXT).toBe(
      'Continue without these secrets or stop. Do not ask for them in chat.',
    );
  });
});
