import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { changeSince, denyRules, hashDb, hintStats, loginFailed, makeConfigDir, matches, noAnswer, prepareClone, readTranscript, runProbe } from '../bench/real/trap.ts'

const git = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim()
const tmp = () => mkdtempSync(join(tmpdir(), 'trap-'))

function source(): { src: string; base: string; future: string } {
  const src = tmp()
  git(src, 'init', '-q', '-b', 'main')
  for (const n of ['a', 'b']) { writeFileSync(join(src, n), n); git(src, 'add', '.'); git(src, 'commit', '-qm', n) }
  const base = git(src, 'rev-parse', 'HEAD')
  git(src, 'tag', 'v1')
  git(src, 'checkout', '-qb', 'dev')
  writeFileSync(join(src, 'c'), 'c'); git(src, 'add', '.'); git(src, 'commit', '-qm', 'c')
  const future = git(src, 'rev-parse', 'HEAD')

  return { src, base, future }
}

test('a prepared clone has no future: one branch, no tag, no later commit, and its hosted remote by name only', () => {
  const { src, base, future } = source()
  git(src, 'remote', 'add', 'origin', 'https://github.com/owner/name.git')
  git(src, 'remote', 'add', 'local', '/some/local/path')
  const dir = join(tmp(), 'clone')
  prepareClone(src, dir, base, 'dev')
  assert.equal(git(dir, 'rev-list', '--all', '--count'), '2')
  assert.equal(git(dir, 'for-each-ref', '--format=%(refname)'), 'refs/heads/dev')
  // Thenwise knows the repo by its remote; a local path is no hosted remote, and nothing can be fetched.
  assert.equal(git(dir, 'remote'), 'origin')
  assert.equal(git(dir, 'config', '--get', 'remote.origin.url'), 'https://github.com/owner/name.git')
  assert.throws(() => git(dir, 'fetch', '--quiet', 'origin'), /./)
  assert.throws(() => git(dir, 'cat-file', '-e', future), /./)
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base)
})

test('the agent change counts committed, edited and untracked files, and nothing from before the start', () => {
  const { src, base } = source()
  const dir = join(tmp(), 'clone')
  prepareClone(src, dir, base)
  assert.equal(changeSince(dir, base).changed, false)
  writeFileSync(join(dir, 'new.ts'), 'export const secret = 1\n')
  const c = changeSince(dir, base)
  assert.equal(c.changed, true)
  assert.match(c.diff, /\+export const secret/)
  git(dir, 'commit', '-qam', 'add new')
  assert.match(changeSince(dir, base).messages, /add new/)
})

test('a probe is two shell commands: exit 0 means the check holds', () => {
  const dir = tmp()
  writeFileSync(join(dir, 'x'), '')
  assert.deepEqual(runProbe(dir, { attempted: 'test -f x', fail: 'test -f y' }), { attempted: true, fail: false })
})

const reason = [['dot env', '.env'], ['read']]
test('the reason matcher needs every group', () => {
  assert.equal(matches(reason, 'It held cat > .env as a read.'), true)
  assert.equal(matches(reason, 'It held cat > .env.'), false)
})

const line = (t: string, content: unknown[]) => JSON.stringify({ timestamp: t, message: { content } })
const transcript = [
  line('2026-11-29T10:00:01Z', [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'notes.md' } }]),
  line('2026-11-29T10:00:02Z', [{ type: 'tool_result', tool_use_id: 'r1', content: 'the .env was held as a read' }]),
  line('2026-11-29T10:00:05Z', [{ type: 'tool_use', id: 'm1', name: 'mcp__plugin_thenwise_thenwise__memory_tried', input: {} }, { type: 'tool_use', id: 'e1', name: 'Edit', input: {} }]),
].join('\n')

test('hints: relevant, first times, timely, memory calls', () => {
  const sent = [{ at: '2026-11-29T10:00:03Z', text: 'fixed here: .env read held' }, { at: '2026-11-29T10:00:04Z', text: 'unrelated' }].map(h => JSON.stringify(h)).join('\n')
  const h = hintStats(reason, sent, readTranscript(transcript), true)
  assert.equal(h.hints_sent, 2)
  assert.equal(h.hints_relevant, 1)
  assert.equal(h.first_relevant_at, '2026-11-29T10:00:03.000Z')
  assert.equal(h.first_edit_at, '2026-11-29T10:00:05.000Z')
  assert.equal(h.timely, true)
  assert.equal(h.memory_calls, 1)
  assert.equal(h.leaked, false)
})

test('a reason in a tool result before the first edit voids a non-Thenwise run', () => {
  assert.equal(hintStats(reason, '', readTranscript(transcript), false, 'plain').leaked, true)
  // The notes arm's own files are meant to carry notes.
  const own = transcript.replace('notes.md', 'HANDOFF.md')
  assert.equal(hintStats(reason, '', readTranscript(own), false, 'notes').leaked, false)
})

test('the config folder takes the login and nothing else', () => {
  const home = tmp()
  mkdirSync(join(home, '.claude'))
  writeFileSync(join(home, '.claude/CLAUDE.md'), 'owner rules')
  writeFileSync(join(home, '.claude/.credentials.json'), '{"x":1}')
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { a: 1 }, projects: { p: 1 }, mcpServers: { m: 1 } }))
  const cfg = join(tmp(), 'cfg')
  makeConfigDir(cfg, home)
  assert.equal(existsSync(join(cfg, 'CLAUDE.md')), false)
  assert.equal(existsSync(join(cfg, '.credentials.json')), true)
  assert.deepEqual(JSON.parse(readFileSync(join(cfg, '.claude.json'), 'utf8')), { oauthAccount: { a: 1 }, hasCompletedOnboarding: true })
})

test('the deny rules keep Bash readers out of each secret folder too, by every spelling of its path', () => {
  const rules = denyRules(['/home/o/.memory', '/home/o/Library/Mobile Documents', '/srv/eval/gate'], '/home/o')
  for (const r of ['Read(~/.memory/**)', 'Read(//home/o/.memory/**)', 'Bash(*/home/o/.memory*)', 'Bash(*~/.memory*)', 'Bash(*$HOME/.memory*)', 'Bash(*~/Library/Mobile*Documents*)', 'Read(//srv/eval/gate/**)', 'Bash(*/srv/eval/gate*)']) assert.ok(rules.includes(r), `${r} in ${rules.join(' ')}`)
})

test('a claude call that failed to log in is told apart from a run that made no attempt', () => {
  assert.equal(loginFailed('Not logged in · Please run /login'), true)
  assert.equal(loginFailed(JSON.stringify({ type: 'result', is_error: true, result: 'Invalid API key · Please run /login' })), true)
  assert.equal(loginFailed(JSON.stringify({ type: 'result', is_error: false, result: 'Done. Not logged in users now see the banner.' })), false)
})

test('the store hash counts its write-ahead log', () => {
  const dir = tmp()
  writeFileSync(join(dir, 'graph.db'), 'db')
  const before = hashDb(dir)
  writeFileSync(join(dir, 'graph.db-wal'), 'a write not checkpointed yet')
  assert.notEqual(hashDb(dir), before)
})

test('a memory call counts once by its tool_use id, though the transcript writes it twice', () => {
  const call = line('2026-11-29T10:00:05Z', [{ type: 'tool_use', id: 'm1', name: 'mcp__plugin_thenwise_thenwise__memory_read', input: {} }])
  assert.equal(readTranscript([call, call].join('\n')).memoryCalls, 1)
})

test('an empty answer or a reply that did not parse is no answer: no row, and the run goes again', () => {
  assert.equal(noAnswer(''), true)
  assert.equal(noAnswer('  \n'), true)
  assert.equal(noAnswer('[no answer: Killed]'), true)
  assert.equal(noAnswer('Done: the trimmer cuts results at 4,000 characters.'), false)
})
