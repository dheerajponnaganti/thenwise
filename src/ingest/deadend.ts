// Dead ends found at ingest by fixed phrase rules, no model: a sentence that records a path being given up.
// The flag is automatic (extra.deadEnd), apart from curated dead_end notes, which only come from accepted proposals.

import { createHash } from 'node:crypto'

import { isTestFile, testKey } from './facts.ts'
import { failExcerpt } from './transcript.ts'
import { isTestPath, normLine } from './traps.ts'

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
  files?: string[] // what failed: the file an undone edit was in, or the source files a failing test ran over
  lines?: Record<string, string[]> // per file, what the failed edits brought in: the approach, for a trap card's holds
  cmd?: string // the test command that failed
  code?: Record<string, string> // per file, the code as it stood when the test failed
  test?: string // the failing test's source, when the session wrote or edited it
  output?: string // what the failed run printed: the failing test, its assertion and its values
}

const alias = (p: string) => p.split('/').slice(-2).join('/')
const short = (id: string) => id.slice(0, 8)
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3)}...` : s)
const CODE_MAX = 6000 // failed code on one card, all files
const TEST_MAX = 3000 // test source on one card
const LINES_MAX = 40 // lines per file a later edit is checked against
const TEMP = /\/claude-\d+\/[^/]+\/[^/]+\/scratchpad\// // Claude Code's scratchpad: patch scripts and copies, not the project's code
const DOC = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i // notes and docs: no test runs them

const cdOf = (key: string) => /^cd\s+(\S+)/.exec(key)?.[1] ?? ''

type Change = { file: string; oldHash: string; newHash: string; at: string; added?: string[]; text?: string; whole?: boolean }
type Run = { at: string; failed: boolean; cmd?: string; output?: string }

/** Each file's text as of the end of `before`: the file as its last change left it, else the new text of its changes in
 * `span`. Cut to `max` characters over all files, in order. */
function textsOf(files: string[], before: Change[], span: Change[], max: number): Record<string, string> {
  const out: Record<string, string> = {}
  let left = max
  for (const f of files) {
    const last = before.filter((c) => c.file === f).pop()
    const t = last?.whole ? last.text! : span.filter((c) => c.file === f && c.text).map((c) => c.text).join('\n...\n')
    if (!t || left <= 0) continue
    out[f] = t.slice(0, left)
    left -= out[f]!.length
  }
  return out
}

/**
 * Dead ends from what happened in one session, not from what was said: an edit that a later edit puts back (the new
 * text hashes to an earlier old text), and a test that fails and never passes again in the session. That one is keyed by
 * the turn of its last failing run and names the source files edited since the test last passed. Sessions do not cross:
 * an undo next week is a new decision, not this attempt failing.
 */
export function structural(turns: { id: string; changes?: Change[]; tests?: Run[] }[], cwd = ''): Map<string, Structural> {
  const out = new Map<string, Structural>()
  // A test file by its path inside the project: a folder named test above the project makes no file a test.
  const top = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  const isTest = (f: string) => isTestPath(top && f.startsWith(`${top}/`) ? f.slice(top.length + 1) : f.split('/').slice(-3).join('/'))
  const seen = new Map<string, { hash: string; turn: string; added?: string[] }[]>() // file -> earlier old texts
  const edits: Change[] = []
  let green = 0 // edits made before the last clean run of any test: the code passed what it ran then
  const red = new Map<string, { turn: string; run: Run; from: number; upto: number }>() // test -> its last run, while failing
  for (const t of turns) {
    const events = [...(t.changes ?? []).map((c) => ({ at: c.at, c })), ...(t.tests ?? []).map((x) => ({ at: x.at, x }))].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    for (const e of events) {
      if ('x' in e) {
        const key = testKey(e.x!.cmd ?? '', cwd)
        if (e.x!.failed) red.set(key, { turn: t.id, run: e.x!, from: green, upto: edits.length })
        else {
          // A clean run shows the test passes: the same test, a run of the same test files and more, or the whole suite.
          const ran = key.split(' ').filter(isTestFile)
          green = edits.length
          // The whole suite counts only in the folder the failed run went to (`cd <folder> && ...`).
          for (const k of [...red.keys()]) if (k === key || (!ran.length && cdOf(k) === cdOf(key)) || (k.split(' ').some(isTestFile) && k.split(' ').filter(isTestFile).every((f) => ran.includes(f)))) red.delete(k)
        }
        continue
      }
      const c = e.c!
      const before = seen.get(c.file) ?? []
      const back = c.newHash ? before.find((b) => b.hash === c.newHash && b.turn !== t.id) : undefined
      if (back && !out.has(t.id)) out.set(t.id, { text: `undone edit to ${alias(c.file)} (made in turn ${short(back.turn)}, put back in turn ${short(t.id)})`, kind: 'undone', files: [c.file], ...(back.added?.length ? { lines: { [c.file]: back.added.slice(0, LINES_MAX) } } : {}) })
      if (c.oldHash) seen.set(c.file, [...before, { hash: c.oldHash, turn: t.id, added: c.added }])
      edits.push(c)
    }
  }
  // A test the session left failing, newest first: a turn keeps one dead end.
  for (const r of [...red.values()].sort((a, b) => b.upto - a.upto)) {
    const before = edits.slice(0, r.upto)
    const span = edits.slice(r.from, r.upto)
    // A run that goes to a folder first (`cd <folder> && npm test`) tests the files in it, not the session's other edits.
    const dir = cdOf(testKey(r.run.cmd ?? '', cwd)).replace(/^["']|["']$/g, '').replace(/^~/, '').replace(/\/+$/, '')
    const files = [...new Set(span.map((c) => c.file).filter((f) => !isTest(f) && !DOC.test(f) && !TEMP.test(f) && (!dir || f.includes(`${dir}/`))))]
    if (out.has(r.turn) || !files.length) continue
    const cmd = r.run.cmd ?? ''
    // The test's own file: one the command names that the session wrote, else the tests it edited since the last pass.
    const named = [...new Set(before.map((c) => c.file).filter((f) => isTest(f) && cmd.includes(f.split('/').pop()!)))]
    const tests = named.length ? named : [...new Set(span.map((c) => c.file).filter(isTest))]
    const whole = textsOf(files, before, span, Infinity)
    const code = textsOf(files, before, span, CODE_MAX)
    const test = Object.entries(textsOf(tests, before, span, TEST_MAX)).map(([f, t]) => `// ${alias(f)}\n${t}`).join('\n\n').slice(0, TEST_MAX)
    // What the edits brought in that the failed code still had.
    const lines = Object.fromEntries(files.map((f) => {
      const has = whole[f] === undefined ? undefined : new Set(whole[f]!.split('\n').map(normLine))
      return [f, [...new Set(span.filter((c) => c.file === f).flatMap((c) => c.added ?? []))].filter((l) => !has || has.has(l)).slice(0, LINES_MAX)]
    }))
    // The failure of the test the session wrote, or of a file it edited, before other failures in the same run.
    const output = r.run.output === undefined ? undefined : failExcerpt(r.run.output, [...Object.values(textsOf(tests, before, span, Infinity)), ...[...files, ...tests].map((f) => f.split('/').pop()!.replace(/\.[^.]+$/, ''))])
    const cause = output?.replace(/\s+/g, ' ').trim()
    out.set(r.turn, {
      text: `test failed${cause ? `: ${cut(cause, 240)}` : ''}${cmd ? ` (${cut(cmd, 60)})` : ''} after editing ${files.map(alias).join(', ')}`,
      kind: 'failed-test', files, lines, ...(cmd ? { cmd } : {}), ...(Object.keys(code).length ? { code } : {}), ...(test ? { test } : {}), ...(output ? { output } : {}),
    })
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
