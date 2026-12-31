import 'package:mobile/data/protocol/generated/organization.dart';
import 'package:mobile/data/services/org_settings_api_service.dart';

abstract interface class OrgSettingsRepository {
  Future<OrganizationDetail> fetchOrganization();

  Future<EnforcedSyncScopes> setEnforcedSync(EnforcedSyncScopes scopes);

  Future<void> disconnectGitHub();
}

final class MockOrgSettingsRepository implements OrgSettingsRepository {
  MockOrgSettingsRepository({
    this.latency = const Duration(milliseconds: 400),
    this.viewerRole = OrganizationRole.admin,
    this.enforcedSync = const EnforcedSyncScopes(
      transcripts: false,
      plans: true,
      metadata: false,
    ),
    this.githubConnection = const OrganizationGitHubConnectionDetail(
      connected: true,
      accountLogin: 'acme-eng',
    ),
  }) : _enforcedSync = enforcedSync,
       _githubConnection = githubConnection;

  final Duration latency;
  final OrganizationRole viewerRole;

  final EnforcedSyncScopes enforcedSync;
  final OrganizationGitHubConnectionDetail githubConnection;

  EnforcedSyncScopes _enforcedSync;
  OrganizationGitHubConnectionDetail _githubConnection;

  @override
  Future<OrganizationDetail> fetchOrganization() async {
    await Future<void>.delayed(latency);
    return OrganizationDetail(
      id: 'org-1',
      name: 'Acme Engineering',
      viewerRole: viewerRole,
      canViewUsageStats: true,
      usageStatsMinRole: OrganizationRole.member,
      enforcedSync: _enforcedSync,
      githubConnection: _githubConnection,
      subTeams: const [],
      members: const [],
    );
  }

  @override
  Future<EnforcedSyncScopes> setEnforcedSync(EnforcedSyncScopes scopes) async {
    await Future<void>.delayed(latency);
    _enforcedSync = scopes;
    return scopes;
  }

  @override
  Future<void> disconnectGitHub() async {
    await Future<void>.delayed(latency);
    _githubConnection = const OrganizationGitHubConnectionDetail(
      connected: false,
      accountLogin: null,
    );
  }
}

final class HttpOrgSettingsRepository implements OrgSettingsRepository {
  const HttpOrgSettingsRepository({required this.service, required this.orgId});

  final OrgSettingsApiService service;
  final String orgId;

  @override
  Future<OrganizationDetail> fetchOrganization() =>
      service.fetchOrganization(orgId);

  @override
  Future<EnforcedSyncScopes> setEnforcedSync(EnforcedSyncScopes scopes) async {
    final config = await service.updateEnforcedSync(
      orgId: orgId,
      scopes: scopes,
    );
    return config.enforcedSync;
  }

  @override
  Future<void> disconnectGitHub() => service.disconnectGitHub(orgId);
}
