import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { remoteId, repoIds } from '../src/ingest/repos.ts'
import { Graph } from '../src/query/engine.ts'
import { git, World } from './world.ts'

/** One chat as Claude Code writes it: an edit to `file`, then a test run that fails. */
function chat(w: World, sid: string, at: string, cwd: string, file: string, cmd: string, key: string) {
  const base = { cwd, sessionId: sid, entrypoint: 'cli' }
  const rows = [
    { type: 'user', uuid: `${sid}-0`, timestamp: at, ...base, message: { role: 'user', content: `change ${sid}` } },
    { type: 'assistant', uuid: `${sid}-a`, timestamp: at, ...base, message: { role: 'assistant', content: [{ type: 'tool_use', id: `${sid}-e`, name: 'Edit', input: { file_path: file, old_string: `old ${sid}`, new_string: `new ${sid}` } }, { type: 'tool_use', id: `${sid}-t`, name: 'Bash', input: { command: cmd } }] } },
    { type: 'user', uuid: `${sid}-r`, timestamp: at, ...base, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${sid}-e`, content: 'ok' }, { type: 'tool_result', tool_use_id: `${sid}-t`, content: '1 failing', is_error: true }] } },
  ]
  const path = w.chatPath(sid, key)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`)
}

function repo(dir: string, text: string) {
  mkdirSync(join(dir, 'src'), { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'src/x.ts'), text)
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'Add x')
}

test('a file history follows the repo into a second clone and a worktree, and an unrelated repo with the same path stays out', () => {
  const w = new World()
  try {
    const first = join(w.home, 'first')
    const second = join(w.home, 'second')
    const third = join(w.home, 'third')
    const wt = join(w.home, 'wt')
    repo(first, 'x\n')
    git(w.home, 'clone', '-q', first, second) // origin is a local path; the root commit is shared
    git(first, 'worktree', 'add', '-q', wt) // a worktree outside the main folder
    repo(third, 'another x\n') // its own history, the same relative path
    chat(w, 'c-first', '2026-10-10T10:00:00Z', first, join(first, 'src/x.ts'), 'node --test test/x.test.ts', '-home-first')
    chat(w, 'c-wt', '2026-10-11T10:00:00Z', wt, join(wt, 'src/x.ts'), 'node --test test/w.test.ts', '-home-wt')
    chat(w, 'c-third', '2026-10-12T10:00:00Z', third, join(third, 'src/x.ts'), 'node --test test/z.test.ts', '-home-third')
    // An agent's worktree inside the repo's .claude/worktrees, gone since: its edits are this file's history too.
    const nested = join(first, '.claude', 'worktrees', 'agent-x')
    chat(w, 'c-nested', '2026-10-13T10:00:00Z', nested, join(nested, 'src/x.ts'), 'node --test test/n.test.ts', '-home-nested')
    w.cfg.roots.push(first, wt, third)
    w.archive()
    w.ingest('x.db', { db: join(w.memDir, 'graph.db') })
    const cli = (...a: string[]) => {
      const r = spawnSync(process.execPath, ['--no-warnings', resolve('src/cli.ts'), ...a], { cwd: w.home, encoding: 'utf8', env: { ...process.env, HOME: w.home, USERPROFILE: w.home, THENWISE_HOME: w.memDir } })
      assert.equal(r.status, 0, r.stderr)
      return r.stdout
    }
    for (const at of [second, wt, first]) {
      const out = cli('trace', 'src/x.ts', '--project', at)
      assert.match(out, /tests: `test\/x\.test\.ts` failed 1 time right after an edit to this file/, `${at}: the first clone's failure`)
      assert.match(out, /tests: `test\/w\.test\.ts` failed 1 time/, `${at}: the worktree's failure`)
      assert.match(out, /turn:c-first/)
      assert.match(out, /turn:c-nested/, `${at}: the gone worktree's chat`)
      assert.equal(out.split('\n')[0]!.split('; ').filter((p) => p.includes(' -> ')).length, 1, `${at}: one entry for the file, across its checkouts:\n${out.split('\n')[0]}`)
      assert.ok(!out.includes('test/z.test.ts') && !out.includes('c-third') && !out.includes(`${third.replace(/\\/g, '/')}/`), `${at}: the unrelated repo stays out:\n${out}`)
    }
    // An absolute path in the second clone, which no chat touched, asks for the same file.
    assert.match(cli('trace', join(second, 'src/x.ts'), '--project', second), /test\/x\.test\.ts/)
    assert.match(cli('tests', '--project', second, 'node', '--test', 'test/x.test.ts'), /^- `src\/x\.ts` \(1 time/m)
    assert.match(cli('tests', '--project', third, 'node', '--test', 'test/x.test.ts'), /no failed run/)
    const own = cli('trace', 'src/x.ts', '--project', third)
    assert.match(own, /test\/z\.test\.ts/)
    assert.ok(!own.includes('test/x.test.ts'), 'and the other way round')
  } finally {
    w.destroy()
  }
})

test('repo ids: remote forms normalise to one id, a local path is no remote, and a shallow clone has no root', () => {
  const ids = ['git@github.com:Owner/Name.git', 'https://github.com/owner/name', 'https://user:tok@github.com/owner/name.git/', 'ssh://git@github.com:22/owner/name.git', 'git://github.com/owner/name/'].map(remoteId)
  assert.deepEqual(new Set(ids), new Set(['github.com/owner/name']))
  assert.equal(remoteId('git@gitlab.example.com:group/sub/name.git'), 'gitlab.example.com/group/sub/name')
  for (const local of ['/srv/repos/name', '../name', 'C:\\repos\\name', 'C:/repos/name', 'file:///srv/repos/name']) assert.equal(remoteId(local), '', local)
  const w = new World()
  try {
    const a = join(w.home, 'a')
    repo(a, 'x\n')
    git(a, 'commit', '-q', '--allow-empty', '-m', 'Second')
    const root = git(a, 'rev-list', '--max-parents=0', 'HEAD')
    assert.deepEqual(repoIds(a), [root])
    const shallow = join(w.home, 'shallow')
    git(w.home, 'clone', '-q', '--depth', '1', pathToFileURL(a).href, shallow)
    git(shallow, 'remote', 'remove', 'origin')
    assert.deepEqual(repoIds(shallow), [], 'the cut of a shallow clone is no root')
  } finally {
    w.destroy()
  }
})

test('a fresh clone with a hosted remote anchors to the ingested clone without walking its history', () => {
  const w = new World()
  try {
    const first = join(w.home, 'first')
    repo(first, 'x\n')
    git(first, 'remote', 'add', 'origin', 'https://git.example.test/o/x.git')
    chat(w, 'c-first', '2026-10-10T10:00:00Z', first, join(first, 'src/x.ts'), 'node --test test/x.test.ts', '-home-first')
    w.cfg.roots.push(first)
    w.archive()
    w.ingest('x.db', { db: join(w.memDir, 'graph.db') })
    // A second clone as the trap runner makes one: its hosted remote put back by name.
    const fresh = join(w.home, 'fresh')
    git(w.home, 'clone', '-q', first, fresh)
    git(fresh, 'remote', 'set-url', 'origin', 'https://git.example.test/o/x.git')
    const g = new Graph(join(w.memDir, 'graph.db'))
    const want = g.anchorOf(join(first, 'src/x.ts'))
    g.scopeTo(fresh)
    const trace = join(w.home, 'git-trace.txt')
    process.env.GIT_TRACE = trace
    let got = ''
    try {
      got = g.anchorOf(join(fresh, 'src/x.ts'))
    } finally {
      delete process.env.GIT_TRACE
    }
    assert.equal(got, want)
    assert.ok(!(existsSync(trace) ? readFileSync(trace, 'utf8') : '').includes('rev-list'), 'no history walk in the hook path')
  } finally {
    w.destroy()
  }
})

test('a file of another known repo, named by its absolute path, still has its history with a scope set', async () => {
  const { tempDir, writeGraph } = await import('./mcp-fixture.ts')
  const { DatabaseSync } = await import('node:sqlite')
  const { realpathSync } = await import('node:fs')
  const w = new World()
  try {
    const own = join(w.home, 'own')
    const other = join(w.home, 'other')
    repo(own, 'x\n')
    repo(other, 'y\n')
    const db0 = writeGraph(tempDir())
    const db = new DatabaseSync(db0)
    db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)')
    const [o, t] = [own, other].map((d) => realpathSync(d).replace(/\\/g, '/'))
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('repo_ids', ?)").run(JSON.stringify({ [o!]: ['example.test/o/own'], [t!]: ['example.test/o/other'] }))
    db.prepare("INSERT INTO nodes VALUES (?, 'file', 'x.ts', '', '', '', 'p', '', '{}')").run(`file:${t}/src/x.ts`)
    db.close()
    const g = new Graph(db0)
    g.scopeTo(own)
    assert.deepEqual(g.exact(join(other, 'src/x.ts')).map((e) => e.id), [`file:${t}/src/x.ts`])
    assert.deepEqual(g.exact('src/x.ts').map((e) => e.id), [], 'a relative path still means this repo')
  } finally {
    w.destroy()
  }
})

test('a checkout whose git fails keeps the repo ids recorded before', async () => {
  const { repoIdsOf } = await import('../src/ingest/repos.ts')
  const { realpathSync } = await import('node:fs')
  const w = new World()
  try {
    const dir = join(w.home, 'broken')
    mkdirSync(join(dir, '.git'), { recursive: true }) // a .git folder git cannot read
    const key = realpathSync(dir).replace(/\\/g, '/')
    assert.deepEqual(repoIdsOf([dir], [], { [key]: ['example.test/o/broken'] }), { [key]: ['example.test/o/broken'] })
  } finally {
    w.destroy()
  }
})
