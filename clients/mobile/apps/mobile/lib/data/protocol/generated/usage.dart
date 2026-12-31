// dart format off
// GENERATED FILE. Do not edit by hand.
// Maintainer-generated API bindings; verify with the adjacent public digest manifest.

/// Parses a JSON list, skipping any element this build cannot decode.
///
/// These collections are `required` on their parent, so letting one bad
/// element throw would fail the entire response. Dropping the row degrades
/// a single table instead of blanking every surface that shares the payload.
List<T> _parseList<T>(dynamic json, T Function(dynamic) parse) {
  final out = <T>[];
  for (final e in json as List<dynamic>) {
    try {
      out.add(parse(e));
    } catch (_) {
      // Unparseable row: skip it rather than failing the whole response.
      continue;
    }
  }
  return List<T>.of(out, growable: false);
}

enum TelemetryCardUnit {
  currency('currency'),
  count('count'),
  tokens('tokens'),
  ;

  const TelemetryCardUnit(this.wire);

  final String wire;

  static TelemetryCardUnit fromWire(String wire) => values.firstWhere(
        (e) => e.wire == wire,
        orElse: () => throw FormatException('Unknown TelemetryCardUnit: $wire'),
      );
}

enum TelemetryProvider {
  claude('claude'),
  codex('codex'),
  ollama('ollama'),
  ;

  const TelemetryProvider(this.wire);

  final String wire;

  static TelemetryProvider fromWire(String wire) => values.firstWhere(
        (e) => e.wire == wire,
        orElse: () => throw FormatException('Unknown TelemetryProvider: $wire'),
      );
}

enum TelemetryTimeGranularity {
  hour('hour'),
  day('day'),
  week('week'),
  ;

  const TelemetryTimeGranularity(this.wire);

  final String wire;

  static TelemetryTimeGranularity fromWire(String wire) => values.firstWhere(
        (e) => e.wire == wire,
        orElse: () => throw FormatException('Unknown TelemetryTimeGranularity: $wire'),
      );
}

enum TelemetryUsageScope {
  organization('organization'),
  team('team'),
  ;

  const TelemetryUsageScope(this.wire);

  final String wire;

  static TelemetryUsageScope fromWire(String wire) => values.firstWhere(
        (e) => e.wire == wire,
        orElse: () => throw FormatException('Unknown TelemetryUsageScope: $wire'),
      );
}

class SubscriptionPlanUsageRow {
  const SubscriptionPlanUsageRow({required this.accountCount, required this.billedUsd, this.effectiveMonthlyUsd, required this.label, required this.monthsActive, required this.planKey, required this.provider});

  final num accountCount;
  final num billedUsd;
  final num? effectiveMonthlyUsd;
  final String label;
  final num monthsActive;
  final String planKey;
  final TelemetryProvider provider;

  factory SubscriptionPlanUsageRow.fromJson(Map<String, dynamic> json) => SubscriptionPlanUsageRow(
        accountCount: (json['accountCount'] as num?) ?? 0,
        billedUsd: (json['billedUsd'] as num?) ?? 0,
        effectiveMonthlyUsd: json['effectiveMonthlyUsd'] as num?,
        label: json['label'] as String,
        monthsActive: (json['monthsActive'] as num?) ?? 0,
        planKey: json['planKey'] as String,
        provider: TelemetryProvider.fromWire(json['provider'] as String),
      );
}

class TelemetryCostBucket {
  const TelemetryCostBucket({required this.bucketStartIso, required this.key, required this.totalCostUsd});

  final String bucketStartIso;
  final String key;
  final num totalCostUsd;

  factory TelemetryCostBucket.fromJson(Map<String, dynamic> json) => TelemetryCostBucket(
        bucketStartIso: json['bucketStartIso'] as String,
        key: json['key'] as String,
        totalCostUsd: (json['totalCostUsd'] as num?) ?? 0,
      );
}

class TelemetryEventStatusCount {
  const TelemetryEventStatusCount({required this.count, required this.eventType, required this.status});

  final num count;
  final String eventType;
  final String status;

  factory TelemetryEventStatusCount.fromJson(Map<String, dynamic> json) => TelemetryEventStatusCount(
        count: (json['count'] as num?) ?? 0,
        eventType: json['eventType'] as String,
        status: json['status'] as String,
      );
}

class TelemetryExpensiveRun {
  const TelemetryExpensiveRun({this.authorName, required this.branchName, this.durationMs, required this.eventType, required this.inputTokens, required this.label, this.model, required this.outputTokens, this.prUrl, required this.provider, required this.sessionId, required this.startedAtIso, required this.status, required this.totalCostUsd, this.transcriptSessionId, required this.turnCount, required this.worktreeId});

  final String? authorName;
  final String branchName;
  final num? durationMs;
  final String eventType;
  final num inputTokens;
  final String label;
  final String? model;
  final num outputTokens;
  final String? prUrl;
  final String provider;
  final String sessionId;
  final String startedAtIso;
  final String status;
  final num totalCostUsd;
  final String? transcriptSessionId;
  final num turnCount;
  final String worktreeId;

  factory TelemetryExpensiveRun.fromJson(Map<String, dynamic> json) => TelemetryExpensiveRun(
        authorName: json['authorName'] as String?,
        branchName: json['branchName'] as String,
        durationMs: json['durationMs'] as num?,
        eventType: json['eventType'] as String,
        inputTokens: (json['inputTokens'] as num?) ?? 0,
        label: json['label'] as String,
        model: json['model'] as String?,
        outputTokens: (json['outputTokens'] as num?) ?? 0,
        prUrl: json['prUrl'] as String?,
        provider: json['provider'] as String,
        sessionId: json['sessionId'] as String,
        startedAtIso: json['startedAtIso'] as String,
        status: json['status'] as String,
        totalCostUsd: (json['totalCostUsd'] as num?) ?? 0,
        transcriptSessionId: json['transcriptSessionId'] as String?,
        turnCount: (json['turnCount'] as num?) ?? 0,
        worktreeId: json['worktreeId'] as String,
      );
}

class TelemetryHeadlineCard {
  const TelemetryHeadlineCard({required this.key, required this.label, this.previousValue, required this.unit, required this.value});

  final String key;
  final String label;
  final num? previousValue;
  final TelemetryCardUnit unit;
  final num value;

  factory TelemetryHeadlineCard.fromJson(Map<String, dynamic> json) => TelemetryHeadlineCard(
        key: json['key'] as String,
        label: json['label'] as String,
        previousValue: json['previousValue'] as num?,
        unit: TelemetryCardUnit.fromWire(json['unit'] as String),
        value: (json['value'] as num?) ?? 0,
      );
}

class TelemetryImpactBucket {
  const TelemetryImpactBucket({required this.bucketStartIso, required this.impactScore, required this.key});

  final String bucketStartIso;
  final num impactScore;
  final String key;

  factory TelemetryImpactBucket.fromJson(Map<String, dynamic> json) => TelemetryImpactBucket(
        bucketStartIso: json['bucketStartIso'] as String,
        impactScore: (json['impactScore'] as num?) ?? 0,
        key: json['key'] as String,
      );
}

class TelemetryPipelineUsage {
  const TelemetryPipelineUsage({required this.agentTimeMs, required this.clientPipelineId, required this.inputTokens, required this.outputTokens, this.pipelineName, required this.runCount, required this.totalCostUsd, required this.turnCount});

  final num agentTimeMs;
  final String clientPipelineId;
  final num inputTokens;
  final num outputTokens;
  final String? pipelineName;
  final num runCount;
  final num totalCostUsd;
  final num turnCount;

  factory TelemetryPipelineUsage.fromJson(Map<String, dynamic> json) => TelemetryPipelineUsage(
        agentTimeMs: (json['agentTimeMs'] as num?) ?? 0,
        clientPipelineId: json['clientPipelineId'] as String,
        inputTokens: (json['inputTokens'] as num?) ?? 0,
        outputTokens: (json['outputTokens'] as num?) ?? 0,
        pipelineName: json['pipelineName'] as String?,
        runCount: (json['runCount'] as num?) ?? 0,
        totalCostUsd: (json['totalCostUsd'] as num?) ?? 0,
        turnCount: (json['turnCount'] as num?) ?? 0,
      );
}

class TelemetryTokenBucket {
  const TelemetryTokenBucket({required this.bucketStartIso, required this.cacheCreationInputTokens, required this.cacheReadInputTokens, required this.inputTokens, required this.key, required this.outputTokens});

  final String bucketStartIso;
  final num cacheCreationInputTokens;
  final num cacheReadInputTokens;
  final num inputTokens;
  final String key;
  final num outputTokens;

  factory TelemetryTokenBucket.fromJson(Map<String, dynamic> json) => TelemetryTokenBucket(
        bucketStartIso: json['bucketStartIso'] as String,
        cacheCreationInputTokens: (json['cacheCreationInputTokens'] as num?) ?? 0,
        cacheReadInputTokens: (json['cacheReadInputTokens'] as num?) ?? 0,
        inputTokens: (json['inputTokens'] as num?) ?? 0,
        key: json['key'] as String,
        outputTokens: (json['outputTokens'] as num?) ?? 0,
      );
}

class TelemetryToolCategoryTotal {
  const TelemetryToolCategoryTotal({required this.toolCategory, required this.total});

  final String toolCategory;
  final num total;

  factory TelemetryToolCategoryTotal.fromJson(Map<String, dynamic> json) => TelemetryToolCategoryTotal(
        toolCategory: json['toolCategory'] as String,
        total: (json['total'] as num?) ?? 0,
      );
}

class TelemetryUserLeaderboardRow {
  const TelemetryUserLeaderboardRow({required this.agentTurns, required this.agentWorkBonus, required this.agentWorkUnits, required this.avgCycleTimeMs, required this.avgPrSize, required this.cacheCreationInputTokens, required this.cacheReadInputTokens, required this.changedFiles, required this.checksDecided, required this.checksPassing, required this.deliveryArtifacts, required this.deliveryEntries, required this.deliveryEntriesDone, required this.deliveryEntriesWithTicket, required this.deliveryExternalActions, required this.deliveryImpactRaw, required this.deliverySharedRuns, required this.executionBonus, required this.impactScore, required this.inputTokens, required this.linesChanged, required this.outputTokens, required this.pipelineAgentSteps, required this.pipelineAvgRunMs, required this.pipelineDistinctPipelines, required this.pipelineRetries, required this.pipelineRuns, required this.pipelineRunsCancelled, required this.pipelineRunsFailed, required this.pipelineRunsSucceeded, required this.plansCreated, required this.plansImplemented, required this.prImpactRaw, required this.prsCreated, required this.prsMerged, required this.prsOpen, required this.prsWithTicket, required this.toolUseCount, required this.totalCostUsd, required this.turnCount, this.userId, this.userName, required this.worktreesCreated});

  final num agentTurns;
  final num agentWorkBonus;
  final num agentWorkUnits;
  final num avgCycleTimeMs;
  final num avgPrSize;
  final num cacheCreationInputTokens;
  final num cacheReadInputTokens;
  final num changedFiles;
  final num checksDecided;
  final num checksPassing;
  final num deliveryArtifacts;
  final num deliveryEntries;
  final num deliveryEntriesDone;
  final num deliveryEntriesWithTicket;
  final num deliveryExternalActions;
  final num deliveryImpactRaw;
  final num deliverySharedRuns;
  final num executionBonus;
  final num impactScore;
  final num inputTokens;
  final num linesChanged;
  final num outputTokens;
  final num pipelineAgentSteps;
  final num pipelineAvgRunMs;
  final num pipelineDistinctPipelines;
  final num pipelineRetries;
  final num pipelineRuns;
  final num pipelineRunsCancelled;
  final num pipelineRunsFailed;
  final num pipelineRunsSucceeded;
  final num plansCreated;
  final num plansImplemented;
  final num prImpactRaw;
  final num prsCreated;
  final num prsMerged;
  final num prsOpen;
  final num prsWithTicket;
  final num toolUseCount;
  final num totalCostUsd;
  final num turnCount;
  final String? userId;
  final String? userName;
  final num worktreesCreated;

  factory TelemetryUserLeaderboardRow.fromJson(Map<String, dynamic> json) => TelemetryUserLeaderboardRow(
        agentTurns: (json['agentTurns'] as num?) ?? 0,
        agentWorkBonus: (json['agentWorkBonus'] as num?) ?? 0,
        agentWorkUnits: (json['agentWorkUnits'] as num?) ?? 0,
        avgCycleTimeMs: (json['avgCycleTimeMs'] as num?) ?? 0,
        avgPrSize: (json['avgPrSize'] as num?) ?? 0,
        cacheCreationInputTokens: (json['cacheCreationInputTokens'] as num?) ?? 0,
        cacheReadInputTokens: (json['cacheReadInputTokens'] as num?) ?? 0,
        changedFiles: (json['changedFiles'] as num?) ?? 0,
        checksDecided: (json['checksDecided'] as num?) ?? 0,
        checksPassing: (json['checksPassing'] as num?) ?? 0,
        deliveryArtifacts: (json['deliveryArtifacts'] as num?) ?? 0,
        deliveryEntries: (json['deliveryEntries'] as num?) ?? 0,
        deliveryEntriesDone: (json['deliveryEntriesDone'] as num?) ?? 0,
        deliveryEntriesWithTicket: (json['deliveryEntriesWithTicket'] as num?) ?? 0,
        deliveryExternalActions: (json['deliveryExternalActions'] as num?) ?? 0,
        deliveryImpactRaw: (json['deliveryImpactRaw'] as num?) ?? 0,
        deliverySharedRuns: (json['deliverySharedRuns'] as num?) ?? 0,
        executionBonus: (json['executionBonus'] as num?) ?? 0,
        impactScore: (json['impactScore'] as num?) ?? 0,
        inputTokens: (json['inputTokens'] as num?) ?? 0,
        linesChanged: (json['linesChanged'] as num?) ?? 0,
        outputTokens: (json['outputTokens'] as num?) ?? 0,
        pipelineAgentSteps: (json['pipelineAgentSteps'] as num?) ?? 0,
        pipelineAvgRunMs: (json['pipelineAvgRunMs'] as num?) ?? 0,
        pipelineDistinctPipelines: (json['pipelineDistinctPipelines'] as num?) ?? 0,
        pipelineRetries: (json['pipelineRetries'] as num?) ?? 0,
        pipelineRuns: (json['pipelineRuns'] as num?) ?? 0,
        pipelineRunsCancelled: (json['pipelineRunsCancelled'] as num?) ?? 0,
        pipelineRunsFailed: (json['pipelineRunsFailed'] as num?) ?? 0,
        pipelineRunsSucceeded: (json['pipelineRunsSucceeded'] as num?) ?? 0,
        plansCreated: (json['plansCreated'] as num?) ?? 0,
        plansImplemented: (json['plansImplemented'] as num?) ?? 0,
        prImpactRaw: (json['prImpactRaw'] as num?) ?? 0,
        prsCreated: (json['prsCreated'] as num?) ?? 0,
        prsMerged: (json['prsMerged'] as num?) ?? 0,
        prsOpen: (json['prsOpen'] as num?) ?? 0,
        prsWithTicket: (json['prsWithTicket'] as num?) ?? 0,
        toolUseCount: (json['toolUseCount'] as num?) ?? 0,
        totalCostUsd: (json['totalCostUsd'] as num?) ?? 0,
        turnCount: (json['turnCount'] as num?) ?? 0,
        userId: json['userId'] as String?,
        userName: json['userName'] as String?,
        worktreesCreated: (json['worktreesCreated'] as num?) ?? 0,
      );
}

class TeamUsageResponseAutoRoutingSavings {
  const TeamUsageResponseAutoRoutingSavings({this.actualWithAutoCostUsd, required this.autoTurnCount, this.benchmarkEstimatedExecutionCostUsd, required this.comparableTurnCount, this.netEstimatedSavingsUsd, this.previousNetEstimatedSavingsUsd, this.routingCostUsd, this.selectedExecutionCostUsd});

  final num? actualWithAutoCostUsd;
  final num autoTurnCount;
  final num? benchmarkEstimatedExecutionCostUsd;
  final num comparableTurnCount;
  final num? netEstimatedSavingsUsd;
  final num? previousNetEstimatedSavingsUsd;
  final num? routingCostUsd;
  final num? selectedExecutionCostUsd;

  factory TeamUsageResponseAutoRoutingSavings.fromJson(Map<String, dynamic> json) => TeamUsageResponseAutoRoutingSavings(
        actualWithAutoCostUsd: json['actualWithAutoCostUsd'] as num?,
        autoTurnCount: (json['autoTurnCount'] as num?) ?? 0,
        benchmarkEstimatedExecutionCostUsd: json['benchmarkEstimatedExecutionCostUsd'] as num?,
        comparableTurnCount: (json['comparableTurnCount'] as num?) ?? 0,
        netEstimatedSavingsUsd: json['netEstimatedSavingsUsd'] as num?,
        previousNetEstimatedSavingsUsd: json['previousNetEstimatedSavingsUsd'] as num?,
        routingCostUsd: json['routingCostUsd'] as num?,
        selectedExecutionCostUsd: json['selectedExecutionCostUsd'] as num?,
      );
}

class TeamUsageResponseBilledCost {
  const TeamUsageResponseBilledCost({required this.byBucket, required this.plans, this.previousTotalUsd, required this.savingsUsd, required this.totalUsd, required this.unpricedAccountCount});

  final List<TelemetryCostBucket> byBucket;
  final List<SubscriptionPlanUsageRow> plans;
  final num? previousTotalUsd;
  final num savingsUsd;
  final num totalUsd;
  final num unpricedAccountCount;

  factory TeamUsageResponseBilledCost.fromJson(Map<String, dynamic> json) => TeamUsageResponseBilledCost(
        byBucket: _parseList(json['byBucket'], (e) => TelemetryCostBucket.fromJson(e as Map<String, dynamic>)),
        plans: _parseList(json['plans'], (e) => SubscriptionPlanUsageRow.fromJson(e as Map<String, dynamic>)),
        previousTotalUsd: json['previousTotalUsd'] as num?,
        savingsUsd: (json['savingsUsd'] as num?) ?? 0,
        totalUsd: (json['totalUsd'] as num?) ?? 0,
        unpricedAccountCount: (json['unpricedAccountCount'] as num?) ?? 0,
      );
}

class TeamUsageResponseRange {
  const TeamUsageResponseRange({required this.endIso, required this.granularity, required this.startIso});

  final String endIso;
  final TelemetryTimeGranularity granularity;
  final String startIso;

  factory TeamUsageResponseRange.fromJson(Map<String, dynamic> json) => TeamUsageResponseRange(
        endIso: json['endIso'] as String,
        granularity: TelemetryTimeGranularity.fromWire(json['granularity'] as String),
        startIso: json['startIso'] as String,
      );
}

class TeamUsageResponse {
  const TeamUsageResponse({this.autoRoutingSavings, this.billedCost, required this.byUser, required this.costByModel, required this.costByProvider, required this.eventTypeStatusCounts, this.filterUserId, required this.headline, required this.impactByUser, required this.mostExpensiveRuns, required this.pipelines, required this.range, required this.scope, this.teamId, required this.tokensByModel, required this.tokensByProvider, required this.toolCategoryTotals});

  final TeamUsageResponseAutoRoutingSavings? autoRoutingSavings;
  final TeamUsageResponseBilledCost? billedCost;
  final List<TelemetryUserLeaderboardRow> byUser;
  final List<TelemetryCostBucket> costByModel;
  final List<TelemetryCostBucket> costByProvider;
  final List<TelemetryEventStatusCount> eventTypeStatusCounts;
  final String? filterUserId;
  final List<TelemetryHeadlineCard> headline;
  final List<TelemetryImpactBucket> impactByUser;
  final List<TelemetryExpensiveRun> mostExpensiveRuns;
  final List<TelemetryPipelineUsage> pipelines;
  final TeamUsageResponseRange range;
  final TelemetryUsageScope scope;
  final String? teamId;
  final List<TelemetryTokenBucket> tokensByModel;
  final List<TelemetryTokenBucket> tokensByProvider;
  final List<TelemetryToolCategoryTotal> toolCategoryTotals;

  factory TeamUsageResponse.fromJson(Map<String, dynamic> json) => TeamUsageResponse(
        autoRoutingSavings: json['autoRoutingSavings'] == null ? null : TeamUsageResponseAutoRoutingSavings.fromJson(json['autoRoutingSavings'] as Map<String, dynamic>),
        billedCost: json['billedCost'] == null ? null : TeamUsageResponseBilledCost.fromJson(json['billedCost'] as Map<String, dynamic>),
        byUser: _parseList(json['byUser'], (e) => TelemetryUserLeaderboardRow.fromJson(e as Map<String, dynamic>)),
        costByModel: _parseList(json['costByModel'], (e) => TelemetryCostBucket.fromJson(e as Map<String, dynamic>)),
        costByProvider: _parseList(json['costByProvider'], (e) => TelemetryCostBucket.fromJson(e as Map<String, dynamic>)),
        eventTypeStatusCounts: _parseList(json['eventTypeStatusCounts'], (e) => TelemetryEventStatusCount.fromJson(e as Map<String, dynamic>)),
        filterUserId: json['filterUserId'] as String?,
        headline: _parseList(json['headline'], (e) => TelemetryHeadlineCard.fromJson(e as Map<String, dynamic>)),
        impactByUser: _parseList(json['impactByUser'], (e) => TelemetryImpactBucket.fromJson(e as Map<String, dynamic>)),
        mostExpensiveRuns: _parseList(json['mostExpensiveRuns'], (e) => TelemetryExpensiveRun.fromJson(e as Map<String, dynamic>)),
        pipelines: _parseList(json['pipelines'], (e) => TelemetryPipelineUsage.fromJson(e as Map<String, dynamic>)),
        range: TeamUsageResponseRange.fromJson(json['range'] as Map<String, dynamic>),
        scope: TelemetryUsageScope.fromWire(json['scope'] as String),
        teamId: json['teamId'] as String?,
        tokensByModel: _parseList(json['tokensByModel'], (e) => TelemetryTokenBucket.fromJson(e as Map<String, dynamic>)),
        tokensByProvider: _parseList(json['tokensByProvider'], (e) => TelemetryTokenBucket.fromJson(e as Map<String, dynamic>)),
        toolCategoryTotals: _parseList(json['toolCategoryTotals'], (e) => TelemetryToolCategoryTotal.fromJson(e as Map<String, dynamic>)),
      );
}
