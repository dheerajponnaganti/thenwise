// The repeat-failure meter, version 0: how often a known failure happens again. A known failure is a test that failed right
// after an edit to a file (the test history keeps both). A later session that edits that file is exposed to it; it repeats
// the failure when the same test fails right after it edits the file again. Counted over the whole store, before Thenwise
// could warn, this is the baseline every later trap mechanism is measured against.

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
  if (!s.cards) return 'repeats: no known failure yet (a test that failed right after an edit to a file).'
  const rel = (c: Card) => c.anchor.includes(':') ? c.anchor.slice(c.anchor.indexOf(':') + 1) : c.file
  const lines = [
    `repeats: ${s.cards} known failure${s.cards === 1 ? '' : 's'} (a test that failed right after an edit to a file).`,
    `${s.exposures} later session${s.exposures === 1 ? '' : 's'} edited one of those files; ${s.repeats} failed the same test again after editing it: a repeat rate of ${Math.round(s.rate * 100)}%.`,
  ]
  if (s.worst.length) lines.push('', 'Repeated most:', ...s.worst.slice(0, 5).map((c) => `- \`${rel(c)}\` with \`${c.key}\`: ${c.repeats.size} of ${c.exposures.size} later sessions`))

  return lines.join('\n')
}
