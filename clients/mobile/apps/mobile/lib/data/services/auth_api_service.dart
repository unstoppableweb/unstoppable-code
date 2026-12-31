import 'package:mobile/data/models/apple_native_result.dart';
import 'package:mobile/data/models/auth_user.dart';
import 'package:mobile/data/services/api_client.dart';

final class MobileOAuthTokenResult {
  const MobileOAuthTokenResult({required this.token, this.twoFactorProof});

  final String token;
  final String? twoFactorProof;
}

final class AuthApiService {
  const AuthApiService({required this.apiClient});

  final ApiClient apiClient;

  Future<AuthUser?> currentUser() async {
    final json = await apiClient.getNullableJson(
      '/api/auth/get-session',
      retryTransient: false,
    );
    if (json == null) return null;
    final user = json['user'];
    if (user is! Map<String, dynamic> ||
        user['id'] is! String ||
        (user['id'] as String).isEmpty) {
      throw const FormatException('Malformed session response');
    }
    return AuthUser.fromJson(user);
  }

  Future<void> signOut() async {
    await apiClient.postJson('/api/auth/sign-out');
  }

  Future<MobileOAuthTokenResult> exchangeOAuthCode({
    required String code,
    required String codeVerifier,
  }) async {
    final json = await apiClient.postJson(
      '/api/mobile/oauth-token',
      body: {'code': code, 'code_verifier': codeVerifier},
    );
    final token = json['token'];
    if (token is! String || token.isEmpty) {
      throw const ApiException(
        statusCode: 500,
        body: 'Malformed oauth-token response: missing token',
      );
    }
    final proof = json['twoFactorProof'];
    return MobileOAuthTokenResult(
      token: token,
      twoFactorProof: proof is String && proof.isNotEmpty ? proof : null,
    );
  }

  Future<String> verifyTwoFactor({
    required String challenge,
    required String verifier,
    required String code,
  }) async {
    final json = await apiClient.postJson(
      '/api/mobile/two-factor/verify',
      body: {'challenge': challenge, 'code': code, 'code_verifier': verifier},
    );
    final exchangeCode = json['code'];
    if (exchangeCode is! String || exchangeCode.isEmpty) {
      throw const ApiException(
        statusCode: 500,
        body: 'Malformed two-factor verify response: missing code',
      );
    }
    return exchangeCode;
  }

  Future<AppleNativeResult> appleNativeSignIn({
    required String identityToken,
    required String nonce,
    required String codeChallenge,
    String? name,
  }) async {
    final json = await apiClient.postJson(
      '/api/mobile/oauth-apple-native',
      body: {
        'identity_token': identityToken,
        'nonce': nonce,
        'code_challenge': codeChallenge,
        'name': ?name,
      },
    );
    final code = json['code'];
    if (code is String && code.isNotEmpty) {
      return AppleNativeCode(code);
    }
    final challenge = json['challenge'];
    if (json['two_factor_required'] == true &&
        challenge is String &&
        challenge.isNotEmpty) {
      return AppleNativeTwoFactor(challenge);
    }
    throw const ApiException(
      statusCode: 500,
      body: 'Malformed oauth-apple-native response: missing code/challenge',
    );
  }
}
