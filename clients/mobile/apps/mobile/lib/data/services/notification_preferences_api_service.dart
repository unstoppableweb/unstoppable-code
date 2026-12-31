import 'package:mobile/data/models/notification_preferences.dart';
import 'package:mobile/data/services/api_client.dart';

final class NotificationPreferencesApiService {
  const NotificationPreferencesApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<NotificationPreferences> getPreferences() async {
    final json = await apiClient.getJson(
      '/api/account/notification-preferences',
    );
    return NotificationPreferences.fromJson(json);
  }

  Future<NotificationPreferences> updatePushEnabled(bool value) async {
    final json = await apiClient.patchJson(
      '/api/account/notification-preferences',
      body: {'pushEnabled': value},
    );
    return NotificationPreferences.fromJson(json);
  }

  Future<bool> getDecisionAlerts() async {
    final json = await apiClient.getJson(_decisionAlertsPath);
    return json['enabled'] != false;
  }

  Future<void> updateDecisionAlerts(bool enabled) =>
      apiClient.patchJson(_decisionAlertsPath, body: {'enabled': enabled});
}

const _decisionAlertsPath =
    '/api/account/notification-preferences/decision-alerts';
