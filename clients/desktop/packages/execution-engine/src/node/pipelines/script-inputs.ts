import { BRAND } from '@canopy/brand/current';
import { templateReferences } from '@canopy/execution-engine/pipelines/expression-evaluator';
import type {
  Pipeline,
  PipelineInputDef,
  Step,
} from '@canopy/pipeline-interop/document';
import { getNormalizedTriggerInputDefs } from '@canopy/pipeline-interop/pipeline-inputs';
import { toExpressionRoot } from '@canopy/pipeline-interop/workflow-designer-trigger';
import { resolveActionRuntime } from './action-resolver';
import type { DaemonPipelineClassifierContext } from './daemon-eligibility';
import { MAX_NESTED_STEP_DEPTH } from './executor/nesting-limit';
import { normalizePipeline } from './executor/normalize-pipeline';

type ScriptInputContext = Pick<
  DaemonPipelineClassifierContext,
  'runtime' | 'repoPath' | 'packageOverlay'
>;

interface StepScope {
  readonly freeInputs: ReadonlySet<string>;
  readonly fixedMatrix: boolean;
  readonly shell: Step['shell'];
}

const FIXED_ROOTS: ReadonlySet<string> = new Set(['assets', 'job']);
const RUN_ROOTS: ReadonlySet<string> = new Set([
  'canopy',
  BRAND.internalName,
  toExpressionRoot(BRAND.internalName),
]);
const FIXED_RUN_PROPERTIES: ReadonlySet<string> = new Set([
  'event_name',
  'owner',
  'project_id',
  'task_id',
]);
const COMMAND_INPUT = /command|script/i;
const BUILTIN_ACTION = /^builtin\//;
const CMD_VARIABLE = /[%!]/;
const CODE_LOADING_VARIABLE =
  /^(PATH|PATHEXT|COMSPEC|SHELL|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|ENV|BASH_ENV|SHELLOPTS|BASHOPTS|PS4|IFS|PROMPT_COMMAND|ZDOTDIR|EDITOR|VISUAL|PAGER|LESSOPEN|LESSCLOSE|CC|CXX|CLASSPATH|MAKEFLAGS|MAKEFILES|GNUMAKEFLAGS|GO(FLAGS|ROOT|ENV|TOOLCHAIN|CACHEPROG|AUTH)|JAVA_HOME|MAVEN_(ARGS|HOME)|GRADLE_USER_HOME|BUNDLE_GEMFILE|GEM_(HOME|PATH)|RUST(DOC)?FLAGS|RUSTUP_TOOLCHAIN|.*_(OPTIONS|OPTS|ASKPASS|WRAPPER)|(LD|DYLD|GIT|PYTHON|PERL|RUBY|NODE|NPM_CONFIG|PSMODULE|BASH_FUNC|XDG_|CARGO|RUSTC|YARN).*)$/i;

function isFreeText(
  value: string,
  definition: PipelineInputDef | undefined,
): boolean {
  switch (definition?.type ?? 'string') {
    case 'number':
    case 'boolean':
    case 'choice':
      return false;
    default:
      return definition?.default === undefined || definition.default !== value;
  }
}

function carriesFreeText(value: unknown, scope: StepScope): boolean {
  if (typeof value === 'object' && value !== null)
    return Object.values(value).some((entry) => carriesFreeText(entry, scope));
  if (typeof value !== 'string') return false;
  const { freeInputs, fixedMatrix } = scope;
  const references = templateReferences(value);
  return (
    references === undefined ||
    references.some(({ root, property }) => {
      if (FIXED_ROOTS.has(root)) return false;
      if (root === 'matrix') return !fixedMatrix;
      if (property === undefined) return true;
      if (root === 'inputs') return freeInputs.has(property);
      return !(RUN_ROOTS.has(root) && FIXED_RUN_PROPERTIES.has(property));
    })
  );
}

function loadsFreeText(env: unknown, scope: StepScope): boolean {
  return (
    typeof env === 'object' &&
    env !== null &&
    Object.entries(env).some(
      ([name, value]) =>
        CODE_LOADING_VARIABLE.test(name) && carriesFreeText(value, scope),
    )
  );
}

function stepRunsFreeText(
  step: Step,
  scope: StepScope,
  context: ScriptInputContext,
  depth: number,
): boolean {
  const { target } = step;
  if (
    loadsFreeText(step.env, scope) ||
    carriesFreeText(step.working_directory, scope)
  )
    return true;
  if (target?.scope === 'directory' && carriesFreeText(target.path, scope))
    return true;
  if (
    target?.scope === 'worktree' &&
    (carriesFreeText(target.workspace_id, scope) ||
      carriesFreeText(target.worktree.id, scope))
  )
    return true;
  if (
    step.run !== undefined &&
    (carriesFreeText(step.run, scope) ||
      ((step.shell ?? scope.shell) === 'cmd' && CMD_VARIABLE.test(step.run)))
  )
    return true;
  if (step.uses === undefined) return false;

  const action = resolveActionRuntime(
    step.uses,
    context.runtime,
    context.repoPath,
    context.packageOverlay,
  );
  if (action === null) return true;
  const { runs } = action.definition;
  const free = Object.entries(step.with ?? {}).flatMap(([name, value]) =>
    carriesFreeText(value, scope) ? [name] : [],
  );
  switch (runs.using) {
    case 'composite':
      return (
        depth >= MAX_NESTED_STEP_DEPTH ||
        stepsRunFreeText(
          runs.steps,
          {
            ...scope,
            freeInputs: new Set(free),
            shell: step.shell ?? scope.shell,
          },
          context,
          depth + 1,
        )
      );
    case 'node':
    case 'python':
    case 'tsx':
      return BUILTIN_ACTION.test(step.uses)
        ? free.some((name) => COMMAND_INPUT.test(name))
        : free.length > 0;
    case 'pipeline':
      return true;
    default:
      return free.length > 0;
  }
}

function stepsRunFreeText(
  steps: readonly Step[],
  scope: StepScope,
  context: ScriptInputContext,
  depth: number,
): boolean {
  return steps.some((step) => stepRunsFreeText(step, scope, context, depth));
}

export function scriptsTakeSuppliedText(
  pipeline: Pipeline,
  supplied: Readonly<Record<string, string>>,
  context: ScriptInputContext,
): boolean {
  try {
    const normalized = normalizePipeline(pipeline);
    const definitions = getNormalizedTriggerInputDefs(normalized, 'dispatch');
    const freeInputs = new Set(
      Object.entries(supplied).flatMap(([name, value]) =>
        isFreeText(value, definitions?.[name]) ? [name] : [],
      ),
    );
    if (freeInputs.size === 0) return false;
    return Object.values(normalized.jobs).some((job) => {
      const scope: StepScope = {
        freeInputs,
        fixedMatrix: !JSON.stringify(job.strategy ?? null).includes('${{'),
        shell: undefined,
      };
      return (
        loadsFreeText(normalized.env, scope) ||
        loadsFreeText(job.env, scope) ||
        stepsRunFreeText(job.steps, scope, context, 0)
      );
    });
  } catch {
    return true;
  }
}
