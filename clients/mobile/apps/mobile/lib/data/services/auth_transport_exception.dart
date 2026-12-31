import 'package:http/http.dart' as http;

final class AuthTransportException extends http.ClientException {
  AuthTransportException(
    super.message,
    super.uri, {
    required this.reachedNetwork,
    required this.errorType,
    this.code,
  });

  final bool reachedNetwork;
  final String errorType;
  final String? code;
}
