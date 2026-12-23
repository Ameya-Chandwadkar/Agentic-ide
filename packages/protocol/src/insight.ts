import { z } from 'zod';

/** A place in the workspace an insight refers to; the UI opens it in the editor. */
export const InsightLocation = z.object({
  path: z.string(),
  start_line: z.number().int().min(1).optional(),
  end_line: z.number().int().min(1).optional(),
});
export type InsightLocation = z.infer<typeof InsightLocation>;

/** What the small explainer model must produce (JSON-schema constrained). */
export const InsightModelOutput = z.object({
  where: z.array(InsightLocation).max(4),
  what: z.string().max(300),
  how: z.string().max(300),
  why: z.string().max(300),
});
export type InsightModelOutput = z.infer<typeof InsightModelOutput>;

export const InsightEntry = InsightModelOutput.extend({
  id: z.number().int().min(1),
  at: z.string(),
  /** `model`: written by the explainer model. `fallback`: built from the diff when the model was unavailable or too slow. */
  source: z.enum(['model', 'fallback', 'on_demand']),
  /** Event that triggered it, e.g. `diff_proposed`, `verify`, `command`. */
  trigger: z.string(),
  /** Agent step the explanation belongs to. */
  step: z.number().int().min(0).optional(),
  model: z.string().optional(),
});
export type InsightEntry = z.infer<typeof InsightEntry>;
