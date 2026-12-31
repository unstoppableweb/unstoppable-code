import 'package:flutter/services.dart';
import 'package:flutter_web_auth_2/flutter_web_auth_2.dart';

abstract interface class OAuthAuthenticator {
  Future<String?> authenticate({
    required String authorizeUrl,
    required String callbackUrl,
  });
}

final class WebAuthOAuthenticator implements OAuthAuthenticator {
  const WebAuthOAuthenticator();

  @override
  Future<String?> authenticate({
    required String authorizeUrl,
    required String callbackUrl,
  }) async {
    final callback = Uri.parse(callbackUrl);
    final options = callback.scheme == 'https'
        ? FlutterWebAuth2Options(
            httpsHost: callback.host,
            httpsPath: callback.path,
          )
        : const FlutterWebAuth2Options();
    try {
      return await FlutterWebAuth2.authenticate(
        url: authorizeUrl,
        callbackUrlScheme: callback.scheme,
        options: options,
      );
    } on PlatformException catch (error) {
      if (error.code == 'CANCELED') {
        return null;
      }
      rethrow;
    }
  }
}
