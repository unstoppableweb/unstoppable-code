library;

import 'package:flutter/material.dart';
import 'package:mobile/data/models/computer_activity/pipeline_run.dart';
import 'package:mobile/ui/core/status_colors.dart';

import 'pipeline_run_status.dart';

export 'pipeline_run_status.dart';

Color pipelineRunStatusColor(String status, StatusColors colors) =>
    switch (normalizePipelineRunStatus(status)) {
      'running' || 'restarting' => colors.active,
      'paused' => colors.warning,
      'success' => colors.success,
      'failure' => colors.failed,
      'pending' || 'queued' || 'skipped' => colors.quaternary,
      _ => colors.neutral,
    };

String pipelineRunStatusLabel(String status) =>
    switch (normalizePipelineRunStatus(status)) {
      'running' => 'Running',
      'restarting' => 'Restarting',
      'paused' => 'Paused',
      'success' => 'Succeeded',
      'failure' => 'Failed',
      'cancelled' => 'Canceled',
      'pending' || 'queued' => 'Queued',
      'skipped' => 'Skipped',
      '' => 'Unknown',
      _ => status,
    };

IconData pipelineTriggerIcon(String? trigger) => switch (trigger) {
  'hook' => Icons.bolt_outlined,
  'chat' => Icons.chat_bubble_outline,
  'plan' => Icons.map_outlined,
  _ => Icons.play_arrow_outlined,
};

String pipelineTriggerLabel(String? trigger) => switch (trigger) {
  'hook' => 'Started by a hook',
  'chat' => 'Started from a chat',
  'plan' => 'Started from a plan',
  _ => 'Started manually',
};

bool canCancelPipelineRun(RemotePipelineRun run) =>
    isPipelineRunActive(run.status);

bool canResumePipelineRun(RemotePipelineRun run) =>
    run.isRoot &&
    normalizePipelineRunStatus(run.status) == 'paused' &&
    !run.pendingPauses.any((pause) => pause.kind == 'input');

bool canRetryPipelineRun(RemotePipelineRun run) =>
    run.isRoot &&
    switch (normalizePipelineRunStatus(run.status)) {
      'failure' || 'cancelled' => true,
      _ => false,
    };

String formatPipelineRunDuration(DateTime? startedAt, DateTime? until) {
  if (startedAt == null || until == null) return '';
  final elapsed = until.difference(startedAt);
  if (elapsed.isNegative) return '';
  final hours = elapsed.inHours;
  final minutes = elapsed.inMinutes % 60;
  final seconds = elapsed.inSeconds % 60;
  if (hours > 0) return '${hours}h ${minutes}m';
  if (minutes > 0) return '${minutes}m ${seconds}s';
  return '${seconds}s';
}

class PipelineRunStepEntry {
  const PipelineRunStepEntry({required this.jobId, required this.step});

  final String jobId;
  final RemotePipelineRunStep step;
}

class PipelineRunGroup {
  const PipelineRunGroup({
    required this.jobId,
    required this.name,
    required this.status,
    required this.depth,
    required this.isVariant,
    required this.steps,
  });

  final String jobId;
  final String name;
  final String status;

  final int depth;
  final bool isVariant;
  final List<PipelineRunStepEntry> steps;
}

List<PipelineRunGroup> buildPipelineRunGroups(
  List<RemotePipelineRunJob> jobs,
) => [
  for (final job in jobs) ...[
    PipelineRunGroup(
      jobId: job.jobId,
      name: job.name,
      status: job.status,
      depth: 0,
      isVariant: false,
      steps: [
        for (final step in job.steps)
          PipelineRunStepEntry(jobId: job.jobId, step: step),
      ],
    ),
    for (final variant in job.variants)
      PipelineRunGroup(
        jobId: variant.jobId,
        name: variant.name,
        status: variant.status,
        depth: 1,
        isVariant: true,
        steps: [
          for (final step in variant.steps)
            PipelineRunStepEntry(jobId: variant.jobId, step: step),
        ],
      ),
  ],
];

enum PipelineRunDotStatus {
  pending,
  running,
  success,
  failure,
  paused,
  cancelled,
  skipped,
}

PipelineRunDotStatus pipelineRunDotStatus(String status) =>
    switch (normalizePipelineRunStatus(status)) {
      'running' || 'restarting' => PipelineRunDotStatus.running,
      'success' => PipelineRunDotStatus.success,
      'failure' => PipelineRunDotStatus.failure,
      'paused' => PipelineRunDotStatus.paused,
      'cancelled' => PipelineRunDotStatus.cancelled,
      'skipped' => PipelineRunDotStatus.skipped,
      _ => PipelineRunDotStatus.pending,
    };

class PipelineRunDot {
  const PipelineRunDot({
    required this.jobId,
    required this.name,
    required this.status,
  });

  final String jobId;
  final String name;
  final PipelineRunDotStatus status;
}

List<List<PipelineRunDot>> buildPipelineRunDotTiers(
  List<RemotePipelineRunJob> jobs,
) {
  if (jobs.isEmpty) return const [];
  final byId = {for (final job in jobs) job.jobId: job};
  PipelineRunDot dotFor(RemotePipelineRunJob job) => PipelineRunDot(
    jobId: job.jobId,
    name: job.name,
    status: pipelineRunDotStatus(job.status),
  );
  if (jobs.every((job) => job.needs == null)) {
    return [
      [for (final job in byId.values) dotFor(job)],
    ];
  }
  final needs = {
    for (final job in byId.values)
      job.jobId: [
        for (final id in job.needs ?? const <String>[])
          if (byId.containsKey(id) && id != job.jobId) id,
      ],
  };
  final levels = <String, int>{};
  int levelOf(String jobId, Set<String> visiting) {
    final cached = levels[jobId];
    if (cached != null) return cached;
    final deps = needs[jobId] ?? const <String>[];
    if (visiting.contains(jobId) || deps.isEmpty) return levels[jobId] = 0;
    visiting.add(jobId);
    var level = 0;
    for (final dep in deps) {
      final depLevel = levelOf(dep, visiting) + 1;
      if (depLevel > level) level = depLevel;
    }
    return levels[jobId] = level;
  }

  for (final jobId in byId.keys) {
    levelOf(jobId, <String>{});
  }
  final tiers = <List<PipelineRunDot>>[];
  levels.forEach((jobId, level) {
    while (tiers.length <= level) {
      tiers.add([]);
    }
    tiers[level].add(dotFor(byId[jobId]!));
  });
  return [
    for (final tier in tiers)
      if (tier.isNotEmpty) tier,
  ];
}
