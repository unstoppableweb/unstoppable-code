import 'package:mobile/data/protocol/generated/organization.dart';
import 'package:mobile/data/services/api_client.dart';

final class SubTeamsApiService {
  const SubTeamsApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<OrganizationDetail> createSubTeam({
    required String orgId,
    required String name,
  }) async {
    final json = await apiClient.postJson(
      '/api/account/organizations/$orgId/teams',
      body: {'name': name},
    );
    return OrganizationDetail.fromJson(json);
  }

  Future<OrganizationDetail> renameSubTeam({
    required String orgId,
    required String teamId,
    required String name,
  }) async {
    final json = await apiClient.patchJson(
      '/api/account/organizations/$orgId/teams/$teamId',
      body: {'name': name},
    );
    return OrganizationDetail.fromJson(json);
  }

  Future<OrganizationDetail> deleteSubTeam({
    required String orgId,
    required String teamId,
  }) async {
    final json = await apiClient.deleteJson(
      '/api/account/organizations/$orgId/teams/$teamId',
    );
    return OrganizationDetail.fromJson(json);
  }

  Future<OrganizationDetail> setMembership({
    required String orgId,
    required String teamId,
    required List<String> memberUserIds,
  }) async {
    final json = await apiClient.putJson(
      '/api/account/organizations/$orgId/teams/$teamId/members',
      body: {'memberUserIds': memberUserIds},
    );
    return OrganizationDetail.fromJson(json);
  }
}
