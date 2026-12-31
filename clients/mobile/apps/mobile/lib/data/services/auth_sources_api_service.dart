import 'package:mobile/data/models/auth_source.dart';
import 'package:mobile/data/services/api_client.dart';

final class AuthSourcesApiService {
  const AuthSourcesApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<AuthSourcesResponse> listAuthSources() async {
    final json = await apiClient.getJson('/api/account/auth-sources');
    return AuthSourcesResponse.fromJson(json);
  }

  Future<void> unlinkAuthSource({
    required String providerId,
    required String accountId,
  }) => apiClient.delete(
    '/api/account/auth-sources/${Uri.encodeComponent(providerId)}',
    body: {'accountId': accountId},
  );
}
