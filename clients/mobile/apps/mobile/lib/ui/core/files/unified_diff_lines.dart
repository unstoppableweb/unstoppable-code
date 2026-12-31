enum UnifiedDiffLineKind { add, del, hunk, meta, context }

class UnifiedDiffLine {
  const UnifiedDiffLine(this.kind, this.text);

  final UnifiedDiffLineKind kind;
  final String text;
}
