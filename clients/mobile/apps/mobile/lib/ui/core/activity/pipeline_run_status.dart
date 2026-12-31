library;

String normalizePipelineRunStatus(String status) => switch (status) {
  'failed' || 'timed_out' => 'failure',
  'completed' || 'succeeded' => 'success',
  'queued' => 'pending',
  _ => status,
};

bool isPipelineRunActive(String status) =>
    switch (normalizePipelineRunStatus(status)) {
      'pending' || 'running' || 'paused' => true,
      _ => false,
    };
