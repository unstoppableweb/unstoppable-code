import 'package:flutter/widgets.dart';

class RowWidgetCache {
  final Map<String, ({Object? inputs, Widget widget})> _rows = {};

  Widget obtain(String key, Object? inputs, Widget Function() build) {
    final cached = _rows[key];
    if (cached != null && cached.inputs == inputs) return cached.widget;
    final widget = build();
    _rows[key] = (inputs: inputs, widget: widget);
    return widget;
  }

  void retainWhere(bool Function(String key) keep) =>
      _rows.removeWhere((key, _) => !keep(key));
}
