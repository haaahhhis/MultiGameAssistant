/**
 * @adg/protocol — the only contract between the dsh host and any UI.
 *
 * Zod schemas are the single source: TypeScript types come from `z.infer`,
 * other languages generate from the exported JSON Schema
 * (`pnpm --filter @adg/protocol run schema`).
 */
export * from './events.ts'
export * from './methods.ts'
export * from './jsonrpc.ts'
export * from './scripts.ts'
export * from './runs.ts'
export * from './guard.ts'
export * from './emulators.ts'
export * from './backdesk.ts'
export * from './packs.ts'
export * from './monitor.ts'
export * from './notify.ts'
export * from './pipelines.ts'
export * from './intervene.ts'
export * from './live-control.ts'
export * from './games.ts'
export * from './permissions.ts'
export * from './questions.ts'
export * from './instances.ts'
export * from './skills.ts'
export * from './skillhub.ts'
export * from './persona.ts'
export * from './usage.ts'
export * from './efforts.ts'
export * from './compaction.ts'
export * from './ui-state.ts'
export * from './memory.ts'
export * from './mask.ts'
export * from './tools.ts'
export * from './commands.ts'
export * from './github-link.ts'
export * from './handoff-notes.ts'
export * from './update-rule.ts'
