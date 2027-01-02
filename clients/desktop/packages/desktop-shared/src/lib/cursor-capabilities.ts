export type InheritedCursorOrigin =
  | 'cursor'
  | 'claude'
  | 'codex'
  | 'grok'
  | 'agents'
  | 'cursor-plugin';

export type InheritedCursorCommandOrigin =
  | 'cursor'
  | 'claude'
  | 'cursor-plugin';

export type CursorInvocationSource =
  | { kind: 'skill'; sourceId: string; skillName: string }
  | {
      kind: 'plugin_skill';
      marketplaceId: string;
      pluginName: string;
      memberName: string;
    }
  | {
      kind: 'plugin_command';
      marketplaceId: string;
      pluginName: string;
      memberName: string;
    }
  | {
      kind: 'inherited_skill';
      origin: InheritedCursorOrigin;
      name: string;
      plugin?: string;
    }
  | {
      kind: 'inherited_command';
      origin: InheritedCursorCommandOrigin;
      name: string;
      plugin?: string;
    };

export type InheritedCursorSource = Extract<
  CursorInvocationSource,
  { kind: 'inherited_skill' | 'inherited_command' }
>;

const INHERITED_SKILL_ROOT_LABELS: Record<InheritedCursorOrigin, string> = {
  cursor: '~/.cursor/skills',
  claude: '~/.claude/skills',
  codex: '~/.codex/skills',
  grok: '~/.grok/skills',
  agents: '~/.agents/skills',
  'cursor-plugin': '~/.cursor/plugins',
};

const INHERITED_COMMAND_ROOT_LABELS: Record<
  InheritedCursorCommandOrigin,
  string
> = {
  cursor: '~/.cursor/commands',
  claude: '~/.claude/commands',
  'cursor-plugin': '~/.cursor/plugins',
};

export function inheritedCursorRootLabel(
  source:
    | {
        kind: 'inherited_skill';
        origin: InheritedCursorOrigin;
        plugin?: string;
      }
    | {
        kind: 'inherited_command';
        origin: InheritedCursorCommandOrigin;
        plugin?: string;
      },
): string {
  const root =
    source.kind === 'inherited_skill'
      ? INHERITED_SKILL_ROOT_LABELS[source.origin]
      : INHERITED_COMMAND_ROOT_LABELS[source.origin];
  return source.origin === 'cursor-plugin' && source.plugin
    ? `${root}/${source.plugin}`
    : root;
}

export function inheritedCursorEntryLabel(
  source: InheritedCursorSource,
): string {
  return `${inheritedCursorRootLabel(source)}/${source.name}`;
}

export interface CursorProjectedSkill {
  id: string;
  source?: CursorInvocationSource;
  sourceDir: string;
  description: string;
  label: string;
  userInvocable?: boolean;
}

export interface CursorProjectedCommand {
  id: string;
  source?: CursorInvocationSource;
  markdown: string;
  description: string;
  label: string;
}

export interface CursorCapabilityProjection {
  skills: CursorProjectedSkill[];
  commands: CursorProjectedCommand[];
}

export function emptyCursorCapabilityProjection(): CursorCapabilityProjection {
  return { skills: [], commands: [] };
}

export {
  cursorLoadsPluginMemberKind,
  cursorPluginFacetProvider,
  cursorPluginFacetSupport,
  type CursorLoadablePluginDetails,
  type CursorLoadablePluginMemberKind,
} from '@canopy/plugin-interop/cursor-support';

export const CURSOR_INVOCATION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

export function sanitizeCursorInvocationSegment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
}

export function sortCursorPluginMembers<
  T extends { kind: 'plugin_skill' | 'plugin_command'; name: string },
>(members: readonly T[]): T[] {
  return [...members].sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === 'plugin_skill' ? -1 : 1;
    if (left.name === right.name) return 0;
    return left.name < right.name ? -1 : 1;
  });
}

export function cursorInvocationKey(source: CursorInvocationSource): string {
  switch (source.kind) {
    case 'skill':
      return `skill\u0000${source.sourceId}\u0000${source.skillName}`;
    case 'plugin_skill':
    case 'plugin_command':
      return `${source.kind}\u0000${source.marketplaceId}\u0000${source.pluginName}\u0000${source.memberName}`;
    case 'inherited_skill':
    case 'inherited_command':
      return `${source.kind}\u0000${source.origin}\u0000${source.plugin ?? ''}\u0000${source.name}`;
  }
}

function baseId(source: CursorInvocationSource): string {
  if (source.kind === 'skill') {
    return sanitizeCursorInvocationSegment(source.skillName) || 'skill';
  }
  if (
    source.kind === 'inherited_skill' ||
    source.kind === 'inherited_command'
  ) {
    return (
      sanitizeCursorInvocationSegment(source.name) ||
      (source.kind === 'inherited_skill' ? 'skill' : 'command')
    );
  }
  const plugin = sanitizeCursorInvocationSegment(source.pluginName);
  const member = sanitizeCursorInvocationSegment(source.memberName);
  const joined = [plugin, member].filter((part) => part.length > 0).join('-');
  if (joined.length > 0) return joined;
  return source.kind === 'plugin_skill' ? 'skill' : 'command';
}

export function assignCursorInvocationIds(
  sources: readonly CursorInvocationSource[],
): Map<string, string> {
  const used = new Map<string, number>();
  const ids = new Map<string, string>();
  for (const source of sources) {
    const key = cursorInvocationKey(source);
    if (ids.has(key)) continue;
    const base = baseId(source);
    let id = base;
    let counter = used.get(base) ?? 0;
    while (counter > 0 && used.has(id)) {
      id = `${base}-${counter}`;
      counter += 1;
    }
    if (counter === 0) {
      used.set(base, 1);
    } else {
      used.set(base, counter);
      used.set(id, 1);
    }
    ids.set(key, id);
  }
  return ids;
}

export function renderCursorCommandMarkdown(command: {
  id: string;
  description: string;
  body: string;
}): string {
  const heading = command.description.replace(/\s+/g, ' ').trim() || command.id;
  const body = command.body.replace(/\r\n/g, '\n').trim();
  return body.length > 0 ? `# ${heading}\n\n${body}\n` : `# ${heading}\n`;
}

export function expandLeadingCursorCommand(
  text: string,
  commands: readonly { id: string; markdown: string }[],
): string {
  const match = /^\/([a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return text;
  const command = commands.find((candidate) => candidate.id === match[1]);
  if (!command) return text;
  const argumentText = (match[2] ?? '').trim();
  const words = argumentText.length > 0 ? argumentText.split(/\s+/) : [];
  const body = command.markdown.replace(/\r\n/g, '\n').trim();
  let expanded = body;
  let substituted = false;
  if (expanded.includes('$ARGUMENTS')) {
    substituted = true;
    expanded = expanded.replace(/\$ARGUMENTS/g, () => argumentText);
  }
  const positional = /(?<!\w)\$([1-9]\d?)\b/g;
  if (positional.test(expanded)) {
    substituted = true;
    expanded = expanded.replace(positional, (_whole, index: string) => {
      const position = Number.parseInt(index, 10);
      return position <= words.length ? (words[position - 1] ?? '') : '';
    });
  }
  if (substituted || argumentText.length === 0) return expanded;
  return `${expanded}\n\n${argumentText}`;
}
