/**
 * Running one command line in the window: shared by the agents' live control
 * (pilot.ts) and the live mode (mode.ts). A click is not made where the thing
 * was in the picture the model saw, but where it has gone since; gone or
 * changed: no click.
 */
import type { Device } from './helper.ts'
import type { Command } from './lines.ts'

/** The picture a command's places are in. */
export interface Seen {
  /** The helper's clock when it was taken. */
  readonly at: number
  readonly width: number
  readonly height: number
}

/** The picture's pixels for 0–1000. */
const pixels = (seen: Seen, x: number, y: number) => ({ x: Math.min(seen.width - 1, Math.round(x / 1000 * seen.width)), y: Math.min(seen.height - 1, Math.round(y / 1000 * seen.height)) })

/**
 * @param sleep ends early when the control is over or stopped.
 * @returns runs one command; `false`: it sent no input (what was there is gone, or the command is none).
 */
export function hands(device: Device, sleep: (ms: number) => Promise<void>): (command: Command, seen: Seen) => Promise<boolean> {
  /** Where the thing at this place of the picture is now; undefined: gone. */
  const follow = async (seen: Seen, x: number, y: number) => {
    const from = pixels(seen, x, y)
    try {
      const now = await device.track(seen.at, from.x, from.y)
      return now.found && now.x !== undefined && now.y !== undefined ? { x: now.x, y: now.y } : undefined
    } catch {
      // The frame is no longer there (the window changed size since): what the model saw does not hold any more.
      return undefined
    }
  }

  return async (command, seen) => {
    switch (command.op) {
      case 'click': {
        const place = await follow(seen, command.x, command.y)
        if (place === undefined) return false
        await device.click(place.x, place.y, command.right, command.times)
        return true
      }
      case 'drag': {
        const a = await follow(seen, command.x1, command.y1)
        if (a === undefined) return false
        const b = pixels(seen, command.x2, command.y2)
        await device.drag(a.x, a.y, b.x, b.y, command.ms)
        return true
      }
      // Down the page is a negative wheel movement.
      case 'scroll': { const p = pixels(seen, command.x, command.y); await device.scroll(p.x, p.y, -command.amount); return true }
      case 'key': await device.keyDown(command.keys); await sleep(60); await device.keyUp(command.keys); return true
      case 'hold': await device.keyDown(command.keys); await sleep(command.ms); await device.keyUp(command.keys); return true
      case 'down': await device.keyDown(command.keys); return true
      case 'up': await device.keyUp(command.keys); return true
      case 'turn': await device.move(command.dx, command.dy); return true
      default: return false
    }
  }
}
