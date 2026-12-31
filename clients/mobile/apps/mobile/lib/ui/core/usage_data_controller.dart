import 'package:flutter/foundation.dart';
import 'package:mobile/data/services/usage_data_preference_store.dart';

final class UsageDataController extends ChangeNotifier {
  UsageDataController({required this.store});

  final UsageDataPreferenceStore store;

  UsageDataPreferences _preferences = const UsageDataPreferences();

  bool _loadFailed = false;

  bool _crashReportsChosen = false;
  bool _analyticsChosen = false;

  Future<void> _writes = Future<void>.value();

  void Function(bool enabled)? onCrashReportsChanged;

  void Function(bool enabled)? onAnalyticsChanged;

  bool get crashReportsEnabled => _preferences.crashReportsEnabled;

  bool get crashReportsChoiceKnown => !_loadFailed || _crashReportsChosen;

  bool get analyticsEnabled => _preferences.analyticsEnabled;

  Future<void> load() async {
    try {
      _preferences = await store.read();
      _loadFailed = false;
    } catch (_) {
      _loadFailed = true;
      _preferences = const UsageDataPreferences(
        crashReportsEnabled: false,
        analyticsEnabled: false,
      );
    }
    notifyListeners();
  }

  Future<void> setCrashReportsEnabled(bool enabled) async {
    if (enabled == crashReportsEnabled) return;
    _preferences = _preferences.copyWith(crashReportsEnabled: enabled);
    _crashReportsChosen = true;
    onCrashReportsChanged?.call(enabled);
    notifyListeners();
    await _persist();
  }

  Future<void> setAnalyticsEnabled(bool enabled) async {
    if (enabled == analyticsEnabled) return;
    _preferences = _preferences.copyWith(analyticsEnabled: enabled);
    _analyticsChosen = true;
    onAnalyticsChanged?.call(enabled);
    notifyListeners();
    await _persist();
  }

  Future<void> _persist() => _writes = _writes.then((_) => _write());

  Future<void> _write() async {
    try {
      if (_loadFailed) {
        _adopt(await store.read());
      }
      await store.write(_preferences);
    } catch (_) {}
  }

  void _adopt(UsageDataPreferences stored) {
    _loadFailed = false;
    final crashReports = _crashReportsChosen
        ? crashReportsEnabled
        : stored.crashReportsEnabled;
    final analytics = _analyticsChosen
        ? analyticsEnabled
        : stored.analyticsEnabled;
    final crashChanged = crashReports != crashReportsEnabled;
    final analyticsChanged = analytics != analyticsEnabled;
    if (!_crashReportsChosen && !crashReports) {
      onCrashReportsChanged?.call(false);
    }
    if (!crashChanged && !analyticsChanged) return;
    _preferences = UsageDataPreferences(
      crashReportsEnabled: crashReports,
      analyticsEnabled: analytics,
    );
    if (crashChanged) onCrashReportsChanged?.call(crashReports);
    if (analyticsChanged) onAnalyticsChanged?.call(analytics);
    notifyListeners();
  }
}
