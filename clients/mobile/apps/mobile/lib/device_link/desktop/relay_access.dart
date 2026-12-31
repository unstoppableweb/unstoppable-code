import '../protocol.dart';

final class DesktopRelayAccessException extends DeviceLinkException {
  const DesktopRelayAccessException(this.statusCode, {this.code})
    : super(
        'Connection access is unavailable. Try again or check your account.',
      );
  final int statusCode;

  final String? code;

  bool get entitlementDenied => code == 'entitlement_denied';
}
