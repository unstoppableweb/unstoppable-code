import {
  isAgentSecretName,
  SecretValueMatcher,
  SecretValueRedactor,
} from '@canopy/protocol/agent-secrets';

const PLACEHOLDER = /\[secret:([A-Z_][A-Z0-9_]{0,63})\]/g;

type SecretGroups = ReadonlyArray<Readonly<Record<string, string>>>;

export class CompiledSecretGroups {
  readonly matcher: SecretValueMatcher;
  readonly realNames: ReadonlyMap<string, string>;

  constructor(groups: SecretGroups) {
    const values: Record<string, string> = {};
    const realNames = new Map<string, string>();
    const seen = new Set<string>();
    for (const group of groups)
      for (const [name, value] of Object.entries(group)) {
        const key = `${name}\0${value}`;
        if (seen.has(key)) continue;
        seen.add(key);
        let alias = name;
        for (let index = 2; alias in values; index += 1)
          alias = `${name.slice(0, 56)}__V${index}`;
        if (!isAgentSecretName(alias)) continue;
        values[alias] = value;
        realNames.set(alias, name);
      }
    this.matcher = new SecretValueMatcher(values);
    this.realNames = realNames;
  }
}

export class MergedSecretRedactor {
  private readonly redactor: SecretValueRedactor;
  private readonly realNames: ReadonlyMap<string, string>;

  constructor(source: SecretGroups | CompiledSecretGroups) {
    const compiled =
      source instanceof CompiledSecretGroups
        ? source
        : new CompiledSecretGroups(source);
    this.redactor = new SecretValueRedactor(compiled.matcher);
    this.realNames = compiled.realNames;
  }

  get redactions(): number {
    return this.redactor.redactions;
  }

  push(chunk: string): string {
    return this.rename(this.redactor.push(chunk));
  }

  flush(): string {
    return this.rename(this.redactor.flush());
  }

  get heldOverflowed(): boolean {
    return this.redactor.heldOverflowed;
  }

  takeHeld(): string {
    return this.redactor.takeHeld();
  }

  occurrences(text: string): Array<[number, number]> {
    return this.redactor.occurrences(text);
  }

  redact(text: string): string {
    return this.rename(this.redactor.redact(text));
  }

  private rename(text: string): string {
    return text.replace(PLACEHOLDER, (whole, alias: string) => {
      const name = this.realNames.get(alias);
      return name ? `[secret:${name}]` : whole;
    });
  }
}
