import { createHash } from 'node:crypto';
import { compiler } from 'markdown-to-jsx';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderBotTemplateInstructions } from '@canopy/app-core/bots';
import { DEFAULT_MARKDOWN_OPTIONS } from '@canopy/ui-shared/components/markdown-render';
import { MARKDOWN_PARSE_FLAGS } from '@canopy/ui-shared/lib/markdown-parse-flags';
import { screenSharedSkillBytes } from '@canopy/ui-shared/lib/skill-byte-screen';
import { skillContentUnderHeader } from '@canopy/ui-app/capability';
import {
  validateEmbeddedSharedAutomationCronTrigger,
  validateEmbeddedSharedAutomationPromptFields,
} from '../../automations';
import {
  BOT_TEMPLATE_GROUND_RULES,
  BOT_TEMPLATE_IDS,
  BOT_TEMPLATES,
  botTemplate,
} from '../../bots/bot-templates';
import { BOT_TRIGGER_EVENT_KINDS } from '../../bots/bot-triggers';
import {
  screenSharedBotContent,
  sharedBotSecretMessage,
  SHARED_BOT_SCREENING_MAX_FINDINGS,
} from '../../bots/screening';
import {
  SHARED_BOT_DOCUMENT_VERSION,
  validateSharedBotDocument,
  type SharedBotDocument,
} from '../../bots/share';
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BotDescriptionSchema,
  BotGlyphWriteSchema,
  BotNameSchema,
} from '../../canopy-core/core/bots/record';
import { findSecretMaterialRule } from '../../capability-files';
import type { ShareablePluginRef } from '../../plugins';
import {
  credentialPathSegment,
  encodeSharedContainerDefinitionDocument,
  findSharedTextCredentialRule,
  parseSharedContainerDefinitionDocument,
  validateSharedContainerDefinitionDocument,
} from '../../shared-containers/capability-definitions';
import {
  collectionSkillSecretMessage,
  DEFINITION_CREDENTIAL_RULE,
  findPackageEntryCredential,
  findPackageFileCredentialRule,
  findPackageTextCredentialRule,
  findSharedMemberFileCredentialRule,
  packageDefinitionDocumentEntry,
  packagedSkillSecretMessage,
  pluginSecretMessage,
  scanSharedSkillForSecrets,
  sharedSkillSecretMessage,
  templateInstallSkillSecretMessage,
  type SharedSkillSecretFinding,
} from '../secret-scan';
import type { SharedSkillByteScreen } from '@canopy/ui-shared/lib/skill-byte-screen';

const GITHUB = `gh${'p'}_${'B'.repeat(30)}`;
const NPM = `np${'m'}_${'n'.repeat(36)}`;
const AWS = `AKI${'A'}${'Z'.repeat(16)}`;
const JWT = `ey${'J'}${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(12)}`;
const PRIVATE_KEY = `${'PRIVATE'} KEY`;
const SECRETS = [
  ['private_key', `-----BEGIN ${PRIVATE_KEY}-----`],
  ['private_key', `-----BEGIN RSA ${PRIVATE_KEY}-----`],
  ['private_key', `-----BEGIN PGP ${PRIVATE_KEY} BLOCK-----`],
  ['private_key', `---- BEGIN SSH2 ${PRIVATE_KEY} ----`],
  ['private_key', `---- BEGIN SSH2 ENCRYPTED ${PRIVATE_KEY} ----`],
  ['private_key', `PuTTY-User-${'Key'}-File-3: ssh-ed25519`],
  ['jwt', JWT],
  ['github_token', `github_${'pat'}_${'A'.repeat(24)}`],
  ['github_token', GITHUB],
  ['slack_token', `xox${'b'}-${'1'.repeat(12)}`],
  ['npm_token', NPM],
  ['aws_access_key', AWS],
  ['api_key_prefix', `s${'k'}-${'k'.repeat(20)}`],
  ['auth_header', `Authori${'zation'}: Basic abc`],
  ['bearer_token', `Bear${'er'} ${'t'.repeat(16)}`],
  ['credential_assignment', `pass${'word'}: hunter-two`],
  ['credential_assignment', `api_${'key'}=value-one`],
] as const;

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const packageChecks = (text: string): unknown[] => [
  findPackageTextCredentialRule(text),
  findPackageFileCredentialRule(encode(text)),
  findPackageEntryCredential({ definitionDocument: false, bytes: encode(text) })
    ?.rule ?? null,
];
const sharedChecks = (text: string): unknown[] => [
  findSharedTextCredentialRule(text),
  findSharedMemberFileCredentialRule(encode(text)),
];
const everyCheck = (text: string): unknown[] => [
  findSecretMaterialRule(text),
  ...packageChecks(text),
  ...sharedChecks(text),
];
const flagged = (
  texts: readonly string[],
  check: (text: string) => unknown[],
): string[] => texts.filter((text) => check(text).some((rule) => rule));
const missed = (
  texts: readonly string[],
  check: (text: string) => unknown[],
): string[] => texts.filter((text) => check(text).some((rule) => !rule));

it.each(SECRETS)('finds a %s wherever it sits: %s', (rule, secret) => {
  expect(everyCheck(`before ${secret} after`)).toEqual(Array(6).fill(rule));
  const breaks = ['\n', '\r\n', '\t', '\u0001', '&#10;', '\\n', '\\r\\n'];
  const escapes = [
    ...['\\t', '\\0', '\\a', '\\e', '\\N', '\\_', '\\L', '\\P', '\\x0a'],
    ...['\\r', '\\b', '\\f', '\\v', '%09'],
    ...['%0A', '%0D%0A', '%u000a', '\\u000a', '\\U0000000a'],
  ];
  for (const gap of [...breaks, ...escapes])
    for (const text of [`done${gap}${secret}`, `{"a":"x${gap}${secret}"}`]) {
      const [material, ...others] = everyCheck(text);
      expect([text, material, ...others.slice(0, 3)]).toEqual([
        text,
        ...Array<string>(4).fill(rule),
      ]);
      expect(missed([text], sharedChecks)).toEqual([]);
    }
});

it('finds nothing in ordinary text', () => {
  expect(
    flagged(
      [
        '',
        '---\nname: notes\ndescription: Take notes.\n---\nWrite tidy notes.\n',
        'api-key-rotation, github-token-helper and password-reset-flow',
        'npm_config_registry=https://registry.npmjs.org',
        `np${'m'}_${'n'.repeat(35)}`,
        `my_${NPM}`,
        '-----BEGIN PGP PUBLIC KEY BLOCK-----\nMIIEvQ\n-----END PGP PUBLIC KEY BLOCK-----',
        '---- BEGIN SSH2 PUBLIC KEY ----\nMIIEvQ',
        '-----BEGIN CERTIFICATE-----\nMIIEvQ',
        'Convert the key to the PuTTY-User-Key-File-3 format with puttygen.',
        'C:\\new\\data',
        'const pattern = /\\bgh[opusr]_[A-Za-z0-9]{20,}/;',
        'if (/^Authorization\\s*:/i.test(line)) return;',
        '{"a":"line one\\nline two"}',
        'GET /search?q=a%20b%0Ac',
        'echo done\nghp is a prefix',
      ],
      everyCheck,
    ),
  ).toEqual([]);
});

it('lets a placeholder through, but not a real value written inside one', () => {
  const both = (text: string): unknown[] => [
    ...sharedChecks(text),
    ...packageChecks(text),
  ];
  const long = 'v'.repeat(257);
  expect(
    flagged(
      [
        'token: <YOUR_API_KEY>',
        'token: {{ secrets.NAME }}',
        'GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
        'password: $PASSWORD',
        'token=${TOKEN}',
        `token: <${long.slice(1)}>`,
        `token: {{${long.slice(1)}}}`,
      ],
      both,
    ),
  ).toEqual([]);
  expect(
    missed(
      [
        `token: <${GITHUB}>`,
        `token: {{ ${GITHUB} }}`,
        `api_key=<${JWT}>`,
        `password: \${{ ${JWT} }}`,
        `token: <${long}>`,
        `token: {{${long}}}`,
        'token: <your\nkey>',
        'token: {{ your\nkey }}',
        '${{ password: hunter-two }}',
        `\${{ a }} \${{ ${GITHUB} }}`,
        'token: <unclosed\npassword: hunter-two',
      ],
      both,
    ),
  ).toEqual([]);
  expect(findPackageTextCredentialRule('token: ${{ secrets.\nNAME }}')).toBe(
    null,
  );
});

it.each([
  ['a password in a URL', 'postgres://admin:pw@db/app', 'url_credentials'],
  [
    'a real value in brackets in a URL',
    `postgres://admin:<${GITHUB}>@db/app`,
    'github_token',
  ],
  [
    'a URL behind JSON escapes',
    '{"db":"postgres:\\/\\/admin:pw@db\\/app"}',
    'url_credentials',
  ],
  [
    'an escaped password key in JSON',
    '{"\\u0070assword":777777777777}',
    'credential_assignment',
  ],
  [
    'an escaped password key and a text value',
    '{"\\u0070assword":"hunter2pass"}',
    'credential_assignment',
  ],
  [
    'a password key escaped in the middle',
    '{"pa\\u0073sword":"hunter2pass"}',
    'credential_assignment',
  ],
  [
    'an escape inside a token in JSON',
    `{"note":"see ghp\\u005f${GITHUB.slice(4)}"}`,
    'github_token',
  ],
  [
    'an escape inside a token in text',
    `see ghp\\x5f${GITHUB.slice(4)} for access`,
    'github_token',
  ],
  [
    'a password after a tab',
    'run: curl -u\tadmin:hunter2pass https://example.com',
    'url_credentials',
  ],
  [
    'an escaped token in YAML',
    `run: "deploy with gh\\u0070_${'Q'.repeat(30)}"`,
    'github_token',
  ],
  [
    'an escaped token in JSON',
    `{"a":["\\x67",{"b":"\\u0067${GITHUB.slice(1)}"}]}`,
    'github_token',
  ],
  ['an escaped variable name', 'NPM\\u005fTOKEN=ZZZZZZZZ', 'env_assignment'],
  [
    'a file nested too deeply to check',
    '['.repeat(20_000) + ']'.repeat(20_000),
    'unreadable',
  ],
])('refuses a shared file with %s', (_case, text, rule) => {
  expect(findSharedMemberFileCredentialRule(encode(text))).toBe(rule);
});

it('allows a shared file that empties a variable before the next command', () => {
  const text = '- run: |\n    export NPM_TOKEN=\n    npm ci\n';
  expect(findSharedMemberFileCredentialRule(encode(text))).toBeNull();
});

it('reads files that are not UTF-8, and secrets split by a control character', () => {
  const inBinary = (text: string): Uint8Array =>
    new Uint8Array([0xff, 0, 0xe9, 0x20, ...encode(text), 0, 0x80, 0xfe]);
  expect(findPackageFileCredentialRule(inBinary(GITHUB))).toBe('github_token');
  expect(
    findSharedMemberFileCredentialRule(inBinary('NPM_TOKEN=pwZZZZZ')),
  ).toBe('env_assignment');
  expect(findPackageFileCredentialRule(inBinary('plain notes'))).toBeNull();
  for (const gap of ['\u0001', '\n'])
    expect(findPackageTextCredentialRule(`gh${gap}${GITHUB.slice(2)}`)).toBe(
      'github_token',
    );
});

const S = 'Zq7xK9mPw2Lr';
const FAR = ' '.repeat(170);

it('does not mistake code that handles a secret for the secret', () => {
  const code = [
    'token = null)',
    'DB_PASSWORD=None,}',
    'secret = true;',
    'owner.token = undefined;',
    'let password = ""',
    "TOKEN=''",
    'const token = `x${y}`;',
    'token = f(x).y;',
    "token = env('SECRET')",
    'token = self.keys[0]',
    `DB_PASSWORD = a.${S}(x)`,
    `DB_PASSWORD = ${S}(a b)`,
    `DB_PASSWORD = ${S}.x(a).y(b) {`,
    `DB_PASSWORD = (a, b)[${S}]`,
    "MY_TOKEN = ['a']",
    'token = createX({',
    'SECRET = Object.freeze({',
    `DB_PASSWORD = ${S} [`,
    'DB_PASSWORD = Zq7x.K9mPw2Lr (',
    'token = new Token(x)',
    'let accessToken = await refresh(session);',
    'token = (await resolveGitHubToken()).trim();',
    'token = function (a) { return a; }',
    'token = async (): Promise<T> =>',
    `DB_PASSWORD = () => ${S}`,
    'password => password.length > 8',
    '.some(token => tokens.has(token));',
    'token = getKey() ? a : b',
    'token = a ? b : c || d;',
    'token = retries < 10;',
    'MY_TOKEN = abc && d',
    'MY_TOKEN = abc ?? d',
    'const token = !value;',
    'const token = ++attempt;',
    'let token = --count;',
    `const DB_PASSWORD = !${S}`,
    `const DB_PASSWORD = ++${S}`,
    `const DB_PASSWORD = --${S}`,
    `const DB_PASSWORD = /${S}/;`,
    `const DB_PASSWORD = ${S}.x`,
    `const DB_PASSWORD = ${S}[x`,
    `const DB_PASSWORD = ${S}<9kL`,
    `const DB_PASSWORD = ${S} => x`,
    `String password = ${S}.x;`,
    'private readonly secret = randomBytes(32);',
    'export type MemoryExportToken = z.output<typeof Schema>;',
    'const API_TOKEN = process.env.API_TOKEN;',
    'if (newPassword == oldPassword)',
    'API_TOKEN="$(cat token.txt)"',
    'spring.datasource.password=${DB_PASS}',
  ];
  expect(flagged(code, sharedChecks)).toEqual([]);
});

it('finds a credential assigned in a config file, a script or code', () => {
  const credentials = [
    `export API_TOKEN=${S}`,
    `docker run -e AWS_SECRET_ACCESS_KEY=${S} img`,
    `aws_secret_access_key = ${S}`,
    `  - "MYSQL_ROOT_PASSWORD=${S}"`,
    `spring.datasource.dbPassword = ${S};`,
    `DB_PASSWORD\t=\t${S}`,
    `apiKey = \t"${S}"`,
    "let SECRET = 'x'",
    `const DB_PASSWORD = ${S}`,
    `const DB_PASSWORD = "Pa$$w0rd" + suffix;`,
    `const DB_PASSWORD = '${S.repeat(15)}';`,
    `const DB_PASSWORD =${FAR}"${S}"`,
    `apiKey = \`${S}\``,
    `const DB_PASSWORD = \`${S}\\\${literal}\`;`,
    'MY_TOKEN=`abc${x}`',
    `readonly API_TOKEN = ${S}.pass`,
    `:password => "${S}"`,
    `const getToken = password => ${S}`,
    'MY_API_KEY = dGVzdEtleQ==',
    'MY_API_KEY=abc[1]',
    'DB_PASSWORD=Pa55(word)',
    `DB_PASSWORD= ${S}(a, b)`,
    'secret = randomBytes(32);',
    'MY_TOKEN = (abc)',
    `DB_PASSWORD = ${S}||x`,
    `DB_PASSWORD = ${S} # internal note (`,
    `DB_PASSWORD = ${S} > /dev/null`,
    `DB_PASSWORD = ${S}[0].trim()`,
    `DB_PASSWORD = ${S}(x\n, y)`,
    `DB_PASSWORD = ${S}(x\r, y)`,
    `DB_PASSWORD = ${S}\n|| fallback`,
    `DB_PASSWORD = ${S}\u2028(`,
    `DB_PASSWORD = ${S}\u2029|| y`,
    `let\u2028API_KEY = ${S}.pass`,
    `let\u2029API_KEY = ${S}.pass`,
    `DB_PASSWORD=null)${S}`,
    `DB_PASSWORD=None,${S}`,
    `DB_PASSWORD = new ${S}`,
    `DB_PASSWORD = await f() ${S}`,
    `DB_PASSWORD = (a, b) ${S}`,
    `DB_PASSWORD = (a, b) => ${S} x`,
    `DB_PASSWORD = f(x).${S}`,
    `DB_PASSWORD = getKey() || x ${S}`,
    `DB_PASSWORD = a || b || '${S}'`,
    `DB_PASSWORD = cond ? "${S}" : x`,
    `DB_PASSWORD = cond ? a : b ${S}`,
    `DB_PASSWORD =${FAR}(`,
    `DB_PASSWORD=null${FAR}${S}`,
    `DB_PASSWORD = null${FAR}${S}`,
    `DB_PASSWORD = getKey()${FAR}${S}`,
    `DB_PASSWORD = getKey()${' '.repeat(151)}(${'x'.repeat(20)}`,
    `DB_PASSWORD = (a, b) =>${FAR}${S}`,
    `DB_PASSWORD = await ${S}(x)${FAR}tail`,
    `https://x.example/cb?token=${S}&u=1`,
  ];
  expect(missed(credentials, sharedChecks)).toEqual([]);
});

const scan = (
  skillName: string,
  text: string,
  path = 'SKILL.md',
): SharedSkillSecretFinding => {
  const files = [
    { path: 'README.md', text: 'Deploys.' },
    { path, text },
  ];
  const finding = scanSharedSkillForSecrets({ skillName, files });
  if (finding === null) throw new Error('expected a finding');
  return finding;
};
const shareMessages = [
  sharedSkillSecretMessage,
  collectionSkillSecretMessage,
  packagedSkillSecretMessage,
  pluginSecretMessage,
  templateInstallSkillSecretMessage,
];

it('scans a skill without logging or contacting a server', (): void => {
  const logs = [
    jest.spyOn(console, 'log'),
    jest.spyOn(console, 'info'),
    jest.spyOn(console, 'warn'),
    jest.spyOn(console, 'error'),
    jest.spyOn(console, 'debug'),
  ];
  const originalFetch = globalThis.fetch;
  const fetch = jest.fn();
  try {
    globalThis.fetch = fetch;
    scan('api-key-rotation', `Use ${NPM}.`);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    globalThis.fetch = originalFetch;
    for (const log of logs) log.mockRestore();
  }
});

it('says which skill and file hold a secret and what to do about it', () => {
  const found = scan('api-key-rotation', `Use ${NPM}.`, 'notes/publish.md');
  expect(found).toEqual({
    skillName: 'api-key-rotation',
    file: 'notes/publish.md',
    rule: 'npm_token',
  });
  for (const message of shareMessages) {
    expect(message(found)).toContain(
      '"api-key-rotation" looks like it contains a secret (an npm token in notes/publish.md)',
    );
    expect(message(found)).not.toContain(NPM);
  }
  expect(sharedSkillSecretMessage(found)).toContain(
    'replace it with a placeholder',
  );
  const header = sharedSkillSecretMessage(
    scan('api', `Send Authori${'zation'}: Bearer \${{ secrets.TOKEN }}.`),
  );
  expect(header).toContain('Remove the header line');
  expect(header).not.toContain('placeholder');
});

it.each([
  ['as written', `deploy ${GITHUB}`],
  ['only before its escapes are decoded', 'pwd=%53%65%63%72%65%74'],
  ['only once its escapes are read', `done%0A${GITHUB}`],
])(
  'never repeats a skill name, path or key that is a secret %s',
  (_c, label) => {
    for (const text of ['Tidy notes.', `Use ${AWS}.`, `done\\n${AWS}`]) {
      const finding = scan(label, text, `${label}/SKILL.md`);
      expect(finding.skillName).toBe('[redacted name]');
      expect(finding.file).toMatch(/^\[(redacted path|skill name)\]$/);
      const wording = shareMessages.map((message) => message(finding));
      expect(wording.join()).not.toContain(label);
      if (finding.nameRule)
        for (const message of wording) expect(message).toMatch(/rename/i);
    }
    expect(credentialPathSegment(label)).toBe('[redacted key]');
  },
);

const documentText = (document: object): string => {
  const valid = validateSharedContainerDefinitionDocument(document);
  if (!valid.ok) throw new Error(valid.errors.join());
  return new TextDecoder().decode(
    encodeSharedContainerDefinitionDocument(valid.value),
  );
};
const definition = (edit = (text: string): string => text): Uint8Array =>
  encode(
    edit(
      documentText({
        version: 1,
        kind: 'pipeline_definition',
        references: [],
        name: 'deploy',
        yaml: 'steps:\n  - run: deploy\n    env:\n      GITHUB_TOKEN: "<YOUR_TOKEN>"\n',
      }),
    ),
  );
const hook = (key: string): Uint8Array =>
  encode(
    documentText({
      version: 1,
      kind: 'hook_definition',
      references: [],
      triggerName: 'pr:create',
      target: { kind: 'project' },
      actions: [
        {
          type: 'pipeline',
          pipeline: { source: 'bundled', id: 'review' },
          inputs: { KEY: 'value' },
        },
      ],
    }).replace('KEY', key),
  );
const inYaml = (value: string): Uint8Array =>
  definition((text) => text.replace('<YOUR_TOKEN>', value));
const extra = (value: string): Uint8Array =>
  definition((text) =>
    text
      .replace(/ {4}env:.*<YOUR_TOKEN>\\"\\n/, '')
      .replace(/}$/, `,"zz_extra":"${value}"}`),
  );
const escaped = `\\u0067${GITHUB.slice(1)}`;
const inDefinition = (field: string): object => ({
  rule: DEFINITION_CREDENTIAL_RULE,
  field,
});
const shareable = (bytes: Uint8Array): unknown =>
  findPackageEntryCredential({ definitionDocument: true, bytes });

it.each<[string, Uint8Array, object, 'refuse write'?]>([
  ['a token', inYaml(GITHUB), inDefinition('pipeline_definition.yaml')],
  [
    'a token in placeholder brackets',
    inYaml(`<${GITHUB}>`),
    inDefinition('pipeline_definition.yaml'),
    'refuse write',
  ],
  [
    'a bare npm token',
    definition((text) => text.replace('run: deploy', `run: echo ${NPM}`)),
    inDefinition('pipeline_definition.yaml'),
  ],
  [
    'an escaped token in a field',
    definition((text) => text.replace('"deploy"', `"${escaped}"`)),
    inDefinition('pipeline_definition.name'),
  ],
  [
    'a token after a written escape',
    definition((text) => text.replace('run: deploy', `run: x\\\\n${GITHUB}`)),
    { rule: 'github_token' },
  ],
  ['a token in an extra field', extra(GITHUB), { rule: 'github_token' }],
  [
    'an escaped token in an extra field',
    extra(escaped),
    { rule: 'github_token' },
  ],
  [
    'a token in a document that is not valid',
    encode(JSON.stringify({ kind: 'pipeline_definition', note: GITHUB })),
    { rule: 'github_token' },
  ],
  ['a token as a key', hook(GITHUB), inDefinition('actions[0].inputs')],
  [
    'a token inside a secret key name',
    hook(`${GITHUB}_token`),
    { rule: DEFINITION_CREDENTIAL_RULE },
    'refuse write',
  ],
])(
  'refuses to share a definition holding %s, without repeating it',
  (_case, bytes, finding, ...[write]): void => {
    const result = shareable(bytes);
    expect(result).toMatchObject(finding);
    expect(JSON.stringify(result)).not.toMatch(/BBBB|nnnn/);
    const parsed = parseSharedContainerDefinitionDocument(bytes, {
      placeholderContents: 'checked',
    });
    if (write) expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.errors.join()).not.toMatch(/BBBB|nnnn/);
  },
);

it('says to remove an authorization header from a definition', () => {
  expect(
    shareable(
      definition((text) =>
        text.replace(
          'GITHUB_TOKEN: \\"<YOUR_TOKEN>\\"',
          `Authori${'zation'}: Bearer \${{ secrets.TOKEN }}`,
        ),
      ),
    ),
  ).toEqual({
    ...inDefinition('pipeline_definition.yaml'),
    nextStep:
      'Remove the header line, or say which header to send without writing its value.',
  });
});

it('shares a definition that names its secrets, and still opens one stored before the check', () => {
  for (const value of ['<YOUR_TOKEN>', '$TOKEN', '${{ secrets.TOKEN }}']) {
    expect(shareable(inYaml(value))).toBeNull();
    expect(parseSharedContainerDefinitionDocument(inYaml(value)).ok).toBe(true);
    expect(
      parseSharedContainerDefinitionDocument(inYaml(value), {
        placeholderContents: 'checked',
      }).ok,
    ).toBe(true);
  }
  const stored = inYaml(`<${GITHUB}>`);
  expect(parseSharedContainerDefinitionDocument(stored).ok).toBe(true);
});

it('treats only a lone read-only definition.json as a definition', () => {
  const kind = 'pipeline_definition';
  const document = { path: 'definition.json', mode: 'read' };
  const tree = { entries: [document] };
  expect(packageDefinitionDocumentEntry({ kind, trees: [tree] })).toBe(
    document,
  );
  for (const resource of [
    { kind: 'standalone_skill', trees: [tree] },
    { kind, trees: [tree, tree] },
    { kind, trees: [{ entries: [document, document] }] },
    { kind, trees: [{ entries: [{ ...document, mode: 'execute' }] }] },
    {
      kind,
      trees: [{ entries: [{ ...document, path: 'a/definition.json' }] }],
    },
  ])
    expect(packageDefinitionDocumentEntry(resource)).toBeNull();
});

const SHRINK = 256;
const SIZE = 1_000_000;
const fill = (unit: string, size: number): string =>
  unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
function expectLinear(check: (size: number) => () => unknown): void {
  const [small, full] = [check(SIZE / SHRINK), check(SIZE)];
  const time = (run: () => unknown, times: number): number => {
    const started = performance.now();
    for (let index = 0; index < times; index += 1) run();
    return performance.now() - started;
  };
  let smallBest = Infinity;
  let fullBest = Infinity;
  for (
    let tries = 0;
    tries === 0 || (tries < 3 && fullBest > smallBest * 16);
    tries += 1
  ) {
    smallBest = Math.min(smallBest, time(small, SHRINK));
    fullBest = Math.min(fullBest, time(full, 1));
  }
  expect(fullBest / smallBest).toBeLessThanOrEqual(16);
}

it.each([
  '-----BEGIN A A A A ',
  '---- BEGIN SSH2 ENCRYPTED PRIVATE ',
  'PuTTY-User-Key-File-2',
  'eyJa.',
  'github_pat_',
  'npm_',
  'sk-',
  'Authorization ',
  'Bearer ',
  '"token" ',
  'API_KEY ',
  'TOKEN\t',
  'TOKEN = f(',
  'TOKEN => f(a, b);',
  'TOKEN = `${a}`;',
  'TOKEN = new new new f().g(x)[0] ',
  'TOKEN = (a, b).c(d)[0] || e ? f : g;\n',
  ' const TOKEN = a.b;',
  'a://b:',
  'a://b:<eyJa',
  ' --user=a',
  'token: <',
  'token: {{',
  'password={',
  'token: $($(',
  'token: env.',
  '${{ a ',
  '}}',
  'token: ${{ sk-',
  '\n',
  'a\u0001b',
  'a\\n',
  '\\u000',
  'a%0Ab',
  'x\\neyJa.',
  'token: <a\\n',
])('checks the largest file quickly even when it repeats %j', (unit) => {
  expectLinear((size) => {
    const text = fill(unit, size);
    const [file, document] = [
      encode(text),
      definition((json) => json.replace('"deploy"', JSON.stringify(text))),
    ];
    return (): unknown[] => [
      findSharedMemberFileCredentialRule(file),
      shareable(document),
    ];
  });
});

it('checks a large file of many strings quickly', () => {
  expectLinear((size) => {
    const strings = Array<string>(Math.floor(size / 10)).fill('token: <eyJa.');
    const bytes = encode(JSON.stringify({ strings }));
    return (): unknown => shareable(bytes);
  });
});

const signed = 'https://f.invalid/file?sig=demo';
it.each([
  ['a link', `[Docs](/guide)[Get](${signed})`],
  ['a link with a space', '[Get](<https://f.invalid/a b?sig=demo>)'],
  ['a relative link', '[Get](/releases/file?SIG=demo)'],
  ['an unused reference', `Text.\n\n[asset]: ${signed}`],
  ['an image', `![Build](${signed})`],
  ['a bare address', 'Fetch www.f.invalid/file?sig=demo today.'],
  ['a password in an address', 'Fetch https://u:p@f.invalid/file today.'],
  ['a password after one slash', '[Get](https:/u:p@h)'],
  ['a password with no scheme', '[Get](//u:p@f.invalid/file)'],
  ['a password in an odd address', '[Get](http://u:p@f.invalid:99999/)'],
  ['a key in an odd address', '[Get](http://f.invalid:99999/file?sig=demo)'],
  ['a password in a file address', '[Open](file://u:p@host/notes.md)'],
  ['a key in an app address', '[Open](vendor:open?sig=demo)'],
  ['an encoded @', '[Get](https://u:p&#x40;f.invalid/file)'],
  ['an encoded @ in HTML', '<a href="https://u:p&#64f.invalid/">Get</a>'],
  ['a CloudFront key', '[Get](https://d.invalid/f?Expires=1&Key-Pair-Id=K1)'],
  ['a twice encoded key', '[Get](https://f.invalid/file?%2573ig=demo)'],
  ['a key after ;', '[Get](https://f.invalid/file?a=1;sig=demo)'],
  ['a Google key', '[Get](https://gcs.invalid/k?x-goog-signature=b)'],
  ['a Google account', '[Get](https://gcs.invalid/k?X-Goog-Credential=a)'],
  ['an Amazon account', '[Get](https://s3.invalid/k?X-Amz-Credential=a)'],
  ['a signature', '[Get](https://f.invalid/k?Signature=b)'],
  ['an HTML image', '<img src="https://f.invalid/i?X-Amz-Signature=demo">'],
  [
    'an HTML image set',
    '<img srcset="/a.svg#icon 1x, /b.png?x=a,b&sig=demo 2x">',
  ],
  ['a half encoded &', '<a href="/f?a=1&amp%73ig=demo">Get</a>'],
  ['HTML in pre', '<pre><a title="x"href="/f?sig=demo">Get</a></pre>'],
  ['unquoted HTML in pre', '<pre><a href=/f?a=1&sig=demo>Get</a></pre>'],
  ['a footnote', `See this.[^1]\n\n[^1]: Get [it](${signed}).`],
  ['a link math closes', '[$$x]$$](/f?sig=demo)'],
  ['a byte order mark', `\uFEFF    [Get](${signed})`],
  ['a fence in frontmatter', `---\nname: x\n\`\`\`\n---\n[Get](${signed})\n`],
  ['frontmatter', `---\ndescription: "[Get](${signed})"\n---\nBody.\n`],
  ['a script-like link', '[Get](https://f.invalid/?n=javascript:x&sig=demo)'],
])(
  'does not publish a skill with a signed or password link in %s',
  (_c, raw) => {
    expect(screenSharedSkillBytes(raw)).toStrictEqual({
      ok: false,
      reason: 'denied',
    });
  },
);

it('publishes ordinary links and signing words that are not links', () => {
  const refused = [
    '[Get](<https://f.invalid/release notes?view=raw>)',
    '[Get](https://f.invalid/file?caf%E9=1&amp;view=raw)',
    '[Mail](mailto:team@f.invalid) and [Profile](https://f.invalid/@team)',
    '[Get][asset]\n\n[asset]: /releases/file?view=raw',
    '[Get](https://f.invalid/f?signed=1&sigma=2#sig=demo)',
    `\`\`\`\n[Get](${signed})\n\`\`\`\n`,
    'Pass sig=demo and X-Amz-Signature to the tool.',
    '[Get](http://f.invalid:99999/file?view=raw)',
    'See this.[^1]\n\n[^1]: [^2]: deeper',
  ].filter((raw) => !screenSharedSkillBytes(raw).ok);
  expect(refused).toEqual([]);
});

it('reads a skill the way the app draws it', () => {
  expect(DEFAULT_MARKDOWN_OPTIONS).toMatchObject(MARKDOWN_PARSE_FLAGS);
  const link = '[Get](https://f.invalid/?n=javascript:x)';
  expect(
    renderToStaticMarkup(compiler(link, DEFAULT_MARKDOWN_OPTIONS)),
  ).toContain('href="https://f.invalid/?n=javascript:x"');
});

it.each([
  ['opens a fence', 'Deploy helper', '~~~ Deploy helper\n\n[Get](/f?sig=x)'],
  ['opens a code block', 'Deploy', '    Deploy\n    [Get](/f?sig=x)'],
  ['ends at a fence', 'Notes', 'Notes\n~~~\n\n[Get](/f?sig=x)\n~~~'],
  ['splits a code span', 'Get `it', 'Get `it\n<x> [Get](/f?sig=x)`'],
  ['splits a line', 'Use when you', 'Use when you\n*really* need it\n\nx'],
])('keeps a repeated description that %s', (_case, description, body) => {
  const shown = (text: string): string =>
    skillContentUnderHeader(
      { frontmatter: {}, body: text },
      { title: 'Deploy skill', description },
    ).body;
  expect(screenSharedSkillBytes(body).ok).toBe(true);
  expect(shown(body)).toBe(body);
  const plain = `\n# Deploy skill\n\n${description}.\n\nSteps.`;
  expect(shown(plain)).toBe('\nSteps.');
});

it.each<[string, (index: number) => string, string?, string?]>([
  ['links', (n): string => `[a](https://f.invalid/f?view=raw&n=${n}) `],
  [
    'links to odd ports',
    (n): string => `[a](http://f.invalid:${70_000 + n}/?v=1) `,
  ],
  ['parameters', (): string => 'a=1&', '[a](https://f.invalid/?', ')'],
  [
    'encoded characters',
    (): string => '&#97;',
    '[a](https://f.invalid/?q=',
    ')',
  ],
  [
    'encoded keys',
    (): string => '%2525%2525=1&',
    '[a](https://f.invalid/?',
    ')',
  ],
  [
    'uses of a link',
    (): string => '[a][r] ',
    '[r]: https://f.invalid/?v=1\n\n',
  ],
  ['images', (): string => '/i.png 1x, ', '<img srcset="', '">'],
  [
    'HTML links',
    (): string => '<a href="/x?view=raw">a</a> ',
    '<pre>',
    '</pre>',
  ],
  ['frontmatter lines', (): string => 'name: x\n', '---\n'],
])(
  'screens a skill with very many %s quickly',
  (_case, part, start = '', end = '') => {
    expectLinear((size) => {
      let text = start;
      for (let index = 0; text.length < size; index += 1) text += part(index);
      text += end;
      expect(screenSharedSkillBytes(text).ok).toBe(true);
      return (): SharedSkillByteScreen => screenSharedSkillBytes(text);
    });
  },
  120_000,
);

const BOT_ID = 'bot_01m989c9m0zc6vwdz24r4730bx';
const schedule = {
  kind: 'cron',
  expression: '0 9 * * *',
  timezone: 'local',
} as const;
function sharedBot(
  secret: string,
  short: string,
  emoji: boolean,
): SharedBotDocument {
  const plugin: ShareablePluginRef = {
    type: 'codex_plugin',
    marketplace: { type: 'codex-builtin', id: secret },
    plugin_name: secret,
  };
  const color = { kind: 'theme', key: 'neutral' } as const;
  const checked = validateSharedBotDocument({
    version: SHARED_BOT_DOCUMENT_VERSION,
    id: BOT_ID,
    name: secret,
    description: secret,
    glyph: emoji
      ? { kind: 'emoji', emoji: short, color }
      : { kind: 'icon', name: secret, color },
    instructions: `One\n${secret}`,
    plugins: [
      plugin,
      {
        type: 'skill',
        source: { type: 'github', repo: `${secret}/tools` },
        skill_name: secret,
      },
    ],
    routines: [
      {
        id: short,
        name: secret,
        schedule,
        action: {
          kind: 'chat',
          prompt: `Use ${secret} lint`,
          promptReferences: [
            {
              textStart: 5 + secret.length,
              displayText: 'lint',
              kind: 'plugin',
              plugin: { kind: 'portable', ref: plugin },
            },
          ],
          modelConfig: { model: secret, thinkingLevel: 'high' },
          plugins: [plugin],
        },
      },
      {
        id: 'flow',
        name: 'Digest',
        schedule,
        action: {
          kind: 'workflow',
          pipeline: {
            source: 'inline',
            rawPipeline: `name: Digest\nscope: global\ndescription: ${secret}\n`,
            pipelineContentHash: 'a'.repeat(64),
          },
          inputNames: [secret],
        },
      },
    ],
  });
  if (!checked.ok) throw new Error(checked.error);
  return checked.document;
}
const unplanted = (value: unknown, path: string): string[] => {
  if (typeof value === 'string')
    return value.includes(NPM) || value.includes(AWS) ? [] : [path];
  return typeof value === 'object' && value !== null
    ? Object.entries(value).flatMap(([key, item]) =>
        unplanted(item, `${path}.${key}`),
      )
    : [];
};

it.each([true, false])(
  'finds a secret in every text a shared Bot keeps',
  (emoji) => {
    const bot = sharedBot(NPM, AWS, emoji);
    const parts = ['name', 'description', 'instructions', 'glyph', 'plugins'];
    const fields = ['id', 'name', 'prompt', 'references', 'model', 'plugins'];
    const { blocked } = screenSharedBotContent(bot);
    expect(new Set(blocked.map(({ part }) => part))).toEqual(
      new Set([
        ...parts,
        ...fields.map((field) => ({ routine: 1, field })),
        { routine: 2, field: 'workflow' },
        { routine: 2, field: 'inputs' },
      ]),
    );
    const wording = JSON.stringify([
      blocked,
      blocked.map(sharedBotSecretMessage),
    ]);
    expect(wording).toContain('its instructions, line 2');
    expect(wording).not.toMatch(/nnnn|ZZZZ/);
    const fixed =
      /^\.(id|glyph\.(kind|color\..*)|plugins\.\d\.(type|source\.type|marketplace\.type)|routines\.\d\.(schedule\..*|action\.(kind|modelConfig\.thinkingLevel|pipeline\.(source|pipelineContentHash)|plugins\.0\.(type|marketplace\.type)|promptReferences\.0\.(kind|displayText|plugin\.(kind|ref\.type|ref\.marketplace\.type))))|routines\.1\.(id|name))$/;
    expect(unplanted(bot, '').filter((path) => !fixed.test(path))).toEqual([]);
  },
);

it.each(['plugins', 'references'] as const)(
  'finds a secret that only the marketplace of a plugin holds in the %s of a routine',
  (field) => {
    const bot = sharedBot('robot', 'x', false);
    const [routine] = bot.routines;
    if (routine?.action.kind !== 'chat') throw new Error('Expected a chat.');
    const plugin: ShareablePluginRef = {
      type: 'codex_plugin',
      marketplace: { type: 'codex-builtin', id: NPM },
      plugin_name: 'fmt',
    };
    const [reference] = routine.action.promptReferences ?? [];
    if (reference?.kind !== 'plugin') throw new Error('Expected a plugin.');
    const { blocked } = screenSharedBotContent({
      ...bot,
      routines: [
        {
          ...routine,
          action: {
            ...routine.action,
            ...(field === 'plugins'
              ? { plugins: [plugin] }
              : {
                  promptReferences: [
                    { ...reference, plugin: { kind: 'portable', ref: plugin } },
                  ],
                }),
          },
        },
      ],
    });
    expect(blocked.map(({ part }) => part)).toEqual([{ routine: 1, field }]);
  },
);

it('passes an ordinary Bot, and lists only so many problems in a bad one', () => {
  const bot = sharedBot('robot', 'x', false);
  expect(screenSharedBotContent(bot)).toEqual({ blocked: [], warnings: [] });
  const plugins: ShareablePluginRef[] = [
    {
      type: 'skill',
      source: { type: 'github', repo: 'acme/tools' },
      skill_name: NPM,
    },
    {
      type: 'skill',
      source: { type: 'github', repo: `${NPM}/tools` },
      skill_name: 'lint',
    },
    {
      type: 'codex_plugin',
      marketplace: { type: 'codex-builtin', id: NPM },
      plugin_name: 'fmt',
    },
  ];
  for (const plugin of plugins)
    expect(
      screenSharedBotContent({ ...bot, plugins: [plugin] }).blocked,
    ).toContainEqual(expect.objectContaining({ part: 'plugins' }));
  const instructions = `mail a@example.com\nuse ${NPM}\n`.repeat(3000);
  const { blocked, warnings } = screenSharedBotContent({
    ...bot,
    instructions,
  });
  expect(blocked).toHaveLength(SHARED_BOT_SCREENING_MAX_FINDINGS);
  expect(warnings).toHaveLength(SHARED_BOT_SCREENING_MAX_FINDINGS);
});

it.each(BOT_TEMPLATE_IDS)(
  'offers a %s Bot that can be made and shared',
  (id) => {
    const template = botTemplate(id);
    if (!template) throw new Error('missing template');
    const { name, description, glyph, job, routines, suggestedTriggers } =
      template;
    expect(BotNameSchema.parse(name)).toBe(name);
    expect(BotDescriptionSchema.parse(description)).toBe(description);
    expect(BotGlyphWriteSchema.safeParse(glyph).success).toBe(true);
    for (const { schedule: trigger, prompt } of routines) {
      expect(validateEmbeddedSharedAutomationCronTrigger(trigger).ok).toBe(
        true,
      );
      expect(
        validateEmbeddedSharedAutomationPromptFields({
          prompt,
          promptReferences: undefined,
          modelConfig: undefined,
          plugins: [],
        }).ok,
      ).toBe(true);
    }
    const known: Record<string, readonly string[]> = BOT_TRIGGER_EVENT_KINDS;
    for (const [source, kinds] of Object.entries(suggestedTriggers))
      expect(known[source]).toEqual(expect.arrayContaining([...kinds]));
    const shared = validateSharedBotDocument({
      version: SHARED_BOT_DOCUMENT_VERSION,
      id: BOT_ID,
      name,
      description,
      glyph,
      instructions: renderBotTemplateInstructions(template, template),
      plugins: [],
      routines: routines.map(({ prompt, ...routine }) => ({
        ...routine,
        action: { kind: 'chat', prompt, plugins: [] },
      })),
    });
    if (!shared.ok) throw new Error(shared.error);
    expect(screenSharedBotContent(shared.document)).toEqual({
      blocked: [],
      warnings: [],
    });
    const longest = renderBotTemplateInstructions(template, {
      name: 'N'.repeat(BOT_NAME_MAX_LENGTH),
      description: 'D'.repeat(BOT_DESCRIPTION_MAX_LENGTH),
    });
    expect(longest.length).toBeLessThanOrEqual(BOT_INSTRUCTIONS_MAX_LENGTH);
    expect(longest).toContain(
      `## Job\n\n${[...job, ...BOT_TEMPLATE_GROUND_RULES].join('\n\n')}\n`,
    );
    expect(job.concat(name, description).join(' ')).not.toMatch(/@|:\/\//);
  },
);

it('lists each Bot template once and finds none by an unknown id', () => {
  expect(BOT_TEMPLATES.map(({ id }) => id)).toEqual([...BOT_TEMPLATE_IDS]);
  expect(botTemplate('__proto__')).toBeUndefined();
});

const BOT_TEMPLATE_PINS: Record<string, string> = {
  'pr-reviewer@1':
    'e3701f00b15675a0b9a324c23766d1db4cd59e65ee625212db3fe66c217fb158',
  'ci-failures@1':
    '108afbdc494927ee69733a312c449016f1b3666a18cd7701c9a5372e93a8fecb',
  'project-triage@1':
    'ae6ab28d4304b6c5eedbc28ad40660b3369fbfe4cb029b987b173858f74b64f2',
  'release-coordinator@1':
    '0df8a7fe022604baf725ec8cd5339a29f112676068fc05410099e5045c494372',
  'release-notes@1':
    '1f7cec764bf7ec32754c4bd61e8eddc4767b7f27f4f221430fcefff46b95a105',
  'daily-standup@1':
    'e1b2459f1366bcac37c6fe98369c99cea5b02aec25ad3b5f514d0bdcebe69ca5',
  'docs-keeper@1':
    'ea832b41e3fa9f50d120777c9d63e6e09bb143a14c104b4fd75abc9b4eba4055',
  'dependency-check@1':
    '626e8154b6fca17bab4c1ce1d711c78c10fb932802cceb0040b489a9b2518693',
  'deploy-watch@1':
    'ce0f47e29f4a1995971d656eb193c11cccae1c77252a9ef9a31b10fce6c2f828',
};

it('gives a changed Bot template a new version', () => {
  for (const template of BOT_TEMPLATES) {
    const content = JSON.stringify({
      template,
      groundRules: BOT_TEMPLATE_GROUND_RULES,
    });
    expect(BOT_TEMPLATE_PINS).toHaveProperty(
      [`${template.id}@${template.version}`],
      createHash('sha256').update(content).digest('hex'),
    );
  }
});
