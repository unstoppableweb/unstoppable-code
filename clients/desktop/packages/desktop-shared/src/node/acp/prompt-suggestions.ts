import type { PromptSuggestion } from '@agentclientprotocol/sdk/unstable';

export function acpPromptSuggestionText(
  suggestions: readonly PromptSuggestion[],
): string | null {
  for (const suggestion of suggestions) {
    const parts: string[] = [];
    for (const block of suggestion.prompt) {
      if (block.type !== 'text') break;
      parts.push(block.text);
    }
    if (parts.length === suggestion.prompt.length && parts.length > 0)
      return parts.join('\n');
  }
  return null;
}

export class AcpPromptSuggestionTurn {
  private active = false;
  private latest: string | null = null;

  constructor(private readonly isOfferable: (text: string) => boolean) {}

  start(): void {
    this.active = true;
    this.latest = null;
  }

  offer(suggestions: readonly PromptSuggestion[]): void {
    if (this.active) this.latest = acpPromptSuggestionText(suggestions);
  }

  finish(): string | null {
    const text = this.active ? this.latest : null;
    this.active = false;
    this.latest = null;
    return text !== null && this.isOfferable(text) ? text : null;
  }
}
