enum FeedSharingState {
  shared,
  private,
  unknown,
  prohibited;

  static FeedSharingState fromWire(Object? value) => switch (value) {
    'shared' => shared,
    'private' => private,
    'prohibited' => prohibited,
    _ => unknown,
  };
}

final class FeedSharingStatus {
  const FeedSharingStatus({
    required this.metadata,
    required this.plans,
    required this.summaries,
  });

  factory FeedSharingStatus.fromJson(Map<String, dynamic> json) {
    final scopes = json['scopes'] as Map<String, dynamic>? ?? const {};
    return FeedSharingStatus(
      metadata: FeedSharingState.fromWire(scopes['metadata']),
      plans: FeedSharingState.fromWire(scopes['plans']),
      summaries: FeedSharingState.fromWire(scopes['summaries']),
    );
  }

  final FeedSharingState metadata;
  final FeedSharingState plans;

  final FeedSharingState summaries;
}
