import 'package:mobile/data/protocol/generated/organization.dart';
import 'package:mobile/data/services/api_client.dart';

final class OrgSettingsApiService {
  const OrgSettingsApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<OrganizationDetail> fetchOrganization(String orgId) async {
    final json = await apiClient.getJson('/api/account/organizations/$orgId');
    return OrganizationDetail.fromJson(json);
  }

  Future<OrganizationConfigDetail> updateEnforcedSync({
    required String orgId,
    required EnforcedSyncScopes scopes,
  }) async {
    final json = await apiClient.patchJson(
      '/api/account/organizations/$orgId/config',
      body: {
        'enforcedSync': {
          'transcripts': scopes.transcripts,
          'plans': scopes.plans,
          'metadata': scopes.metadata,
          'summaries': scopes.summaries,
        },
      },
    );
    return OrganizationConfigDetail.fromJson(json);
  }

  Future<void> disconnectGitHub(String orgId) =>
      apiClient.delete('/api/account/teams/$orgId/github/connect');
}
