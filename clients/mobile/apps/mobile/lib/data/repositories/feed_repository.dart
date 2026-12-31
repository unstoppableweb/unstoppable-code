import 'package:mobile/data/models/feed_sharing_status.dart';
import 'package:mobile/data/protocol/generated/feed.dart';
import 'package:mobile/data/services/feed_api_service.dart';

abstract interface class FeedRepository {
  Future<FeedPageResponse> fetchFeed({
    String? cursor,
    List<FeedItemType>? types,
    String? query,
    String? actorId,
  });

  Future<FeedSharingStatus?> fetchSharingStatus();
}

typedef FeedSharingStatusReader =
    Future<FeedSharingStatus?> Function({required String orgId});

Future<FeedSharingStatus?> noFeedSharingStatus({required String orgId}) async =>
    null;

final class MockFeedRepository implements FeedRepository {
  static const _delay = Duration(milliseconds: 600);

  static final _actor = FeedActor(
    displayName: 'Alex Rivera',
    userId: 'user-001',
  );

  static final _actor2 = FeedActor(displayName: 'Sam Chen', userId: 'user-002');

  @override
  Future<FeedPageResponse> fetchFeed({
    String? cursor,
    List<FeedItemType>? types,
    String? query,
    String? actorId,
  }) async {
    await Future<void>.delayed(_delay);

    final items = <FeedItem>[
      AgentSessionFeedItem(
        actor: _actor,
        id: 'feed-001',
        occurredAt: DateTime.now()
            .subtract(const Duration(minutes: 4))
            .toIso8601String(),
        worktreeId: 'wt-abc',
        clientChatId: 'chat-001',
        latestModel: 'claude-sonnet-4-5',
        latestStatus: 'completed',
        toolUseCount: 12,
        totalCostUsd: 0.042,
        turnCount: 6,
      ),
      PrMergedFeedItem(
        actor: _actor,
        id: 'feed-002',
        occurredAt: DateTime.now()
            .subtract(const Duration(hours: 1))
            .toIso8601String(),
        worktreeId: 'wt-abc',
        additions: 134,
        branchName: 'feat/activity-feed',
        changedFiles: 7,
        deletions: 23,
        models: const ['claude-sonnet-4-5'],
        prNumber: 247,
        prUrl: 'https://github.com/example/repo/pull/247',
        repoName: 'example/repo',
        title: 'Add activity feed screen',
        totalCostUsd: 0.018,
        totalTokens: 14200,
      ),
      PipelineRunFeedItem(
        actor: _actor2,
        id: 'feed-003',
        occurredAt: DateTime.now()
            .subtract(const Duration(hours: 3))
            .toIso8601String(),
        pipelineId: 'pipe-ci-001',
        pipelineName: 'CI / Tests',
        startedAt: DateTime.now()
            .subtract(const Duration(hours: 3, minutes: 5))
            .toIso8601String(),
        completedAt: DateTime.now()
            .subtract(const Duration(hours: 3))
            .toIso8601String(),
        status: 'success',
        stepCount: 8,
        jobCount: 2,
        runDurationMs: 312000,
      ),
      PlanApprovedFeedItem(
        actor: _actor2,
        id: 'feed-004',
        occurredAt: DateTime.now()
            .subtract(const Duration(hours: 6))
            .toIso8601String(),
        planId: 'plan-xyz',
        planVersion: 3,
        reviewStatus: 'approved',
        title: 'Refactor authentication module',
      ),
      RunFailedFeedItem(
        actor: _actor,
        id: 'feed-005',
        occurredAt: DateTime.now()
            .subtract(const Duration(hours: 9))
            .toIso8601String(),
        label: 'Deploy to staging',
        model: 'claude-sonnet-4-5',
        notificationWorthy: true,
        status: 'error',
      ),
    ];

    final trimmedActorId = actorId?.trim();
    final filtered = items.where((item) {
      if (types != null && types.isNotEmpty && !types.contains(item.type)) {
        return false;
      }
      if (trimmedActorId != null && trimmedActorId.isNotEmpty) {
        return item.actor.userId == trimmedActorId;
      }
      return true;
    }).toList();
    return FeedPageResponse(items: filtered);
  }

  @override
  Future<FeedSharingStatus?> fetchSharingStatus() async => null;
}

final class HttpFeedRepository implements FeedRepository {
  const HttpFeedRepository({
    required this.service,
    required this.orgId,
    required this.readSharingStatus,
  });

  final FeedApiService service;
  final String orgId;
  final FeedSharingStatusReader readSharingStatus;

  @override
  Future<FeedPageResponse> fetchFeed({
    String? cursor,
    List<FeedItemType>? types,
    String? query,
    String? actorId,
  }) => service.fetchFeed(
    orgId: orgId,
    cursor: cursor,
    types: types,
    query: query,
    actorId: actorId,
  );

  @override
  Future<FeedSharingStatus?> fetchSharingStatus() =>
      readSharingStatus(orgId: orgId);
}
