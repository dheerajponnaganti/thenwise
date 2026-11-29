import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

import { cap, runHook, trimTrace } from '../src/hooks/hook.ts'
import { takeLock } from '../src/ingest/lock.ts'
import { readLog } from '../src/core/log.ts'
import { tempDir, writeGraph } from './mcp-fixture.ts'

const cli = resolve('src/cli.ts')
const withStore = () => {
  const dir = tempDir()
  writeGraph(dir)

  return { dir, cli }
}
// An empty projects folder keeps the background sync away from any real history.
const emptyConfig = (dir: string) => writeFileSync(join(dir, 'config.json'), JSON.stringify({ exclude_projects: ['*'] }))
// The hook messages from the structured log, one per line. Logging is on here: these tests read it.
delete process.env.THENWISE_LOG
const logOf = (dir: string) => readLog(dir).filter((e) => e.msg).map((e) => e.msg).join('\n')
const wait = async (ok: () => boolean, ms = 8000) => {
  for (let t = 0; t < ms && !ok(); t += 100) await new Promise((r) => setTimeout(r, 100))
}

test('S6-H1: claude plugin validate passes', { skip: spawnSync('claude', ['--version']).status !== 0 }, () => {
  const r = spawnSync('claude', ['plugin', 'validate', '.'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
})

test('S6-H3 and S6-H7: session start returns fast, the sync runs on after it, a second sync is covered below', async () => {
  const env = withStore()
  emptyConfig(env.dir)
  const t = Date.now()
  const a = spawnSync(process.execPath, [cli, 'hook', 'session-start'], { input: JSON.stringify({ source: 'startup', cwd: '/x/p' }), encoding: 'utf8', env: { ...process.env, THENWISE_HOME: env.dir, HOME: env.dir, THENWISE_SYNC: 'on' } })
  assert.equal(a.status, 0)
  assert.ok(Date.now() - t < (process.platform === 'win32' ? 5000 : 1000), `${Date.now() - t} ms`)
  spawnSync(process.execPath, [cli, 'hook', 'session-start'], { input: JSON.stringify({ source: 'startup', cwd: '/x/p' }), env: { ...process.env, THENWISE_HOME: env.dir, HOME: env.dir, THENWISE_SYNC: 'on' } })
  await wait(() => /backup (done|failed)/.test(logOf(env.dir)))
  const log = logOf(env.dir)
  assert.match(log, /archive done/)
  assert.match(log, /ingest done/)
  assert.ok(!existsSync(join(env.dir, 'sync.lock')))
})

test('S6-B4: a lock held by a dead pid is taken over, a live one is respected', () => {
  const dir = tempDir()
  const lock = join(dir, 'sync.lock')
  writeFileSync(lock, '2147483646')
  assert.equal(takeLock(lock), true)
  assert.equal(takeLock(lock, process.pid + 1), false)
})

test('S6-H7: two syncs started together run once', async () => {
  const env = withStore()
  emptyConfig(env.dir)
  const e = { ...process.env, THENWISE_HOME: env.dir, HOME: env.dir }
  const run = () => new Promise((r) => spawn(process.execPath, [cli, 'hook', 'sync-run'], { env: e }).on('exit', r))
  await Promise.all([run(), run()])
  const log = logOf(env.dir)
  assert.equal(log.match(/archive done/g)?.length, 1)
  assert.match(log, /sync skipped/)
})

test('S6-H4: the compact hook adds a resume brief of at most 1,500 tokens', () => {
  const env = withStore()
  const out = JSON.parse(runHook('session-start', { source: 'compact', cwd: '/x/p' }, env))
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart')
  const text: string = out.hookSpecificOutput.additionalContext
  assert.match(text, /memory-resume/)
  assert.match(text, /Last compaction summary/)
  assert.ok(text.length / 4 <= 1520)
})

test('under Copilot (COPILOT_PLUGIN_ROOT set) a hook answers with top-level additionalContext', () => {
  const env = withStore()
  process.env.COPILOT_PLUGIN_ROOT = '/plugins/thenwise'
  try {
    const out = JSON.parse(runHook('session-start', { source: 'compact', cwd: '/x/p' }, env))
    assert.equal(out.hookSpecificOutput, undefined)
    assert.match(out.additionalContext, /memory-resume/)
  } finally {
    delete process.env.COPILOT_PLUGIN_ROOT
  }
})

test('S6-H5: Read adds the file history once per file per session', () => {
  const env = withStore()
  const input = { tool_name: 'Read', tool_input: { file_path: '/x/p/src/cache.ts' }, session_id: 's1', cwd: '/x/p' }
  const first = runHook('read', input, env)
  assert.match(JSON.parse(first).hookSpecificOutput.additionalContext, /memory-history file="src\/cache.ts"/)
  assert.equal(runHook('read', input, env), '')
  assert.notEqual(runHook('read', { ...input, session_id: 's2' }, env), '')
})

test('S6-B1: no store yet is silent and writes one log line', () => {
  const dir = tempDir()
  assert.equal(runHook('session-start', { source: 'compact', cwd: '/x/p' }, { dir, cli }), '')
  assert.equal(runHook('read', { tool_name: 'Read', tool_input: { file_path: '/a/b' }, session_id: 's', cwd: '/a' }, { dir, cli }), '')
  assert.equal(logOf(dir).trim().split('\n').length, 2)
})

test('S6-B5: a file with no history gets no hint', () => {
  const env = withStore()
  assert.equal(runHook('read', { tool_name: 'Read', tool_input: { file_path: '/elsewhere/photo.png' }, session_id: 's', cwd: '/x/p' }, env), '')
})

test('#119: a file or test with no history is queried once per session, and a failed query is tried again', () => {
  const env = withStore()
  // Stand-in clis that count their runs: one answers with nothing, one fails.
  const calls = join(env.dir, 'calls')
  const stub = (name: string, code: number) => {
    writeFileSync(join(env.dir, name), `require('fs').appendFileSync(${JSON.stringify(calls)}, 'x'); process.exit(${code})\n`)
    return join(env.dir, name)
  }
  const count = () => (existsSync(calls) ? readFileSync(calls, 'utf8').length : 0)
  const read = (cli: string, session: string) => runHook('read', { tool_name: 'Read', tool_input: { file_path: '/x/p/src/plain.ts' }, session_id: session, cwd: '/x/p' }, { dir: env.dir, cli })
  const test = (cli: string, session: string) => runHook('post', { tool_name: 'Bash', tool_input: { command: 'npm test' }, session_id: session, cwd: '/x/p' }, { dir: env.dir, cli })
  const empty = stub('empty.cjs', 0)
  const failing = stub('failing.cjs', 1)
  for (const run of [read, test]) {
    const before = count()
    assert.equal(run(failing, `${run.name}-a`), '')
    assert.equal(run(failing, `${run.name}-a`), '')
    assert.equal(count() - before, 2) // no answer: nothing is marked
    assert.equal(run(empty, `${run.name}-a`), '')
    assert.equal(run(empty, `${run.name}-a`), '')
    assert.equal(count() - before, 3) // answered with nothing: asked once
  }
})

test('S6-B6: hook output is cut to its token cap', () => {
  const long = `${'- [decision] x\n   | because '.repeat(2000)}`
  const block = trimTrace(long, 'f')
  assert.ok(block.length / 4 < 700)
  assert.match(cap('a\n'.repeat(5000), 100), /\(cut\)$/)
})

test('S6-B7: only Read has a hook entry, so Grep and Glob get no hint', () => {
  const hooks = JSON.parse(readFileSync('hooks/hooks.json', 'utf8')).hooks
  assert.equal(hooks.PostToolUse[0].matcher, '^Read$')
  assert.ok(!hooks.PostToolUse.some((x: any) => /Grep|Glob/.test(x.matcher)))
  assert.equal(runHook('read', { tool_name: 'Grep', tool_input: {}, session_id: 's' }, withStore()), '')
})

test('#151: Claude Code and Codex give every hook 5 seconds, so a slow node start does not skip it', () => {
  const claude = Object.values(JSON.parse(readFileSync('hooks/hooks.json', 'utf8')).hooks).flat() as any[]
  const codex = JSON.stringify(JSON.parse(readFileSync('hooks/codex.json', 'utf8')))
  const timeouts = [...claude.flatMap((m) => m.hooks.map((h: any) => h.timeout)), ...[...codex.matchAll(/"timeout":(\d+)/g)].map((m) => Number(m[1]))]
  assert.ok(timeouts.length >= 12)
  for (const s of timeouts) assert.equal(s, 5)
})

test('A7: a hook fed garbage still exits 0 and prints nothing to the chat', () => {
  const dir = tempDir()
  for (const name of ['session-start', 'read', 'nope']) {
    const r = spawnSync(process.execPath, [cli, 'hook', name], { input: 'not json', encoding: 'utf8', env: { ...process.env, THENWISE_HOME: dir } })
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
  }
})

test('S6-B10: with memory off for the project, compact and Read add nothing', () => {
  const env = withStore()
  writeFileSync(join(env.dir, 'config.json'), JSON.stringify({ off_projects: ['/x/p'] }))
  const run = (name: string, input: object) => spawnSync(process.execPath, [cli, 'hook', name], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, THENWISE_HOME: env.dir } })
  assert.equal(run('session-start', { source: 'compact', cwd: '/x/p' }).stdout, '')
  assert.equal(run('read', { tool_name: 'Read', tool_input: { file_path: '/x/p/src/cache.ts' }, session_id: 's', cwd: '/x/p' }).stdout, '')
  assert.match(logOf(env.dir), /memory is off for \/x\/p/)
})

// npx runs once, to fetch the old Node: running every hook through it failed now and then on CI, before Node even started.
const oldNode = existsSync('dist/cli.js') ? spawnSync('npx', ['-y', 'node@22.15.0', '-p', 'process.execPath'], { encoding: 'utf8' }) : undefined
test('S6-B2, #43: on a Node without FTS5 the hooks stay silent, and session start tells the user once', { skip: oldNode?.status !== 0 }, () => {
  const old = (name: string, env = {}) => spawnSync(oldNode!.stdout.trim(), [resolve('dist/cli.js'), 'hook', name], { input: '{}', encoding: 'utf8', env: { ...process.env, ...env } })
  const start = old('session-start')
  assert.equal(start.status, 0, start.stderr)
  const out = JSON.parse(start.stdout)
  assert.match(out.systemMessage, /needs Node 22.16.*nodejs\.org/)
  assert.equal(out.hookSpecificOutput.additionalContext, out.systemMessage)
  // Copilot reads additionalContext at the top level and nothing else.
  const copilot = JSON.parse(old('session-start', { COPILOT_PLUGIN_ROOT: '/plugin' }).stdout)
  assert.equal(copilot.hookSpecificOutput, undefined)
  assert.match(copilot.additionalContext, /needs Node 22.16/)
  const read = old('read')
  assert.equal(read.status, 0)
  assert.equal(read.stdout + read.stderr, '')
})

test('THENWISE_SYNC=off: session start starts no sync', () => {
  const env = withStore()
  const r = spawnSync(process.execPath, [cli, 'hook', 'session-start'], { input: JSON.stringify({ source: 'startup', cwd: '/x/p' }), encoding: 'utf8', env: { ...process.env, THENWISE_HOME: env.dir, HOME: env.dir, THENWISE_SYNC: 'off' } })
  assert.equal(r.status, 0)
  assert.match(logOf(env.dir), /sync off/)
  assert.doesNotMatch(logOf(env.dir), /sync started/)
})

test('on a Node too old for Thenwise, a Cursor hook still prints JSON', () => {
  const env = withStore()
  const older = `data:text/javascript,Object.defineProperty(process.versions, 'node', { value: '22.15.0' })`
  const run = (name: string) => spawnSync(process.execPath, ['--import', older, cli, 'hook', name], { input: JSON.stringify({ cursor_version: '3.32.10', session_id: 'c1', hook_event_name: name }), encoding: 'utf8', env: { ...process.env, THENWISE_HOME: env.dir, HOME: env.dir } })
  const edit = run('plan')
  assert.equal(edit.status, 0)
  assert.equal(edit.stdout.trim(), '{}')
  assert.match(JSON.parse(run('session-start').stdout).additional_context, /needs Node 22\.16/)
})
