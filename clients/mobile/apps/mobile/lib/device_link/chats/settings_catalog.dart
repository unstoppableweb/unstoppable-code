import 'package:mobile/data/models/chat_message.dart';

import 'models.dart';

abstract interface class DeviceChatSettingsCatalog {
  String? get scopeKey;
  List<ModelOption> get models;
  ProviderAvailability? get providerAvailability;
  String? get executionHarness;
  String? get modelLabel;
  String? get defaultModelId;
  String? get defaultThinkingLevel;
  bool get modelRoutingSupported;
  bool? get modelHarnessLocked;
  bool get loading;
  bool get loaded;

  Future<void> load(DeviceChatRef ref);

  Future<int> selectModel(DeviceChatRef ref, ModelOption choice);

  Future<int> selectAuto(DeviceChatRef ref);

  Future<int> patch(DeviceChatRef ref, Map<String, dynamic> patch);
}
