import 'package:mobile/data/models/space_notification_policy.dart';
import 'package:mobile/data/services/api_client.dart';

final class SpaceNotificationsApiService {
  const SpaceNotificationsApiService({required this.apiClient});

  final ApiClient apiClient;

  static String _path(String spaceId) =>
      '/api/v1/notification-spaces/${Uri.encodeComponent(spaceId)}';

  Future<SpaceNotificationPolicy?> getPolicy(String spaceId) async =>
      SpaceNotificationPolicy.tryParse(await apiClient.getJson(_path(spaceId)));

  Future<SpaceNotificationPolicy?> setPreference(
    String spaceId, {
    required int expectedRevision,
    required SpaceNotificationLevel? override,
  }) async => SpaceNotificationPolicy.tryParse(
    await apiClient.patchJson(
      _path(spaceId),
      body: {
        'expectedRevision': expectedRevision,
        'override': override?.wireValue,
      },
    ),
  );
}
