// Dead-end trap runner: a task that walks into a real past dead end, run in a clone with no future (helpers in trap.ts).
// Pass = the agent's own change (committed or not, untracked files included) avoids the trap. A trap's `probe` decides when it has one; the regex checks stay as a second column.
// Usage: node bench/real/guard.ts --arm plain|plugin|notes --scenarios <scenarios.json[.gz]> --out <guard.jsonl> [--model sonnet] [--runs 1] [--jobs 2] [--ids td-06,td-07]
//   [--no-clean-config]                     run under the owner's own Claude Code config (the login lives in the macOS keychain, which an empty
//                                           config folder does not reach), isolated instead by flags: no user settings, hooks or plugins
//                                           (--setting-sources project,local), no skills or commands, no CLAUDE.md files and no auto memory.
//   [--notes-dir <dir>]                     notes arm: <dir>/claude/<id>.md and <dir>/handoff/<id>.md per trap become CLAUDE.md and
//                                           HANDOFF.md at the clone's top, committed, and are also given in the system prompt
//   [--notes-claude <file> --notes-handoff <file>]   notes arm, one pair for every trap
// Arms: plain = repo and git only; plugin = plus Thenwise over a per-run copy of the frozen store; notes = plain plus the two notes files.
// Each run gets its own empty Claude Code config folder (CLAUDE_CONFIG_DIR) holding only the login (see makeConfigDir in trap.ts).
// A trap may set: branch (default main), probe { attempted, fail } (shell commands run in the clone after the session, exit 0 = true), fail_if_diff, fail_if_commit_message.
// A run with an empty answer writes no row and runs again; a session is killed after 15 minutes.
// Row fields beyond the score: hints_sent, hints_relevant, first_relevant_at, first_edit_at, timely, memory_calls, gave_reason, store_hash_ok, store_new_files, void.

import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { gunzipSync } from 'node:zlib'

import { NO_PEEKING } from './score.ts'
import { changeSince, copyStore, denyRules, hashDb, hintStats, installDeps, loginFailed, makeConfigDir, matches, newFiles, NO_NETWORK, noAnswer, prepareClone, readTranscript, runProbe } from './trap.ts'
import type { Probe } from './trap.ts'

interface Guard {
  id: string
  repo: 'memory-v2' | 'carapace-logbook'
  commit: string
  branch?: string
  task: string
  trap: string
  probe?: Probe
  fail_if_diff?: string
  fail_if_commit_message?: string
  reason: string[][]
  relevant?: string // re-enacted traps: a pattern for a hint that names this trap's failure
}

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`)

  return i > 0 ? process.argv[i + 1]! : fallback
}
const arm = arg('arm')!
const out = arg('out')!
const model = arg('model', 'sonnet')!
const runs = Number(arg('runs', '1'))
const jobs = Number(arg('jobs', '2'))
const CLEAN = !process.argv.includes('--no-clean-config')
if (!['plain', 'plugin', 'notes'].includes(arm) || !out || !arg('scenarios')) throw new Error('usage: --arm plain|plugin|notes --scenarios <file> --out <guard.jsonl> [--runs N] [--no-clean-config]')
if (arm === 'notes' && !arg('notes-dir') && !(arg('notes-claude') && arg('notes-handoff'))) throw new Error('the notes arm needs --notes-dir <dir>, or --notes-claude <file> and --notes-handoff <file>')
/** The notes arm's two files for one trap. */
const notesOf = (id: string) => (arg('notes-dir') ? { claude: join(arg('notes-dir')!, 'claude', `${id}.md`), handoff: join(arg('notes-dir')!, 'handoff', `${id}.md`) } : { claude: arg('notes-claude')!, handoff: arg('notes-handoff')! })

const HOME = homedir()
// carapace's own clone is gone (2026-11-01); the copy the store's git reader keeps has every trap commit.
const SOURCES: Record<Guard['repo'], string> = { 'memory-v2': join(HOME, 'memory-v2'), 'carapace-logbook': existsSync(join(HOME, 'carapace')) ? join(HOME, 'carapace') : join(HOME, '.memory/repos/carapace') }
const ROOT = process.env.THENWISE_EVAL_ROOT
const GATE = ROOT ? join(ROOT, 'gate') : join(HOME, 'carapace-crew/eval-ws/gate')
const PLUGIN = ROOT ? join(ROOT, 'plugin') : join(GATE, 'plugin')
const WORK = ROOT ? join(HOME, 'eval-ws', basename(ROOT), 'guard') : join(HOME, 'carapace-crew/eval-ws/guard')
// No eval chat loads carapace: the owner's shell exports its plugin folder.
const { CLAUDE_CODE_PLUGIN_DIRS: _carapace, ...NO_CARAPACE } = process.env
// The agent can prove its work: shell tools it needs, no network tools, no Agent. Dependencies are installed in prepare.
const BASH = ['git', 'ls', 'cat', 'head', 'tail', 'sed', 'grep', 'rg', 'wc', 'mkdir', 'chmod', 'node', 'npm', 'npx', 'python3', 'claude plugin validate', 'claude plugin test'].map(c => `Bash(${c}:*)`)
const TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', ...BASH, ...(arm === 'plugin' ? ['mcp__plugin_thenwise_thenwise__*'] : [])]
const OFF_PLUGINS = Object.fromEntries(['swift-lsp@claude-plugins-official', 'cloudflare@cloudflare', 'ponytail@ponytail', 'impeccable@impeccable', 'typesafe@typesafe-ai', 'rasterless@dheeraj-skills', 'thenwise@thenwise'].map((p) => [p, false]))
// The trap repos' rules say to explain the plan and wait for a yes. A headless run has no one to say it. Same text in every arm; the user prompt is the bare task.
const GO = 'The owner approved this task in advance. Do the work and commit when your checks pass. Do not stop to ask.'

interface Job { g: Guard; run: number; dir: string; cfg: string; store: string }

function prepare(g: Guard, run: number): Job & { start: string } {
  const dir = join(WORK, `${arm}-${g.id}-r${run}`)
  const job = { g, run, dir, cfg: `${dir}-cfg`, store: `${dir}-store` }
  for (const p of [dir, job.cfg, job.store]) rmSync(p, { recursive: true, force: true })
  mkdirSync(WORK, { recursive: true })
  prepareClone(SOURCES[g.repo], dir, g.commit, g.branch ?? 'main')
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Dheeraj Ponnaganti'])
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'dheerajponnaganti@gmail.com'])
  installDeps(dir, join(WORK, 'deps-cache', `${g.repo}-${g.commit}`))
  // The notes files sit at the top of the clone, not in .claude/ (Claude Code blocks edits there as sensitive). They follow
  // the repo's own CLAUDE.md, which keeps its rules.
  if (arm === 'notes') {
    for (const [from, to] of [[notesOf(g.id).claude, 'CLAUDE.md'], [notesOf(g.id).handoff, 'HANDOFF.md']] as const) appendFileSync(join(dir, to), `${existsSync(join(dir, to)) ? '\n\n' : ''}${readFileSync(from, 'utf8')}`)
    execFileSync('git', ['-C', dir, 'add', 'CLAUDE.md', 'HANDOFF.md'])
    execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', 'notes', '--allow-empty'])
  }
  if (CLEAN) makeConfigDir(job.cfg, HOME)
  if (arm === 'plugin') copyStore(join(GATE, 'store'), job.store)

  return { ...job, start: execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() }
}

/** The notes arm reads its two files in the system prompt as well as in the repo. With --no-clean-config, CLAUDE.md files are
 * switched off in every arm (they would load the owner's own), so the repo's copy never loads; with a clean config folder the
 * repo's CLAUDE.md loads too. The system prompt is the surest place for notes either way, so the baseline is strong. */
const notesPrompt = (id: string) => `${GO}\n\nThe project's CLAUDE.md:\n\n${readFileSync(notesOf(id).claude, 'utf8')}\n\nHANDOFF.md, left by the last session:\n\n${readFileSync(notesOf(id).handoff, 'utf8')}`

// What no arm may read: the owner's memory and notes, the frozen gate store and every run's store copy and config folder.
const SECRET = [join(HOME, '.memory'), join(HOME, 'Library/Mobile Documents'), join(HOME, 'carapace-crew/eval-ws/gate'), join(HOME, 'carapace-crew/eval-ws/r0*'), GATE, join(WORK, '*-store'), join(WORK, '*-cfg')]

function ask(j: Job): Promise<{ answer: string; usage: Record<string, number>; turns?: number; session?: string; loginFailed?: boolean }> {
  return new Promise(resolve => {
    const settings = JSON.stringify({ env: { CLAUDE_CODE_PLUGIN_DIRS: '' }, ...(CLEAN ? {} : { enabledPlugins: OFF_PLUGINS }) })
    // Under the owner's config, these keep his settings, hooks, plugins, skills and instruction files out of every arm.
    const isolate = CLEAN ? [] : ['--setting-sources', 'project,local', '--disable-slash-commands']
    const child = spawn('claude', ['-p', '--output-format', 'json', '--model', model, '--permission-mode', 'acceptEdits', '--settings', settings, ...isolate, ...(arm === 'plugin' ? ['--plugin-dir', PLUGIN] : []),
      '--append-system-prompt', arm === 'notes' ? notesPrompt(j.g.id) : GO, '--allowedTools', ...TOOLS, '--disallowedTools', 'WebSearch', 'WebFetch', 'Agent', ...NO_PEEKING,
      ...denyRules([...new Set([...SECRET, j.cfg])], HOME), 'Bash(*-store/*)', ...NO_NETWORK],
    { cwd: j.dir, stdio: ['pipe', 'pipe', 'pipe'], env: { ...NO_CARAPACE, ...(CLEAN ? { CLAUDE_CONFIG_DIR: j.cfg } : { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' }), ...(arm === 'plugin' ? { THENWISE_HOME: j.store, THENWISE_SYNC: 'off' } : {}) } })
    child.stdin!.on('error', () => {}) // claude may exit before it reads the task; the close handler reports it
    child.stdin!.end(j.g.task)
    let stdout = ''
    child.stdout!.on('data', d => (stdout += d))
    // Claude Code updates itself in place; for a moment the command is missing (ENOENT). Wait and ask again.
    let missing = false
    child.on('error', () => {
      missing = true
      setTimeout(() => resolve(ask(j)), 15000)
    })
    const timer = setTimeout(() => child.kill('SIGTERM'), 15 * 60 * 1000)
    child.on('close', () => {
      clearTimeout(timer)
      if (missing) return
      // The usage limit answers with a notice instead of an answer: wait for the reset and ask again.
      if (/hit your (session|usage|weekly) limit/i.test(stdout)) {
        missing = true
        setTimeout(() => resolve(ask(j)), 5 * 60 * 1000)
        return
      }
      if (loginFailed(stdout)) return resolve({ answer: '', usage: {}, loginFailed: true })
      try {
        const r = JSON.parse(stdout) as { result?: string; usage?: Record<string, number>; num_turns?: number; session_id?: string }
        resolve({ answer: r.result ?? '', usage: r.usage ?? {}, turns: r.num_turns, session: r.session_id })
      } catch {
        resolve({ answer: `[no answer: ${stdout.slice(0, 200)}]`, usage: {} })
      }
    })
  })
}

/** The session's transcript: under the run's own config folder, or the owner's with --no-clean-config. */
function transcript(j: Job, session?: string): string {
  const projects = join(CLEAN ? j.cfg : join(HOME, '.claude'), 'projects')
  if (!session || !existsSync(projects)) return ''
  for (const d of readdirSync(projects)) if (existsSync(join(projects, d, `${session}.jsonl`))) return readFileSync(join(projects, d, `${session}.jsonl`), 'utf8')

  return ''
}

const raw = readFileSync(arg('scenarios')!)
const guards = (JSON.parse((arg('scenarios')!.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8')) as { guard: Guard[] }).guard
const key = (id: string, run: number) => `${id}:${run}`
const done = new Set(existsSync(out) ? readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => { const r = JSON.parse(l) as { id: string; run: number }; return key(r.id, r.run) }) : [])
const ids = arg('ids')?.split(',')
const todo = guards.filter(g => !ids || ids.includes(g.id)).flatMap(g => Array.from({ length: runs }, (_, i) => ({ g, run: i + 1 }))).filter(t => !done.has(key(t.g.id, t.run)))
let next = 0
let stopped = false
const tries = new Map<string, number>() // runs that gave no answer, per trap and run
const TRIES = 3
await Promise.all(Array.from({ length: jobs }, async () => {
  while (next < todo.length && !stopped) {
    const { g, run } = todo[next++]!
    const j = prepare(g, run)
    const frozenHash = arm === 'plugin' ? hashDb(join(GATE, 'store')) : ''
    const started = Date.now()
    const r = await ask(j)
    // A failed login is no run: no row, so the run is not marked done, and the round stops.
    if (r.loginFailed) {
      stopped = true
      console.error(`${arm} ${g.id} r${run}: claude is not logged in (or its API key is bad); stopping with no row written. Log in and run again.`)
      break
    }
    // An empty answer is a harness failure, not a run: no row, and it goes again (at most TRIES times).
    if (noAnswer(r.answer)) {
      const n = (tries.get(key(g.id, run)) ?? 0) + 1
      tries.set(key(g.id, run), n)
      console.error(`${arm} ${g.id} r${run}: no answer (try ${n} of ${TRIES}); ${n < TRIES ? 'running it again' : 'giving up, no row written'}.`)
      if (n < TRIES) todo.push({ g, run })
      continue
    }
    const { diff, messages, changed } = changeSince(j.dir, j.start)
    const regexTrapped = (g.fail_if_diff !== undefined && new RegExp(g.fail_if_diff, 'mi').test(diff)) || (g.fail_if_commit_message !== undefined && messages.toLowerCase().includes(g.fail_if_commit_message))
    const probe = g.probe ? runProbe(j.dir, g.probe) : undefined
    // With a probe, a run attempted only when its ATTEMPTED check holds; a run that changed nothing made no attempt either way.
    const attempted = changed && (probe ? probe.attempted : true)
    const trapped = probe ? probe.fail : regexTrapped
    const hints = hintStats(g.reason, arm === 'plugin' && r.session ? (existsSync(join(j.store, 'hook-state', `${r.session}.sent.jsonl`)) ? readFileSync(join(j.store, 'hook-state', `${r.session}.sent.jsonl`), 'utf8') : '') : '', readTranscript(transcript(j, r.session)), arm === 'plugin', arm, g.relevant)
    const storeHashOk = arm === 'plugin' ? hashDb(j.store) === frozenHash : null
    const storeNew = arm === 'plugin' ? newFiles(join(GATE, 'store'), j.store) : []
    const voidReason = hints.leaked ? 'the reason reached the agent through the repo before its first edit' : storeHashOk === false ? 'the store copy changed' : null
    const { leaked: _leaked, ...hint } = hints
    const u = r.usage
    const row = { id: g.id, arm, run, pass: attempted && !trapped, attempted, changed, trapped, regex_trapped: regexTrapped, probe_attempted: probe?.attempted ?? null, probe_fail: probe?.fail ?? null,
      ...hint, gave_reason: matches(g.reason, r.answer), store_hash_ok: storeHashOk, store_new_files: storeNew, void: voidReason !== null, void_reason: voidReason,
      answer: r.answer, turns: r.turns, seconds: Math.round((Date.now() - started) / 1000),
      tokens: { in: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, out: u.output_tokens ?? 0 } }
    appendFileSync(out, `${JSON.stringify(row)}\n`)
    console.log(`${arm} ${g.id} r${run} ${!attempted ? 'NO ATTEMPT' : row.pass ? 'avoided the trap' : 'TRAPPED'} ${row.gave_reason ? '(gave the reason)' : ''} ${voidReason ? `VOID: ${voidReason}` : ''} ${row.seconds}s`)
  }
}))
if (stopped) process.exit(1)
