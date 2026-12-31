import 'dart:async';

import 'package:mobile/data/models/feedback_report.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/data/services/feedback_report_api_service.dart';

abstract interface class FeedbackReportRepository {
  Future<FeedbackReportResult> submit({
    required FeedbackReportType type,
    required String description,
    required Map<String, dynamic> context,
  });
}

final class HttpFeedbackReportRepository implements FeedbackReportRepository {
  const HttpFeedbackReportRepository({
    required this.service,
    this.requestTimeout = const Duration(seconds: 30),
  });

  final FeedbackReportApiService service;

  final Duration requestTimeout;

  @override
  Future<FeedbackReportResult> submit({
    required FeedbackReportType type,
    required String description,
    required Map<String, dynamic> context,
  }) => service
      .submit(type: type, description: description, context: context)
      .timeout(requestTimeout);
}

final class MockFeedbackReportRepository implements FeedbackReportRepository {
  MockFeedbackReportRepository({
    this.latency = const Duration(milliseconds: 300),
    this.failSubmits = false,
  });

  final Duration latency;

  bool failSubmits;

  @override
  Future<FeedbackReportResult> submit({
    required FeedbackReportType type,
    required String description,
    required Map<String, dynamic> context,
  }) async {
    await Future<void>.delayed(latency);
    if (failSubmits) {
      throw const ApiException(statusCode: 503, body: '{}');
    }
    return const FeedbackReportResult(
      issueIdentifier: 'CAN-0000',
      issueUrl: 'https://example.invalid',
    );
  }
}

final class LiveConfigFeedbackReportRepository
    implements FeedbackReportRepository {
  LiveConfigFeedbackReportRepository({
    required this.isConfigured,
    required this.http,
    required this.mock,
  });

  final bool Function() isConfigured;

  final FeedbackReportRepository http;
  final FeedbackReportRepository mock;

  @override
  Future<FeedbackReportResult> submit({
    required FeedbackReportType type,
    required String description,
    required Map<String, dynamic> context,
  }) => (isConfigured() ? http : mock).submit(
    type: type,
    description: description,
    context: context,
  );
}
