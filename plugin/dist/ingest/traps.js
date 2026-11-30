// Trap cards: what a fix removed. A fix commit (its subject starts with "fix", or its body says "Fixes #n") records a
// failure in the code itself: the lines it took out are the approach that failed, and the tests it touched can show it.
// Each card goes on its commit node (`extra.trap`), so a full rebuild and an update make the same store.
import { maskSecrets } from "../core/secrets.js";
export const FIX_SUBJECT = /^fix(?:\([^)]*\))?!?:\s*|^fix(?:es|ed)?\b/i;
export const FIXES_ISSUE = /\bfix(?:es|ed)? #\d+/i;
// Many fixes name the right behaviour in the subject ("writing a secret file is not reading it") and the failure at the
// start of the body ("was held as a read ... could not run"). Those words count only there, and never in a feature, chore,
// docs, test, CI or release commit.
const FAILED = /\b(?:was|were) (?:held|treated|read|blocked|wrong|missing|lost|ignored|skipped|cut)\b|\bcould(?: not|n't)\b|\bdid(?: not|n't)\b|\bno longer\b|\bbroke(?:n)?\b|\bregression\b|\bstopped working\b|\bcrash(?:ed)?\b/i;
const NOT_A_FIX = /^(?:feat|chore|docs|test|tests|ci|refactor|perf|style|build|release)(?:\(|:|!)|^(?:release|v?\d+\.\d+)|^\S+ v?\d+\.\d+(?:\.\d+)?\b/i;
/** The body's first paragraph past the subject (a commit body may start by repeating it): later paragraphs tell any change's story. */
const opening = (subject, body) => {
    const own = subject.replace(/ \(#\d+\)$/, '').trim();
    return body.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && p !== own && p !== subject.trim()) ?? '';
};
export const isFix = (subject, body) => FIX_SUBJECT.test(subject) || FIXES_ISSUE.test(body) || (!NOT_A_FIX.test(subject) && FAILED.test(`${subject}\n${opening(subject, body).slice(0, 400)}`));
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/;
export const isTestPath = (f) => TEST_FILE.test(f);
// Built or generated files say nothing about an approach.
const SKIP = /(^|\/)(dist|plugin|build|node_modules|vendor)\/|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum)$|\.(min\.js|map|snap|svg|png|jpg)$/;
const LINES_PER_FILE = 6;
const FILES = 8;
// Lines any edit carries, which name no approach: imports and re-exports, bare returns, lone brackets, catch and else lines.
const BOILERPLATE = /^(?:import\b|export\b.*\bfrom\s*['"]|(?:const|let|var)\s+[\w{}\s,]+=\s*require\(|return(?:\s+(?:undefined|null|true|false|void 0))?;?$|\}?\s*(?:catch\b[^{]*|else|finally)\s*\{?$|[\s{}()[\];,]*$)/;
/** The lines worth remembering: long enough to name something, not a comment, not boilerplate. */
export const keyLine = (l) => l.length >= 12 && /[A-Za-z]{3}/.test(l) && !/^(\/\/|#|\*|\/\*|<!--|--)/.test(l) && !BOILERPLATE.test(l);
export const normLine = (l) => l.replace(/\s+/g, ' ').trim();
/** Cards for the fix commits among `recs`, from `git log -p` over them, 200 at a time. `diff` runs git in the repo. False
 * when git failed for some of them. */
export function addTraps(recs, diff) {
    const fixes = recs.filter((c) => isFix(c.node.title, c.node.text));
    let ok = true;
    let raw = '';
    for (let i = 0; i < fixes.length; i += 200) {
        const part = diff(fixes.slice(i, i + 200).map((c) => c.node.extra.sha));
        if (part === null)
            ok = false;
        else
            raw += part;
    }
    const bySha = new Map(fixes.map((c) => [c.node.extra.sha, c]));
    for (const part of raw.split('\x1e').slice(1)) {
        const nl = part.indexOf('\n');
        const rec = bySha.get(part.slice(0, nl).trim());
        if (!rec)
            continue;
        const removed = new Map();
        const added = new Map();
        let file = '';
        let hunk = false; // past a file's first @@, a line starting --- or +++ is a removed -- or added ++ line
        for (const line of part.slice(nl + 1).split('\n')) {
            if (line.startsWith('diff --git '))
                (file = ''), (hunk = false);
            else if (!hunk && line.startsWith('--- '))
                continue;
            else if (!hunk && line.startsWith('+++ '))
                file = line.startsWith('+++ b/') ? line.slice(6) : '';
            else if (line.startsWith('@@'))
                hunk = true;
            else if (file && line.startsWith('-'))
                removed.set(file, [...(removed.get(file) ?? []), normLine(line.slice(1))]);
            else if (file && line.startsWith('+'))
                added.set(file, (added.get(file) ?? new Set()).add(normLine(line.slice(1))));
        }
        // A line the same fix also adds was moved, not removed.
        const files = {};
        for (const [f, ls] of removed) {
            if (SKIP.test(f) || TEST_FILE.test(f) || Object.keys(files).length >= FILES)
                continue;
            const keep = [...new Set(ls.filter((l) => keyLine(l) && !added.get(f)?.has(l)))].slice(0, LINES_PER_FILE).map((l) => maskSecrets(l).text);
            if (keep.length)
                files[f] = keep;
        }
        const tests = rec.files.filter((f) => TEST_FILE.test(f) && !SKIP.test(f));
        if (Object.keys(files).length)
            rec.node.extra.trap = { files, tests };
    }
    return ok;
}
/** The `git log` arguments that print each fix commit's diff after a \x1e and its sha. */
export const TRAP_LOG = ['log', '--no-walk=unsorted', '--stdin', '-p', '--unified=0', '--no-color', '--no-ext-diff', '--format=%x1e%H'];
