import 'package:mobile/data/protocol/generated/organization.dart';
import 'package:mobile/data/services/api_client.dart';

final class OrgApiService {
  const OrgApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<OrganizationDetail> createOrganization(String name) async {
    final json = await apiClient.postJson(
      '/api/account/organizations',
      body: {'name': name},
    );
    return OrganizationDetail.fromJson(json);
  }

  Future<OrganizationDetail> renameOrganization({
    required String orgId,
    required String name,
  }) async {
    final json = await apiClient.patchJson(
      '/api/account/organizations/$orgId',
      body: {'name': name},
    );
    return OrganizationDetail.fromJson(json);
  }

  Future<void> leaveOrganization(String orgId) =>
      apiClient.postJson('/api/account/organizations/$orgId/leave');

  Future<void> deleteOrganization(String orgId) =>
      apiClient.delete('/api/account/organizations/$orgId');
}
