import 'package:mobile/data/protocol/generated/feed.dart';

typedef FeedReaderAnchor = ({String? start, double correction});

FeedReaderAnchor? feedReaderAnchor({
  required List<FeedItem> shown,
  required List<FeedItem> current,
  required String? start,
  required double pixels,
  required double minScrollExtent,
  required double top,
  required double? Function(String id) revealOffsetOf,
}) {
  if (pixels <= minScrollExtent) {
    return start == null ? null : (start: null, correction: -minScrollExtent);
  }
  final occurredAt = {for (final item in current) item.id: item.occurredAt};
  for (final item in shown) {
    if (occurredAt[item.id] != item.occurredAt) continue;
    final reveal = revealOffsetOf(item.id);
    if (reveal == null || reveal - pixels < top) continue;
    return item.id == start ? null : (start: item.id, correction: -reveal);
  }
  if (start != null && !occurredAt.containsKey(start)) {
    return (start: null, correction: -minScrollExtent);
  }
  return null;
}
