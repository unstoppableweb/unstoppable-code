export const CLAUDE_WINDOWS_ENTRY = 'Claude Code-credentials/claude-code-user';
const PART_LENGTH = 2_400;

export class FakeCredentialManager {
  readonly entries = new Map<string, string>();
  readonly scripts: string[] = [];
  onEntryRead: (name: string) => Promise<void> = () => Promise.resolve();

  save(text: string, entry = CLAUDE_WINDOWS_ENTRY): void {
    this.entries.clear();
    this.entries.set(entry, text);
  }

  saveSplit(text: string): void {
    const encoded = Buffer.from(text, 'utf8').toString('base64');
    const parts = Math.ceil(encoded.length / PART_LENGTH);
    this.entries.clear();
    for (let part = 0; part < parts; part += 1)
      this.entries.set(
        `${CLAUDE_WINDOWS_ENTRY}#${String(part)}`,
        encoded.slice(part * PART_LENGTH, (part + 1) * PART_LENGTH),
      );
    this.entries.set(
      `${CLAUDE_WINDOWS_ENTRY}#m`,
      JSON.stringify({ n: parts, l: encoded.length }),
    );
  }

  async powershell(args: readonly string[]): Promise<string> {
    const script = Buffer.from(args[args.length - 1] ?? '', 'base64').toString(
      'utf16le',
    );
    this.scripts.push(script);
    const entry = Buffer.from(
      /FromBase64String\('([^']+)'\)/.exec(script)?.[1] ?? '',
      'base64',
    ).toString('utf8');
    const looks: string[] = [];
    for (let look = 0; look < 2; look += 1) looks.push(await this.look(entry));
    return looks.join('\n');
  }

  private async read(name: string): Promise<string> {
    const saved = this.entries.get(name);
    await this.onEntryRead(name);
    return saved === undefined
      ? '-'
      : `+${Buffer.from(saved, 'utf8').toString('base64')}`;
  }

  private async look(entry: string): Promise<string> {
    const found = [await this.read(`${entry}#m`), await this.read(entry)];
    if (found[0] === '-') return found.join(' ');
    for (let part = 0; part < 64; part += 1) {
      const saved = await this.read(`${entry}#${String(part)}`);
      if (saved === '-') break;
      found.push(saved);
    }
    return [...found, await this.read(`${entry}#m`)].join(' ');
  }
}
