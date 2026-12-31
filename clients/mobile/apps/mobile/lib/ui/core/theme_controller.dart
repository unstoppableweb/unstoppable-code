import 'package:flutter/material.dart';
import 'package:mobile/data/services/theme_preference_store.dart';

final class ThemeController extends ChangeNotifier {
  ThemeController({
    required this.store,
    ThemeMode initialMode = ThemeMode.system,
  }) : _mode = initialMode;

  final ThemePreferenceStore store;
  ThemeMode _mode;

  ThemeMode get mode => _mode;

  Future<void> setMode(ThemeMode mode) async {
    if (mode == _mode) return;
    _mode = mode;
    notifyListeners();
    try {
      await store.write(mode);
    } catch (_) {}
  }
}
