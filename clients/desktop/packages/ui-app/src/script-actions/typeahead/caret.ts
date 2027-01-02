export interface ComposerCaretRange {
  readonly anchor: {
    readonly path: readonly number[];
    readonly offset: number;
  };
  readonly focus: { readonly path: readonly number[]; readonly offset: number };
}

export function caretOnFirstLine(
  selection: ComposerCaretRange | null | undefined,
): boolean {
  if (!selection) return false;
  const { anchor, focus } = selection;
  const collapsed =
    anchor.offset === focus.offset &&
    anchor.path.length === focus.path.length &&
    anchor.path.every((part, index) => focus.path[index] === part);
  return collapsed && anchor.path[0] === 0;
}
