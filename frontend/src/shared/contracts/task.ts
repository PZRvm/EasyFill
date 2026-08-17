import { z } from 'zod'
import { easyFillErrorSchema } from '../errors'
import { reportSummarySchema, validationIssueSchema } from './report'

export const fieldStatusSchema = z.enum(['Confirmed', 'Inferred', 'Missing', 'Conflict'])
export const taskStatusSchema = z.enum([
  'pending_analysis',
  'analyzing',
  'retrieving',
  'awaiting_user_input',
  'awaiting_confirmation',
  'filling',
  'validating',
  'completed',
  'failed'
])

export const evidenceSchema = z
  .object({
    kind: z.enum(['fact', 'document_unit', 'user_input']),
    refId: z.string().min(1),
    fileId: z.string().min(1).optional(),
    fileName: z.string().min(1).optional(),
    location: z.string().min(1).optional(),
    excerpt: z.string().optional()
  })
  .strict()

export const candidateSchema = z
  .object({
    value: z.string(),
    evidence: z.array(evidenceSchema),
    confidence: z.number().min(0).max(1).optional()
  })
  .strict()

export const fieldDecisionSchema = z
  .object({
    fieldId: z.string().min(1),
    label: z.string().min(1),
    required: z.boolean(),
    status: fieldStatusSchema,
    candidates: z.array(candidateSchema),
    finalValue: z.string().optional(),
    selectedCandidateIndex: z.number().int().nonnegative().optional(),
    userModified: z.boolean(),
    requiresReview: z.boolean(),
    inferenceReason: z.string().optional()
  })
  .strict()

export const providerBindingSchema = z
  .object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    adapterVersion: z.string().min(1)
  })
  .strict()

export const formFieldSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    semanticType: z.string().min(1).optional(),
    sheet: z.string().min(1),
    targetRange: z.string().min(1),
    dataType: z.enum(['string', 'number', 'date', 'boolean']),
    required: z.boolean(),
    maxLength: z.number().int().positive().optional(),
    format: z.string().min(1).optional(),
    existingValue: z.string().optional(),
    generative: z.boolean()
  })
  .strict()

export const formSchemaSchema = z
  .object({
    taskId: z.string().min(1),
    workbookName: z.string().min(1),
    fields: z.array(formFieldSchema),
    unrecognizedRegions: z.array(
      z.object({ sheet: z.string(), range: z.string(), reason: z.string() }).strict()
    )
  })
  .strict()

export const analysisStepSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    status: z.enum(['pending', 'running', 'completed', 'failed'])
  })
  .strict()

export const fillReportSchema = reportSummarySchema
  .extend({
    taskId: z.string().min(1),
    fields: z.array(fieldDecisionSchema),
    issues: z.array(validationIssueSchema)
  })
  .strict()

export const taskArtifactSchema = z
  .object({
    artifactId: z.string().min(1),
    version: z.number().int().positive(),
    fileName: z.string().min(1),
    createdAt: z.string().datetime()
  })
  .strict()

export const taskActivitySchema = z
  .object({
    activityId: z.string().min(1),
    action: z.enum([
      'review_saved',
      'review_reopened',
      'result_generated',
      'exported',
      'writeback'
    ]),
    summary: z.string().min(1),
    fieldId: z.string().min(1).optional(),
    createdAt: z.string().datetime()
  })
  .strict()

export const fillTaskStateSchema = z
  .object({
    taskId: z.string().min(1),
    userId: z.string().min(1),
    name: z.string().min(1),
    status: taskStatusSchema,
    providerBinding: providerBindingSchema,
    originalFileName: z.string().min(1),
    progress: z.number().min(0).max(100),
    steps: z.array(analysisStepSchema),
    formSchema: formSchemaSchema.optional(),
    decisions: z.array(fieldDecisionSchema),
    validationIssues: z.array(validationIssueSchema),
    report: fillReportSchema.optional(),
    outputFileName: z.string().min(1).optional(),
    artifacts: z.array(taskArtifactSchema).optional(),
    activities: z.array(taskActivitySchema).optional(),
    writebackFieldIds: z.array(z.string().min(1)).optional(),
    error: easyFillErrorSchema.optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime()
  })
  .strict()

export const createTaskInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    fileName: z
      .string()
      .trim()
      .regex(/\.xlsx$/i, '仅支持 .xlsx 文件'),
    sizeBytes: z.number().int().positive()
  })
  .strict()

export const reviewDecisionInputSchema = z
  .object({
    fieldId: z.string().min(1),
    action: z.enum(['accept', 'select_candidate', 'manual_input', 'keep_empty']),
    candidateIndex: z.number().int().nonnegative().optional(),
    value: z.string().optional()
  })
  .strict()
  .superRefine((decision, context) => {
    if (decision.action === 'select_candidate' && decision.candidateIndex === undefined) {
      context.addIssue({ code: 'custom', message: '选择候选值时必须提供候选索引' })
    }
    if (decision.action === 'manual_input' && decision.value === undefined) {
      context.addIssue({ code: 'custom', message: '手动填写时必须提供字段值' })
    }
  })

export const reviewInputSchema = z
  .object({ decisions: z.array(reviewDecisionInputSchema).min(1) })
  .strict()

export const taskIdInputSchema = z.object({ taskId: z.string().min(1) }).strict()
export const submitReviewInputSchema = z
  .object({ taskId: z.string().min(1), review: reviewInputSchema })
  .strict()

export const writebackTaskInputSchema = z
  .object({
    taskId: z.string().min(1),
    fieldIds: z.array(z.string().min(1))
  })
  .strict()

export type FieldStatus = z.infer<typeof fieldStatusSchema>
export type TaskStatus = z.infer<typeof taskStatusSchema>
export type Evidence = z.infer<typeof evidenceSchema>
export type Candidate = z.infer<typeof candidateSchema>
export type FieldDecision = z.infer<typeof fieldDecisionSchema>
export type AnalysisStep = z.infer<typeof analysisStepSchema>
export type FillReport = z.infer<typeof fillReportSchema>
export type FillTaskState = z.infer<typeof fillTaskStateSchema>
export type TaskArtifact = z.infer<typeof taskArtifactSchema>
export type TaskActivity = z.infer<typeof taskActivitySchema>
export type CreateTaskInput = z.infer<typeof createTaskInputSchema>
export type ReviewDecisionInput = z.infer<typeof reviewDecisionInputSchema>
export type ReviewInput = z.infer<typeof reviewInputSchema>
export type TaskIdInput = z.infer<typeof taskIdInputSchema>
export type SubmitReviewInput = z.infer<typeof submitReviewInputSchema>
export type WritebackTaskInput = z.infer<typeof writebackTaskInputSchema>
