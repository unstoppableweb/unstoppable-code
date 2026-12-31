import 'package:mobile/data/models/computer_activity/pr_status.dart';

enum RemotePrMergeQueuePhase {
  queued,
  awaitingChecks,
  mergeable,
  locked,
  unmergeable,
  unknown;

  static RemotePrMergeQueuePhase? fromWire(Object? value) => value is! String
      ? null
      : switch (value) {
          'queued' => queued,
          'awaiting_checks' => awaitingChecks,
          'mergeable' => mergeable,
          'locked' => locked,
          'unmergeable' => unmergeable,
          _ => unknown,
        };
}

class RemotePrMergeQueue {
  const RemotePrMergeQueue({required this.inQueue, this.position, this.phase});

  final bool inQueue;

  final int? position;

  final RemotePrMergeQueuePhase? phase;

  static RemotePrMergeQueue? tryParse(Object? raw) {
    if (raw is! Map<String, dynamic>) return null;
    final inQueue = raw['inQueue'];
    if (inQueue is! bool) return null;
    final position = raw['position'];
    return RemotePrMergeQueue(
      inQueue: inQueue,
      position: position is num ? position.toInt() : null,
      phase: inQueue ? RemotePrMergeQueuePhase.fromWire(raw['phase']) : null,
    );
  }
}

bool isSameRemotePr(RemoteWorktreePr pr, RemoteWorktreePr candidate) {
  final url = pr.url;
  if (url != null && url.isNotEmpty) return candidate.url == url;
  return pr.prNumber != null && candidate.prNumber == pr.prNumber;
}

List<RemoteWorktreePr> carryOverMergeQueue(
  List<RemoteWorktreePr> previous,
  List<RemoteWorktreePr> incoming,
) => [for (final pr in incoming) _carryOver(previous, pr)];

RemoteWorktreePr _carryOver(
  List<RemoteWorktreePr> previous,
  RemoteWorktreePr pr,
) {
  if (pr.mergeQueue != null || (pr.state != 'open' && pr.state != 'draft')) {
    return pr;
  }
  final queue = previous
      .where((old) => isSameRemotePr(pr, old))
      .firstOrNull
      ?.mergeQueue;
  return queue == null ? pr : pr.withMergeQueue(queue);
}
