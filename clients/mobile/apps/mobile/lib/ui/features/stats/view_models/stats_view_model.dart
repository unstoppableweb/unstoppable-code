import 'package:flutter/foundation.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/data/repositories/stats_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

enum StatsRange {
  last24h(
    '24h',
    'Last 24 hours',
    Duration(hours: 24),
    TelemetryTimeGranularity.hour,
  ),
  last7d('7d', 'Last 7 days', Duration(days: 7), TelemetryTimeGranularity.day),
  last30d(
    '30d',
    'Last 30 days',
    Duration(days: 30),
    TelemetryTimeGranularity.day,
  ),
  last90d(
    '90d',
    'Last 90 days',
    Duration(days: 90),
    TelemetryTimeGranularity.week,
  );

  const StatsRange(this.label, this.spokenLabel, this.window, this.granularity);

  final String label;

  final String spokenLabel;
  final Duration window;
  final TelemetryTimeGranularity granularity;
}

@immutable
final class StatsScope {
  const StatsScope.organization()
    : kind = TelemetryUsageScope.organization,
      teamId = null,
      teamName = null;

  const StatsScope.team({required String this.teamId, required this.teamName})
    : kind = TelemetryUsageScope.team;

  final TelemetryUsageScope kind;

  final String? teamId;

  final String? teamName;

  @override
  bool operator ==(Object other) =>
      other is StatsScope &&
      other.kind == kind &&
      other.teamId == teamId &&
      other.teamName == teamName;

  @override
  int get hashCode => Object.hash(kind, teamId, teamName);
}

final class StatsViewModel extends ChangeNotifier with DisposeSafeNotifier {
  StatsViewModel({required this.repository});

  final StatsRepository repository;

  StatsRange _range = StatsRange.last7d;
  StatsScope _scope = const StatsScope.organization();
  bool _isLoading = false;
  int _loadGeneration = 0;
  TeamUsageResponse? _usage;
  Object? _error;

  StatsRange get range => _range;

  StatsScope get scope => _scope;

  bool get isLoading => _isLoading;

  TeamUsageResponse? get usage => _usage;

  Object? get error => _error;

  String? get errorMessage => presentableErrorMessage(_error);

  Future<void> loadUsage() async {
    final generation = ++_loadGeneration;
    final requestedRange = _range;
    final requestedScope = _scope;
    _isLoading = true;
    _error = null;
    notifyListenersSafe();

    try {
      final usage = await repository.fetchUsage(
        window: requestedRange.window,
        granularity: requestedRange.granularity,
        scope: requestedScope.kind,
        teamId: requestedScope.teamId,
      );
      if (generation != _loadGeneration) return;
      _usage = usage;
    } catch (e) {
      if (generation != _loadGeneration) return;
      _error = e;
      _usage = null;
    } finally {
      if (generation == _loadGeneration) {
        _isLoading = false;
        notifyListenersSafe();
      }
    }
  }

  Future<void> setRange(StatsRange range) async {
    if (range == _range) return;
    _range = range;
    await loadUsage();
  }

  Future<void> setScope(StatsScope scope) async {
    if (scope == _scope) return;
    _scope = scope;
    await loadUsage();
  }
}
