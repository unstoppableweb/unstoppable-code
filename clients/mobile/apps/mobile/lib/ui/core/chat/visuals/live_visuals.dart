import 'dart:collection';

import 'package:flutter/foundation.dart';

abstract interface class LiveVisual {
  double? get distance;
  set live(bool value);
}

final class LiveVisuals {
  LiveVisuals({this.limit = 3, this.snapshotBytes = 24 * 1024 * 1024});

  final int limit;
  final int snapshotBytes;
  final _visuals = <LiveVisual>{};
  final LinkedHashMap<String, Uint8List> _snapshots = LinkedHashMap();
  final _heights = <String, double>{};
  int _bytes = 0;
  bool _covered = false;

  set covered(bool value) {
    if (_covered == value) return;
    _covered = value;
    rebalance();
  }

  void add(LiveVisual visual) => _visuals.add(visual);

  void remove(LiveVisual visual) => _visuals.remove(visual);

  void rebalance() {
    final ranked = [
      for (final visual in _covered ? const <LiveVisual>{} : _visuals)
        if (visual.distance case final distance?) (visual, distance),
    ]..sort((a, b) => a.$2.compareTo(b.$2));
    final live = {for (final (visual, _) in ranked.take(limit)) visual};
    for (final visual in _visuals) {
      if (!live.contains(visual)) visual.live = false;
    }
    for (final visual in live) {
      visual.live = true;
    }
  }

  Uint8List? snapshot(String key) {
    final bytes = _snapshots.remove(key);
    if (bytes != null) _snapshots[key] = bytes;
    return bytes;
  }

  void keepSnapshot(String key, Uint8List bytes) {
    _bytes -= _snapshots.remove(key)?.length ?? 0;
    _snapshots[key] = bytes;
    _bytes += bytes.length;
    while (_bytes > snapshotBytes && _snapshots.length > 1) {
      _bytes -= _snapshots.remove(_snapshots.keys.first)!.length;
    }
  }

  double? height(String key) => _heights[key];

  void keepHeight(String key, double height) => _heights[key] = height;

  @visibleForTesting
  int get snapshotCount => _snapshots.length;
}
