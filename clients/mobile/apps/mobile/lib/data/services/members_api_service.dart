import 'package:mobile/data/models/incoming_invitation.dart';
import 'package:mobile/data/models/org_invite.dart';
import 'package:mobile/data/protocol/generated/organization.dart';
import 'package:mobile/data/services/api_client.dart';

final class MembersApiService {
  const MembersApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<OrganizationDetail> fetchOrganization(String orgId) async {
    final json = await apiClient.getJson('/api/account/organizations/$orgId');
    return OrganizationDetail.fromJson(json);
  }

  Future<List<OutgoingInvite>> listInvites() async {
    final json = await apiClient.getJson('/api/account/invites');
    final list = json['invites'] as List<dynamic>? ?? const [];
    return list
        .map((e) => OutgoingInvite.fromJson(e as Map<String, dynamic>))
        .toList(growable: false);
  }

  Future<OutgoingInvite> createInvite({
    required String orgId,
    required String email,
    required OrganizationRole role,
  }) async {
    final json = await apiClient.postJson(
      '/api/account/invites',
      body: {'organizationId': orgId, 'email': email, 'role': role.wire},
    );
    return OutgoingInvite.fromJson(json);
  }

  Future<OrganizationDetail> updateMemberRole({
    required String orgId,
    required String memberId,
    required OrganizationRole role,
  }) async {
    final json = await apiClient.patchJson(
      '/api/account/organizations/$orgId/members/$memberId',
      body: {'role': role.wire},
    );
    return OrganizationDetail.fromJson(json);
  }

  Future<OrganizationDetail> removeMember({
    required String orgId,
    required String memberId,
  }) async {
    final json = await apiClient.deleteJson(
      '/api/account/organizations/$orgId/members/$memberId',
    );
    return OrganizationDetail.fromJson(json);
  }

  Future<void> revokeInvite(String inviteId) =>
      apiClient.delete('/api/account/invites/$inviteId');

  Future<List<IncomingInvitation>> listIncomingInvitations() async {
    final json = await apiClient.getJson(
      '/api/account/organizations/invitations',
    );
    final list = json['invitations'] as List<dynamic>? ?? const [];
    return list
        .map((e) => IncomingInvitation.fromJson(e as Map<String, dynamic>))
        .toList(growable: false);
  }

  Future<void> respondToIncomingInvitation({
    required String inviteId,
    required bool accept,
  }) async {
    await apiClient.patchJson(
      '/api/account/organizations/invitations/$inviteId',
      body: {'action': accept ? 'accept' : 'decline'},
    );
  }

  Future<OrganizationRole> updateUsageStatsMinRole({
    required String orgId,
    required OrganizationRole role,
  }) async {
    final json = await apiClient.patchJson(
      '/api/account/organizations/$orgId/config',
      body: {'usageStatsMinRole': role.wire},
    );
    return OrganizationConfigDetail.fromJson(json).usageStatsMinRole;
  }
}
