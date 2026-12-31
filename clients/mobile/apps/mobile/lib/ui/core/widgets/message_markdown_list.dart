library;

final RegExp messageListLinePattern = RegExp(
  r'^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(\S.*)$',
);

bool messageListLineCanInterrupt(RegExpMatch match) {
  final marker = match.group(2)!;
  final bullet = marker == '-' || marker == '*' || marker == '+';
  return bullet || int.parse(marker.substring(0, marker.length - 1)) == 1;
}

int markdownColumns(String text, [int start = 0]) {
  var columns = start;
  for (final unit in text.codeUnits) {
    columns += unit == 0x09 ? 4 - (columns % 4) : 1;
  }
  return columns - start;
}

int leadingColumns(String line) =>
    markdownColumns(line.substring(0, line.length - line.trimLeft().length));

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

  int marker;
  int content;

  int nestColumn({required bool ordered}) =>
      ordered == this.ordered ? content : marker + 2;
}

final class MessageListNesting {
  final List<_ListLevel> _levels = [];

  bool get isOpen => _levels.isNotEmpty;

  void reset() => _levels.clear();

  bool holds(String line) =>
      _levels.isNotEmpty && leadingColumns(line) >= _levels.first.marker + 2;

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
      content: markerEnd + (gap > 4 ? 1 : gap),
    );
  }

  bool startsNewList(RegExpMatch match) {
    final place = _place(match);
    return place.depth >= _levels.length ||
        _levels[place.depth].ordered != place.ordered;
  }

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
