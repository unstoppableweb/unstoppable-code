-- CAN-6169 (plan CP-18): the accepted start of a cloud pipeline run, which
-- the run service records before it admits the run: the definition snapshot
-- it pinned, its inputs, trigger event and run owner. One nullable column on
-- an operational table that is not published to Datastream.

ALTER TABLE "web_core_operations" ADD COLUMN "start_params" JSONB;
