import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/data/services/api_client.dart';

final class StatsApiService {
  const StatsApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<TeamUsageResponse> fetchUsage({
    required String orgId,
    Duration window = const Duration(days: 7),
    TelemetryTimeGranularity granularity = TelemetryTimeGranularity.day,
    TelemetryUsageScope scope = TelemetryUsageScope.organization,
    String? teamId,
  }) async {
    final scopedTeamId = teamId?.trim();
    if (scope == TelemetryUsageScope.team &&
        (scopedTeamId == null || scopedTeamId.isEmpty)) {
      throw ArgumentError.value(
        teamId,
        'teamId',
        'teamId is required when scope is team',
      );
    }

    final end = DateTime.now().toUtc();
    final start = end.subtract(window);
    final json = await apiClient.getJson(
      '/api/account/organizations/$orgId/usage',
      query: {
        'scope': scope.wire,
        'granularity': granularity.wire,
        'start': start.toIso8601String(),
        'end': end.toIso8601String(),
        if (scope == TelemetryUsageScope.team) 'teamId': scopedTeamId!,
      },
    );
    return TeamUsageResponse.fromJson(json);
  }
}
