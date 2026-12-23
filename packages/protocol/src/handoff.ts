import { z } from 'zod';

/** Roles of the multi-model pipeline (planner -> coder -> reviewer) plus the read-only explainer. */
export const ModelRoleSchema = z.enum(['planner', 'coder', 'reviewer', 'explainer']);
export type ModelRole = z.infer<typeof ModelRoleSchema>;

export const LineRange = z.object({
  start: z.number().int().min(1),
  end: z.number().int().min(1),
});
export type LineRange = z.infer<typeof LineRange>;

export const PlanStep = z.object({
  id: z.number().int().min(1),
  text: z.string().max(300),
  status: z.enum(['pending', 'in_progress', 'done', 'blocked']),
});
export type PlanStep = z.infer<typeof PlanStep>;

/** Hard cap from the spec: a packet rendered for a model never exceeds this many tokens. */
export const HANDOFF_MAX_TOKENS = 1500;

/**
 * What one model hands to the next. KV caches cannot move between models, so this packet (built
 * from the agent's own state and tool logs) is the only thing the incoming model sees of the
 * previous phase; raw chat history is never forwarded.
 */
export const HandoffPacket = z.object({
  version: z.literal(1),
  from_role: ModelRoleSchema.nullable(),
  to_role: ModelRoleSchema,
  task: z.string(),
  goal: z.string(),
  plan: z.array(PlanStep),
  files_touched: z.array(
    z.object({
      path: z.string(),
      change_summary: z.string(),
      line_ranges: z.array(LineRange),
    }),
  ),
  /** Files read but not changed, so the next model knows what is already understood. */
  files_read: z.array(z.string()).default([]),
  key_symbols: z.array(z.string()),
  decisions_and_constraints: z.array(z.string()),
  open_errors: z.array(z.string()),
  last_verify_result: z
    .object({ ok: z.boolean(), command: z.string().optional(), summary: z.string() })
    .nullable(),
  /** Instruction for the incoming role (`next_instruction_for_<to_role>` in the spec). */
  next_instruction: z.string(),
  created_at: z.string(),
});
export type HandoffPacket = z.infer<typeof HandoffPacket>;

/** Free-text fields the outgoing model may fill under a JSON-schema constraint. */
export const HandoffNotes = z.object({
  decisions_and_constraints: z.array(z.string().max(240)).max(6),
  next_instruction: z.string().max(400),
});
export type HandoffNotes = z.infer<typeof HandoffNotes>;
