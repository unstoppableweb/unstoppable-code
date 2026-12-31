import 'package:mobile/data/models/feed_sharing_status.dart';

enum FeedSharingGuidance { none, managed, offer }

FeedSharingGuidance resolveFeedSharingGuidance(FeedSharingStatus status) {
  if (status.metadata == FeedSharingState.prohibited) {
    return FeedSharingGuidance.managed;
  }
  final allowed = [
    status.metadata,
    status.plans,
    status.summaries,
  ].where((state) => state != FeedSharingState.prohibited);
  return allowed.any((state) => state != FeedSharingState.shared)
      ? FeedSharingGuidance.offer
      : FeedSharingGuidance.none;
}
