import 'dart:async';
import 'dart:convert';

import 'package:mobile/data/models/space_notification_policy.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/data/services/space_notifications_api_service.dart';

enum SpaceNotificationsFailure {
  notFound,

  staleRevision,

  deliveryInProgress,

  writesDisabled,

  rejected,

  ambiguous,
}

final class SpaceNotificationsException implements Exception {
  const SpaceNotificationsException(this.failure, {this.policy});

  final SpaceNotificationsFailure failure;
  final SpaceNotificationPolicy? policy;

  @override
  String toString() => 'SpaceNotificationsException(${failure.name})';
}

abstract interface class SpaceNotificationsRepository {
  Future<SpaceNotificationPolicy> load(String spaceId);

  Future<SpaceNotificationPolicy> save(
    String spaceId, {
    required int expectedRevision,
    required SpaceNotificationLevel? override,
  });
}

final class HttpSpaceNotificationsRepository
    implements SpaceNotificationsRepository {
  const HttpSpaceNotificationsRepository({
    required this.service,
    this.timeout = const Duration(seconds: 20),
  });

  final SpaceNotificationsApiService service;

  final Duration timeout;

  @override
  Future<SpaceNotificationPolicy> load(String spaceId) =>
      _guard(() => service.getPolicy(spaceId));

  @override
  Future<SpaceNotificationPolicy> save(
    String spaceId, {
    required int expectedRevision,
    required SpaceNotificationLevel? override,
  }) => _guard(
    () => service.setPreference(
      spaceId,
      expectedRevision: expectedRevision,
      override: override,
    ),
  );

  Future<SpaceNotificationPolicy> _guard(
    Future<SpaceNotificationPolicy?> Function() request,
  ) async {
    final SpaceNotificationPolicy? policy;
    try {
      policy = await request().timeout(timeout);
    } on ApiException catch (error) {
      throw _fromApiException(error);
    } on Exception {
      throw const SpaceNotificationsException(
        SpaceNotificationsFailure.ambiguous,
      );
    }
    if (policy == null) {
      throw const SpaceNotificationsException(
        SpaceNotificationsFailure.ambiguous,
      );
    }
    return policy;
  }

  static SpaceNotificationsException _fromApiException(ApiException error) {
    final policy = _policyFromBody(error.body);
    final failure = switch (error.statusCode) {
      403 || 404 => SpaceNotificationsFailure.notFound,
      409 => SpaceNotificationsFailure.staleRevision,
      423 => SpaceNotificationsFailure.deliveryInProgress,
      503 => SpaceNotificationsFailure.writesDisabled,
      >= 500 => SpaceNotificationsFailure.ambiguous,
      _ => SpaceNotificationsFailure.rejected,
    };
    return SpaceNotificationsException(failure, policy: policy);
  }

  static SpaceNotificationPolicy? _policyFromBody(String body) {
    try {
      final decoded = jsonDecode(body);
      if (decoded is! Map<String, dynamic>) return null;
      return SpaceNotificationPolicy.tryParse(decoded['policy']);
    } on FormatException {
      return null;
    }
  }
}

final class MockSpaceNotificationsRepository
    implements SpaceNotificationsRepository {
  MockSpaceNotificationsRepository({
    this.latency = const Duration(milliseconds: 400),
  });

  final Duration latency;

  final Map<String, SpaceNotificationPolicy> _policies = {};

  int loadCount = 0;

  int saveCount = 0;

  SpaceNotificationPolicy _policyFor(String spaceId) =>
      _policies[spaceId] ??= SpaceNotificationPolicy(
        spaceId: spaceId,
        revision: 0,
        override: null,
        writesEnabled: true,
      );

  @override
  Future<SpaceNotificationPolicy> load(String spaceId) async {
    loadCount++;
    await Future<void>.delayed(latency);
    return _policyFor(spaceId);
  }

  @override
  Future<SpaceNotificationPolicy> save(
    String spaceId, {
    required int expectedRevision,
    required SpaceNotificationLevel? override,
  }) async {
    saveCount++;
    await Future<void>.delayed(latency);
    final current = _policyFor(spaceId);
    if (current.revision != expectedRevision) {
      throw SpaceNotificationsException(
        SpaceNotificationsFailure.staleRevision,
        policy: current,
      );
    }
    return _policies[spaceId] = SpaceNotificationPolicy(
      spaceId: spaceId,
      revision: current.revision + 1,
      override: override,
      writesEnabled: current.writesEnabled,
    );
  }
}
