// The repeat-failure meter, version 0: how often a known failure happens again. A known failure is a test that failed right
// after an edit to a file (the test history keeps both). A later session that edits that file is exposed to it; it repeats
// the failure when the same test fails right after it edits the file again. Counted over the whole store, before Thenwise
// could warn, this is the baseline every later trap mechanism is measured against.

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

import { tokenize } from '../core/tokenize.ts'
import { normLine } from '../ingest/traps.ts'
import type { Graph } from './engine.ts'

interface Card { anchor: string; key: string; file: string; first: string; session: string; exposures: Set<string>; repeats: Set<string> }

/** Known failures, the later sessions that edited their file, and those that failed the same test again. */
export function repeatStats(g: Graph, since = 0) {
  const fails = g.db.prepare(`SELECT t.key, t.at, t.after AS file, n.source AS session FROM tests t JOIN nodes n ON n.id = t.node
    WHERE t.failed = 1 AND t.after IS NOT NULL AND n.source != '' ORDER BY t.at`).all() as { key: string; at: string; file: string; session: string }[]
  const edits = g.db.prepare(`SELECT c.file, min(c.at) AS at, n.source AS session FROM changes c JOIN nodes n ON n.id = c.node
    WHERE n.source != '' GROUP BY c.file, n.source`).all() as { file: string; at: string; session: string }[]
  const inScope = (file: string) => g.scope === undefined || (!!g.topOf(file) && g.ours(g.topOf(file)))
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

/** The meter as text for `thenwise repeats`. */
export function repeatsReport(g: Graph, since = 0): string {
  const s = repeatStats(g, since)
  if (!s.cards && !fixRegressions(g, since).length) return 'repeats: no known failure yet (a test that failed right after an edit to a file, or a fix that removed an approach).'
  const rel = (c: Card) => c.anchor.includes(':') ? c.anchor.slice(c.anchor.indexOf(':') + 1) : c.file
  const lines = [
    `repeats: ${s.cards} known failure${s.cards === 1 ? '' : 's'} (a test that failed right after an edit to a file).`,
    `${s.exposures} later session${s.exposures === 1 ? '' : 's'} edited one of those files; ${s.repeats} failed the same test again after editing it: a repeat rate of ${Math.round(s.rate * 100)}%.`,
  ]
  if (s.worst.length) lines.push('', 'Repeated most:', ...s.worst.slice(0, 5).map((c) => `- \`${rel(c)}\` with \`${c.key}\`: ${c.repeats.size} of ${c.exposures.size} later sessions`))
  const fixes = fixRegressions(g, since)
  if (fixes.length) {
    const touched = fixes.filter((f) => f.later > 0)
    const undone = fixes.filter((f) => f.back.length)
    lines.push('', `fixes: ${fixes.length} file${fixes.length === 1 ? '' : 's'} where a fix removed an approach. ${touched.length} were changed again later; in ${undone.length} a later commit put a removed line back.`)
    for (const f of undone.slice(0, 5)) lines.push(`- \`${f.file}\`: "${f.title.slice(0, 70)}" (${f.id.split(':').pop()!.slice(0, 7)}), put back in ${f.back.join(', ')}`)
  }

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

export interface TrapCard { id: string; sha: string; at: string; title: string; why: string; lines: string[]; tests: string[] }
/** The trap cards of one file: fixes that removed lines from it, in any checkout of its repo, newest first. */
export function trapsOf(g: Graph, file: string): TrapCard[] {
  const at = g.anchorOf(file)
  const rel = at.includes(':') ? at.slice(at.indexOf(':') + 1) : ''
  if (!rel) return []
  const rows = g.db.prepare(`SELECT id, title, text, at, source, extra FROM nodes WHERE kind = 'commit' AND extra LIKE ? ORDER BY at DESC`).all(`%"trap"%${JSON.stringify(rel).slice(1, -1).replace(/[\\%_]/g, '\\$&')}%`) as { id: string; title: string; text: string; at: string; source: string; extra: string }[]
  const out: TrapCard[] = []
  for (const r of rows) {
    const trap = JSON.parse(r.extra).trap as { files: Record<string, string[]>; tests: string[] } | undefined
    const lines = trap?.files[rel]
    if (!lines || g.anchorOf(`${r.source}/${rel}`) !== at) continue
    const subject = r.title.replace(/ \(#\d+\)$/, '').trim()
    const body = r.text.split('\n').filter((l) => l.trim() && l.trim() !== subject && l.trim() !== r.title.trim()).join(' ').replace(/\s+/g, ' ')
    out.push({ id: r.id, sha: r.id.split(':').pop()!.slice(0, 7), at: r.at.slice(0, 10), title: r.title, why: /^(.+?[.!?])(?=\s|$)/.exec(body)?.[1] ?? body.slice(0, 200), lines, tests: trap!.tests })
  }

  // A failed edit in a session: the lines it brought in, and the test that failed after it.
  const base = at.slice(at.indexOf(':') + 1).split('/').pop()!.replace(/[\\%_]/g, '\\$&')
  const turns = g.db.prepare(`SELECT id, title, at, extra FROM nodes WHERE kind = 'turn' AND extra LIKE ? ESCAPE '\\' ORDER BY at DESC`).all(`%"trap"%${base}%`) as { id: string; title: string; at: string; extra: string }[]
  for (const r of turns) {
    const x = JSON.parse(r.extra) as { trap?: { files: Record<string, string[]>; tests: string[] }; deadEnd?: string }
    for (const [f, lines] of Object.entries(x.trap?.files ?? {})) {
      if (g.anchorOf(f) !== at) continue
      out.push({ id: r.id, sha: r.id.replace(/^turn:/, '').slice(0, 8), at: r.at.slice(0, 10), title: r.title, why: x.deadEnd ?? '', lines, tests: x.trap!.tests })
    }
  }

  return out
}

const STRUCTURAL = new Set(['undone', 'failed-test', 'marked', 'revert', 'closed-pr'])
/** At the start of a task: the one record of this project's past failures that shares the most words with the task, when it
 * shares at least three. A failed edit, a test that failed after an edit, or a fix that removed an approach; never a guess. */
/** Share of a task's word weight a record must hold to count as the same task. In r038 the record of the same task held 0.44
 * to 0.78, an unrelated one 0.07 to 0.19. */
const TASK_COVER = 0.3
export function taskTrap(g: Graph, prompt: string): { id: string; at: string; text: string } | undefined {
  const want = new Set(tokenize(prompt).filter((t) => t.length >= 4))
  if (want.size < 3) return undefined
  // By weight, not by count: common words (file, read, test) shared with an unrelated record must not raise a warning.
  const weight = Object.fromEntries([...want].map((t) => [t, g.wordIdf(t)]))
  const total = Object.values(weight).reduce((a, w) => a + w, 0)
  const rows = g.db.prepare(`SELECT id, kind, title, text, at, source, extra FROM nodes WHERE (kind = 'turn' AND extra LIKE '%"deadEndKind"%') OR (kind = 'commit' AND extra LIKE '%"trap"%')`).all() as { id: string; kind: string; title: string; text: string; at: string; source: string; extra: string }[]
  let best: { id: string; at: string; text: string; score: number } | undefined
  for (const r of rows) {
    const x = JSON.parse(r.extra) as { deadEnd?: string; deadEndKind?: string; trap?: { files: Record<string, string[]> } }
    if (r.kind === 'turn' && !STRUCTURAL.has(x.deadEndKind ?? '')) continue
    const n = g.nodes.get(r.id)
    if (!n || !g.inScope(n)) continue
    const files = Object.keys(x.trap?.files ?? {})
    const text = r.kind === 'commit' ? `${r.title}. ${r.text.split('\n').filter((l) => l.trim()).slice(0, 4).join(' ')}` : `${x.deadEnd ?? ''}`
    const have = new Set(tokenize(`${r.title} ${text} ${files.join(' ')}`))
    const shared = [...want].filter((t) => have.has(t))
    const score = total ? shared.reduce((a, t) => a + weight[t]!, 0) / total : 0
    if (shared.length >= 3 && score >= TASK_COVER && (!best || score > best.score || (score === best.score && r.at > best.at))) best = { id: r.id, at: r.at.slice(0, 10), text: text.replace(/\s+/g, ' ').slice(0, 300), score }
  }

  return best && { id: best.id, at: best.at, text: best.text }
}
