import 'package:mobile/data/models/notification_preferences.dart';
import 'package:mobile/data/services/notification_preferences_api_service.dart';

abstract interface class NotificationPreferencesRepository {
  Future<NotificationPreferences> load();

  Future<NotificationPreferences> update({required bool pushEnabled});

  Future<bool> loadDecisionAlerts();
  Future<void> updateDecisionAlerts({required bool enabled});
}

final class MockNotificationPreferencesRepository
    implements NotificationPreferencesRepository {
  MockNotificationPreferencesRepository({
    this.latency = const Duration(milliseconds: 400),
  });

  final Duration latency;

  bool _pushEnabled = true;
  bool _decisionAlerts = true;

  int loadCount = 0;

  int updateCount = 0;

  @override
  Future<NotificationPreferences> load() async {
    loadCount++;
    await Future<void>.delayed(latency);
    return NotificationPreferences(pushEnabled: _pushEnabled);
  }

  @override
  Future<NotificationPreferences> update({required bool pushEnabled}) async {
    updateCount++;
    await Future<void>.delayed(latency);
    _pushEnabled = pushEnabled;
    return NotificationPreferences(pushEnabled: _pushEnabled);
  }

  @override
  Future<bool> loadDecisionAlerts() async => _decisionAlerts;

  @override
  Future<void> updateDecisionAlerts({required bool enabled}) async {
    _decisionAlerts = enabled;
  }
}

final class HttpNotificationPreferencesRepository
    implements NotificationPreferencesRepository {
  const HttpNotificationPreferencesRepository({required this.service});

  final NotificationPreferencesApiService service;

  @override
  Future<NotificationPreferences> load() => service.getPreferences();

  @override
  Future<NotificationPreferences> update({required bool pushEnabled}) =>
      service.updatePushEnabled(pushEnabled);

  @override
  Future<bool> loadDecisionAlerts() => service.getDecisionAlerts();

  @override
  Future<void> updateDecisionAlerts({required bool enabled}) =>
      service.updateDecisionAlerts(enabled);
}
