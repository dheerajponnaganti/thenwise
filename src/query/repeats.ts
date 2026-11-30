// The repeat-failure meter, version 0: how often a known failure happens again. A known failure is a test that failed right
// after an edit to a file (the test history keeps both). A later session that edits that file is exposed to it; it repeats
// the failure when the same test fails right after it edits the file again. Counted over the whole store, before Thenwise
// could warn, this is the baseline every later trap mechanism is measured against.

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

import { readLog } from '../core/log.ts'
import { tokenize } from '../core/tokenize.ts'
import { keyLine, normLine } from '../ingest/traps.ts'
import { normPath } from '../core/vault-index.ts'
import { type Graph, realish } from './engine.ts'

/** The path from the checkout top in an anchor, '' for a path in no known checkout. */
const relOf = (anchor: string) => (anchor.includes('\0') ? anchor.slice(anchor.indexOf('\0') + 1) : '')
/** The known checkout that holds a file, through a symlink or a deleted folder as anchorOf finds it. */
const topOf = (g: Graph, file: string) => g.topOf(file) || g.topOf(realish(normPath(file)))

interface Card { anchor: string; key: string; file: string; first: string; session: string; exposures: Set<string>; repeats: Set<string> }

/** Known failures, the later sessions that edited their file, and those that failed the same test again. */
export function repeatStats(g: Graph, since = 0) {
  const fails = g.db.prepare(`SELECT t.key, t.at, t.after AS file, n.source AS session FROM tests t JOIN nodes n ON n.id = t.node
    WHERE t.failed = 1 AND t.after IS NOT NULL AND n.source != '' ORDER BY t.at`).all() as { key: string; at: string; file: string; session: string }[]
  const edits = g.db.prepare(`SELECT c.file, min(c.at) AS at, n.source AS session FROM changes c JOIN nodes n ON n.id = c.node
    WHERE n.source != '' GROUP BY c.file, n.source`).all() as { file: string; at: string; session: string }[]
  const inScope = (file: string) => g.scope === undefined || (!!topOf(g, file) && g.ours(topOf(g, file)))
  const cards = new Map<string, Card>()
  for (const f of fails) {
    if (!inScope(f.file)) continue
    const anchor = g.anchorOf(f.file)
    const id = `${anchor}\0${f.key}`
    const c = cards.get(id)
    if (!c) cards.set(id, { anchor, key: f.key, file: f.file, first: f.at, session: f.session, exposures: new Set(), repeats: new Set() })
    // The same failure in a later session, after an edit to the file: a repeat (and so an exposure) of the first.
    else if (f.session !== c.session && f.at > c.first && Date.parse(f.at) >= since) (c.exposures.add(f.session), c.repeats.add(f.session))
  }
  const byAnchor = new Map<string, Card[]>()
  for (const c of cards.values()) byAnchor.set(c.anchor, [...(byAnchor.get(c.anchor) ?? []), c])
  for (const e of edits) {
    if (Date.parse(e.at) < since || !inScope(e.file)) continue
    for (const c of byAnchor.get(g.anchorOf(e.file)) ?? []) if (e.session !== c.session && e.at > c.first) c.exposures.add(e.session)
  }
  const all = [...cards.values()]
  const exposures = all.reduce((n, c) => n + c.exposures.size, 0)
  const repeats = all.reduce((n, c) => n + c.repeats.size, 0)

  return { cards: all.length, exposures, repeats, rate: exposures ? repeats / exposures : 0, worst: all.filter((c) => c.repeats.size).sort((a, b) => b.repeats.size - a.repeats.size || (a.first < b.first ? -1 : 1)) }
}

/** What the trap hooks did, from the log (`dir`, the data folder): held edits and their overrides, stop reminders and task
 * warnings, each with what it named most. The standing count of alarms, true or false. '' when none is logged. */
export function alarmsReport(dir: string | undefined, since = 0): string {
  const evs = readLog(dir).filter((e) => Date.parse(e.t) >= since && ['trap_held', 'trap_override', 'stop_probe', 'task_trap'].includes(e.ev))
  if (!evs.length) return ''
  const n = (ev: string) => evs.filter((e) => e.ev === ev).length
  const s = (k: number, one: string) => `${k} ${one}${k === 1 ? '' : 's'}`
  const lines = [`alarms: ${s(n('trap_held'), 'held edit')} (${n('trap_override')} overridden), ${s(n('stop_probe'), 'stop reminder')}, ${s(n('task_trap'), 'task warning')}.`]
  for (const [ev, what] of [['trap_held', 'Held most'], ['stop_probe', 'Stop reminders for'], ['task_trap', 'Task warnings from']] as const) {
    const named = new Map<string, number>()
    for (const e of evs) if (e.ev === ev) named.set(String(e.msg ?? '').replace(/^[^:]+:\s*/, ''), (named.get(String(e.msg ?? '').replace(/^[^:]+:\s*/, '')) ?? 0) + 1)
    if (named.size) lines.push(`${what}: ${[...named].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, c]) => `${k} (${c})`).join(', ')}`)
  }
  return lines.join('\n')
}

/** The meter as text for `thenwise repeats`, with the hooks' alarms from the log in `dir`. */
export function repeatsReport(g: Graph, since = 0, dir?: string): string {
  const s = repeatStats(g, since)
  const fixes = fixRegressions(g, since) // reads git in every repo: once
  const alarms = alarmsReport(dir, since)
  if (!s.cards && !fixes.length) return ['repeats: no known failure yet (a test that failed right after an edit to a file, or a fix that removed an approach).', alarms].filter(Boolean).join('\n\n')
  const rel = (c: Card) => relOf(c.anchor) || c.file
  const lines = [
    `repeats: ${s.cards} known failure${s.cards === 1 ? '' : 's'} (a test that failed right after an edit to a file).`,
    `${s.exposures} later session${s.exposures === 1 ? '' : 's'} edited one of those files; ${s.repeats} failed the same test again after editing it: a repeat rate of ${Math.round(s.rate * 100)}%.`,
  ]
  if (s.worst.length) lines.push('', 'Repeated most:', ...s.worst.slice(0, 5).map((c) => `- \`${rel(c)}\` with \`${c.key}\`: ${c.repeats.size} of ${c.exposures.size} later sessions`))
  if (fixes.length) {
    const touched = fixes.filter((f) => f.later > 0)
    const undone = fixes.filter((f) => f.back.length)
    lines.push('', `fixes: ${fixes.length} file${fixes.length === 1 ? '' : 's'} where a fix removed an approach. ${touched.length} were changed again later; in ${undone.length} a later commit put a removed line back.`)
    for (const f of undone.slice(0, 5)) lines.push(`- \`${f.file}\`: "${f.title.slice(0, 70)}" (${f.id.split(':').pop()!.slice(0, 7)}), put back in ${f.back.join(', ')}`)
  }
  if (alarms) lines.push('', alarms)

  return lines.join('\n')
}

/** Fixes undone later: for each trap card (what a fix removed), the later commits to that file, and those that put a removed
 * line back. Reads git in each repo that is still on disk; a repo that is gone is skipped. */
export function fixRegressions(g: Graph, since = 0) {
  const rows = g.db.prepare(`SELECT id, title, at, source, extra FROM nodes WHERE kind = 'commit' AND extra LIKE '%"trap"%' ORDER BY at`).all() as { id: string; title: string; at: string; source: string; extra: string }[]
  const out: { id: string; title: string; file: string; later: number; back: string[] }[] = []
  for (const r of rows) {
    if (Date.parse(r.at) < since || !existsSync(r.source)) continue
    const sha = r.id.split(':').pop()!
    const trap = JSON.parse(r.extra).trap as { files: Record<string, string[]> }
    for (const [file, lines] of Object.entries(trap.files)) {
      if (g.scope !== undefined && !g.ours(g.topOf(`${r.source}/${file}`) || r.source)) continue
      let log = ''
      try {
        // Only a fix in this checkout's history: otherwise sha..HEAD holds older commits that never saw the fix.
        execFileSync('git', ['-C', r.source, 'merge-base', '--is-ancestor', sha, 'HEAD'], { stdio: 'ignore', windowsHide: true })
        log = execFileSync('git', ['-C', r.source, 'log', '-p', '--unified=0', '--no-color', '--no-ext-diff', '--format=%x1e%H', `${sha}..HEAD`, '--', file], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
      } catch {
        continue // the commit is not on this checkout's history
      }
      const want = new Set(lines.map(normLine))
      const commits = log.split('\x1e').slice(1)
      const back = commits.filter((c) => {
        const ls = c.split('\n')
        const gone = new Set(ls.filter((l) => l.startsWith('-') && !l.startsWith('---')).map((l) => normLine(l.slice(1))))
        return ls.some((l) => l.startsWith('+') && !l.startsWith('+++') && want.has(normLine(l.slice(1))) && !gone.has(normLine(l.slice(1))))
      }).map((c) => c.slice(0, 7))
      out.push({ id: r.id, title: r.title, file, later: commits.length, back })
    }
  }

  return out
}

export interface TrapCard { id: string; sha: string; at: string; title: string; why: string; lines: string[]; tests: string[]; code?: string[] } // code: a session card's whole failed code, as key lines
/** The trap cards of one file: fixes that removed lines from it, in any checkout of its repo, newest first. A fix that never
 * landed (a commit off main or gone from git) and a record `thenwise off` hides are no card. */
export function trapsOf(g: Graph, file: string): TrapCard[] {
  const at = g.anchorOf(file)
  const rel = relOf(at)
  if (!rel) return []
  // canon() joins repos through a chain of shared ids; a card counts only from a checkout that shares one with the scope.
  const ours = (id: string, path: string) => g.inScope(g.nodes.get(id)) && (g.scope === undefined || g.ours(topOf(g, path)))
  const rows = g.db.prepare(`SELECT id, title, text, at, source, extra FROM nodes WHERE kind = 'commit' AND extra LIKE ? ESCAPE '\\' ORDER BY at DESC`).all(`%"trap"%${JSON.stringify(rel).slice(1, -1).replace(/[\\%_]/g, '\\$&')}%`) as { id: string; title: string; text: string; at: string; source: string; extra: string }[]
  const out: TrapCard[] = []
  for (const r of rows) {
    const x = JSON.parse(r.extra) as { trap?: { files: Record<string, string[]>; tests: string[] }; onMain?: boolean; unreachable?: boolean }
    const trap = x.trap
    const lines = trap?.files[rel]
    if (!lines || x.onMain === false || x.unreachable || g.anchorOf(`${r.source}/${rel}`) !== at || !ours(r.id, `${r.source}/${rel}`)) continue
    const subject = r.title.replace(/ \(#\d+\)$/, '').trim()
    const body = r.text.split('\n').filter((l) => l.trim() && l.trim() !== subject && l.trim() !== r.title.trim()).join(' ').replace(/\s+/g, ' ')
    out.push({ id: r.id, sha: r.id.split(':').pop()!.slice(0, 7), at: r.at.slice(0, 10), title: r.title, why: (/^(.+?[.!?])(?=\s|$)/.exec(body)?.[1] ?? body).slice(0, 200), lines, tests: trap!.tests })
  }

  // A failed edit in a session: the lines it brought in, and the test that failed after it.
  const base = rel.split('/').pop()!.replace(/[\\%_]/g, '\\$&')
  const turns = g.db.prepare(`SELECT id, title, at, extra FROM nodes WHERE kind = 'turn' AND extra LIKE ? ESCAPE '\\' ORDER BY at DESC`).all(`%"trap"%${base}%`) as { id: string; title: string; at: string; extra: string }[]
  for (const r of turns) {
    const x = JSON.parse(r.extra) as { trap?: { files: Record<string, string[]>; tests: string[] }; deadEnd?: string }
    for (const [f, lines] of Object.entries(x.trap?.files ?? {})) {
      if (g.anchorOf(f) !== at || !ours(r.id, f) || laterFix(g, r.id)) continue
      const code = (x.trap as { code?: Record<string, string> }).code?.[f]
      out.push({ id: r.id, sha: r.id.replace(/^turn:/, '').slice(0, 8), at: r.at.slice(0, 10), title: r.title, why: x.deadEnd ?? '', lines, tests: x.trap!.tests, ...(code ? { code: [...new Set(code.split('\n').map(normLine).filter(keyLine))] } : {}) })
    }
  }

  return out
}

/** What fixed a session's trap card later, as a line: a fix commit that landed on one of its files, or a clean run of the
 * test that failed, in the same project. Undefined while the failure is open. */
export function laterFix(g: Graph, id: string): string | undefined {
  const n = g.nodes.get(id)
  const trap = n?.extra?.trap as { files: Record<string, string[]>; cmd?: string } | undefined
  if (!n || !trap) return undefined
  try {
    // The card's own run: the turn may have failed other tests too.
    const failed = g.db.prepare('SELECT key, at FROM tests WHERE node = ? AND failed = 1 ORDER BY cmd = ? DESC, at DESC LIMIT 1').get(id, trap.cmd ?? '') as { key: string; at: string } | undefined
    const pass = failed && (g.db.prepare(`SELECT t.node, t.at FROM tests t JOIN nodes n ON n.id = t.node WHERE t.key = ? AND t.failed = 0 AND t.at > ? AND n.project = ? ORDER BY t.at LIMIT 1`).get(failed.key, failed.at, n.project) as { node: string; at: string } | undefined)
    if (pass) return `passed later in turn ${pass.node.replace(/^turn:/, '').slice(0, 8)} (${pass.at.slice(0, 10)})`
  } catch {} // a store from before test runs were kept
  for (const f of Object.keys(trap.files)) {
    const anchor = g.anchorOf(f)
    const rel = relOf(anchor)
    if (!rel) continue
    const rows = g.db.prepare(`SELECT id, title, at, source, extra FROM nodes WHERE kind = 'commit' AND at > ? AND extra LIKE ? ESCAPE '\\' ORDER BY at`).all(n.at, `%"trap"%${JSON.stringify(rel).slice(1, -1).replace(/[\\%_]/g, '\\$&')}%`) as { id: string; title: string; at: string; source: string; extra: string }[]
    for (const r of rows) {
      const x = JSON.parse(r.extra) as { trap?: { files: Record<string, string[]> }; onMain?: boolean; unreachable?: boolean }
      if (x.trap?.files[rel] && x.onMain !== false && !x.unreachable && g.anchorOf(`${r.source}/${rel}`) === anchor) return `fixed later by ${r.id.split(':').pop()!.slice(0, 7)}: ${r.title}`
    }
  }
  return undefined
}

/** A file's cards as text for `thenwise traps <file>`. */
export function trapsReport(cards: TrapCard[], file: string): string {
  if (!cards.length) return `traps: none for ${file} (no fix removed lines from it, and no failed edit added lines to it).`

  return [`traps: ${cards.length} for ${file}, newest first.`, ...cards.map((c) => {
    const turn = c.id.startsWith('turn:')
    return [`- ${c.at} ${c.id}: ${turn ? `a failed edit in turn ${c.sha}` : `fix ${c.sha} "${c.title}"`}`, ...(c.why ? [`   why: ${c.why}`] : []), ...c.lines.slice(0, 6).map((l) => `   ${turn ? 'added' : 'removed'}: ${l}`), ...(c.tests.length ? [`   tests: ${c.tests.join(', ')}`] : [])].join('\n')
  })].join('\n')
}

const STRUCTURAL = new Set(['undone', 'failed-test', 'marked', 'revert', 'closed-pr'])
/** Share of a task's word weight a record must hold to count as the same task, and of the record's own ask the task must
 * hold. On r039's reworded tasks the record held 0.53 to 0.65 and its ask 0.71 to 0.75; on r038's decoys at most 0.27 and
 * 0.20; on 200 real first prompts the false matches' asks at most 0.26. */
const TASK_COVER = 0.3
// Each weighed word costs an index read; a long prompt (Copilot sends it whole) keeps only its rarest words.
const TASK_WORDS = 40
/** Share of a record's own ask (a turn's prompt, a fix's subject) that the task's words hold, by word weight. */
function askedCover(g: Graph, asked: string, want: Set<string>): number {
  const words = [...new Set(tokenize(asked).filter((t) => t.length >= 4))]
  const total = words.reduce((a, t) => a + g.wordIdf(t), 0)
  return total ? words.filter((t) => want.has(t)).reduce((a, t) => a + g.wordIdf(t), 0) / total : 0
}

/** At the start of a task: the one record of this project's past failures that shares the most words with the task, when it
 * shares at least three. A failed edit, a test that failed after an edit, or a fix that removed an approach; never a guess. */
export function taskTrap(g: Graph, prompt: string): { id: string; at: string; text: string; session: string } | undefined {
  let words = [...new Set(tokenize(prompt).filter((t) => t.length >= 4))]
  if (words.length < 3) return undefined
  if (words.length > TASK_WORDS) {
    let df = new Map<string, number>()
    try {
      df = new Map((g.db.prepare(`SELECT word, df FROM vocab WHERE word IN (${words.map(() => '?').join(',')})`).all(...words) as { word: string; df: number }[]).map((r) => [r.word, r.df]))
    } catch {} // an older store has no vocab: the first words stay
    // A word missing from the vocabulary is in fewer than three passages: rare.
    words = words.map((w, i) => ({ w, i })).sort((a, b) => (df.get(a.w) ?? 0) - (df.get(b.w) ?? 0) || a.i - b.i).slice(0, TASK_WORDS).map((x) => x.w)
  }
  const want = new Set(words)
  // By weight, not by count: common words (file, read, test) shared with an unrelated record must not raise a warning.
  const weight = Object.fromEntries([...want].map((t) => [t, g.wordIdf(t)]))
  const total = Object.values(weight).reduce((a, w) => a + w, 0)
  const rows = g.db.prepare(`SELECT id, kind, title, text, at, source, extra FROM nodes WHERE (kind = 'turn' AND extra LIKE '%"deadEndKind"%') OR (kind = 'commit' AND extra LIKE '%"trap"%')`).all() as { id: string; kind: string; title: string; text: string; at: string; source: string; extra: string }[]
  const found: { id: string; at: string; text: string; session: string; score: number }[] = []
  for (const r of rows) {
    const x = JSON.parse(r.extra) as { deadEnd?: string; deadEndKind?: string; trap?: { files: Record<string, string[]> }; promptLen?: number }
    if (r.kind === 'turn' && !STRUCTURAL.has(x.deadEndKind ?? '')) continue
    const n = g.nodes.get(r.id)
    if (!n || !g.inScope(n)) continue
    const files = Object.keys(x.trap?.files ?? {})
    const text = r.kind === 'commit' ? `${r.title}. ${r.text.split('\n').filter((l) => l.trim()).slice(0, 4).join(' ')}` : `${x.deadEnd ?? ''}`
    // A turn's whole prompt, not only its first line: the same task in other words still shares its rare words.
    const asked = r.kind === 'turn' ? r.text.slice(0, x.promptLen ?? 2000) : ''
    const have = new Set(tokenize(`${r.title} ${asked} ${text} ${files.join(' ')}`))
    const shared = [...want].filter((t) => have.has(t))
    const score = total ? shared.reduce((a, t) => a + weight[t]!, 0) / total : 0
    // Both ways: a long brief holds the words of many tasks, so the task must also hold most of the record's own ask.
    if (shared.length >= 3 && score >= TASK_COVER && askedCover(g, r.kind === 'turn' ? asked : r.title, want) >= TASK_COVER) found.push({ id: r.id, at: r.at.slice(0, 10), text: text.replace(/\s+/g, ' ').slice(0, 400), session: r.source, score })
  }
  // The best match whose failure is still open: a session card fixed later warns no more.
  const best = found.sort((a, b) => b.score - a.score || (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).find((f) => !f.id.startsWith('turn:') || !laterFix(g, f.id))

  return best && { id: best.id, at: best.at, text: best.text, session: best.session }
}
