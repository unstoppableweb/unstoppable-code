library;

import 'package:mobile/data/models/computer_activity/pr_merge_queue.dart';
import 'package:mobile/data/models/computer_activity/pr_status.dart';

String? mergeQueuePhaseLabel(RemotePrMergeQueuePhase? phase) => switch (phase) {
  RemotePrMergeQueuePhase.queued => 'Waiting in queue',
  RemotePrMergeQueuePhase.awaitingChecks => 'Awaiting queue checks',
  RemotePrMergeQueuePhase.mergeable => 'Queue checks passed',
  RemotePrMergeQueuePhase.locked => 'Locked for merge',
  RemotePrMergeQueuePhase.unmergeable => "Can't merge from queue",
  RemotePrMergeQueuePhase.unknown || null => null,
};

RemotePrMergeQueue? worktreeRowMergeQueue(List<RemoteWorktreePr> statuses) {
  final open = statuses.where(
    (pr) => pr.state == 'open' || pr.state == 'draft',
  );
  if (open.isEmpty || !open.every((pr) => pr.isInMergeQueue)) return null;
  return statuses.length == 1
      ? open.single.mergeQueue
      : const RemotePrMergeQueue(inQueue: true);
}

String mergeQueueBadgeLabel(RemotePrMergeQueue queue) =>
    queue.position == null ? 'Queued' : 'Queued #${queue.position}';

String mergeQueueSemanticsLabel(RemotePrMergeQueue queue) {
  final position = queue.position == null
      ? 'In merge queue'
      : 'In merge queue, position ${queue.position}';
  final phase = mergeQueuePhaseLabel(queue.phase);
  return phase == null ? position : '$position. $phase';
}

String? mergeQueueDetail(RemotePrMergeQueue queue) {
  final parts = [
    if (queue.position case final position?) 'Position #$position',
    ?mergeQueuePhaseLabel(queue.phase),
  ];
  return parts.isEmpty ? null : parts.join(' · ');
}

RemotePrMergeQueue? mergeQueueForActionPr(
  RemoteWorktreePr pr,
  List<RemoteWorktreePr> rowStatuses,
) {
  if (pr.state != 'open') return null;
  final row = rowStatuses.where((row) => isSameRemotePr(pr, row)).firstOrNull;
  return row != null && row.isInMergeQueue ? row.mergeQueue : null;
}

String? mergeEnqueuedMessage(Map<String, dynamic> result) {
  final repos = result['mergedRepos'];
  if (repos is! List) return null;
  final enqueued = [
    for (final repo in repos)
      if (repo case {'status': 'enqueued', 'prNumber': final num number})
        (number: number.toInt(), position: repo['queuePosition']),
  ];
  if (enqueued.length > 1) {
    return 'Added ${enqueued.length} pull requests to the merge queue.';
  }
  return switch (enqueued.firstOrNull) {
    null => null,
    (:final number, position: final num position) =>
      'Added #$number to the merge queue (position ${position.toInt()}).',
    (:final number, position: _) => 'Added #$number to the merge queue.',
  };
}
