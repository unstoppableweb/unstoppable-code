/// The Orchestrator's name when its person gave it none. It mirrors
/// `ORCHESTRATOR_LABEL` (packages/protocol/src/ui-labels.ts), which Dart
/// can't import.
const orchestratorLabel = 'Orchestrator';

/// The Orchestrator's name on a computer (CAN-10102): the custom name its
/// hello carried, which the core already checked, else [orchestratorLabel].
/// The one place the phone falls back; "Orchestrator" stays a name it
/// answers to in search.
String orchestratorDisplayName(String? name) => name ?? orchestratorLabel;
