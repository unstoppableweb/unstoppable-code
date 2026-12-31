import 'package:mobile/data/models/turn_feedback.dart';
import 'package:mobile/data/services/api_client.dart';

final class TurnFeedbackApiService {
  const TurnFeedbackApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<TurnFeedbackSummary> rate({
    required String clientUserMessageId,
    required String clientChatId,
    required TurnFeedbackRating rating,
    String? provider,
    String? model,
    String? chatMode,
    String? appVersion,
    String? eventType,
  }) async {
    final body = <String, dynamic>{
      'clientUserMessageId': clientUserMessageId,
      'clientChatId': clientChatId,
      'rating': turnFeedbackRatingWire(rating),
      'provider': ?provider,
      'model': ?model,
      'chatMode': ?chatMode,
      'appVersion': ?appVersion,
      'eventType': ?eventType,
    };
    final json = await apiClient.postJson('/api/v1/feedback/turns', body: body);
    return TurnFeedbackSummary.fromJson(json);
  }

  Future<void> attachDetail({
    required String feedbackId,
    TurnFeedbackReason? reason,
    String? comment,
  }) async {
    await apiClient.patchJson(
      '/api/v1/feedback/turns/${Uri.encodeComponent(feedbackId)}',
      body: <String, dynamic>{
        if (reason != null) 'reason': turnFeedbackReasonWire(reason),
        if (comment != null && comment.isNotEmpty) 'comment': comment,
      },
    );
  }

  Future<void> clear(String feedbackId) => apiClient.delete(
    '/api/v1/feedback/turns/${Uri.encodeComponent(feedbackId)}',
  );

  Future<List<TurnFeedbackSummary>> listForChat(String clientChatId) async {
    final json = await apiClient.getJson(
      '/api/v1/feedback/turns',
      query: <String, String>{'clientChatId': clientChatId},
    );
    final rows = json['feedback'];
    if (rows is! List) return const <TurnFeedbackSummary>[];
    final summaries = <TurnFeedbackSummary>[];
    for (final row in rows) {
      if (row is! Map<String, dynamic>) continue;
      try {
        summaries.add(TurnFeedbackSummary.fromJson(row));
      } on FormatException {
        continue;
      }
    }
    return summaries;
  }
}
