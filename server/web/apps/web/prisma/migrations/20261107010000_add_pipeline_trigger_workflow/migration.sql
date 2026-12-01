-- CAN-5782: pipelines may declare the `workflow` trigger. Web refuses to
-- store it until a later release (share and curated publish return 400),
-- so no row carries it yet; this only lets readers and a later writer use it.
ALTER TYPE "PipelineTriggerType" ADD VALUE 'WORKFLOW';
