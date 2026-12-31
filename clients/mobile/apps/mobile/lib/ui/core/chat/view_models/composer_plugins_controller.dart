import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/composer_plugins.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

final class ComposerPluginsSource {
  const ComposerPluginsSource({
    required this.loadCatalog,
    required this.loadSelections,
    required this.save,
    required this.selectedCount,
    required this.providerType,
    this.readOnlyReason,
  });

  final Future<ComposerPluginCatalog> Function() loadCatalog;

  final String? Function() providerType;

  final Future<Map<String, Object?>> Function() loadSelections;

  final Future<Map<String, Object?>> Function(Map<String, Object?> selections)
  save;

  final int? Function() selectedCount;

  final String? readOnlyReason;
}

enum ComposerPluginsStatus { loading, ready, failed }

const composerPluginUnsupportedReason = 'Unsupported by this provider';

String composerPluginToggleFailedMessage(ComposerPluginItem item) =>
    'Could not change ${item.name}. Try again.';

class ComposerPluginsController extends ChangeNotifier
    with DisposeSafeNotifier {
  ComposerPluginsController(this._source) {
    load();
  }

  final ComposerPluginsSource _source;

  ComposerPluginsStatus _status = ComposerPluginsStatus.loading;
  ComposerPluginCatalog _catalog = const ComposerPluginCatalog(items: []);
  Map<String, Object?> _selections = const {};
  String? _providerType;
  ComposerPluginItem? _saving;
  ComposerPluginItem? _failed;
  int _loadGeneration = 0;

  ComposerPluginsStatus get status => _status;
  ComposerPluginCatalog get catalog => _catalog;
  String? get readOnlyReason => _source.readOnlyReason;

  ComposerPluginItem? get saving => _saving;

  String? errorFor(ComposerPluginItem item) =>
      _failed?.key == item.key ? composerPluginToggleFailedMessage(item) : null;

  bool isSelected(ComposerPluginItem item) =>
      pluginSelectionsContain(_selections, item);

  bool isSupported(ComposerPluginItem item) =>
      item.supports(composerPluginProviderOf(_providerType));

  bool canToggle(ComposerPluginItem item) =>
      readOnlyReason == null && (isSelected(item) || isSupported(item));

  void load() {
    final generation = ++_loadGeneration;
    _status = ComposerPluginsStatus.loading;
    notifyListenersSafe();
    unawaited(() async {
      try {
        final (catalog, selections) = await (
          _source.loadCatalog(),
          _source.loadSelections(),
        ).wait;
        normalizePluginSelections(selections);
        if (isDisposed || generation != _loadGeneration) return;
        _catalog = catalog;
        _selections = selections;
        _providerType = _source.providerType();
        _status = ComposerPluginsStatus.ready;
      } catch (_) {
        if (isDisposed || generation != _loadGeneration) return;
        _status = ComposerPluginsStatus.failed;
      }
      notifyListenersSafe();
    }());
  }

  Future<void> toggle(ComposerPluginItem item) async {
    if (_status != ComposerPluginsStatus.ready ||
        _saving != null ||
        !canToggle(item)) {
      return;
    }
    final previous = _selections;
    final on = !isSelected(item);
    _selections = withPluginSelection(previous, item, on: on);
    _saving = item;
    _failed = null;
    notifyListenersSafe();
    try {
      final accepted = await _source.save(_selections);
      if (isDisposed) return;
      _selections = accepted;
      if (isSelected(item) != on) _failed = item;
    } catch (_) {
      if (isDisposed) return;
      _selections = previous;
      _failed = item;
    }
    _saving = null;
    notifyListenersSafe();
  }
}
