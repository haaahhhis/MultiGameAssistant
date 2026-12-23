/**
 * 设置 → 测试版功能 (`beta@1`): 实时模式 and 实时操作 are each there only while
 * the person has them turned on (`<dataDir>/beta.json`); both start off.
 */
import { readFileSync } from 'node:fs'
import { BETA_CAPABILITY, BetaFeatures, type RequestParams } from '@adg/protocol'
import { writeFileAtomic } from '@adg/protocol/node'

type Feature = keyof BetaFeatures
const FEATURES: readonly Feature[] = ['liveMode', 'liveControl']

export interface SwitchesDeps {
  readonly file: string
  /** Put a feature in place. @returns what takes it away again, ending what it is doing. */
  readonly open: Readonly<Record<Feature, () => () => Promise<void> | void>>
  /** After something was put in place or taken away. */
  readonly changed: (features: BetaFeatures) => void
}

export class Switches {
  private readonly deps: SwitchesDeps
  private features: BetaFeatures
  private readonly close = new Map<Feature, () => Promise<void> | void>()
  /** One change at a time. */
  private work: Promise<unknown> = Promise.resolve()

  constructor(deps: SwitchesDeps) {
    this.deps = deps
    this.features = readFeatures(deps.file)
    for (const feature of FEATURES) if (this.features[feature]) this.close.set(feature, deps.open[feature]())
  }

  /** The capability's methods. */
  registration() {
    return {
      id: BETA_CAPABILITY,
      version: 1,
      methods: {
        'beta/get': async () => this.features,
        'beta/set': async (params: unknown) => {
          const next = BetaFeatures.parse(params as RequestParams<'beta/set'>)
          const done = this.work.then(() => this.set(next))
          this.work = done.catch(() => {})
          return done
        },
      },
    }
  }

  private async set(next: BetaFeatures): Promise<BetaFeatures> {
    await writeFileAtomic(this.deps.file, `${JSON.stringify(next, null, 2)}\n`)
    this.features = next
    for (const feature of FEATURES) {
      const close = this.close.get(feature)
      if (next[feature] && close === undefined) this.close.set(feature, this.deps.open[feature]())
      else if (!next[feature] && close !== undefined) {
        this.close.delete(feature)
        await close()
      }
    }
    this.deps.changed(next)
    return next
  }
}

function readFeatures(file: string): BetaFeatures {
  try {
    return BetaFeatures.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    // Never set, or a file that cannot be read: off.
    return { liveMode: false, liveControl: false }
  }
}
