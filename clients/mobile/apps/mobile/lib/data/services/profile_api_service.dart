import 'package:mobile/data/protocol/generated/account.dart';
import 'package:mobile/data/services/api_client.dart';

final class ProfileApiService {
  const ProfileApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<UpdateProfileResponse> updateName(String name) async {
    final json = await apiClient.patchJson(
      '/api/account/profile',
      body: {'name': name},
    );
    return UpdateProfileResponse.fromJson(json);
  }
}
