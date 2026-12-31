const LOOK_UP_LABEL_MAX_SELECTION_LENGTH = 24;

export function lookUpMenuLabel(selection: string): string | null {
  const text = selection.replace(/\s+/g, ' ').trim();
  if (text.length === 0) return null;
  const characters = Array.from(text);
  const quoted =
    characters.length > LOOK_UP_LABEL_MAX_SELECTION_LENGTH
      ? `${characters
          .slice(0, LOOK_UP_LABEL_MAX_SELECTION_LENGTH - 1)
          .join('')
          .trimEnd()}…`
      : text;
  return `Look up “${quoted}”`;
}
