import 'package:mobile/data/protocol/generated/api_keys.dart';
import 'package:mobile/data/services/api_client.dart';

final class ApiKeysApiService {
  const ApiKeysApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<List<UserApiKeyListItem>> listApiKeys() async {
    final list = await apiClient.getJsonList('/api/account/api-keys');
    return list
        .map((e) => UserApiKeyListItem.fromJson(_jsonObject(e)))
        .toList(growable: false);
  }

  Future<UserApiKeyCreateResponse> createApiKey(String name) async {
    final json = await apiClient.postJson(
      '/api/account/api-keys',
      body: {'name': name},
    );
    return UserApiKeyCreateResponse.fromJson(json);
  }

  Future<void> revokeApiKey(String id) =>
      apiClient.delete('/api/account/api-keys/$id');
}

Map<String, dynamic> _jsonObject(Object? value) {
  if (value is Map<String, dynamic>) return value;
  throw const FormatException('Expected API key object');
}
