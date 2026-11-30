// The repeat-failure meter: a test that failed after an edit to a file is a known failure; a later session that edits the
// file is exposed to it, and repeats it when the same test fails after that edit again.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { Graph } from '../src/query/engine.ts'
import { repeatsReport, repeatStats } from '../src/query/repeats.ts'
import { tempDir, writeGraph } from './mcp-fixture.ts'

function store(): string {
  const dir = tempDir()
  const file = writeGraph(dir)
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE IF NOT EXISTS changes(node TEXT NOT NULL, file TEXT NOT NULL, old TEXT NOT NULL, new TEXT NOT NULL, at TEXT, undone INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS tests(node TEXT NOT NULL, key TEXT NOT NULL, at TEXT, failed INTEGER NOT NULL, cmd TEXT NOT NULL, after TEXT)')
  const turn = (id: string, ses: string, at: string) => db.prepare("INSERT INTO nodes VALUES (?, 'turn', 't', 't', ?, '', 'p', ?, '{}')").run(id, at, ses)
  const edit = (node: string, f: string, at: string) => db.prepare("INSERT INTO changes VALUES (?, ?, 'a', 'b', ?, 0)").run(node, f, at)
  const run = (node: string, at: string, failed: number, after: string | null) => db.prepare("INSERT INTO tests VALUES (?, 'npm test', ?, ?, 'npm test', ?)").run(node, at, failed, after)
  // Session A: the test fails right after an edit to src/a.ts. That is the known failure.
  turn('turn:a1', 'ses:A', '2026-10-01T10:00:00Z'); edit('turn:a1', '/x/p/src/a.ts', '2026-10-01T10:00:00Z'); run('turn:a1', '2026-10-01T10:01:00Z', 1, '/x/p/src/a.ts')
  // Session B edits it again and fails the same test after it: a repeat.
  turn('turn:b1', 'ses:B', '2026-10-05T10:00:00Z'); edit('turn:b1', '/x/p/src/a.ts', '2026-10-05T10:00:00Z'); run('turn:b1', '2026-10-05T10:01:00Z', 1, '/x/p/src/a.ts')
  // Session C edits it and the test passes: exposed, no repeat. Session D edits another file: not exposed.
  turn('turn:c1', 'ses:C', '2026-10-06T10:00:00Z'); edit('turn:c1', '/x/p/src/a.ts', '2026-10-06T10:00:00Z'); run('turn:c1', '2026-10-06T10:01:00Z', 0, '/x/p/src/a.ts')
  turn('turn:d1', 'ses:D', '2026-10-07T10:00:00Z'); edit('turn:d1', '/x/p/src/b.ts', '2026-10-07T10:00:00Z')
  db.close()

  return file
}

test('the repeat meter counts a known failure, the later sessions that edited its file, and the one that failed again', () => {
  const g = new Graph(store())
  const s = repeatStats(g)
  assert.deepEqual([s.cards, s.exposures, s.repeats], [1, 2, 1])
  assert.equal(s.rate, 0.5)
  const text = repeatsReport(g)
  assert.match(text, /1 known failure/)
  assert.match(text, /2 later sessions edited one of those files; 1 failed the same test again after editing it: a repeat rate of 50%/)
  assert.match(text, /`npm test`: 1 of 2 later sessions/)
  assert.deepEqual([repeatStats(g, Date.parse('2026-10-06T00:00:00Z')).exposures, repeatStats(g, Date.parse('2026-10-06T00:00:00Z')).repeats], [1, 0], '--since counts only later sessions')
})

test('thenwise repeats prints the held edits, overrides, stop reminders and task warnings the hooks logged', async () => {
  const { logger } = await import('../src/core/log.ts')
  const dir = tempDir()
  const hook = logger('hook', dir)
  process.env.THENWISE_LOG = 'info'
  for (const [ev, msg] of [['trap_held', 'trap held: abc1234 in src/a.ts'], ['trap_held', 'trap held: abc1234 in src/a.ts'], ['trap_override', 'trap override: abc1234 in src/a.ts'], ['stop_probe', 'stop probe: abc1234'], ['task_trap', 'task trap: turn:t1']] as const) hook.info(ev, { msg })
  process.env.THENWISE_LOG = 'off'
  const text = repeatsReport(new Graph(store()), 0, dir)
  assert.match(text, /alarms: 2 held edits \(1 overridden\), 1 stop reminder, 1 task warning/)
  assert.match(text, /abc1234 in src\/a\.ts \(2\)/)
})
