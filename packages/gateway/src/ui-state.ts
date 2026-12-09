/**
 * The window's own marks (uiState@1), kept in `<dataDir>/ui-state.json`: what
 * must outlive the page's localStorage, which the desktop app loses at every
 * start (its service gets a new port, so the page a new origin).
 */
import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { UiStateValues } from '@adg/protocol'

export const UI_STATE_FILE = 'ui-state.json'

export class UiStateStore {
  readonly #file: string
  #values: UiStateValues
  /** Writes one after another, so the last change is the one on disk. */
  #writing: Promise<void> = Promise.resolve()

  constructor(dataDir: string) {
    this.#file = join(dataDir, UI_STATE_FILE)
    this.#values = readValues(this.#file)
  }

  get(): { values: UiStateValues } {
    return { values: { ...this.#values } }
  }

  async set(changes: Readonly<Record<string, string | null>>): Promise<{ values: UiStateValues }> {
    const next = { ...this.#values }
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete next[key]
      else next[key] = value
    }
    this.#values = UiStateValues.parse(next)
    const text = `${JSON.stringify(this.#values, null, 2)}\n`
    const write = this.#writing.then(async () => {
      await mkdir(join(this.#file, '..'), { recursive: true })
      await writeFile(`${this.#file}.tmp`, text)
      await rename(`${this.#file}.tmp`, this.#file)
    })
    this.#writing = write.catch(() => {})
    await write
    return this.get()
  }
}

/** The file's values; none when it is missing or not valid. */
function readValues(file: string): UiStateValues {
  try {
    const parsed = UiStateValues.safeParse(JSON.parse(readFileSync(file, 'utf8')))
    return parsed.success ? parsed.data : {}
  } catch {
    return {}
  }
}
