import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';

abstract final class Pkce {
  static final Random _random = Random.secure();

  static String generateCodeVerifier() {
    final bytes = List<int>.generate(32, (_) => _random.nextInt(256));
    return base64Url.encode(bytes).replaceAll('=', '');
  }

  static String deriveCodeChallenge(String verifier) {
    final digest = sha256.convert(utf8.encode(verifier));
    return base64Url.encode(digest.bytes).replaceAll('=', '');
  }

  static String sha256Hex(String input) =>
      sha256.convert(utf8.encode(input)).toString();
}
