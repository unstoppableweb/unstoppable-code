import 'package:mobile/data/models/live_share.dart';
import 'package:mobile/data/services/api_client.dart';

final class LiveShareApiService {
  const LiveShareApiService({required this.apiClient});

  final ApiClient apiClient;

  static const _maxPages = 4;

  Future<List<SharedLiveShare>> sharedWithMe() async {
    final shares = <SharedLiveShare>[];
    String? cursor;
    for (var page = 0; page < _maxPages; page++) {
      final json = await apiClient.getJson(
        '/api/v1/live-share/shared-with-me',
        query: cursor == null ? null : {'cursor': cursor},
      );
      final rows = json['shares'];
      if (rows is List) {
        shares.addAll(rows.map(SharedLiveShare.fromJson).nonNulls);
      }
      final next = json['nextCursor'];
      if (next is! String) break;
      cursor = next;
    }
    return shares;
  }
}
