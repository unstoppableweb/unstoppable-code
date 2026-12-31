import 'package:computer_connect_core/computer_connect_core.dart';

bool proxiedPageMayNavigate(Uri url, {required bool mainFrame}) {
  final scheme = url.scheme.toLowerCase();
  if (scheme == 'http' || scheme == 'https') return url.host.isNotEmpty;
  if (scheme == 'about') return mainFrame ? url.path == 'blank' : true;
  return !mainFrame && (scheme == 'data' || scheme == 'blob');
}

bool proxiedPageAnswersChallenge({
  required String host,
  required String? realm,
  required int previousFailures,
  required LiveShareProxyView proxy,
}) =>
    host == proxy.host &&
    realm == proxy.realm &&
    previousFailures < proxiedPageChallengeTries;

const proxiedPageChallengeTries = 3;

const proxiedPageNoWebRtcScript = '''
(() => {
  for (const name of [
    'RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel',
    'RTCRtpSender', 'RTCRtpReceiver', 'RTCIceCandidate',
    'RTCSessionDescription', 'RTCRtpTransceiver',
  ]) {
    try {
      Object.defineProperty(window, name, {
        value: undefined, writable: false, configurable: false,
      });
    } catch (_) {}
  }
})();
''';
