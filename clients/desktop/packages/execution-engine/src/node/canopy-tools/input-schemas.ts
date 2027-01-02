import { z } from 'zod/v4';

export {
  readMemoryInputSchema as readMemorySchema,
  saveMemoryInputSchema as saveMemorySchema,
  searchMemoryInputSchema as searchMemorySchema,
} from '@canopy/agent-actions/tools/memory';

export const askUserQuestionSchema = z.object({
  questions: z.array(
    z
      .object({
        control: z
          .enum(['buttons', 'select', 'text', 'textarea', 'number', 'date'])
          .optional(),
        required: z.boolean().optional(),
        placeholder: z.string().max(200).optional(),
        question: z.string().describe('The question to ask'),
        options: z
          .array(z.string())
          .describe(
            'Available options to choose from; the person can also type their own answer',
          ),
        multiSelect: z
          .boolean()
          .optional()
          .describe('Allow selecting multiple options'),
      })
      .refine((question) => {
        if (!question.control) return true;
        if (question.control === 'buttons' || question.control === 'select')
          return (
            question.options.length > 0 &&
            question.options.every((option) => option.trim().length > 0) &&
            new Set(question.options).size === question.options.length
          );
        return question.options.length === 0 && !question.multiSelect;
      }, 'Choice controls need distinct non-empty options; form fields need options: [] and no multiSelect.'),
  ),
});

export const getScriptOutputSchema = z.object({
  scriptId: z.string().describe('Script name or canonical script key'),
  repo: z
    .string()
    .optional()
    .describe(
      'Repo id/name for multi-repo projects. Use "workspace-root" for workspace-root scripts.',
    ),
  maxLines: z
    .number()
    .int()
    .positive()
    .max(2000)
    .optional()
    .describe('Maximum lines to return. Defaults to 200.'),
});

export const getGitPreferencesSchema = z.object({
  type: z
    .enum(['branch-name', 'pr-generation', 'commit-message'])
    .describe('Which Git preference type to read.'),
});

const pipelineYamlRangeSchema = z
  .object({
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive().optional(),
  })
  .refine(
    (range) => range.endLine === undefined || range.startLine <= range.endLine,
    { message: 'startLine must be less than or equal to endLine.' },
  );

const readPipelineYamlBaseSchema = z.object({
  pipelineId: z.string().describe('Pipeline id from pipeline.list.'),
  repoId: z
    .string()
    .optional()
    .describe(
      'Optional repo id/name for project-local pipeline YAML in multi-repo projects. Omit for workspace-root/default repo or user/bundled pipelines.',
    ),
  startLine: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Optional 1-based first line to include.'),
  endLine: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Optional 1-based final line to include.'),
  ranges: z
    .array(pipelineYamlRangeSchema)
    .max(20)
    .optional()
    .describe(
      'Optional explicit 1-based line ranges. When provided, ranges override startLine/endLine.',
    ),
  pattern: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional grep pattern. Regex by default; fixedString changes to literal matching.',
    ),
  fixedString: z
    .boolean()
    .optional()
    .describe(
      'Treat pattern as a literal string instead of a regular expression.',
    ),
  ignoreCase: z.boolean().optional().describe('Case-insensitive matching.'),
  invertMatch: z
    .boolean()
    .optional()
    .describe('Return lines that do not match the pattern.'),
  context: z
    .number()
    .int()
    .min(0)
    .max(200)
    .optional()
    .describe('Include this many lines before and after each match.'),
  beforeContext: z
    .number()
    .int()
    .min(0)
    .max(200)
    .optional()
    .describe(
      'Include this many lines before each match. Ignored when context is set.',
    ),
  afterContext: z
    .number()
    .int()
    .min(0)
    .max(200)
    .optional()
    .describe(
      'Include this many lines after each match. Ignored when context is set.',
    ),
  maxMatches: z
    .number()
    .int()
    .positive()
    .max(10000)
    .optional()
    .describe('Maximum matching lines to include before context expansion.'),
});

export const readPipelineYamlSchema = readPipelineYamlBaseSchema.refine(
  (input) =>
    input.endLine === undefined ||
    input.startLine === undefined ||
    input.startLine <= input.endLine,
  { message: 'startLine must be less than or equal to endLine.' },
);

const showFileAnnotationSchema = z.object({
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive().optional(),
  title: z.string().max(200).optional(),
  comment: z.string().max(10000).optional(),
});

export const showFilesSchema = z.object({
  files: z
    .array(
      z.object({
        path: z.string().min(1),
        view: z
          .unknown()
          .optional()
          .transform((value) =>
            value === 'rich' || value === 'raw' ? value : undefined,
          ),
        line: z
          .unknown()
          .optional()
          .transform((value) =>
            typeof value === 'number' && Number.isInteger(value) && value > 0
              ? value
              : undefined,
          ),
        annotations: z.array(showFileAnnotationSchema).max(50).optional(),
      }),
    )
    .min(1)
    .max(10),
});

const respondToCommentSchema = z.object({
  threadId: z.string().describe('Id of the comment thread to reply to'),
  body: z.string().describe('Reply text posted as an agent comment'),
  resolve: z
    .boolean()
    .optional()
    .describe('Mark the thread resolved after replying'),
});

const getReviewCommentsSchema = z.object({
  threadId: z
    .string()
    .optional()
    .describe(
      'Optional comment thread id. Omit to summarize all open threads.',
    ),
});

export const getFileCommentsSchema = getReviewCommentsSchema;

export const respondToFileCommentSchema = respondToCommentSchema;

export const watchCommandSchema = z
  .object({
    command: z
      .string()
      .min(1)
      .max(16 * 1024)
      .refine((value) => value.trim().length > 0, 'command must not be blank'),
    intervalSeconds: z.number().int().min(5).max(3600),
    maxAttempts: z.number().int().min(1).max(100),
    followUpInstruction: z.string().max(8000).optional(),
  })
  .strict();

export const searchChatsSchema = z.strictObject({
  query: z.string().trim().min(1).max(1000),
  limit: z.number().int().min(1).max(10).default(5),
});
export const readChatExcerptSchema = z.strictObject({
  matchId: z.string().uuid(),
});

export const setAutoArchiveSchema = z
  .object({
    enabled: z
      .boolean()
      .describe(
        'Whether this chat should be archived automatically when the active turn completes.',
      ),
  })
  .strict();

export const showVisualSchema = z.object({
  html: z.string().refine((value) => {
    const byteLength = new TextEncoder().encode(value).byteLength;
    return byteLength >= 1 && byteLength <= 512_000;
  }, 'html must contain 1 to 512,000 UTF-8 bytes.'),
  title: z.string().trim().min(1).max(120),
  height: z.number().int().min(80).max(2_000),
});

export const previewVisualSchema = z
  .object({
    html: showVisualSchema.shape.html,
    width: z.number().int().min(240).max(1_600).optional(),
    appearance: z.enum(['light', 'dark']).optional(),
  })
  .strict();
