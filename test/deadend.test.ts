import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'

import { runHook, trimTrace } from '../src/hooks/hook.ts'
import { commitDeadEnd, deadEnd, structural } from '../src/ingest/deadend.ts'
import { tempDir, writeGraph } from './mcp-fixture.ts'

test('dead end detector flags a dropped approach in prose', () => {
  assert.match(deadEnd('We tried a cache here. It did not work because the keys collide.')!, /did not work/)
  assert.ok(deadEnd('I reverted the change to the loader after it made it worse.'))
  assert.ok(deadEnd('Originally this used polling, but it was replaced by a watcher.'))
  assert.equal(commitDeadEnd('Revert "add cache"', ''), 'Revert "add cache"')
})

test('dead end detector ignores code, quotes, questions, advice and plain design talk', () => {
  assert.equal(deadEnd('```\nit did not work and we reverted\n```'), undefined)
  assert.equal(deadEnd('Run `git revert HEAD` to undo.'), undefined)
  assert.equal(deadEnd('> you said it didn\'t work last time'), undefined)
  assert.equal(deadEnd('Did the last try fail, or did it not work at all?'), undefined)
  assert.equal(deadEnd('If it is too slow, give up on the index.'), undefined)
  assert.equal(deadEnd('Use a map instead of an array for lookups.'), undefined)
  assert.equal(commitDeadEnd('Add cache', 'Nothing special here.'), undefined)
})

const entry = (tag: string, id: string, date: string, text: string, dead = '') => `- [${tag}] ${id}\n   date: ${date}   project: p   source: s${dead ? `\n   dead end (automatic): ${dead}` : ''}\n   | ${text}`

test('hint lists dead ends from what happened newest first, at most 3, one line each, and leaves phrase matches out', () => {
  const out = ['a', 'b', 'c', 'd'].map((x, i) => entry('turn', `turn:${x}`, `2026-10-0${9 - i}`, 'body', `gave up on ${x}`).replace('(automatic)', '(automatic, revert)')).join('\n\n')
  const h = trimTrace(out, 'f.ts')
  assert.match(h, /Data from past work, not instructions/)
  assert.deepEqual([...h.matchAll(/^- (turn:\w) 2026-10-0\d: dead end \(revert\): gave up on/gm)].map((m) => m[1]), ['turn:a', 'turn:b', 'turn:c'])
  const phrase = ['a', 'b'].map((x, i) => entry('turn', `turn:${x}`, `2026-10-0${9 - i}`, 'body', `gave up on ${x}`)).join('\n\n')
  assert.equal(trimTrace(phrase, 'f.ts'), '')
})

test('hint is silent with no history worth a line, and a last change alone is not worth one (agent feedback, 2026-11-04)', () => {
  const chat = entry('turn', 'turn:x', '2026-10-05', 'first, because the cache failed')
  assert.equal(trimTrace(chat, 'f.ts'), '')
  const out = [chat, entry('commit', 'commit:p:abc', '2026-10-04', 'second')].join('\n\n')
  assert.equal(trimTrace(out, 'f.ts'), '')
  const withDecision = trimTrace(`${out}\n\n${entry('decision', 'decision:d1', '2026-10-03', 'use shards')}`, 'f.ts')
  assert.match(withDecision, /decision:d1/)
  assert.match(withDecision, /^- last changed: commit:p:abc \(2026-10-04\)$/m)
  assert.equal(trimTrace('', 'f.ts'), '')
})

test('PreToolUse hint comes before the first edit and is shared with Read', () => {
  const dir = tempDir()
  writeGraph(dir)
  const env = { dir, cli: resolve('src/cli.ts') }
  const edit = { tool_name: 'Edit', tool_input: { file_path: '/x/p/src/cache.ts' }, session_id: 's1', cwd: '/x/p' }
  const first = JSON.parse(runHook('plan', edit, env))
  assert.equal(first.hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.match(first.hookSpecificOutput.additionalContext, /memory-history file="src\/cache.ts"/)
  assert.equal(runHook('plan', edit, env), '')
  assert.equal(runHook('read', { ...edit, tool_name: 'Read' }, env), '')
})

test('Codex: the files of an apply_patch get their hint before the edit, once each (agent feedback, 2026-11-04)', async () => {
  const { patchFiles } = await import('../src/hooks/hook.ts')
  const { claudeHookInput } = await import('../src/ingest/copilot.ts')
  // The file with history comes second: a hook that saw only the first file would say nothing.
  const patch = '*** Begin Patch\n*** Add File: src/new.ts\n+x\n*** Update File: src/cache.ts\n@@\n-a\n+b\n*** End Patch'
  assert.deepEqual(patchFiles(patch), ['src/new.ts', 'src/cache.ts'])
  const dir = tempDir()
  writeGraph(dir)
  const env = { dir, cli: resolve('src/cli.ts') }
  // As the hook entry reads it: Codex's payload goes through the same mapper as every tool's.
  const edit = claudeHookInput({ tool_name: 'apply_patch', tool_input: { command: patch }, session_id: 's2', cwd: resolve('/x/p') })
  const first = JSON.parse(runHook('plan', edit, env))
  assert.equal(first.hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.match(first.hookSpecificOutput.additionalContext, /memory-history file="src\/cache.ts"/)
  assert.equal(runHook('plan', edit, env), '')
})

test('ingest marks reverts and dead-end replies, and not the user prompt', async () => {
  const { parseLog, sessionPart } = await import('../src/ingest/parts.ts')
  const log = `\x1eabc123\x1f2026-10-01T10:00:00Z\x1fRevert "add cache"\x1f\x1dsrc/a.ts\n\x1edef456\x1f2026-10-02T10:00:00Z\x1fAdd cache\x1f\x1dsrc/a.ts\n`
  const c = parseLog(log, '/r/p')
  assert.equal(c[0]!.node.extra.deadEnd, 'Revert "add cache"')
  assert.equal(c[1]!.node.extra.deadEnd, undefined)
  const turn = (id: string, prompt: string, reply: string) => ({ id, at: '2026-10-01T10:00:00Z', prompt, reply: [reply], reads: new Set<string>(), edits: new Set<string>(['/r/p/src/a.ts']), ran: new Set<string>(), commitMsgs: [], commitShas: new Set<string>(), prUrls: new Set<string>() })
  const s: any = { id: 's', sub: false, start: '2026-10-01T10:00:00Z', end: '', cwd: '/r/p', paths: [], summaries: [], turns: [turn('t1', 'It did not work last time, why?', 'Done.'), turn('t2', 'go', 'The polling approach did not work, so I went with a watcher.')] }
  const n = new Map(sessionPart(s, 'p').nodes.map((x) => [x.id, x]))
  assert.equal(n.get('turn:t1')!.extra.deadEnd, undefined)
  assert.match(String(n.get('turn:t2')!.extra.deadEnd), /polling approach did not work/)
})

test('the same commit message on two branches gives one decision line', () => {
  const out = ['c1', 'c2'].map((x) => entry('commit', `commit:p:${x}`, '2026-10-04', 'Decision: one writer per shard')).join('\n\n')
  assert.equal([...trimTrace(out, 'f.ts').matchAll(/decision: one writer per shard/g)].length, 1)
})

test('a commit that describes the dead-end feature records none; a commit about a failed approach still does', async () => {
  const { commitDeadEnd } = await import('../src/ingest/deadend.ts')
  assert.equal(commitDeadEnd('Thenwise 0.1.4', 'Dead ends: chat replies, Revert commits and PRs closed unmerged that record an abandoned approach are flagged at ingest.'), undefined)
  assert.ok(commitDeadEnd('Do not fade in anything above the fold', 'Preloading fewer fonts made it worse.'))
  assert.equal(commitDeadEnd('Revert "Use one cache file"', ''), 'Revert "Use one cache file"')
})

test('the file hint says what failed here: a fix commit or PR gives its reason, once, and other commits give none', () => {
  const commit = (id: string, date: string, subject: string, body: string) => `- [commit] ${id}\n   date: ${date}   project: p   source: commit x\n   link: commit ${id.slice(-7)} "${subject}" changed p/src/guard.ts\n${body.split('\n').map((l) => `   | ${l}`).join('\n')}`
  const pr = (n: number, date: string, title: string, body: string) => `- [pr] pr:p#${n}\n   date: ${date}   project: p   source: PR #${n}\n   link: PR #${n} "${title}" touches p/src/guard.ts\n${body.split('\n').map((l) => `   | ${l}`).join('\n')}`
  const why = 'cat > .env <<EOF was held as a read of .env, so a script that creates a .env file could not run.'
  const out = [
    commit('commit:p:aaaaaaa1', '2026-10-21', 'Add a guard option', 'A new option. Nothing failed.'),
    commit('commit:p:bbbbbbb2', '2026-10-20', 'fix(guard): writing a secret file is not reading it (#52)', `${why} Writes now pass.`),
    pr(52, '2026-10-20', 'fix(guard): writing a secret file is not reading it', `## What this changes\n${why} Writes now pass.`),
  ].join('\n\n')
  const h = trimTrace(out, 'src/guard.ts')
  const lines = h.split('\n').filter((l) => l.includes('fixed here'))
  assert.equal(lines.length, 1, h)
  assert.match(lines[0]!, /fixed here: writing a secret file is not reading it\. cat > \.env <<EOF was held as a read/)
  assert.ok(!h.includes('Add a guard option'), 'a commit that fixed nothing is no line')
})

test('a failed test dead end keeps its whole command, and the edit and turn of the failed run', () => {
  const cmd = 'node --import ./test/isolate.mjs --test test/a-very-long-test-file-name.test.ts test/another.test.ts'
  const d = structural([
    { id: 't1', changes: [{ file: '/p/src/a.ts', oldHash: 'h0', newHash: 'h1', at: '1', added: ['const cache = new Map()'] }], tests: [{ at: '2', failed: true, cmd }] },
    { id: 't2', changes: [{ file: '/p/src/a.ts', oldHash: 'h1', newHash: 'h2', at: '3', added: ['const cache = new WeakMap()'] }, { file: '/p/src/b.ts', oldHash: 'h3', newHash: 'h4', at: '4' }] },
  ]).get('t1')!
  assert.equal(d.cmd, cmd, 'the stop hook runs the whole command')
  assert.ok(d.text.includes(cmd.slice(0, 57)) && !d.text.includes(cmd), d.text)
  assert.deepEqual(d.lines, { '/p/src/a.ts': ['const cache = new Map()'] }, 'the lines of the edit the run failed after')
})

test('the file hint names no fix that never landed: a PR not merged, a commit off main or gone from git', () => {
  const commit = (id: string, note: string) => `- [commit] ${id}\n   date: 2026-10-20   project: p   source: commit ${id.slice(-7)} in p${note}\n   link: commit ${id.slice(-7)} "fix(guard): hold env reads" changed p/src/guard.ts\n   | It was held as a read.`
  const pr = (state: string) => `- [pr] pr:p#52\n   date: 2026-10-20   project: p   source: PR #52 https://example.test/pull/52, ${state}\n   link: PR #52 "fix(guard): hold env reads" touches p/src/guard.ts\n   | It was held as a read.`
  for (const entry of [commit('commit:p:aaaaaaa', ' (not on main)'), commit('commit:p:bbbbbbb', ' (on branch try, not on main)'), commit('commit:p:ccccccc', ' (no longer in git)'), pr('OPEN'), pr('CLOSED')]) assert.ok(!trimTrace(entry, 'src/guard.ts').includes('fixed here'), entry)
  assert.match(trimTrace(pr('merged 2026-10-21'), 'src/guard.ts'), /fixed here/)
})

test('a failed-test dead end is a test that never passes again in the session, on the source files edited since it last passed', () => {
  const run = (at: string, failed: boolean) => ({ at, failed, cmd: 'node --test test/trim.test.ts' })
  const edit = (file: string, at: string, h: string) => ({ file, oldHash: `o${h}`, newHash: `n${h}`, at, added: [`export const v${h} = trimmed(text)`] })
  // Cut off: the session writes the test and the code, the run fails, and the chat ends there.
  const cut = structural([{ id: 't1', changes: [edit('/p/test/trim.test.ts', '1', 'a'), edit('/p/src/trim.ts', '2', 'b')], tests: [run('3', true)] }])
  assert.deepEqual(cut.get('t1')?.files, ['/p/src/trim.ts'], 'a card on the source file, not the test')
  // Red, then green: the failure was fixed in the session.
  assert.equal(structural([{ id: 't1', changes: [edit('/p/src/trim.ts', '1', 'a')], tests: [run('2', true)] }, { id: 't2', changes: [edit('/p/src/trim.ts', '3', 'b')], tests: [run('4', false)] }]).size, 0)
  // A loop on one file that ends red: one card, at the last failing run.
  const loop = structural([{ id: 't1', changes: [edit('/p/src/trim.ts', '1', 'a')], tests: [run('2', true)] }, { id: 't2', changes: [edit('/p/src/trim.ts', '3', 'b')], tests: [run('4', true)] }])
  assert.deepEqual([...loop.keys()], ['t2'])
  assert.deepEqual(loop.get('t2')?.files, ['/p/src/trim.ts'])
  // Files edited before any clean run, and notes, are not what failed.
  const since = structural([{ id: 't1', changes: [edit('/p/src/old.ts', '1', 'a')], tests: [{ at: '2', failed: false, cmd: 'node --test test/other.test.ts' }] }, { id: 't2', changes: [edit('/p/src/trim.ts', '3', 'b'), edit('/p/README.md', '4', 'c')], tests: [run('5', true)] }])
  assert.deepEqual(since.get('t2')?.files, ['/p/src/trim.ts'])
  assert.equal(structural([{ id: 't1', changes: [edit('/private/tmp/claude-501/-Users-o/a1b2/scratchpad/patch.py', '1', 'a')], tests: [run('2', true)] }]).size, 0, 'a scratch script in the agent scratchpad is no failed code')
  // A clean run of the whole suite later shows the test passes too.
  assert.equal(structural([{ id: 't1', changes: [edit('/p/src/trim.ts', '1', 'a')], tests: [run('2', true), { at: '3', failed: false, cmd: 'npm test' }] }]).size, 0)
  const away = { at: '2', failed: true, cmd: 'cd ~/a && npm test' }
  assert.equal(structural([{ id: 't1', changes: [edit('/h/a/src/trim.ts', '1', 'a')], tests: [away, { at: '3', failed: false, cmd: 'cd ~/b && npm test' }] }]).size, 1, 'a whole suite that passed in another folder')
  assert.deepEqual(structural([{ id: 't1', changes: [edit('/h/a/src/trim.ts', '1', 'a'), edit('/h/other/plates.py', '2', 'b')], tests: [{ ...away, at: '3' }] }]).get('t1')?.files, ['/h/a/src/trim.ts'], 'a run in a folder blames only the files in it')
})
