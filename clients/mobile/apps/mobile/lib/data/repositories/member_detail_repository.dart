import 'package:mobile/data/models/member_detail.dart';
import 'package:mobile/data/protocol/generated/usage.dart';
import 'package:mobile/data/services/member_detail_api_service.dart';

abstract interface class MemberDetailRepository {
  Future<MemberDetailData> load({required bool canViewStats});
}

final class MockMemberDetailRepository implements MemberDetailRepository {
  MockMemberDetailRepository({
    this.latency = const Duration(milliseconds: 400),
  });

  final Duration latency;

  @override
  Future<MemberDetailData> load({required bool canViewStats}) async {
    await Future<void>.delayed(latency);
    return MemberDetailData(
      sharedPlans: const [
        MemberSharedPlan(
          id: 'plan-1',
          title: 'Activity feed rollout',
          shareScope: 'ORGANIZATION',
          ownerType: 'organization',
          ownerName: 'Acme',
          createdAt: '2026-06-20T10:00:00.000Z',
          updatedAt: '2026-06-29T10:00:00.000Z',
        ),
        MemberSharedPlan(
          id: 'plan-2',
          title: 'Auth gate hardening',
          shareScope: 'TEAM',
          ownerType: 'team',
          ownerName: 'Platform',
          createdAt: '2026-06-18T10:00:00.000Z',
          updatedAt: '2026-06-24T10:00:00.000Z',
        ),
      ],
      approvedPlans: const [
        MemberApprovedPlan(
          id: 'approved-1',
          title: 'Wire the usage endpoint',
          reviewStatus: 'APPROVED',
          planVersion: 3,
          implementationStartedAt: '2026-06-28T18:40:00.000Z',
          updatedAt: '2026-06-28T19:10:00.000Z',
        ),
      ],
      pipelines: const [
        MemberPipeline(
          id: 'pipeline-1',
          name: 'Implementation Autopilot',
          description: 'Plan, implement, and open a PR end to end.',
          icon: 'rocket',
          version: '1.4.0',
          shareScope: 'ORGANIZATION',
          ownerType: 'organization',
          ownerName: 'Acme',
          createdAt: '2026-06-10T10:00:00.000Z',
          updatedAt: '2026-06-27T10:00:00.000Z',
        ),
      ],
      usage: canViewStats ? _sampleUsage : null,
    );
  }
}

final class HttpMemberDetailRepository implements MemberDetailRepository {
  const HttpMemberDetailRepository({
    required this.service,
    required this.orgId,
    required this.memberId,
  });

  final MemberDetailApiService service;
  final String orgId;
  final String memberId;

  @override
  Future<MemberDetailData> load({required bool canViewStats}) async {
    final (sharedPlans, approvedPlans, pipelines) = await (
      service.fetchSharedPlans(orgId: orgId, memberId: memberId),
      service.fetchApprovedPlans(orgId: orgId, memberId: memberId),
      service.fetchPipelines(orgId: orgId, memberId: memberId),
    ).wait;

    TeamUsageResponse? usage;
    if (canViewStats) {
      try {
        usage = await service.fetchMemberUsage(
          orgId: orgId,
          memberId: memberId,
        );
      } catch (_) {
        usage = null;
      }
    }

    return MemberDetailData(
      sharedPlans: sharedPlans.items,
      approvedPlans: approvedPlans.items,
      pipelines: pipelines.items,
      usage: usage,
    );
  }
}

const TeamUsageResponse _sampleUsage = TeamUsageResponse(
  headline: [
    TelemetryHeadlineCard(
      key: 'totalCostUsd',
      label: 'Observed cost',
      unit: TelemetryCardUnit.currency,
      value: 214.72,
      previousValue: 180.44,
    ),
    TelemetryHeadlineCard(
      key: 'totalTokens',
      label: 'Total tokens',
      unit: TelemetryCardUnit.tokens,
      value: 8200000,
      previousValue: 7100000,
    ),
    TelemetryHeadlineCard(
      key: 'turns',
      label: 'Agent turns',
      unit: TelemetryCardUnit.count,
      value: 540,
      previousValue: 610,
    ),
    TelemetryHeadlineCard(
      key: 'worktrees',
      label: 'Worktrees',
      unit: TelemetryCardUnit.count,
      value: 38,
    ),
    TelemetryHeadlineCard(
      key: 'plans',
      label: 'Plans',
      unit: TelemetryCardUnit.count,
      value: 11,
    ),
    TelemetryHeadlineCard(
      key: 'pullRequests',
      label: 'Pull requests',
      unit: TelemetryCardUnit.count,
      value: 22,
    ),
  ],
  mostExpensiveRuns: [],
  costByProvider: [],
  costByModel: [],
  tokensByProvider: [],
  tokensByModel: [],
  toolCategoryTotals: [],
  eventTypeStatusCounts: [],
  impactByUser: [],
  byUser: [],
  pipelines: [],
  range: TeamUsageResponseRange(
    startIso: '2026-06-03T00:00:00.000Z',
    endIso: '2026-07-03T00:00:00.000Z',
    granularity: TelemetryTimeGranularity.day,
  ),
  scope: TelemetryUsageScope.organization,
  filterUserId: 'member-1',
);
