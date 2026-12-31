import 'package:mobile/data/models/member_detail.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/data/services/api_client.dart';

final class MemberDetailApiService {
  const MemberDetailApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<MemberListPage<MemberSharedPlan>> fetchSharedPlans({
    required String orgId,
    required String memberId,
  }) async {
    final json = await apiClient.getJson(
      _membersPath(orgId, memberId, 'plans'),
    );
    return _page(json, MemberSharedPlan.fromJson);
  }

  Future<MemberListPage<MemberApprovedPlan>> fetchApprovedPlans({
    required String orgId,
    required String memberId,
  }) async {
    final json = await apiClient.getJson(
      _membersPath(orgId, memberId, 'approved-plans'),
    );
    return _page(json, MemberApprovedPlan.fromJson);
  }

  Future<MemberListPage<MemberPipeline>> fetchPipelines({
    required String orgId,
    required String memberId,
  }) async {
    final json = await apiClient.getJson(
      _membersPath(orgId, memberId, 'pipelines'),
    );
    return _page(json, MemberPipeline.fromJson);
  }

  Future<TeamUsageResponse> fetchMemberUsage({
    required String orgId,
    required String memberId,
    Duration window = const Duration(days: 30),
    TelemetryTimeGranularity granularity = TelemetryTimeGranularity.day,
  }) async {
    final end = DateTime.now().toUtc();
    final start = end.subtract(window);
    final json = await apiClient.getJson(
      '/api/account/organizations/$orgId/usage',
      query: {
        'scope': 'organization',
        'granularity': granularity.wire,
        'start': start.toIso8601String(),
        'end': end.toIso8601String(),
        'userId': memberId,
      },
    );
    return TeamUsageResponse.fromJson(json);
  }

  String _membersPath(String orgId, String memberId, String resource) =>
      '/api/account/organizations/$orgId/members/$memberId/$resource';
}

MemberListPage<T> _page<T>(
  Map<String, dynamic> json,
  T Function(Map<String, dynamic>) fromJson,
) {
  final data = json['data'];
  final items = data is List<dynamic>
      ? data
            .whereType<Map<String, dynamic>>()
            .map(fromJson)
            .toList(growable: false)
      : <T>[];
  final nextCursor = json['nextCursor'];
  return MemberListPage<T>(
    items: items,
    nextCursor: nextCursor is String ? nextCursor : null,
  );
}
