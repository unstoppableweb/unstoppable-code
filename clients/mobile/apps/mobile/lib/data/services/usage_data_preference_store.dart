import 'package:shared_preferences/shared_preferences.dart';

final class UsageDataPreferences {
  const UsageDataPreferences({
    this.crashReportsEnabled = true,
    this.analyticsEnabled = true,
  });

  final bool crashReportsEnabled;

  final bool analyticsEnabled;

  UsageDataPreferences copyWith({
    bool? crashReportsEnabled,
    bool? analyticsEnabled,
  }) => UsageDataPreferences(
    crashReportsEnabled: crashReportsEnabled ?? this.crashReportsEnabled,
    analyticsEnabled: analyticsEnabled ?? this.analyticsEnabled,
  );
}

abstract interface class UsageDataPreferenceStore {
  Future<UsageDataPreferences> read();

  Future<void> write(UsageDataPreferences preferences);
}

final class SharedPrefsUsageDataPreferenceStore
    implements UsageDataPreferenceStore {
  static const String _crashReportsKey = 'canopy.usage_data.crash_reports';
  static const String _analyticsKey = 'canopy.usage_data.analytics';

  @override
  Future<UsageDataPreferences> read() async {
    final prefs = await SharedPreferences.getInstance();
    return UsageDataPreferences(
      crashReportsEnabled: prefs.getBool(_crashReportsKey) ?? true,
      analyticsEnabled: prefs.getBool(_analyticsKey) ?? true,
    );
  }

  @override
  Future<void> write(UsageDataPreferences preferences) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_crashReportsKey, preferences.crashReportsEnabled);
    await prefs.setBool(_analyticsKey, preferences.analyticsEnabled);
  }
}

final class InMemoryUsageDataPreferenceStore
    implements UsageDataPreferenceStore {
  InMemoryUsageDataPreferenceStore({
    UsageDataPreferences initial = const UsageDataPreferences(),
  }) : _preferences = initial;

  UsageDataPreferences _preferences;

  @override
  Future<UsageDataPreferences> read() async => _preferences;

  @override
  Future<void> write(UsageDataPreferences preferences) async {
    _preferences = preferences;
  }
}
