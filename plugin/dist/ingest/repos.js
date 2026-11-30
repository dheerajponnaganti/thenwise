// Which git repositories a person's chats worked in, found from the chats' working folders. Read only: files are
// looked at and `git config` is read, nothing is written and no network is used.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { normPath } from "../core/vault-index.js";
const tops = new Map();
/** The checkout a folder is in (a worktree's own folder, not its main repo), spelled as the folder is; '' when none. */
export function checkoutTop(dir) {
    let top = tops.get(dir);
    if (top === undefined) {
        top = '';
        for (let d = dir; d && d !== dirname(d); d = dirname(d))
            if (existsSync(join(d, '.git'))) {
                top = d;
                break;
            }
        tops.set(dir, top);
    }
    return top;
}
/** The main repository folder that holds `dir`. A linked worktree maps to its main repo (what `--git-common-dir` gives). */
export function repoRoot(dir) {
    for (let d = resolve(dir);; d = dirname(d)) {
        const dot = join(d, '.git');
        if (existsSync(dot)) {
            try {
                if (statSync(dot).isDirectory())
                    return d;
                const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'))?.[1]?.trim();
                if (!gitdir)
                    return d;
                const common = join(resolve(d, gitdir), 'commondir');
                if (!existsSync(common))
                    return d; // a submodule: its own repo
                const main = resolve(resolve(d, gitdir), readFileSync(common, 'utf8').trim());
                return basename(main) === '.git' ? dirname(main) : main;
            }
            catch {
                return undefined;
            }
        }
        if (dirname(d) === d)
            return undefined;
    }
}
export const real = (p) => {
    try {
        return realpathSync(p);
    }
    catch {
        return p;
    }
};
/** The folder a project is known by: its repository (or the folder itself), as a real path, so two spellings compare equal. */
export const projectRoot = (dir) => normPath(real(repoRoot(dir) ?? resolve(dir)));
/** The configured repos first, then the repos of the given working folders, each once, in a stable order. */
export function discoverRepos(configured, cwds) {
    const out = [];
    const seen = new Set();
    const add = (r) => seen.has(real(r)) || (seen.add(real(r)), out.push(r));
    for (const r of configured)
        add(r);
    // One lookup per folder (chats repeat the same few), and at most 200 repos found this way.
    const roots = new Map();
    for (const c of new Set([...cwds].filter(Boolean)))
        roots.set(c, repoRoot(c));
    for (const r of [...new Set([...roots.values()].filter((r) => !!r))].sort().slice(0, 200))
        add(r);
    return out;
}
/** `owner/name` of the repo's GitHub remote: origin when it is on GitHub, else the first GitHub remote. None without a remote. */
export function githubSlug(repo) {
    let out = '';
    try {
        out = execFileSync('git', ['-C', repo, 'config', '--get-regexp', '^remote\\..*\\.url$'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    }
    catch {
        return undefined;
    }
    const remotes = out.split('\n').filter(Boolean).map((l) => {
        const m = /^remote\.(.+)\.url\s+(.+)$/.exec(l);
        const s = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(m?.[2] ?? '');
        return { name: m?.[1] ?? '', slug: s ? `${s[1]}/${s[2]}` : '' };
    }).filter((r) => r.slug);
    return (remotes.find((r) => r.name === 'origin') ?? remotes[0])?.slug;
}
const git = (dir, args, timeout = 10_000) => {
    try {
        return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout, windowsHide: true });
    }
    catch {
        return '';
    }
};
/** A remote URL as `host/owner/name` (lower case, no user, port, `.git` or trailing slash); '' for a local path. */
export function remoteId(url) {
    const u = url.trim();
    if (/^file:/i.test(u) || /^[A-Za-z]:[\\/]/.test(u))
        return '';
    const m = /^[a-z][\w+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d*)?\/(.+)$/i.exec(u) ?? /^(?:[^@/:]*@)?([^/:]+):(.+)$/.exec(u); // a URL, or scp form (host:path)
    const path = m?.[2].replace(/\/+$/, '').replace(/\.git$/i, '').replace(/^\/+/, '');
    return m && path ? `${m[1]}/${path}`.toLowerCase() : '';
}
const ids = new Map();
/** What makes a folder one repo with another: every remote as `host/owner/name`, the root commits of HEAD (none in a shallow
 * clone, whose cut looks like a root), and for a remote that is a local path, that folder's ids (one hop). Two folders are one
 * repo when they share any id. With `known` (the ids a store recorded, for search) no history is read, only the config. */
export function repoIds(dir, known, hop = true) {
    const key = `${dir}\0${hop}`;
    if (!known && ids.has(key))
        return ids.get(key);
    const out = new Set();
    for (const l of git(dir, ['config', '--get-regexp', '^remote\\..*\\.url$']).split('\n').filter(Boolean)) {
        const url = l.replace(/^\S+\s+/, '');
        const id = remoteId(url);
        if (id)
            out.add(id);
        else if (hop) {
            const p = resolve(dir, url.replace(/^file:\/\//i, ''));
            for (const x of known?.[normPath(real(p))] ?? repoIds(p, known, false))
                out.add(x);
        }
    }
    if (!known)
        for (const sha of rootCommits(dir))
            out.add(sha);
    const r = [...out].sort();
    if (!known)
        ids.set(key, r);
    return r;
}
/** The root commits of HEAD; none in a shallow clone, whose cut looks like a root, or when git takes longer than `ms`
 * (the walk reads all history). */
export function rootCommits(dir, ms = 10_000) {
    if (git(dir, ['rev-parse', '--is-shallow-repository'], ms).trim() !== 'false')
        return [];
    return git(dir, ['rev-list', '--max-parents=0', 'HEAD'], ms).split('\n').filter(Boolean);
}
/** A deleted path spelled as its real path would have been: the nearest folder that still exists is resolved (macOS /tmp is /private/tmp). */
const realGone = (p) => {
    const d = dirname(p);
    return existsSync(d) || d === p ? join(real(d), basename(p)) : join(realGone(d), basename(p));
};
/** Each checkout's repo ids, keyed by its folder as search spells project roots (real path, forward slashes): every repo, and
 * the checkout of every chat folder (a worktree takes its main repo's ids). A folder gone since keeps the ids `old` has for it. */
export function repoIdsOf(repos, cwds, old = {}) {
    const out = {};
    const gone = Object.keys(old).filter((k) => !existsSync(k));
    for (const d of new Set([...repos, ...cwds.filter(Boolean)])) {
        if (!existsSync(d)) {
            const p = normPath(realGone(resolve(d)));
            for (const k of gone)
                if (p === k || p.startsWith(`${k}/`))
                    out[k] = old[k];
            continue;
        }
        const top = checkoutTop(d);
        const root = top && repoRoot(top);
        const v = root ? repoIds(root) : [];
        // No ids (git failed or timed out): the ids recorded before stand, so the checkout keeps its repo.
        if (root)
            for (const k of new Set([top, root].map((x) => normPath(real(x)))))
                if (v.length || old[k])
                    out[k] = v.length ? v : old[k];
    }
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}
/** The repository a chat belongs to: the one holding its working folder, else the one holding most of the folders it edited
 * (ties go to the first in path order). A folder that no longer exists maps to no repo. */
export function sessionRepo(cwd, editDirs = []) {
    const own = cwd ? repoRoot(cwd) : undefined;
    if (own)
        return real(own);
    const votes = new Map();
    for (const d of editDirs) {
        const r = d ? repoRoot(d) : undefined;
        if (r)
            votes.set(real(r), (votes.get(real(r)) ?? 0) + 1);
    }
    return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0];
}
