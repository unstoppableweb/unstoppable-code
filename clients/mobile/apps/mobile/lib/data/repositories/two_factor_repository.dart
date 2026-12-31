import 'package:mobile/data/models/two_factor.dart';
import 'package:mobile/data/services/two_factor_api_service.dart';

abstract interface class TwoFactorRepository {
  Future<TwoFactorStatus> fetchStatus();

  Future<TwoFactorEnrollment> beginEnrollment({
    required String issuer,
    String? password,
  });

  Future<void> verifyEnrollment({required String code});

  Future<void> disable({String? password});
}

final class MockTwoFactorRepository implements TwoFactorRepository {
  MockTwoFactorRepository({
    this.validCode = '123456',
    this.latency = const Duration(milliseconds: 300),
    bool initiallyEnabled = false,
  }) : _enabled = initiallyEnabled;

  final String validCode;
  final Duration latency;
  bool _enabled;

  @override
  Future<TwoFactorStatus> fetchStatus() async {
    await Future<void>.delayed(latency);
    return TwoFactorStatus(enabled: _enabled);
  }

  @override
  Future<TwoFactorEnrollment> beginEnrollment({
    required String issuer,
    String? password,
  }) async {
    await Future<void>.delayed(latency);
    final label = issuer.trim().isEmpty ? 'Mock' : issuer.trim();
    final encodedLabel = Uri.encodeComponent(label);
    return TwoFactorEnrollment(
      otpauthUri:
          'otpauth://totp/$encodedLabel?secret=$_mockSecret&issuer=$encodedLabel',
      backupCodes: const [
        '11112222',
        '33334444',
        '55556666',
        '77778888',
        '99990000',
      ],
    );
  }

  @override
  Future<void> verifyEnrollment({required String code}) async {
    await Future<void>.delayed(latency);
    if (code.trim() != validCode) {
      throw const TwoFactorException(TwoFactorFailure.invalidCode);
    }
    _enabled = true;
  }

  @override
  Future<void> disable({String? password}) async {
    await Future<void>.delayed(latency);
    _enabled = false;
  }
}

const String _mockSecret = 'JBSWY3DPEHPK3PXP';

final class HttpTwoFactorRepository implements TwoFactorRepository {
  const HttpTwoFactorRepository({required this.service});

  final TwoFactorApiService service;

  @override
  Future<TwoFactorStatus> fetchStatus() => service.fetchStatus();

  @override
  Future<TwoFactorEnrollment> beginEnrollment({
    required String issuer,
    String? password,
  }) => service.beginEnrollment(issuer: issuer, password: password);

  @override
  Future<void> verifyEnrollment({required String code}) =>
      service.verifyEnrollment(code: code);

  @override
  Future<void> disable({String? password}) =>
      service.disable(password: password);
}
