// Dead ends found at ingest by fixed phrase rules, no model: a sentence that records a path being given up.
// The flag is automatic (extra.deadEnd), apart from curated dead_end notes, which only come from accepted proposals.

import { createHash } from 'node:crypto'

const STRONG = /\b(?:reverted|rolled back|gave up|did not work|didn'?t work|does not work anymore|made it worse|too slow|abandoned|not wanted)\b/i
// Common in plain design talk ("use X instead of Y"), so they count only next to a past-attempt cue.
const WEAK = /\b(?:broke|dropped|went back to|replaced by|instead of)\b/i
const CUE = /\b(?:originally|previously|at first|first attempt|first try|turned out|tried)\b/i

/** Text with code, quotes and tables taken out: a phrase inside them does not record a decision. */
function prose(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .split('\n')
    .filter((l) => !/^\s*(?:>|\|)/.test(l))
    .join('\n')
}

/** The first sentence of `text` that records a dropped approach, or undefined. */
export function deadEnd(text: string): string | undefined {
  for (const raw of prose(text).split(/(?<=[.!])\s+|\n+/)) {
    const s = raw.replace(/^[\s*#>-]+/, '').replace(/\s+/g, ' ').trim()
    if (s.length < 15 || s.length > 400 || s.endsWith('?')) continue
    if (/^(?:if|when|whether|should|do not|don'?t|never|to|in case)\b/i.test(s)) continue // advice and conditions, not events
    if (/\b(?:can|could|may|might|will|would|should|to|be) (?:be )?(?:reverted|rolled back)\b/i.test(s)) continue // a future option, not an event
    if (STRONG.test(s) || (WEAK.test(s) && CUE.test(s))) return s.length > 160 ? `${s.slice(0, 157)}...` : s
  }
  return undefined
}

/** A commit: `Revert "..."` in the subject, else a phrase in the body. A sentence that is itself about dead ends (release
 * notes of a tool that records them) describes the feature, not an approach that failed. */
export const commitDeadEnd = (subject: string, body: string): string | undefined => {
  if (/^Revert\b/.test(subject)) return subject
  const d = deadEnd(body)
  return d && !/\bdead[- ]?ends?\b/i.test(d) ? d : undefined
}

export type DeadEndKind = 'undone' | 'failed-test' | 'marked' | 'phrase'
export interface Structural {
  text: string
  kind: DeadEndKind
  file?: string
  lines?: string[] // what the failed edit brought in: the approach, for a trap card
  cmd?: string // the test command that failed after it
}

const alias = (p: string) => p.split('/').slice(-2).join('/')
const short = (id: string) => id.slice(0, 8)

/**
 * Dead ends from what happened in one session, not from what was said: an edit that a later edit puts back (the new
 * text hashes to an earlier old text), and a failed test run followed by work on another file. Keyed by the later
 * turn. Sessions do not cross: an undo next week is a new decision, not this attempt failing.
 */
export function structural(turns: { id: string; prompt?: string; changes?: { file: string; oldHash: string; newHash: string; at: string; added?: string[] }[]; tests?: { at: string; failed: boolean; cmd?: string; error?: string }[] }[]): Map<string, Structural> {
  const out = new Map<string, Structural>()
  // What was being tried: the prompt of the turn that made the edit, so the line names the approach, not only the file.
  const asked = new Map(turns.map((t) => [t.id, (t.prompt ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)]))
  const forWhat = (turn: string | undefined) => (turn && asked.get(turn) ? ` for "${asked.get(turn)}"` : '')
  let editTurn: string | undefined // the turn that made the last edit
  let failedTurn: string | undefined // the turn that made the edit before a failed run
  let failedCmd = ''
  let failedErr = '' // the failed run's first error line: why it failed
  const seen = new Map<string, { hash: string; turn: string; added?: string[] }[]>() // file -> earlier old texts
  let editAdded: string[] | undefined // what the last edit brought in
  let failedAdded: string[] | undefined // what the edit before a failed run brought in
  let lastEdited: string | undefined
  let failedAfter: string | undefined // the file edited before a failed run
  for (const t of turns) {
    const events = [...(t.changes ?? []).map((c) => ({ at: c.at, c })), ...(t.tests ?? []).map((x) => ({ at: x.at, x }))].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    for (const e of events) {
      if ('x' in e) {
        // Copied now: a later edit to the same file must not take the failed run's edit and turn.
        if (e.x!.failed && lastEdited) (failedAfter = lastEdited), (failedCmd = e.x!.cmd ?? ''), (failedErr = e.x!.error ?? ''), (failedTurn = editTurn), (failedAdded = editAdded)
        else if (!e.x!.failed) failedAfter = undefined
        continue
      }
      const c = e.c!
      const before = seen.get(c.file) ?? []
      const back = c.newHash ? before.find((b) => b.hash === c.newHash && b.turn !== t.id) : undefined
      if (back && !out.has(t.id)) out.set(t.id, { text: `undone edit to ${alias(c.file)}${forWhat(back.turn)} (made in turn ${short(back.turn)}, put back in turn ${short(t.id)})`, kind: 'undone', file: c.file, ...(back.added?.length ? { lines: back.added } : {}) })
      if (c.oldHash) seen.set(c.file, [...before, { hash: c.oldHash, turn: t.id, added: c.added }])
      // The text cuts the command to 60 characters; `cmd` keeps it whole, since the stop hook asks the agent to run it.
      if (failedAfter && c.file !== failedAfter && !out.has(t.id)) out.set(t.id, { text: `tests failed${failedCmd ? ` (${failedCmd.slice(0, 60)}${failedErr ? `: ${failedErr}` : ''})` : ''} after editing ${alias(failedAfter)}${forWhat(failedTurn)}; moved on to ${alias(c.file)}`, kind: 'failed-test', file: failedAfter, ...(failedAdded?.length ? { lines: failedAdded } : {}), ...(failedCmd ? { cmd: failedCmd } : {}) })
      if (failedAfter && c.file !== failedAfter) failedAfter = undefined
      lastEdited = c.file
      editTurn = t.id
      editAdded = c.added
    }
  }

  return out
}

/** A prompt line `[dead-end] text`: the person says this attempt failed. */
export const markedDeadEnd = (prompt: string): string | undefined => /^\s*\[dead-end\]\s*(\S.*)$/im.exec(prompt)?.[1]?.trim().slice(0, 300)

/** `[question] text` lines: a question one agent or person leaves for whoever picks the work up next. */
export const markedQuestions = (text: string): string[] => [...text.matchAll(/^\s*\[question\]\s*(\S.*)$/gim)].map((m) => m[1]!.trim().slice(0, 300))
/** `[answer q-3f2a] text` or `[answer] text` lines: they close an open question, by its id or by naming it. */
export const markedAnswers = (text: string): { id: string; text: string }[] => [...text.matchAll(/^\s*\[answer(?:\s+(q-[0-9a-f]{4}))?\]\s*(\S.*)$/gim)].map((m) => ({ id: m[1] ?? '', text: m[2]!.trim().slice(0, 300) }))
/** A question's short id, the same everywhere it shows: q- and four hex digits of its text. */
export const questionId = (q: string) => `q-${createHash('sha1').update(q.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 4)}`
