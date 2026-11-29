/**
 * Find MuMu's manager program: from the Windows uninstall registry (what an
 * installer records) and from the usual install locations. Read-only.
 */
import { stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Exec } from './mumu.ts'

export interface Found {
  readonly manager: string
  readonly name: string
  readonly version?: string
}

/** DisplayName substrings of MuMu installs (bare "MuMu" would also match plugins). */
const NAMES = /(mumu player|mumuplayer|netease mumu|mumu模拟器|mumu 模拟器)/i
const MANAGER = 'MuMuManager.exe'
const SUBDIRS = ['shell', 'nx_main', '']

/** Read the uninstall entries of all three hives in one PowerShell call. */
const QUERY = [
  "$roots = 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
  'Get-ItemProperty $roots -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName } |',
  'Select-Object DisplayName, DisplayVersion, InstallLocation, DisplayIcon, UninstallString | ConvertTo-Json -Compress',
].join(' ')

interface UninstallEntry {
  DisplayName?: string
  DisplayVersion?: string
  InstallLocation?: string
  DisplayIcon?: string
  UninstallString?: string
}

export async function findMuMu(exec: Exec, extraRoots: readonly string[] = defaultRoots()): Promise<Found[]> {
  const found = new Map<string, Found>()
  const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', QUERY], { timeoutMs: 30_000 })
  if (result?.code === 0 && result.stdout.trim() !== '') {
    let parsed: unknown
    try { parsed = JSON.parse(result.stdout) } catch { parsed = [] }
    const list = (Array.isArray(parsed) ? parsed : [parsed]) as UninstallEntry[]
    for (const entry of list) {
      if (entry.DisplayName === undefined || !NAMES.test(entry.DisplayName)) continue
      for (const root of rootsOf(entry)) {
        const manager = await managerUnder(root)
        if (manager !== undefined && !found.has(manager.toLowerCase())) {
          found.set(manager.toLowerCase(), { manager, name: entry.DisplayName, ...(entry.DisplayVersion === undefined ? {} : { version: entry.DisplayVersion }) })
        }
      }
    }
  }
  for (const root of extraRoots) {
    const manager = await managerUnder(root)
    if (manager !== undefined && !found.has(manager.toLowerCase())) found.set(manager.toLowerCase(), { manager, name: 'MuMu 模拟器' })
  }
  return [...found.values()]
}

/** Install directories an uninstall entry points at. */
function rootsOf(entry: UninstallEntry): string[] {
  const roots: string[] = []
  if (entry.InstallLocation !== undefined && entry.InstallLocation.trim() !== '') roots.push(entry.InstallLocation.trim())
  for (const value of [entry.DisplayIcon, entry.UninstallString]) {
    const path = /^"?([^",]+\.exe)/i.exec(value ?? '')?.[1]
    if (path !== undefined) roots.push(dirname(path), dirname(dirname(path)))
  }
  return roots
}

async function managerUnder(root: string): Promise<string | undefined> {
  for (const sub of SUBDIRS) {
    const candidate = join(root, sub, MANAGER)
    if (await stat(candidate).then(s => s.isFile(), () => false)) return candidate
  }
  return undefined
}

function defaultRoots(): string[] {
  const programFiles = [process.env['ProgramFiles'] ?? 'C:\\Program Files', 'D:\\Program Files', 'E:\\Program Files']
  return programFiles.flatMap(base => [join(base, 'Netease', 'MuMu Player 12'), join(base, 'Netease', 'MuMuPlayer-12.0'), join(base, 'Netease', 'MuMuPlayer'), join(base, 'Netease', 'MuMu')])
}

/**
 * Emulators by their running process, and the adb.exe each ships, as MAA
 * finds them (MaaWpfGui/Helper/WinAdapter.cs: `_emulatorIdDict`,
 * `_adbRelativePathDict`): for an emulator other than MuMu, or a MuMu this
 * did not find installed, adb is the emulator's own.
 */
const MUMU_ADB = ['../../../nx_main/adb.exe', '../vmonitor/bin/adb_server.exe', '../../MuMu/emulator/nemu/vmonitor/bin/adb_server.exe', 'adb.exe']

/** Relative to the process's folder (forward slashes: path.join makes them Windows ones). */
export const EMULATOR_PROCESSES: ReadonlyArray<{ readonly process: string; readonly name: string; readonly adb: readonly string[] }> = [
  { process: 'HD-Player', name: 'BlueStacks', adb: ['HD-Adb.exe', 'Engine/ProgramFiles/HD-Adb.exe'] },
  { process: 'dnplayer', name: '雷电模拟器', adb: ['adb.exe'] },
  { process: 'Nox', name: '夜神模拟器', adb: ['nox_adb.exe'] },
  { process: 'MuMuPlayer', name: 'MuMu 模拟器', adb: MUMU_ADB },
  { process: 'MuMuNxDevice', name: 'MuMu 模拟器', adb: MUMU_ADB },
  { process: 'MEmu', name: '逍遥模拟器', adb: ['adb.exe'] },
]

export interface RunningEmulator {
  readonly name: string
  readonly exe: string
  readonly adb: string
}

/** Running emulators whose adb.exe was found next to them. */
export async function findRunningEmulators(exec: Exec): Promise<RunningEmulator[]> {
  const names = EMULATOR_PROCESSES.map(e => `'${e.process}'`).join(',')
  const query = `Get-Process -Name ${names} -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object Name, Path | ConvertTo-Json -Compress`
  const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], { timeoutMs: 20_000 })
  if (result?.code !== 0 || result.stdout.trim() === '') return []
  let parsed: unknown
  try { parsed = JSON.parse(result.stdout) } catch { return [] }
  const out: RunningEmulator[] = []
  for (const p of (Array.isArray(parsed) ? parsed : [parsed]) as Array<{ Name?: string; Path?: string }>) {
    const known = EMULATOR_PROCESSES.find(e => e.process.toLowerCase() === p.Name?.toLowerCase())
    if (known === undefined || p.Path === undefined || out.some(o => o.exe === p.Path)) continue
    for (const relative of known.adb) {
      const adb = join(dirname(p.Path), relative)
      if (await stat(adb).then(s => s.isFile(), () => false)) { out.push({ name: known.name, exe: p.Path, adb }); break }
    }
  }
  return out
}
