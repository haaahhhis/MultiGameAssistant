/**
 * A program's arguments as one Windows command line, the way Node's spawn
 * builds it (libuv's quote_cmd_arg), so a script gets the same arguments in
 * the background desktop as it would here. `verbatim` arguments are joined
 * as they are (spawn's `windowsVerbatimArguments`, used for cmd.exe).
 */

/** One argument quoted for CommandLineToArgvW / the C runtime. */
export function quoteArg(arg: string): string {
  if (arg === '') return '""'
  if (!/[ \t"]/.test(arg)) return arg
  if (!/["\\]/.test(arg)) return `"${arg}"`
  let out = '"'
  let slashes = 0
  for (const ch of arg) {
    if (ch === '\\') {
      slashes++
      continue
    }
    // Backslashes before a quote are doubled, and the quote escaped; elsewhere they stay as they are.
    out += ch === '"' ? `${'\\'.repeat(slashes * 2 + 1)}"` : `${'\\'.repeat(slashes)}${ch}`
    slashes = 0
  }
  // Backslashes before the closing quote are doubled.
  return `${out}${'\\'.repeat(slashes * 2)}"`
}

export function commandLine(args: readonly string[], verbatim = false): string {
  return args.map(a => (verbatim ? a : quoteArg(a))).join(' ')
}
