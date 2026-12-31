import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:mobile/ui/core/chat/view_models/transcript_projection.dart';

sealed class TranscriptItem {
  const TranscriptItem();
}

final class FeedRowItem extends TranscriptItem {
  const FeedRowItem(this.row);

  final TranscriptRow row;
}

final class HistoryLoadingItem extends TranscriptItem {
  const HistoryLoadingItem();
}

final class TrailingItem extends TranscriptItem {
  const TrailingItem(this.child);

  final Widget child;
}

final class TopInsetSpacerItem extends TranscriptItem {
  const TopInsetSpacerItem(this.height);

  final double height;
}

String? _itemKey(TranscriptItem item) => switch (item) {
  FeedRowItem(:final row) => row.key,
  TrailingItem(:final child) => switch (child.key) {
    ValueKey<String>(:final value) => value,
    _ => null,
  },
  _ => null,
};

class FeedItemsCache {
  List<TranscriptRow>? _rows;
  List<Widget> _trailing = const [];
  bool? _loadingOlder;
  double? _topInset;
  List<TranscriptItem> items = const [];
  Map<String, int> indexByKey = const {};

  bool update({
    required List<TranscriptRow> rows,
    required List<Widget> trailing,
    required bool loadingOlder,
    required double topInset,
  }) {
    if (identical(rows, _rows) &&
        listEquals(trailing, _trailing) &&
        loadingOlder == _loadingOlder &&
        topInset == _topInset) {
      return false;
    }
    _rows = rows;
    _trailing = List.of(trailing);
    _loadingOlder = loadingOlder;
    _topInset = topInset;
    items = [
      TopInsetSpacerItem(topInset + 8),
      if (loadingOlder) const HistoryLoadingItem(),
      for (final row in rows) FeedRowItem(row),
      for (final child in trailing) TrailingItem(child),
    ];
    indexByKey = {
      for (var i = 0; i < items.length; i++)
        if (_itemKey(items[i]) case final String key) key: i,
    };
    return true;
  }
}
