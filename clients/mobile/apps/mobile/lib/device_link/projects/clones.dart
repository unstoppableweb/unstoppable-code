import 'package:computer_connect_core/computer_connect_core.dart';

export 'package:computer_connect_core/computer_connect_core.dart'
    show CloneRowView, ClonePhaseView;

abstract interface class DeviceProjectClones {
  List<CloneRowView> get clones;

  CloneRowView? get unconfirmed;

  Future<String?> add(
    String remoteUrl, {
    required bool Function() stillAllowed,
  });

  Future<bool> acknowledgeUnknown(String jobId);

  void dismiss(String jobId);

  void readBack();

  void retireListed(Set<String> projectIds);

  void setConnected(bool value);
  void dispose();
}
