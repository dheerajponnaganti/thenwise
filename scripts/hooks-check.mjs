#!/usr/bin/env node
// Checks hooks/hooks.json (Claude Code), hooks/copilot.json (Copilot CLI) and hooks/cursor.json (Cursor) against the CLI: every entry runs `thenwise hook <name>` from the plugin folder, names a hook the
// CLI handles, sits under a known event and keeps a timeout of at most 5 s (3 s for Copilot). Exits 1 and lists each problem.

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(import.meta.url), '../..')
const EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'SessionEnd', 'Stop', 'StopFailure'])
const SCRIPT = '${CLAUDE_PLUGIN_ROOT}/dist/cli.js'
// The hook names runHook answers, read from the source so a new hook needs no edit here.
const handled = new Set([...readFileSync(join(ROOT, 'src/hooks/hook.ts'), 'utf8').matchAll(/name === '([a-z-]+)'/g)].map((m) => m[1]))

/** The hook name an entry runs, or null when its command is not `node <plugin>/dist/cli.js hook <name>`. */
function hookName(h) {
  if (Array.isArray(h.args)) return h.command === 'node' && h.args[0] === SCRIPT && h.args[1] === 'hook' && h.args.length === 3 ? h.args[2] : null
  const m = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/dist\/cli\.js" hook ([a-z-]+)$/.exec(h.command ?? '')

  return m ? m[1] : null
}

const problems = []
const { hooks } = JSON.parse(readFileSync(join(ROOT, 'hooks/hooks.json'), 'utf8'))
for (const [event, groups] of Object.entries(hooks)) {
  if (!EVENTS.has(event)) problems.push(`${event}: not an event Thenwise uses`)
  for (const g of groups) {
    if (g.matcher !== undefined) {
      try {
        new RegExp(g.matcher)
      } catch {
        problems.push(`${event}: matcher ${g.matcher} is not a valid pattern`)
      }
    }
    for (const h of g.hooks) {
      const name = hookName(h)
      if (h.type !== 'command') problems.push(`${event}: type ${h.type}, expected command`)
      if (!name) problems.push(`${event}: command ${JSON.stringify(h.command)} does not run "thenwise hook <name>" from the plugin folder`)
      else if (!handled.has(name)) problems.push(`${event}: hook "${name}" is not handled in src/hooks/hook.ts`)
      if (!(h.timeout > 0 && h.timeout <= 5)) problems.push(`${event}: timeout ${h.timeout}, expected 1 to 5 seconds`)
    }
  }
}

// Codex: shell strings with $PLUGIN_ROOT and a Windows form.
// PreToolUse: checked live on Codex 0.164, a hook that fails or times out never blocks apply_patch.
const CODEX_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd'])
const codexHooks = JSON.parse(readFileSync(join(ROOT, 'hooks/codex.json'), 'utf8')).hooks
let codexCount = 0
for (const [event, entries] of Object.entries(codexHooks)) {
  if (!CODEX_EVENTS.has(event)) problems.push(`codex.json ${event}: not an event Thenwise uses`)
  for (const e of entries) for (const h of e.hooks) {
    codexCount++
    const name = /^node "\$PLUGIN_ROOT\/dist\/cli\.js" hook ([a-z-]+)$/.exec(h.command ?? '')?.[1]
    if (!name) problems.push(`codex.json ${event}: command ${h.command} must run the plugin's CLI`)
    else if (!handled.has(name)) problems.push(`codex.json ${event}: hook "${name}" is not handled in src/hooks/hook.ts`)
    const win = /^node "%PLUGIN_ROOT%\\dist\\cli\.js" hook ([a-z-]+)$/.exec(h.commandWindows ?? '')?.[1]
    if (!win) problems.push(`codex.json ${event}: commandWindows ${h.commandWindows} must run the plugin's CLI`)
    else if (win !== name) problems.push(`codex.json ${event}: commandWindows runs "${win}", command runs "${name}"`)
    if (!(h.timeout > 0 && h.timeout <= 5)) problems.push(`codex.json ${event}: timeout ${h.timeout}, expected 1 to 5 seconds`)
  }
}

// Antigravity: root hooks.json, relative command from the plugin folder, and no pre-edit hook: reports say a slip there blocks tools.
const AGY_EVENTS = new Set(['enabled', 'SessionStart', 'PreInvocation', 'PostToolUse', 'Stop'])
const agyHooks = JSON.parse(readFileSync(join(ROOT, 'hooks.json'), 'utf8')).thenwise
let agyCount = 0
for (const [event, entries] of Object.entries(agyHooks)) {
  if (!AGY_EVENTS.has(event)) problems.push(`hooks.json ${event}: not an event Thenwise uses`)
  if (event === 'enabled') continue
  for (const e of entries) for (const h of e.hooks ?? [e]) {
    agyCount++
    const name = /^node \.\/dist\/cli\.js hook ([a-z-]+)$/.exec(h.command ?? '')?.[1]
    if (!name) problems.push(`hooks.json ${event}: command ${h.command} must run the plugin's CLI`)
    else if (!handled.has(name)) problems.push(`hooks.json ${event}: hook "${name}" is not handled in src/hooks/hook.ts`)
    if (!(h.timeout > 0 && h.timeout <= 5)) problems.push(`hooks.json ${event}: timeout ${h.timeout}, expected 1 to 5 seconds`)
  }
}

// Copilot CLI: camelCase events, exec plus args with no shell, timeoutSec. Copilot denies the tool call when a preToolUse hook
// errors, so Thenwise registers none there: a broken install must never block an edit.
const COPILOT_EVENTS = new Set(['sessionStart', 'userPromptSubmitted', 'postToolUse', 'preCompact', 'sessionEnd', 'agentStop', 'errorOccurred'])
const copilot = JSON.parse(readFileSync(join(ROOT, 'hooks/copilot.json'), 'utf8'))
if (copilot.version !== 1) problems.push('copilot.json: version must be 1')
for (const [event, entries] of Object.entries(copilot.hooks)) {
  if (event === 'preToolUse') problems.push('copilot.json: a preToolUse hook denies edits when Thenwise is broken')
  else if (!COPILOT_EVENTS.has(event)) problems.push(`copilot.json ${event}: not an event Thenwise uses`)
  for (const h of entries) {
    if (h.matcher !== undefined) {
      try {
        new RegExp(h.matcher)
      } catch {
        problems.push(`copilot.json ${event}: matcher ${h.matcher} is not a valid pattern`)
      }
    }
    const name = h.exec === 'node' && Array.isArray(h.args) && h.args[0] === SCRIPT && h.args[1] === 'hook' && h.args.length === 3 ? h.args[2] : null
    if (h.type !== 'command') problems.push(`copilot.json ${event}: type ${h.type}, expected command`)
    if (!name) problems.push(`copilot.json ${event}: entry must be exec "node" with args [${SCRIPT}, "hook", <name>]`)
    else if (!handled.has(name)) problems.push(`copilot.json ${event}: hook "${name}" is not handled in src/hooks/hook.ts`)
    if (!(h.timeoutSec > 0 && h.timeoutSec <= 3)) problems.push(`copilot.json ${event}: timeoutSec ${h.timeoutSec}, expected 1 to 3 seconds`)
  }
}

// Cursor: its own format, the command a shell string from the plugin folder. Cursor blocks an action when a permission hook
// (preToolUse, before*) exits 2 or prints anything but JSON, so Thenwise registers none: a broken install must never block
// an edit. Two exceptions, both exiting 0 with JSON: beforeSubmitPrompt, the only event that carries the prompt, and
// preToolUse on edits, which holds an edit that puts back what a fix removed (Cursor's hooks fail open).
const CURSOR_EVENTS = new Set(['sessionStart', 'beforeSubmitPrompt', 'preToolUse', 'postToolUse', 'postToolUseFailure', 'stop', 'sessionEnd'])
const cursor = JSON.parse(readFileSync(join(ROOT, 'hooks/cursor.json'), 'utf8'))
if (cursor.version !== 1) problems.push('cursor.json: version must be 1')
let cursorCount = 0
for (const [event, entries] of Object.entries(cursor.hooks)) {
  // Exactly the edit tools cursorTool (src/ingest/cursor.ts) maps to Edit or Write: no other tool waits on the hook.
  const EDITS = 'Edit,StrReplace,Write,edit_file_v2'
  if (event === 'preToolUse' && entries.some((h) => (/^\^\((.+)\)\$$/.exec(h.matcher ?? '')?.[1] ?? '').split('|').sort().join(',') !== EDITS)) problems.push(`cursor.json: preToolUse runs on exactly ${EDITS}`)
  if (event !== 'beforeSubmitPrompt' && event !== 'preToolUse' && /^(pre|before)/.test(event)) problems.push(`cursor.json: ${event} is a permission hook and blocks Cursor when Thenwise is broken`)
  else if (!CURSOR_EVENTS.has(event)) problems.push(`cursor.json ${event}: not an event Thenwise uses`)
  for (const h of entries) {
    cursorCount++
    if (h.matcher !== undefined) {
      try {
        new RegExp(h.matcher)
      } catch {
        problems.push(`cursor.json ${event}: matcher ${h.matcher} is not a valid pattern`)
      }
    }
    const name = /^node "\$\{CURSOR_PLUGIN_ROOT\}\/dist\/cli\.js" hook ([a-z-]+)$/.exec(h.command ?? '')?.[1]
    if (!name) problems.push(`cursor.json ${event}: command ${h.command} must run the plugin's CLI`)
    else if (!handled.has(name)) problems.push(`cursor.json ${event}: hook "${name}" is not handled in src/hooks/hook.ts`)
    if (!(h.timeout > 0 && h.timeout <= 5)) problems.push(`cursor.json ${event}: timeout ${h.timeout}, expected 1 to 5 seconds`)
  }
}

if (problems.length) {
  console.error(`hooks check: ${problems.length} problem${problems.length === 1 ? '' : 's'}\n${problems.map((p) => `  ${p}`).join('\n')}`)
  process.exit(1)
}
console.log(`hooks check: ${Object.values(hooks).flat().flatMap((g) => g.hooks).length} Claude Code, ${Object.values(copilot.hooks).flat().length} Copilot CLI, ${codexCount} Codex, ${agyCount} Antigravity and ${cursorCount} Cursor hooks fine`)
