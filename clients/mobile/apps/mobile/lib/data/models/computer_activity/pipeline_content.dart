library;

sealed class RemotePipelineContentSource {
  const RemotePipelineContentSource();

  Map<String, Object> toJson();
}

final class RemotePipelineStepOutputSource extends RemotePipelineContentSource {
  const RemotePipelineStepOutputSource({
    required this.jobId,
    required this.stepId,
  });

  final String jobId;
  final String stepId;

  @override
  Map<String, Object> toJson() => {
    'kind': 'step_output',
    'jobId': jobId,
    'stepId': stepId,
  };
}

final class RemotePipelineReportSource extends RemotePipelineContentSource {
  const RemotePipelineReportSource();

  @override
  Map<String, Object> toJson() => {'kind': 'report'};
}

typedef PipelineContentChunk = ({bool markdown, String text});
