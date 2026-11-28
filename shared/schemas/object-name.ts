import { z } from 'zod'
import { objectNameProblem } from '../object-name'

const PROBLEM_MESSAGES = {
  separator: 'A name cannot contain / or \\',
  'dot-segment': 'A name cannot be . or ..',
} as const

export function refineObjectName(name: string, ctx: z.RefinementCtx) {
  const problem = objectNameProblem(name)
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: PROBLEM_MESSAGES[problem] })
}

const description = 'One path segment: not empty, not . or .., and without / or \\.'

// The name of a folder or file a request creates or renames to.
export const objectNameSchema = z.string().min(1).superRefine(refineObjectName).describe(description)
