// Trap cards: a fix commit's removed lines and touched tests, kept on its node; and the meter's count of fixes undone later.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { LOG_FORMAT, parseLog } from '../src/ingest/parts.ts'
import { addTraps, isFix, TRAP_LOG } from '../src/ingest/traps.ts'
import { Graph } from '../src/query/engine.ts'
import { fixRegressions } from '../src/query/repeats.ts'
import { tempDir, writeGraph } from './mcp-fixture.ts'

const git = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', input: '' })
const commit = (dir: string, files: Record<string, string>, msg: string) => {
  for (const [f, t] of Object.entries(files)) (mkdirSync(join(dir, f, '..'), { recursive: true }), writeFileSync(join(dir, f), t))
  git(dir, 'add', '-A')
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg)
  return git(dir, 'rev-parse', 'HEAD').trim()
}

function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tw-traps-')))
  git(dir, 'init', '-q', '-b', 'main')
  commit(dir, { 'src/guard.ts': 'export const held = (cmd: string) => cmd.includes(".env") && isReadCommand(cmd)\n' }, 'Add the guard')
  const fix = commit(dir, { 'src/guard.ts': 'export const held = (cmd: string) => reads(cmd).includes(".env")\n', 'test/guard.test.ts': 'test("cat > .env is a write")\n' }, 'Guard: writing a secret file is not reading it\n\ncat > .env was held as a read, so a script could not run.')
  return { dir, fix }
}

test('a fix commit gets a trap card: the lines it removed and the tests it touched, and other commits get none', () => {
  const { dir } = repo()
  const raw = execFileSync('git', ['-C', dir, 'log', ...LOG_FORMAT], { encoding: 'utf8' })
  const recs = parseLog(`${raw}`, dir)
  addTraps(recs, (shas) => execFileSync('git', ['-C', dir, ...TRAP_LOG], { input: `${shas.join('\n')}\n`, encoding: 'utf8' }))
  const fix = recs.find((r) => r.node.title.startsWith('Guard'))!
  assert.deepEqual(fix.node.extra.trap, { files: { 'src/guard.ts': ['export const held = (cmd: string) => cmd.includes(".env") && isReadCommand(cmd)'] }, tests: ['test/guard.test.ts'] })
  assert.equal(recs.find((r) => r.node.title === 'Add the guard')!.node.extra.trap, undefined)
  assert.equal(isFix('feat(search): a new view', 'It could not do this before.'), false, 'a feature is no fix')
  assert.equal(isFix('chore(release): 0.4.0', ''), false)
  assert.equal(isFix('fix(hooks): keep the store open', ''), true)
})

test('the meter counts a fix as undone when a later commit puts a removed line back', () => {
  const { dir, fix } = repo()
  commit(dir, { 'src/other.ts': 'export const x = 1\n' }, 'Touch another file')
  const db0 = writeGraph(tempDir())
  const db = new DatabaseSync(db0)
  db.prepare("INSERT INTO nodes VALUES (?, 'commit', ?, '', '2026-10-01T00:00:00Z', '', 'r', ?, ?)").run(`commit:r:${fix}`, 'Guard: writing a secret file is not reading it', dir, JSON.stringify({ sha: fix, trap: { files: { 'src/guard.ts': ['export const held = (cmd: string) => cmd.includes(".env") && isReadCommand(cmd)'] }, tests: [] } }))
  db.close()
  assert.deepEqual(fixRegressions(new Graph(db0)).map((f) => [f.later, f.back.length]), [[0, 0]], 'nothing later touched the file')
  const back = commit(dir, { 'src/guard.ts': 'export const held = (cmd: string) => cmd.includes(".env") && isReadCommand(cmd)\n' }, 'Simplify the guard')
  assert.deepEqual(fixRegressions(new Graph(db0)).map((f) => [f.later, f.back]), [[1, [back.slice(0, 7)]]])
})

test('an edit that puts back a line a fix removed is held once, with the fix and its reason; the same edit again goes through', async () => {
  const { runHook } = await import('../src/hooks/hook.ts')
  const { claudeHookInput } = await import('../src/ingest/copilot.ts')
  const { dir, fix } = repo()
  const store = tempDir()
  const db0 = writeGraph(store)
  const db = new DatabaseSync(db0)
  db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)')
  db.prepare("INSERT OR REPLACE INTO meta VALUES ('repo_ids', ?)").run(JSON.stringify({ [dir]: ['github.com/o/guard'] }))
  db.prepare("INSERT INTO nodes VALUES (?, 'commit', ?, ?, '2026-10-20T00:00:00Z', '', 'r', ?, ?)").run(`commit:r:${fix}`, 'Guard: writing a secret file is not reading it (#52)', 'Guard: writing a secret file is not reading it\n\ncat > .env was held as a read, so a script could not run.', dir, JSON.stringify({ sha: fix, trap: { files: { 'src/guard.ts': ['export const held = (cmd: string) => cmd.includes(".env") && isReadCommand(cmd)'] }, tests: ['test/guard.test.ts'] } }))
  db.close()
  const env = { dir: store, cli: join(process.cwd(), 'src/cli.ts') }
  const edit = (session: string, line: string) => ({ session_id: session, cwd: dir, tool_name: 'Edit', tool_input: { file_path: join(dir, 'src/guard.ts'), old_string: 'x', new_string: `${line}\n` } })
  const back = 'export const held = (cmd: string) => cmd.includes(".env") && isReadCommand(cmd)'
  const first = JSON.parse(runHook('plan', edit('s1', back), env))
  assert.equal(first.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(first.hookSpecificOutput.permissionDecisionReason, new RegExp(`fix ${fix.slice(0, 7)} .*was held as a read.*test/guard\\.test\\.ts.*say why in one line`))
  assert.ok(!runHook('plan', edit('s1', back), env).includes('deny'), 'the same edit again goes through')
  assert.ok(!runHook('plan', edit('s2', 'export const held = (cmd: string) => reads(cmd).includes(".env")'), env).includes('deny'), 'an edit that keeps the fix is not held')
  // Before it stops, the session that edited the file is asked once to run the fix's tests.
  const stop = JSON.parse(runHook('stop', { session_id: 's1', cwd: dir, hook_event_name: 'Stop' }, env))
  assert.equal(stop.decision, 'block')
  assert.match(stop.reason, /run `test\/guard\.test\.ts`.*src\/guard\.ts.*fix [0-9a-f]{7}/)
  assert.equal(runHook('stop', { session_id: 's1', cwd: dir, hook_event_name: 'Stop' }, env), '', 'once per session')
  assert.equal(runHook('stop', { session_id: 's9', cwd: dir, hook_event_name: 'Stop' }, env), '', 'a session that edited nothing guarded stops at once')
  // Cursor: the same check, in Cursor's shape.
  const cursor = claudeHookInput({ conversation_id: 'c1', session_id: 'c1', hook_event_name: 'preToolUse', cursor_version: '3.32.10', workspace_roots: [dir], tool_name: 'Write', tool_input: { path: join(dir, 'src/guard.ts'), contents: `${back}\n` }, tool_use_id: 'u1' })
  const held = JSON.parse(runHook('plan', cursor, env))
  assert.equal(held.permission, 'deny')
  assert.match(held.agent_message, /was held as a read/)
})
