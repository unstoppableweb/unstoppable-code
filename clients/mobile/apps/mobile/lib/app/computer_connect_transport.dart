import 'package:mobile/data/models/computer_recent_order.dart';
import 'package:mobile/ui/features/device_link/computer_connect/account_model.dart';
import 'package:mobile/ui/features/device_link/computer_connect/usage_model.dart';
import 'package:mobile/ui/features/live_share/live_share_ports.dart';

typedef ComputerConnectBinding = ({
  ComputerAccountModel Function() createAccount,
  ComputerUsageModel Function(ComputerAccountModel account) createUsage,
  ComputerRecentOrder orderRecents,

  LiveShareOpener openLiveShare,
});

abstract interface class ComputerConnectTransport {
  Future<void> close();

  Future<void> forgetStore();

  Future<void> signOut(String? token);

  ComputerConnectBinding bind({
    required String origin,
    required String accountId,
    required String? Function() sessionToken,
    required String? Function() twoFactorProof,
  });
}
