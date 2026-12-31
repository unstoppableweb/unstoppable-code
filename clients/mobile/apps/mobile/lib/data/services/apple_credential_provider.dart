import 'package:sign_in_with_apple/sign_in_with_apple.dart';

class AppleCredential {
  const AppleCredential({
    required this.identityToken,
    this.fullName,
    this.email,
  });

  final String identityToken;
  final String? fullName;
  final String? email;
}

abstract class AppleCredentialProvider {
  Future<AppleCredential?> getCredential({required String nonce});
}

class SignInWithAppleCredentialProvider implements AppleCredentialProvider {
  const SignInWithAppleCredentialProvider();

  @override
  Future<AppleCredential?> getCredential({required String nonce}) async {
    try {
      final cred = await SignInWithApple.getAppleIDCredential(
        scopes: const [
          AppleIDAuthorizationScopes.email,
          AppleIDAuthorizationScopes.fullName,
        ],
        nonce: nonce,
      );
      final token = cred.identityToken;
      if (token == null) return null;
      final name = [
        cred.givenName,
        cred.familyName,
      ].where((p) => p != null && p.isNotEmpty).join(' ').trim();
      return AppleCredential(
        identityToken: token,
        fullName: name.isEmpty ? null : name,
        email: cred.email,
      );
    } on SignInWithAppleAuthorizationException catch (e) {
      if (e.code == AuthorizationErrorCode.canceled) return null;
      rethrow;
    }
  }
}
