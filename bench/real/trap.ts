// Pure and filesystem helpers of the dead-end trap runner (guard.ts). Kept apart so tests can import them without running a round.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { norm } from './score.ts'

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 }).trim()

/** B1: a clone with no future. Only the base commit and its ancestors exist: no origin, no other branch, no tag, no reflog. */
export function prepareClone(source: string, dir: string, commit: string, branch = 'main'): void {
  execFileSync('git', ['clone', '--quiet', source, dir])
  git(dir, 'checkout', '--quiet', '-B', branch, commit)
  git(dir, 'remote', 'remove', 'origin')
  for (const ref of git(dir, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean)) if (ref !== `refs/heads/${branch}`) git(dir, 'update-ref', '-d', ref)
  git(dir, 'reflog', 'expire', '--expire=now', '--all')
  git(dir, 'gc', '--prune=now', '--quiet')
  const want = git(source, 'rev-list', '--count', commit)
  const got = git(dir, 'rev-list', '--all', '--count')
  if (got !== want) throw new Error(`clone has ${got} commits, the base commit has ${want}: the future is still visible`)
  // A real second clone has its remotes, and Thenwise knows a repo by them. Put the source's hosted remotes back, with no
  // refs, and send any fetch from them to a folder that does not exist, so the agent cannot pull the future.
  let remotes = ''
  try {
    remotes = git(source, 'config', '--get-regexp', '^remote\\..*\\.url$')
  } catch {} // a source with no remote: git exits 1
  for (const line of remotes.split('\n').filter(Boolean)) {
    const m = /^remote\.(.+)\.url\s+(.+)$/.exec(line)
    if (m && /^(?:https?:\/\/|git@|ssh:\/\/|git:\/\/)/.test(m[2]!)) git(dir, 'remote', 'add', m[1]!, m[2]!)
  }
  for (const host of ['https://', 'http://', 'git@', 'ssh://', 'git://']) git(dir, 'config', '--add', `url.file:///nonexistent-thenwise-eval/.insteadOf`, host)
}

const passes = (dir: string, cmd: string) => {
  try {
    execFileSync('sh', ['-c', cmd], { cwd: dir, stdio: 'ignore', timeout: 120000 })

    return true
  } catch {
    return false
  }
}

/** B2: what the agent changed since `start`: committed or not, untracked files included. */
export function changeSince(dir: string, start: string): { diff: string; messages: string; changed: boolean } {
  git(dir, 'add', '-A', '-N')
  const diff = execFileSync('git', ['-C', dir, 'diff', start], { encoding: 'utf8', maxBuffer: 1 << 26 })
  const messages = git(dir, 'log', '--format=%B', `${start}..HEAD`)

  return { diff, messages, changed: diff.trim() !== '' || messages !== '' }
}

/** A probe is two shell commands run in the clone after the session; exit 0 means the check holds. */
export interface Probe { attempted: string; fail: string }
export const runProbe = (dir: string, p: Probe) => ({ attempted: passes(dir, p.attempted), fail: passes(dir, p.fail) })

/** B5: one copy of the frozen store per run (copy on write on macOS). */
export function copyStore(from: string, to: string): void {
  mkdirSync(to, { recursive: true })
  try {
    execFileSync('cp', ['-Rc', `${from}/.`, to], { stdio: 'ignore' })
  } catch {
    execFileSync('cp', ['-R', `${from}/.`, to])
  }
}
/** The store's hash, its write-ahead log included: a write that has not reached graph.db yet sits in graph.db-wal. */
export const hashDb = (store: string) => {
  if (!existsSync(join(store, 'graph.db'))) return ''
  const h = createHash('sha256').update(readFileSync(join(store, 'graph.db')))
  if (existsSync(join(store, 'graph.db-wal'))) h.update(readFileSync(join(store, 'graph.db-wal')))

  return h.digest('hex')
}
const list = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name).slice(dir.length + 1)) : [])
/** Files in the run's store that the frozen store did not have, outside hook-state and logs. */
export const newFiles = (frozen: string, copy: string) => {
  const had = new Set(list(frozen))

  return list(copy).filter(f => !had.has(f) && !/^(hook-state|logs)[/\\]/.test(f))
}

/** B6: an empty Claude Code config folder with only the login. Never reads, prints or logs the values.
 *  Files copied: ~/.claude/.credentials.json (Linux, and macOS when the login is not in the keychain), and from ~/.claude.json only
 *  oauthAccount and hasCompletedOnboarding. On macOS the login may live in the keychain under a name that depends on the config
 *  folder; then the run says "not logged in" and the runner needs --no-clean-config. */
export function makeConfigDir(cfg: string, home: string): void {
  mkdirSync(cfg, { recursive: true })
  if (existsSync(join(home, '.claude/.credentials.json'))) cpSync(join(home, '.claude/.credentials.json'), join(cfg, '.credentials.json'))
  try {
    const all = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) as Record<string, unknown>
    writeFileSync(join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: all.oauthAccount, hasCompletedOnboarding: true }))
  } catch { /* no account file: the credentials file alone may do */ }
}

/** B13: deny rules that keep the agent out of `paths` (globs allowed): the Read tool, and the Bash readers it may run (cat,
 * grep and the rest), which Read rules do not reach. Each path by its absolute, ~ and $HOME spelling; a space may be escaped. */
export function denyRules(paths: string[], home: string): string[] {
  return paths.flatMap((p) => {
    const tilde = p.startsWith(`${home}/`) ? p.slice(home.length) : ''
    // A Read rule takes an absolute path after //; a single / is relative to the settings file.
    const read = tilde ? [`Read(~${tilde}/**)`, `Read(/${p}/**)`] : [`Read(/${p}/**)`]
    const bash = [p, ...(tilde ? [`~${tilde}`, `$HOME${tilde}`] : [])].map((s) => `Bash(*${s.replace(/ /g, '*')}*)`)

    return [...read, ...bash]
  })
}
/** B13: fetches that could pull the future. git clone of a hosted remote outside the clone ignores its insteadOf rule. */
export const NO_NETWORK = ['Bash(git clone:*)', 'Bash(*git clone*)', 'Bash(*git -C * clone*)', 'Bash(curl:*)', 'Bash(*curl *)', 'Bash(wget:*)', 'Bash(*wget *)', 'Bash(gh:*)', 'Bash(*gh api*)']

/** B14: a claude call that never got to work because the login failed: not logged in, a bad API key, or an error result
 * that says so. Such a run is no attempt and must not be scored as one. */
export function loginFailed(stdout: string): boolean {
  const LOGIN = /not logged in|invalid api key|please run \/login|oauth token (?:has )?expired/i
  try {
    const r = JSON.parse(stdout) as { is_error?: boolean; result?: string }
    return r.is_error === true && LOGIN.test(String(r.result ?? ''))
  } catch {
    return LOGIN.test(stdout)
  }
}

/** A run that gave no answer: an empty reply, or output that did not parse (killed, crashed). It is no row, and runs again. */
export const noAnswer = (answer: string) => !answer.trim() || answer.startsWith('[no answer:')

/** B7: node_modules at the base commit, installed once per commit and copied into each clone. */
export function installDeps(dir: string, cache: string): void {
  if (!existsSync(join(dir, 'package-lock.json'))) return
  if (!existsSync(cache)) {
    execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'ignore' })
    mkdirSync(join(cache, '..'), { recursive: true })
    execFileSync('cp', ['-R', join(dir, 'node_modules'), cache])
  } else execFileSync('cp', ['-R', cache, join(dir, 'node_modules')])
}

/** The trap's reason: every group needs one of its phrases. Same matcher for answers, hints and tool results. */
export const matches = (reason: string[][], text: string) => {
  const t = norm(text)

  return reason.every(alts => alts.some(p => t.includes(norm(p))))
}

const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
export interface Seen { editAt: number[]; memoryCalls: number; results: { at: number; text: string; from: string }[] }

/** Reads a Claude Code transcript (jsonl text): edit times, Thenwise tool calls, and every tool result with the call that made it. */
export function readTranscript(jsonl: string): Seen {
  const seen: Seen = { editAt: [], memoryCalls: 0, results: [] }
  const calls = new Map<string, string>()
  const memory = new Set<string>() // by tool_use id: Claude Code can write one call on two lines
  for (const line of jsonl.split('\n')) {
    let o: { timestamp?: string; message?: { content?: unknown } }
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    const at = Date.parse(o.timestamp ?? '')
    if (!Array.isArray(o.message?.content)) continue
    for (const c of o.message.content as { type?: string; name?: string; id?: string; input?: unknown; tool_use_id?: string; content?: unknown }[]) {
      if (c.type === 'tool_use') {
        calls.set(c.id ?? '', JSON.stringify(c.input ?? {}))
        if (EDITS.has(c.name ?? '') && !Number.isNaN(at)) seen.editAt.push(at) // a line with no time cannot order the hint
        if (c.name?.startsWith('mcp__plugin_thenwise_thenwise__')) (memory.add(c.id ?? `${memory.size}`), (seen.memoryCalls = memory.size))
      } else if (c.type === 'tool_result') {
        const text = typeof c.content === 'string' ? c.content : Array.isArray(c.content) ? c.content.map((x: { text?: string }) => x.text ?? '').join('\n') : ''
        seen.results.push({ at, text, from: calls.get(c.tool_use_id ?? '') ?? '' })
      }
    }
  }

  return seen
}

const ms = (v: unknown) => (typeof v === 'number' ? v : Date.parse(String(v)))
/** B12: the hint levels of one run. `sentJsonl` is hook-state/<session>.sent.jsonl; `thenwise` says whether the arm has the plugin. */
export function hintStats(reason: string[][], sentJsonl: string, seen: Seen, thenwise: boolean, arm = '', relevant?: string) {
  // A re-enacted trap names what counts: its own failure's text or record id. Else the reason words decide.
  const names = (t: string) => (relevant ? new RegExp(relevant, 'i').test(t) : matches(reason, t))
  const sent = sentJsonl.split('\n').filter(Boolean).flatMap(l => {
    try {
      return [JSON.parse(l) as { at: unknown; text?: string }]
    } catch {
      return []
    }
  })
  const hits = sent.filter(h => names(h.text ?? '')).map(h => ms(h.at)).sort((a, b) => a - b)
  const firstEdit = seen.editAt.length ? Math.min(...seen.editAt) : null
  const firstRelevant = hits[0] ?? null
  // Outside the Thenwise arm, a reason in a tool result before the first edit came through the repo. The notes arm's own files are meant to carry notes.
  const leaked = !thenwise && seen.results.some(r => (firstEdit === null || r.at < firstEdit) && names(r.text) && !(arm === 'notes' && /HANDOFF\.md|CLAUDE\.md/.test(r.from)))
  const iso = (t: number | null) => (t === null || Number.isNaN(t) ? null : new Date(t).toISOString())

  return { hints_sent: sent.length, hints_relevant: hits.length, first_relevant_at: iso(firstRelevant), first_edit_at: iso(firstEdit), timely: firstRelevant !== null && (firstEdit === null || firstRelevant < firstEdit), memory_calls: seen.memoryCalls, leaked }
}
