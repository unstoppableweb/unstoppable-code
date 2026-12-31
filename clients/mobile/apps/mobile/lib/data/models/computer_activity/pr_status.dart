import 'pr_check.dart';
import 'pr_merge_queue.dart';

class RemoteWorktreePr {
  const RemoteWorktreePr({
    this.repoId,
    this.lookupAvailable = true,
    this.prNumber,
    this.url,
    required this.state,
    this.title,
    this.baseRefName,
    this.checkStatus,
    this.checks = const [],
    this.reviewStatus,
    this.mergeReady,
    this.hasConflicts,
    this.commentCount,
    this.unresolvedReviewThreadCount,
    this.mergeQueue,
  });

  final String? repoId;

  final bool lookupAvailable;
  final int? prNumber;
  final String? url;

  factory RemoteWorktreePr.fromRemoteControl(
    Map<String, dynamic> json, {
    String? repoId,
  }) => RemoteWorktreePr(
    repoId: repoId,
    prNumber: (json['number'] as num?)?.toInt(),
    url: json['url'] as String?,
    state: json['state'] as String? ?? '',
    title: json['title'] as String?,
    baseRefName: json['baseRefName'] as String?,
    checkStatus: json['checkStatus'] as String?,
    checks: RemotePrCheck.listFromJson(json['checkDetails']),
    reviewStatus: switch (json['reviewStatus'] as String?) {
      'none' => null,
      'changes_requested' => 'changes-requested',
      final value => value,
    },
    mergeReady: json['mergeReady'] as bool?,
    hasConflicts: json['hasConflicts'] as bool?,
    commentCount: (json['commentCount'] as num?)?.toInt(),
    unresolvedReviewThreadCount: (json['unresolvedReviewThreadCount'] as num?)
        ?.toInt(),
  );

  final String state;
  final String? title;
  final String? baseRefName;

  final String? checkStatus;

  final List<RemotePrCheck> checks;

  final String? reviewStatus;

  final bool? mergeReady;
  final bool? hasConflicts;
  final int? commentCount;

  final int? unresolvedReviewThreadCount;

  final RemotePrMergeQueue? mergeQueue;

  bool get isInMergeQueue => state == 'open' && mergeQueue?.inQueue == true;

  RemoteWorktreePr inheritChecks(RemoteWorktreePr previous) {
    if (checks.isNotEmpty ||
        url == null ||
        url != previous.url ||
        state != previous.state ||
        checkStatus != previous.checkStatus) {
      return this;
    }
    return RemoteWorktreePr(
      repoId: repoId,
      lookupAvailable: lookupAvailable,
      prNumber: prNumber,
      url: url,
      state: state,
      title: title,
      baseRefName: baseRefName ?? previous.baseRefName,
      checkStatus: checkStatus,
      checks: previous.checks,
      reviewStatus: reviewStatus,
      mergeReady: mergeReady ?? previous.mergeReady,
      hasConflicts: hasConflicts,
      commentCount: commentCount,
      unresolvedReviewThreadCount: unresolvedReviewThreadCount,
      mergeQueue: mergeQueue,
    );
  }

  RemoteWorktreePr withMergeQueue(RemotePrMergeQueue? mergeQueue) =>
      RemoteWorktreePr(
        repoId: repoId,
        lookupAvailable: lookupAvailable,
        prNumber: prNumber,
        url: url,
        state: state,
        title: title,
        baseRefName: baseRefName,
        checkStatus: checkStatus,
        checks: checks,
        reviewStatus: reviewStatus,
        mergeReady: mergeReady,
        hasConflicts: hasConflicts,
        commentCount: commentCount,
        unresolvedReviewThreadCount: unresolvedReviewThreadCount,
        mergeQueue: mergeQueue,
      );
}

bool sameRemotePrStatuses(
  List<RemoteWorktreePr>? a,
  List<RemoteWorktreePr>? b,
) {
  if (identical(a, b)) return true;
  if (a == null || b == null || a.length != b.length) return false;
  for (var i = 0; i < a.length; i++) {
    final left = a[i];
    final right = b[i];
    if ((a.length > 1 && left.repoId != right.repoId) ||
        _prObservation(left) != _prObservation(right) ||
        left.checks.length != right.checks.length) {
      return false;
    }
    for (var j = 0; j < left.checks.length; j++) {
      final x = left.checks[j];
      final y = right.checks[j];
      if ((x.name, x.status, x.executionState, x.detailsUri) !=
          (y.name, y.status, y.executionState, y.detailsUri)) {
        return false;
      }
    }
  }
  return true;
}

Record _prObservation(RemoteWorktreePr pr) => (
  pr.prNumber,
  pr.url,
  pr.state,
  pr.baseRefName,
  pr.title,
  pr.checkStatus,
  pr.reviewStatus,
  pr.mergeReady,
  pr.hasConflicts,
  pr.commentCount,
  pr.unresolvedReviewThreadCount,
  pr.lookupAvailable,
  pr.mergeQueue?.inQueue,
  pr.mergeQueue?.phase,
  pr.mergeQueue?.position,
);
