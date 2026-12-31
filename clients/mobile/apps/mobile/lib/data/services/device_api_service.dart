import 'package:mobile/data/models/device_registration.dart';
import 'package:mobile/data/services/api_client.dart';

final class DeviceApiService {
  const DeviceApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<void> register({
    required String token,
    required DevicePlatform platform,
  }) async {
    await apiClient.postJson(
      '/api/account/devices',
      body: {'token': token, 'platform': platform.wire},
    );
  }

  Future<void> unregister({required String token}) async {
    await apiClient.deleteJsonWithBody(
      '/api/account/devices',
      body: {'token': token},
    );
  }
}
