import 'package:mobile/ui/core/widgets/computer_status_dot.dart';
import '../computer_link_model.dart';

export 'package:mobile/ui/core/widgets/computer_status_dot.dart';

ComputerLinkStatus computerLinkStatus({
  required DesktopLinkPhase? phase,
  required bool offline,
}) {
  if (offline) return ComputerLinkStatus.offline;
  return switch (phase) {
    DesktopLinkPhase.connected => ComputerLinkStatus.connected,
    DesktopLinkPhase.connecting ||
    DesktopLinkPhase.pairing ||
    DesktopLinkPhase.reconnecting => ComputerLinkStatus.connecting,
    DesktopLinkPhase.disconnected ||
    DesktopLinkPhase.failed ||
    null => ComputerLinkStatus.notConnected,
  };
}
