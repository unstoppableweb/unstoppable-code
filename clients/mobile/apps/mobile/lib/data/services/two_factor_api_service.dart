import 'package:mobile/data/models/two_factor.dart';
import 'package:mobile/data/services/api_client.dart';

enum TwoFactorFailure { invalidCode, rateLimited, needsReauth, unknown }

final class TwoFactorException implements Exception {
  const TwoFactorException(this.failure);

  final TwoFactorFailure failure;

  @override
  String toString() => 'TwoFactorException($failure)';
}

final class TwoFactorApiService {
  const TwoFactorApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<TwoFactorStatus> fetchStatus() async {
    final json = await apiClient.getJson('/api/account/auth-sources');
    return TwoFactorStatus.fromAuthSourcesJson(json);
  }

  Future<TwoFactorEnrollment> beginEnrollment({
    required String issuer,
    String? password,
  }) async {
    try {
      final json = await apiClient.postJson(
        '/api/auth/two-factor/enable',
        body: {'issuer': issuer, 'password': ?password},
      );
      return TwoFactorEnrollment.fromJson(json);
    } on ApiException catch (e) {
      throw TwoFactorException(_failureForStatus(e.statusCode));
    }
  }

  Future<void> verifyEnrollment({required String code}) async {
    try {
      await apiClient.postJson(
        '/api/auth/two-factor/verify-totp',
        body: {'code': code, 'trustDevice': false},
      );
    } on ApiException catch (e) {
      final failure = e.statusCode == 400 || e.statusCode == 401
          ? TwoFactorFailure.invalidCode
          : _failureForStatus(e.statusCode);
      throw TwoFactorException(failure);
    }
  }

  Future<void> disable({String? password}) async {
    try {
      await apiClient.postJson(
        '/api/auth/two-factor/disable',
        body: {'password': ?password},
      );
    } on ApiException catch (e) {
      throw TwoFactorException(_failureForStatus(e.statusCode));
    }
  }

  static TwoFactorFailure _failureForStatus(int statusCode) {
    if (statusCode == 429) return TwoFactorFailure.rateLimited;
    if (statusCode == 401 || statusCode == 403) {
      return TwoFactorFailure.needsReauth;
    }
    return TwoFactorFailure.unknown;
  }
}
