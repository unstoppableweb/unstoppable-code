import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart' as core;
import 'package:mobile/data/models/computer_activity/pipeline_content.dart';
import 'package:mobile/data/models/computer_activity/pipeline_dispatch.dart';
import 'package:mobile/data/models/computer_activity/pipeline_run.dart';
import 'package:mobile/device_link/chats/models.dart';
import 'package:mobile/device_link/chats/state.dart';

import 'package:mobile/ui/core/pipelines/pipeline_input_form.dart';

abstract interface class ComputerPipelines {
  Stream<void> get updates;
  bool get connected;

  List<RemotePipelineRun> runs(DeviceChatRef ref);
  List<RemotePipelineDescriptor> pipelines(DeviceChatRef ref);
  RemotePipelineRun? run(DeviceChatRef ref, String id);

  String? error(DeviceChatRef ref, [String? id]);
  bool pending(DeviceChatRef ref, String id);
  RemotePipelineRunAction? pendingAction(DeviceChatRef ref, String id);
  String? actionError(DeviceChatRef ref, String id);
  void clearActionError(DeviceChatRef ref, String id);

  String errorMessage(Object error);

  void Function() watch(DeviceChatRef ref);
  Future<void> load(DeviceChatRef ref);
  Future<RemotePipelineRun?> get(DeviceChatRef ref, String id);
  Future<void> log(DeviceChatRef ref, String id, String jobId, String stepId);
  void clearLogSelection(DeviceChatRef ref, String id);
  Future<void> control(
    DeviceChatRef ref,
    String id,
    RemotePipelineRunAction action,
  );
  Future<RemotePipelineDispatchForm> form(
    DeviceChatRef ref,
    String pipelineId, {
    required RemotePipelineOrigin origin,
  });

  PipelineFormRules formRules(
    RemotePipelineDispatchForm form,
    Map<String, String> values,
  );

  Future<String> start(
    DeviceChatRef ref,
    String pipelineId,
    Map<String, String> inputs, {
    required RemotePipelineOrigin origin,
  });
  Future<List<PipelineContentChunk>> content(
    DeviceChatRef ref,
    String id,
    RemotePipelineContentSource source,
  );

  ComputerPipelineChatActivity chatActivity();

  ComputerWorkDrawer workDrawer();

  Future<void> dispose();
}

typedef ComputerRunPanels = ({
  Map<String, List<RemotePipelineRun>> turns,
  String? latest,
});

abstract interface class ComputerPipelineChatActivity {
  void update({required DeviceChatRef? ref, required bool online});

  ComputerRunPanels panels(DeviceChatRef? ref);
  void dispose();
}

abstract interface class ComputerWorkDrawer {
  Stream<void> get updates;
  void update(DeviceChatState chat, {required bool online, bool ready = true});
  core.WorkDrawerView get state;
  bool busy(String id);
  Future<void> retry();
  Future<void> act(
    core.WorkItemView item, {
    core.WorkAction? action,
    bool notifySubscriber = false,
  });
  Future<void> dispose();
}
