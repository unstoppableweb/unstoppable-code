typedef AnchorRowLayout = ({double top, double height});

typedef ReaderAnchor = ({String messageId, double viewportOffset});

ReaderAnchor? selectReaderAnchor({
  required Iterable<String> currentIds,
  required Iterable<String> previousIds,
  required AnchorRowLayout? Function(String messageId) layoutOf,
  required double viewportExtent,
}) {
  double? visibleTop(String messageId) {
    final row = layoutOf(messageId);
    if (row == null || row.top + row.height <= 0 || row.top >= viewportExtent) {
      return null;
    }
    return row.top;
  }

  for (final messageId in currentIds) {
    final top = visibleTop(messageId);
    if (top != null) return (messageId: messageId, viewportOffset: top);
  }
  final surviving = currentIds.toSet();
  double? readerTop;
  for (final messageId in previousIds) {
    readerTop ??= visibleTop(messageId);
    if (readerTop != null && surviving.contains(messageId)) {
      return (messageId: messageId, viewportOffset: readerTop);
    }
  }
  return null;
}
