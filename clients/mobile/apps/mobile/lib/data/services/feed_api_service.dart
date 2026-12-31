import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/feed_sharing_status.dart';
import 'package:mobile/data/protocol/generated/feed.dart';
import 'package:mobile/data/services/api_client.dart';

final class FeedApiService {
  const FeedApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<FeedPageResponse> fetchFeed({
    required String orgId,
    String? cursor,
    int? limit,
    List<FeedItemType>? types,
    String? query,
    String? actorId,
  }) async {
    final trimmed = query?.trim();
    final trimmedActorId = actorId?.trim();
    final params = <String, String>{
      if (limit != null) 'limit': '$limit',
      'cursor': ?cursor,
      if (types != null && types.isNotEmpty)
        'types': types.map((t) => t.wire).join(','),
      if (trimmed != null && trimmed.isNotEmpty) 'q': trimmed,
      if (trimmedActorId != null && trimmedActorId.isNotEmpty)
        'actorId': trimmedActorId,
    };

    final json = await apiClient.getJson(
      '/api/account/organizations/$orgId/feed',
      query: params.isEmpty ? null : params,
    );

    final page = FeedPageResponse.fromJson(json);
    final received = (json['items'] as List<dynamic>?)?.length ?? 0;
    final skipped = received - page.items.length;
    if (skipped > 0) {
      debugPrint(
        'Activity skipped $skipped of $received feed items it cannot read.',
      );
    }
    return page;
  }

  Future<FeedSharingStatus> fetchSharingStatus({required String orgId}) async {
    final json = await apiClient.getJson(
      '/api/account/organizations/$orgId/data-sharing',
    );
    return FeedSharingStatus.fromJson(json);
  }
}
