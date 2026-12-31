import 'package:computer_connect_core/computer_connect_core.dart';

import '../desktop/ipc.dart';
import '../desktop/relay_access.dart';
import '../protocol.dart';

const desktopRefusedMessage = 'The desktop refused the request.';

const connectionEndedMessage = 'The connection to the computer ended.';

const connectFirstMessage = 'Connect to a computer first.';

const noAnswerMessage =
    'The desktop peer did not answer. Reconnect to try again.';

const notSentMessage = 'The request could not be sent.';

const cancelledMessage = 'Connection cancelled.';

const secureConnectionMessage = 'The secure connection did not finish.';

const relayAuthenticationMessage =
    'Could not authenticate with the device relay.';

const unknownFailureMessage = 'The connection could not complete. Try again.';

const rustLocalMessages = <String, String>{
  'not_connected': connectFirstMessage,
  'send_failed': notSentMessage,
  'cancelled': cancelledMessage,
  'peer_offline': 'This computer is offline or remote access is turned off.',
  'remote_access_off':
      'This computer is offline or remote access is turned off.',
  'pairing_required': 'Pair this computer again to connect.',
  'peer_identity_changed': 'The computer identity changed.',
  'session_exists': 'This computer already has a session.',
  'pairing_declined': 'Pairing was declined or expired.',
  'protocol_changed':
      'The computer connection version changed. Reconnect to try again.',
  'unreadable_version':
      'The computer sent an unreadable connection version. '
      'Update the desktop app and try again.',
  'relay_connect': 'Could not open the device relay.',
  'relay_protocol': 'Unsupported relay protocol.',
  'relay_outdated': 'The connection service is out of date. Try again later.',
  'invalid_relay': 'Invalid relay URL.',
  'relay_closed': 'The relay disconnected.',
  'relay_auth_failed': relayAuthenticationMessage,
  'invalid_token': relayAuthenticationMessage,
  'shutdown': 'The connection ended.',
  'account_changed': 'The connection ended.',
  'identity_unreadable':
      'The saved device identity could not be read. It was preserved.',
  'handshake_failed': secureConnectionMessage,
  'handshake_timeout': secureConnectionMessage,
  'handshake_order': secureConnectionMessage,
  'peer_identity': secureConnectionMessage,
  'peer_signature': secureConnectionMessage,
};

const _contractCodes = {
  'invalid_input',
  'invalid_json',
  'invalid_surface',
  'unknown_operation',
  'native_panic',
};

const coreShutdown = CoreFailure(kind: FailureKind.local, code: 'shutdown');

const viewsEnded = CoreFailure(kind: FailureKind.ended, code: 'views_ended');

Object rustFailure(CoreFailure error) {
  switch (error.kind) {
    case FailureKind.refused:
      return DesktopIpcRefusal(
        error.message ?? desktopRefusedMessage,
        code: error.code == 'desktop_refused' ? null : error.code,
      );
    case FailureKind.notSent:
      return DesktopIpcNotSent(error.message ?? connectionEndedMessage);
    case FailureKind.timeout:
      return const DeviceLinkException(noAnswerMessage);
    case FailureKind.ended:
      return const DeviceLinkException(connectionEndedMessage);
    case FailureKind.http:
      return _httpFailure(error);
    case FailureKind.local:
      break;
  }
  if (_contractCodes.contains(error.code)) {
    return StateError('Computer connection core: ${error.code}');
  }
  return switch (error.code) {
    'account_required' => const DesktopRelayAccessException(
      403,
      code: 'personal_account_required',
    ),
    _ => DeviceLinkException(
      error.message ?? rustLocalMessages[error.code] ?? unknownFailureMessage,
    ),
  };
}

Exception _httpFailure(CoreFailure error) {
  final status = error.status;
  if (error.code == 'sign_in_required') {
    return DesktopRelayAccessException(status ?? 401, code: 'unauthorized');
  }
  if (status == 401 || status == 403 || status == 404) {
    return DesktopRelayAccessException(
      status!,
      code: error.code == 'relay_access_denied' ? null : error.code,
    );
  }
  if (error.code == 'relay_unavailable' && error.message != null) {
    return DeviceLinkException(error.message!);
  }
  return const DeviceLinkException(relayAuthenticationMessage);
}
