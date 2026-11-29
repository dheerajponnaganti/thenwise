// Trap cards: what a fix removed. A fix commit (its subject starts with "fix", or its body says "Fixes #n") records a
// failure in the code itself: the lines it took out are the approach that failed, and the tests it touched can show it.
// Each card goes on its commit node (`extra.trap`), so a full rebuild and an update make the same store.

import { maskSecrets } from '../core/secrets.ts'
import type { CommitRec } from './parts.ts'

export const FIX_SUBJECT = /^fix(?:\([^)]*\))?!?:\s*|^fix(?:es|ed)?\b/i
export const FIXES_ISSUE = /\bfix(?:es|ed)? #\d+/i
// Many fixes name the right behaviour in the subject ("writing a secret file is not reading it") and the failure at the
// start of the body ("was held as a read ... could not run"). Those words count only there, and never in a feature, chore,
// docs, test, CI or release commit.
const FAILED = /\b(?:was|were) (?:held|treated|read|blocked|wrong|missing|lost|ignored|skipped|cut)\b|\bcould(?: not|n't)\b|\bdid(?: not|n't)\b|\bno longer\b|\bbroke(?:n)?\b|\bregression\b|\bstopped working\b|\bcrash(?:ed)?\b/i
const NOT_A_FIX = /^(?:feat|chore|docs|test|tests|ci|refactor|perf|style|build|release)(?:\(|:|!)|^(?:release|v?\d+\.\d+)|^\S+ v?\d+\.\d+(?:\.\d+)?\b/i
export const isFix = (subject: string, body: string) =>
  FIX_SUBJECT.test(subject) || FIXES_ISSUE.test(body) || (!NOT_A_FIX.test(subject) && FAILED.test(`${subject}\n${body.slice(0, 400)}`))

export interface Trap { files: Record<string, string[]>; tests: string[] }

const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/
// Built or generated files say nothing about an approach.
const SKIP = /(^|\/)(dist|plugin|build|node_modules|vendor)\/|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum)$|\.(min\.js|map|snap|svg|png|jpg)$/
const LINES_PER_FILE = 6
const FILES = 8

/** The lines worth remembering: long enough to name something, not a comment, not only brackets. */
const keyLine = (l: string) => l.length >= 12 && /[A-Za-z]{3}/.test(l) && !/^(\/\/|#|\*|\/\*|<!--|--)/.test(l)
export const normLine = (l: string) => l.replace(/\s+/g, ' ').trim()

/** Cards for the fix commits among `recs`, from one `git log -p` over them. `diff` runs git in the repo. */
export function addTraps(recs: CommitRec[], diff: (shas: string[]) => string | null): void {
  const fixes = recs.filter((c) => isFix(c.node.title, c.node.text))
  if (!fixes.length) return
  const raw = diff(fixes.map((c) => c.node.extra.sha as string))
  if (!raw) return
  const bySha = new Map(fixes.map((c) => [c.node.extra.sha as string, c]))
  for (const part of raw.split('\x1e').slice(1)) {
    const nl = part.indexOf('\n')
    const rec = bySha.get(part.slice(0, nl).trim())
    if (!rec) continue
    const removed = new Map<string, string[]>()
    const added = new Map<string, Set<string>>()
    let file = ''
    for (const line of part.slice(nl + 1).split('\n')) {
      if (line.startsWith('diff --git ')) file = ''
      else if (line.startsWith('--- ')) continue
      else if (line.startsWith('+++ ')) file = line.startsWith('+++ b/') ? line.slice(6) : ''
      else if (file && line.startsWith('-')) removed.set(file, [...(removed.get(file) ?? []), normLine(line.slice(1))])
      else if (file && line.startsWith('+')) added.set(file, (added.get(file) ?? new Set()).add(normLine(line.slice(1))))
    }
    // A line the same fix also adds was moved, not removed.
    const files: Record<string, string[]> = {}
    for (const [f, ls] of removed) {
      if (SKIP.test(f) || TEST_FILE.test(f) || Object.keys(files).length >= FILES) continue
      const keep = [...new Set(ls.filter((l) => keyLine(l) && !added.get(f)?.has(l)))].slice(0, LINES_PER_FILE).map((l) => maskSecrets(l).text)
      if (keep.length) files[f] = keep
    }
    const tests = rec.files.filter((f) => TEST_FILE.test(f) && !SKIP.test(f))
    if (Object.keys(files).length) rec.node.extra.trap = { files, tests } satisfies Trap
  }
}

/** The `git log` arguments that print each fix commit's diff after a \x1e and its sha. */
export const TRAP_LOG = ['log', '--no-walk=unsorted', '--stdin', '-p', '--unified=0', '--no-color', '--no-ext-diff', '--format=%x1e%H']
