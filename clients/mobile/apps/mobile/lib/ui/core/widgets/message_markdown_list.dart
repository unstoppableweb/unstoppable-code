/// List nesting for the transcript Markdown parser.
///
/// Ports the CommonMark rule desktop and web follow: an item nests under the
/// previous one when its marker reaches that item's content column. The one
/// leniency is for a list of the other kind: two columns past the parent's
/// marker nests, so `1. Step` followed by `  - detail` reads as the author
/// meant instead of starting a new top-level list.
library;

/// One list line: `  - text` or `3. text`.
final RegExp messageListLinePattern = RegExp(
  r'^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(\S.*)$',
);

/// Whether the list line [match] can start a new list in the middle of a
/// paragraph or an item's text: CommonMark lets a bullet do so, but a
/// numbered item only when it starts at 1, so a wrapped line like
/// `2024. Then…` stays prose.
bool messageListLineCanInterrupt(RegExpMatch match) {
  final marker = match.group(2)!;
  final bullet = marker == '-' || marker == '*' || marker == '+';
  return bullet || int.parse(marker.substring(0, marker.length - 1)) == 1;
}

/// Columns of [text] with tabs expanded to the next multiple of four.
int markdownColumns(String text, [int start = 0]) {
  var columns = start;
  for (final unit in text.codeUnits) {
    columns += unit == 0x09 ? 4 - (columns % 4) : 1;
  }
  return columns - start;
}

/// Width of the leading whitespace of [line] in columns.
int leadingColumns(String line) =>
    markdownColumns(line.substring(0, line.length - line.trimLeft().length));

/// Where a list item sits and the marker it shows.
typedef MessageListPosition = ({int depth, String marker});

class _ListLevel {
  _ListLevel({
    required this.ordered,
    required this.next,
    required this.marker,
    required this.content,
  });

  final bool ordered;
  int next;

  /// Columns of the latest item's marker and of its content.
  int marker;
  int content;

  /// Column an item of the given kind must reach to nest under this level.
  int nestColumn({required bool ordered}) =>
      ordered == this.ordered ? content : marker + 2;
}

/// Tracks open lists across lines and assigns each item its depth and marker.
///
/// Unordered items show `•` at every depth and ordered items count up from
/// the list's first number, matching the desktop and web `prose` lists,
/// where nesting is shown by indentation rather than by changing markers.
final class MessageListNesting {
  final List<_ListLevel> _levels = [];

  bool get isOpen => _levels.isNotEmpty;

  void reset() => _levels.clear();

  /// Whether [line] is indented into the open list, so a block it starts
  /// belongs to a list item.
  bool holds(String line) =>
      _levels.isNotEmpty && leadingColumns(line) >= _levels.first.marker + 2;

  /// Where the list item matched by [messageListLinePattern] would go.
  ({int depth, bool ordered, int? number, int marker, int content}) _place(
    RegExpMatch match,
  ) {
    final rawMarker = match.group(2)!;
    final markerColumn = markdownColumns(match.group(1)!);
    final markerEnd = markerColumn + rawMarker.length;
    final gap = markdownColumns(match.group(3)!, markerEnd);
    final number = int.tryParse(rawMarker.substring(0, rawMarker.length - 1));
    final ordered = number != null;
    var depth = 0;
    while (depth < _levels.length &&
        markerColumn >= _levels[depth].nestColumn(ordered: ordered)) {
      depth++;
    }
    return (
      depth: depth,
      ordered: ordered,
      number: number,
      marker: markerColumn,
      // CommonMark: more than four spaces after the marker means the content
      // starts one column after it (the rest is indented code).
      content: markerEnd + (gap > 4 ? 1 : gap),
    );
  }

  /// Whether the item would open a new list rather than continue one.
  bool startsNewList(RegExpMatch match) {
    final place = _place(match);
    return place.depth >= _levels.length ||
        _levels[place.depth].ordered != place.ordered;
  }

  /// Places the list item matched by [messageListLinePattern].
  MessageListPosition add(RegExpMatch match) {
    final place = _place(match);
    final depth = place.depth;
    if (!startsNewList(match)) {
      _levels.removeRange(depth + 1, _levels.length);
      _levels[depth]
        ..next += 1
        ..marker = place.marker
        ..content = place.content;
    } else {
      // A new list, or one of the other kind replacing it at this depth.
      _levels
        ..removeRange(depth, _levels.length)
        ..add(
          _ListLevel(
            ordered: place.ordered,
            next: place.number ?? 1,
            marker: place.marker,
            content: place.content,
          ),
        );
    }
    final level = _levels[depth];
    return (depth: depth, marker: place.ordered ? '${level.next}.' : '•');
  }

  /// The depth of the item an indented paragraph after a blank line belongs
  /// to, or null when [line] is not indented enough to stay in the list.
  int? continuationDepth(String line) {
    final indent = leadingColumns(line);
    var depth = 0;
    while (depth < _levels.length && indent >= _levels[depth].content) {
      depth++;
    }
    if (depth == 0) return null;
    _levels.removeRange(depth, _levels.length);
    return depth - 1;
  }
}
