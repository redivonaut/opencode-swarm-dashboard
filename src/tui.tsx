import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createSignal, onCleanup, onMount } from "solid-js"

// Swarm dashboard: read-mostly view over the current session's family.
// Fail-soft everywhere: session/status/message shapes are read defensively
// (string | {type|status|state} | {time.created|timestamp|createdAt} ...)
// because exact payload shapes vary, and no single bad read may break the TUI.

const ROUTE_NAME = "swarm-dashboard"

// Ground truth for keymap `enabled` predicates: a signal flipped by the
// Dashboard component's onMount/onCleanup instead of guessing the shape of
// router.current(). A counter keeps it correct when a new instance mounts
// before the old one's cleanup runs (hot reload / fast route switches).
const [swarmMounted, setSwarmMounted] = createSignal(false)
let swarmMountedCount = 0
function acquireSwarmMounted() {
  swarmMountedCount++
  setSwarmMounted(true)
}
function releaseSwarmMounted() {
  swarmMountedCount = Math.max(0, swarmMountedCount - 1)
  setSwarmMounted(swarmMountedCount > 0)
}

// True while this plugin's own dialog is open. The dashboard keymap layer is
// disabled meanwhile, so typing "s", "q", ... goes to the dialog instead of
// triggering dashboard commands.
const [swarmDialogOpen, setSwarmDialogOpen] = createSignal(false)

function safeToast(ctx: any, message: string, variant?: string) {
  try {
    ctx?.ui?.toast?.show({ message, ...(variant ? { variant } : {}) })
  } catch {
    // A toast must never throw.
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

// Theme color with a fallback: never pass an undefined/unknown fg to the
// renderer. Accept ONLY strings, numbers and RGBA-like objects; unwrap
// StatefulColor tokens via .base. An accessor or arbitrary object passed as
// fg throws later inside OpenTUI's render effect, past any try/catch.
function rgbaLike(v: any): boolean {
  try {
    return (
      v !== null &&
      typeof v === "object" &&
      typeof v.r === "number" &&
      typeof v.g === "number" &&
      typeof v.b === "number" &&
      typeof v.toInts === "function"
    )
  } catch {
    return false
  }
}

function colorValue(v: any, depth = 0): any {
  try {
    if (depth > 3 || v === null || v === undefined) return undefined
    if (typeof v === "string" && v) return v
    if (typeof v === "number") return v
    if (rgbaLike(v)) return v
    if (typeof v === "object" && "base" in v) return colorValue(v.base, depth + 1)
  } catch {
    // fall through
  }
  return undefined
}

function colorOf(ctx: any, path: string, fallback: string): any {
  try {
    let cur: any = ctx?.theme
    for (const key of path.split(".")) {
      if (cur === null || cur === undefined) return fallback
      cur = cur[key]
    }
    return colorValue(cur) ?? fallback
  } catch {
    return fallback
  }
}

function fgOf(ctx: any) {
  return colorOf(ctx, "text.base", "#ffffff")
}

// Text attribute bitmask (BOLD/DIM) without importing @opentui/core.
const ATTR_BOLD = 1

// Inter-component accessor for the mounted Dashboard, used by the row
// navigation commands registered in setup() (keymap layers belong there,
// not in the component render body).
let dashboardCtl:
  | {
      mounted: boolean
      next: () => void
      prev: () => void
      open: () => boolean | void
      exitToMain: () => boolean | void
      refresh: () => void
      toggleFilter: () => void
      goMain: () => void
      pageUp: () => void
      pageDown: () => void
      sendPrompt: () => Promise<void>
      selectedID: () => string | undefined
      acceptsLiveEvent: (arg: any) => boolean
      scheduleChatRefresh: () => void
    }
  | undefined

function currentSessionID(ctx: any): string | undefined {
  try {
    const r: any = ctx?.ui?.router?.current?.()
    if (!r) return undefined
    const candidates: unknown[] = [
      r.sessionID,
      r.sessionId,
      r.data?.sessionID,
      r.data?.sessionId,
      r.params?.sessionID,
      r.params?.sessionId,
      r.type === "session" ? r.id : undefined,
    ]
    for (const c of candidates) {
      if (typeof c === "string" && c) return c
    }
  } catch {
    // fall through
  }
  return undefined
}

type StatusLabel = "running" | "idle" | "error" | "unknown"

function normalizeStatus(raw: any): StatusLabel {
  try {
    let s = ""
    if (typeof raw === "string") s = raw
    else if (raw && typeof raw === "object") {
      s = String(raw.type ?? raw.status ?? raw.state ?? raw.name ?? raw.kind ?? "")
    }
    const v = s.toLowerCase()
    if (!v) return "unknown"
    if (/(busy|running|working|active|in.?progress|executing)/.test(v)) return "running"
    if (/(error|fail|crash|abort)/.test(v)) return "error"
    if (/(idle|done|complete|finished|waiting|ready)/.test(v)) return "idle"
    return "unknown"
  } catch {
    return "unknown"
  }
}

const STATUS_ICON: Record<StatusLabel, string> = {
  running: "●",
  idle: "○",
  error: "✖",
  unknown: "?",
}

// Braille spinner cycle, indexed by the local frame counter (one char per
// 200ms tick). Used in place of the running icon so layout width is stable.
const SPINNER = ["⠋", "⠙", "⠚", "⠞", "⠖", "⠦", "⠴", "⠲", "⠳", "⠏"]

function latestTimestamp(ctx: any, sessionID: string): number | undefined {
  try {
    const list: any = ctx?.data?.session?.message?.list?.(sessionID)
    if (!Array.isArray(list)) return undefined
    let best: number | undefined
    for (const m of list) {
      const cands: unknown[] = [
        m?.time?.created,
        m?.info?.time?.created,
        m?.timestamp,
        m?.createdAt,
        m?.created_at,
        m?.created,
        typeof m?.time === "number" ? m.time : undefined,
      ]
      for (const c of cands) {
        const n = typeof c === "number" ? c : typeof c === "string" ? Date.parse(c) : NaN
        if (Number.isFinite(n) && (best === undefined || n > best)) best = n
      }
    }
    return best
  } catch {
    return undefined
  }
}

// --- Live chat ----------------------------------------------------------
// Chat rows are computed imperatively (message.list for ONE selected
// session, last-20 window sliced BEFORE extraction) and stored in a plain local
// signal inside Dashboard. NEVER read from stores in a memo/render loop.

interface ChatRow {
  role: string
  text: string
}

function partsText(parts: any): string {
  try {
    if (!Array.isArray(parts)) return ""
    const preferred = parts.filter(
      (p: any) =>
        p &&
        (p.type === undefined || p.type === "text") &&
        (typeof p.text === "string" || typeof p.content === "string"),
    )
    const chosen = preferred.length > 0 ? preferred : parts
    const texts: string[] = []
    for (const p of chosen) {
      try {
        const t =
          typeof p?.text === "string" ? p.text : typeof p?.content === "string" ? p.content : ""
        if (t) texts.push(t)
      } catch {
        // skip this part
      }
    }
    return texts.join(" ")
  } catch {
    return ""
  }
}

function contentText(content: any): string {
  try {
    if (typeof content === "string") return content
    if (Array.isArray(content)) return partsText(content)
    if (content && typeof content === "object") {
      if (typeof content.text === "string") return content.text
      if (typeof content.content === "string") return content.content
    }
    return ""
  } catch {
    return ""
  }
}

// Harness messages such as <background-result kind="subagent" description="…">
// are raw XML in the chat. Show a one-line summary instead (description, then
// kind). Anything that is not a background result is returned unchanged.
function summarizeBackgroundResult(text: string): string {
  if (!text.startsWith("<background-result")) return text
  try {
    const head = text.slice(0, Math.min(text.length, 500))
    const desc = /description="([^"]*)"/.exec(head)?.[1]
    const kind = /kind="([^"]*)"/.exec(head)?.[1]
    return `↩ ${desc || kind || "background result"}`
  } catch {
    return text
  }
}

// Defensive text extraction: parts[].text, then content, then text fields.
// Whitespace-collapsed, single line, background-result XML summarized, capped
// at 160 chars. Never throws.
function messageTextOf(m: any): string {
  try {
    const raw =
      partsText(m?.parts) ||
      partsText(m?.info?.parts) ||
      partsText(m?.part) ||
      contentText(m?.content) ||
      contentText(m?.info?.content) ||
      (typeof m?.text === "string" ? m.text : "") ||
      (typeof m?.info?.text === "string" ? m.info.text : "")
    const collapsed = raw.replace(/\s+/g, " ").trim()
    if (!collapsed) return ""
    const summarized = summarizeBackgroundResult(collapsed)
    return summarized.length > 160 ? `${summarized.slice(0, 159)}…` : summarized
  } catch {
    return ""
  }
}

// One-line summary of a single non-text part. Tool parts carry no text, so a
// running agent whose latest activity is a tool call previously extracted as
// empty and the activity feed stayed on "(waiting for activity)".
function partSummaryOf(p: any): string {
  try {
    if (!p || typeof p !== "object") return ""
    const type = typeof p.type === "string" ? p.type : ""
    const tool =
      typeof p.tool === "string"
        ? p.tool
        : typeof p.toolName === "string"
          ? p.toolName
          : typeof p.name === "string"
            ? p.name
            : ""
    if (type === "tool" || tool) {
      const st = p.state
      const status =
        typeof st?.status === "string" ? st.status : typeof p.status === "string" ? p.status : ""
      const title = typeof st?.title === "string" ? st.title : typeof p.title === "string" ? p.title : ""
      const input = st?.input ?? p.input
      const detail =
        title ||
        (typeof input?.description === "string" ? input.description : "") ||
        (typeof input?.command === "string" ? input.command : "") ||
        (typeof input?.filePath === "string" ? input.filePath : "") ||
        (typeof input?.path === "string" ? input.path : "") ||
        (typeof input?.pattern === "string" ? input.pattern : "") ||
        (typeof input?.query === "string" ? input.query : "")
      const bits = [tool || "tool", status, detail].filter(
        (v): v is string => typeof v === "string" && v.length > 0,
      )
      return bits.join(" · ")
    }
    // Any other named non-text part (reasoning excluded: no useful summary).
    if (type && type !== "text" && type !== "reasoning") return type
  } catch {
    // fall through
  }
  return ""
}

function partsSummary(parts: any): string {
  try {
    if (!Array.isArray(parts)) return ""
    for (let i = parts.length - 1; i >= 0; i--) {
      const s = partSummaryOf(parts[i])
      if (s) return s
    }
  } catch {
    // fall through
  }
  return ""
}

// Best available one-line summary for a message: text first, then the latest
// tool/part summary. V2 keeps parts in `content`; V1-style payloads use
// parts/part. Used by both chat rows and the activity feed.
function messageSummaryOf(m: any): string {
  try {
    return (
      messageTextOf(m) ||
      partsSummary(m?.parts) ||
      partsSummary(m?.info?.parts) ||
      partsSummary(m?.part) ||
      partsSummary(m?.content) ||
      partsSummary(m?.info?.content)
    )
  } catch {
    return ""
  }
}

function normalizeRoleOf(m: any): string {
  try {
    // V2 messages carry a top-level `type` ("assistant" | "user" | "system"
    // | "shell" | ...); V1-style payloads carry role under info/role.
    const raw: any =
      m?.info?.role ??
      m?.role ??
      m?.type ??
      m?.info?.type ??
      m?.message?.role ??
      m?.info?.author?.role ??
      m?.author?.role
    const s =
      typeof raw === "string"
        ? raw
        : raw && typeof raw === "object"
          ? String(raw.type ?? raw.name ?? raw.kind ?? "")
          : ""
    const v = s.toLowerCase()
    if (/(user|human|you|prompt|person)/.test(v)) return "you"
    if (/(system|developer|synthetic|skill|compaction|idle)/.test(v)) return "system"
    if (/(tool|function|plugin|mcp|shell)/.test(v)) return "tool"
    if (/(assistant|agent|model|ai|reasoning|thinking)/.test(v)) return "agent"
    // No usable role: a message carrying only non-text parts reads as tool.
    try {
      const parts = m?.parts ?? m?.info?.parts
      if (
        Array.isArray(parts) &&
        parts.length > 0 &&
        parts.every((p: any) => p?.type && p.type !== "text" && p.type !== "reasoning")
      )
        return "tool"
    } catch {
      // fall through to default
    }
    return "agent"
  } catch {
    return "agent"
  }
}

// Windowed slice. offset=0 is the latest window; PageUp/PageDown
// move offset by one window. Slice BEFORE extraction (caps work).
function buildChatRows(ctx: any, sessionID: string, offset = 0, limit = 20): ChatRow[] {
  try {
    const list: any = ctx?.data?.session?.message?.list?.(sessionID)
    if (!Array.isArray(list) || list.length === 0) return []
    const end = Math.max(0, list.length - Math.max(0, offset))
    const start = Math.max(0, end - limit)
    const tail = list.slice(start, end)
    const rows: ChatRow[] = []
    for (const m of tail) {
      try {
        const text = messageSummaryOf(m)
        if (!text) continue
        rows.push({ role: normalizeRoleOf(m), text })
      } catch {
        // skip this message, keep going
      }
    }
    return rows
  } catch {
    return []
  }
}

function chatTotalOf(ctx: any, sessionID: string): number {
  try {
    const list: any = ctx?.data?.session?.message?.list?.(sessionID)
    return Array.isArray(list) ? list.length : 0
  } catch {
    return 0
  }
}

function msgTsOf(m: any): number | undefined {
  try {
    const cands: unknown[] = [
      m?.time?.created,
      m?.info?.time?.created,
      m?.timestamp,
      m?.createdAt,
      m?.created_at,
      m?.created,
      typeof m?.time === "number" ? m.time : undefined,
    ]
    for (const c of cands) {
      const n = typeof c === "number" ? c : typeof c === "string" ? Date.parse(c) : NaN
      if (Number.isFinite(n)) return n
    }
  } catch {
    // fall through
  }
  return undefined
}

interface FeedEntry {
  id: string
  name: string
  text: string
  ts: number | undefined
}

// Latest summary-bearing message for one session, scanned over the last 50
// raw messages only. Prefers max timestamp; falls back to the last
// summary-bearing message in the window when no timestamps are usable.
function latestFeedEntry(ctx: any, row: Row): FeedEntry | undefined {
  try {
    const list: any = ctx?.data?.session?.message?.list?.(row.id)
    if (!Array.isArray(list) || list.length === 0) return undefined
    const tail = list.slice(-50)
    let best: FeedEntry | undefined
    let last: FeedEntry | undefined
    for (const m of tail) {
      try {
        const raw = messageSummaryOf(m)
        if (!raw) continue
        const text = raw.length > 72 ? `${raw.slice(0, 71)}…` : raw
        const entry: FeedEntry = { id: row.id, name: row.title, text, ts: msgTsOf(m) }
        last = entry
        if (entry.ts !== undefined && (best === undefined || (best.ts ?? -1) < entry.ts))
          best = entry
      } catch {
        // skip this message
      }
    }
    return best ?? last
  } catch {
    return undefined
  }
}

interface MdSeg {
  text: string
  bold?: boolean
  italic?: boolean
  code?: boolean
}

// Minimal inline-markdown splitter: **bold**, *italic*, `code`. The chat text
// is rendered as styled spans (the host transform is not guaranteed for raw
// markdown tokens), so this turns literal markers into segments. Never throws.
function mdSegments(text: string): MdSeg[] {
  const out: MdSeg[] = []
  try {
    const re = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*)/g
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) out.push({ text: text.slice(last, m.index) })
      const tok = m[0]
      if (tok.length > 4 && tok.startsWith("**") && tok.endsWith("**"))
        out.push({ text: tok.slice(2, -2), bold: true })
      else if (tok.length > 2 && tok.startsWith("`") && tok.endsWith("`"))
        out.push({ text: tok.slice(1, -1), code: true })
      else if (tok.length > 2 && tok.startsWith("*") && tok.endsWith("*"))
        out.push({ text: tok.slice(1, -1), italic: true })
      else out.push({ text: tok })
      last = m.index + tok.length
    }
    if (last < text.length) out.push({ text: text.slice(last) })
  } catch {
    return [{ text }]
  }
  return out.length > 0 ? out : [{ text }]
}

// --- Live-event matching for data.listen (setup subscribes) --------------

function eventSources(arg: any): any[] {
  const out: any[] = []
  const push = (v: any) => {
    if (v && typeof v === "object" && !out.includes(v)) out.push(v)
  }
  push(arg)
  push(arg?.details)
  push(arg?.data)
  push(arg?.details?.data)
  push(arg?.event)
  push(arg?.payload)
  push(arg?.details?.payload)
  return out
}

function eventTypeOf(arg: any): string {
  try {
    for (const s of eventSources(arg)) {
      const t = s?.type ?? s?.name
      if (typeof t === "string" && t) return t
    }
  } catch {
    // fall through
  }
  return ""
}

function eventSessionIDs(arg: any): string[] {
  const ids: string[] = []
  const push = (v: any) => {
    if (typeof v === "string" && v && !ids.includes(v)) ids.push(v)
  }
  try {
    for (const s of eventSources(arg)) {
      try {
        push(s?.sessionID)
        push(s?.sessionId)
        push(s?.session_id)
        push(s?.session?.id ?? s?.session?.sessionID)
        push(s?.info?.sessionID ?? s?.info?.sessionId)
        push(s?.message?.sessionID ?? s?.message?.sessionId)
        push(s?.part?.sessionID ?? s?.part?.sessionId)
      } catch {
        // skip this source
      }
    }
  } catch {
    // fall through
  }
  return ids
}

function isMessagePlausible(arg: any): boolean {
  try {
    const type = eventTypeOf(arg).toLowerCase()
    if (/(message|part|chat)/.test(type)) return true
    // Opaque type: a payload carrying message/part fields still counts.
    for (const s of eventSources(arg)) {
      if (s?.message || s?.part || s?.parts) return true
    }
  } catch {
    // fall through
  }
  return false
}

// True when the event plausibly indicates message activity for the
// selected session. A message-ish type with NO extractable sessionID
// still refreshes (defensively — the 400ms throttle caps the cost).
function isChatEventFor(arg: any, selectedID: string | undefined): boolean {
  try {
    if (!isMessagePlausible(arg)) return false
    if (!selectedID) return true
    const ids = eventSessionIDs(arg)
    if (ids.length === 0) return true
    return ids.includes(selectedID)
  } catch {
    return false
  }
}

// Feed: same plausibility gate, matched against running
// descendant ids instead of the single selected session.
function isActivityEventFor(arg: any, idsWanted: string[]): boolean {
  try {
    if (!isMessagePlausible(arg)) return false
    const ids = eventSessionIDs(arg)
    if (ids.length === 0) return true
    return ids.some((id) => idsWanted.includes(id))
  } catch {
    return false
  }
}

function fmtAge(ts: number | undefined): string {
  if (ts === undefined) return "activity —"
  const secs = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (secs < 60) return `active ${secs}s ago`
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `active ${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 48) return `active ${hrs}h ago`
  return `active ${Math.floor(hrs / 24)}d ago`
}

function idOf(v: any): string | undefined {
  if (typeof v === "string" && v) return v
  if (v && typeof v === "object") {
    const c = v.id ?? v.sessionID ?? v.sessionId
    if (typeof c === "string" && c) return c
  }
  return undefined
}

function parentOf(s: any): string | undefined {
  const c = s?.parentID ?? s?.parentId ?? s?.parent?.id ?? s?.parent?.sessionID
  return typeof c === "string" && c ? c : undefined
}

function titleOf(s: any): string {
  const t = s?.title ?? s?.name
  return typeof t === "string" && t ? t : "(untitled session)"
}

interface Row {
  id: string
  title: string
  status: StatusLabel
  // Cached latest-activity timestamp from snapshot time. Age strings are
  // re-derived from this per animation tick — never re-read from stores.
  ts: number | undefined
}

// Ordered family ids: root first, then the anchor session, then descendants
// (BFS over parent links from the session list). Falls back to session.family
// when available, and to every session when there is no current session.
function familyIDs(ctx: any, anchor?: string): string[] {
  try {
    if (anchor) {
      const fam: any = ctx?.data?.session?.family?.(anchor)
      if (Array.isArray(fam) && fam.length > 0) {
        const ids = fam.map(idOf).filter((x: any): x is string => Boolean(x))
        if (ids.length > 0) return [...new Set(ids)]
      }
    }
  } catch {
    // fall through to list-based build
  }
  try {
    const all: any[] = ctx?.data?.session?.list?.() ?? []
    const ids = all.map((s) => idOf(s)).filter((x): x is string => Boolean(x))
    if (!anchor) return ids
    let root: string | undefined
    try {
      root = idOf(ctx?.data?.session?.root?.(anchor))
    } catch {
      root = undefined
    }
    const start = root ?? anchor
    const out: string[] = []
    const seen = new Set<string>()
    const queue: string[] = [start]
    if (anchor !== start) queue.push(anchor)
    while (queue.length > 0) {
      const cur = queue.shift() as string
      if (seen.has(cur)) continue
      seen.add(cur)
      out.push(cur)
      for (const s of all) {
        const cid = idOf(s)
        if (cid && parentOf(s) === cur && !seen.has(cid)) queue.push(cid)
      }
    }
    // Include the anchor even if it links to nothing we can see.
    if (!seen.has(anchor)) out.push(anchor)
    return out
  } catch {
    return anchor ? [anchor] : []
  }
}

function buildRows(ctx: any, anchor?: string): Row[] {
  try {
    const ids = familyIDs(ctx, anchor)
    return ids.map((id) => {
      let session: any
      try {
        session = ctx?.data?.session?.get?.(id)
      } catch {
        session = undefined
      }
      if (!session) {
        try {
          session = (ctx?.data?.session?.list?.() ?? []).find((s: any) => idOf(s) === id)
        } catch {
          session = undefined
        }
      }
      let rawStatus: any
      try {
        rawStatus = ctx?.data?.session?.status?.(id)
      } catch {
        rawStatus = undefined
      }
      return {
        id,
        title: titleOf(session),
        status: normalizeStatus(rawStatus),
        ts: latestTimestamp(ctx, id),
      }
    })
  } catch {
    return []
  }
}

function counts(ctx: any, anchor?: string): { running: number; idle: number } {
  const rows = buildRows(ctx, anchor)
  const running = rows.filter((r) => r.status === "running").length
  const error = rows.filter((r) => r.status === "error").length
  return { running, idle: Math.max(0, rows.length - running - error) }
}

// Default-selection resolution (imperative only — call from init /
// refresh / 'm' handler, NEVER from a render thunk):
// 1) ctx.data.session.root(anchor) via idOf, if present in the snapshot;
// 2) a row titled "ZS Main" (exact, then substring, case-insensitive);
// 3) the first snapshot row.
function resolveMainID(ctx: any, anchor: string | undefined, rows: Row[]): string | undefined {
  try {
    if (anchor) {
      try {
        const rootID = idOf(ctx?.data?.session?.root?.(anchor))
        if (rootID && rows.some((r) => r.id === rootID)) return rootID
      } catch {
        // fall through to title / first-row
      }
    }
    const exact = rows.find((r) => r.title.trim().toLowerCase() === "zs main")
    if (exact) return exact.id
    const partial = rows.find((r) => r.title.toLowerCase().includes("zs main"))
    if (partial) return partial.id
    return rows[0]?.id
  } catch {
    return rows[0]?.id
  }
}

function tryFocusTab(ctx: any, sessionID: string): boolean {
  try {
    // Documented (Routes/tabs): focus opens the tab when needed.
    const r: any = ctx?.ui?.tabs?.focus?.(sessionID)
    if (r && typeof r.catch === "function") r.catch(() => {})
    else if (r && typeof r.then === "function") r.then(undefined, () => {})
    return r !== false
  } catch {
    return false
  }
}

// Navigate to a session. router.navigate is the documented path; when session
// tabs are enabled, focusing the tab is a second, independent way out of the
// plugin page (it opens the tab when needed). Only report failure when both
// are unavailable.
function goToSession(ctx: any, sessionID: string): boolean {
  let navigated = false
  try {
    ctx?.ui?.router?.navigate?.({ type: "session", sessionID })
    navigated = true
  } catch {
    navigated = false
  }
  let focused = false
  try {
    if (ctx?.ui?.tabs?.enabled?.()) focused = tryFocusTab(ctx, sessionID)
  } catch {
    focused = false
  }
  if (!navigated && !focused) {
    safeToast(
      ctx,
      `Swarm: could not open session ${sessionID.slice(0, 12)}… — press q/Esc`,
      "error",
    )
  }
  return navigated || focused
}

// Module-level snapshot for keymap nav (setup layer reads this).
let lastRows: Row[] = []

function Dashboard(props: { initialSessionID?: string }) {
  // Pure-imperative snapshot: a reactive render effect over ctx.data stores
  // black-screened past the body try/catch, so rows are a plain local snapshot
  // with CACHED timestamps, computed on mount and on 'r' refresh only;
  // 'a' filtering derives the visible list from that snapshot in memory.
  // Selection is a plain ID. The ONLY signals in the render path are local:
  // version (nav/filter/refresh) and frame (200ms animation). frame is used
  // ONLY to pick the spinner char and re-derive age strings from cached ts.
  // Animation mechanism: ONE local frame signal bumped by an interval in
  // onMount, cleared in onCleanup (+ disposed guard). Local, not a
  // setup()/module signal: onMount/onCleanup are proven safe, the scope dies
  // with the mounted component, and no route-gating poll is needed. The tick
  // increments an integer only; it never calls session list/status/message
  // APIs (no ctx.data reads).
  try {
    const ctx: any = usePlugin() as any
    // Anchor captured once (plain var) for rows + main resolution.
    let anchorID: string | undefined
    try {
      anchorID = props.initialSessionID ?? currentSessionID(ctx)
    } catch {
      anchorID = undefined
    }
    const computeRows = (): Row[] => {
      try {
        return buildRows(ctx, anchorID)
      } catch {
        return []
      }
    }
    // Plain imperative compute — deliberately NOT inside createSignal(...).
    let snapshotRows: Row[] = []
    try {
      snapshotRows = computeRows()
    } catch {
      snapshotRows = []
    }
    let showAll = false // active-only (running) by default
    // Main/streamer session, resolved once from the snapshot. Selection is an
    // ID (plain var), not an index into the filtered list.
    let mainID: string | undefined
    try {
      mainID = resolveMainID(ctx, anchorID, snapshotRows)
    } catch {
      mainID = snapshotRows[0]?.id
    }
    // Running-only view still pins the main agent at the top, so the streamer
    // is always visible without the 'm' shortcut (kept as a convenience).
    const visibleRows = (): Row[] => {
      if (showAll) return snapshotRows
      const running = snapshotRows.filter((r) => r.status === "running")
      if (!mainID) return running
      const main = snapshotRows.find((r) => r.id === mainID)
      if (!main) return running
      return [main, ...running.filter((r) => r.id !== main.id)]
    }
    lastRows = visibleRows()
    let selID: string | undefined = mainID ?? visibleRows()[0]?.id
    // Chat scroll window: messages back from the latest (0 = latest 20).
    let chatOffset = 0
    const [version, setVersion] = createSignal(0)
    const [frame, setFrame] = createSignal(0)
    // Chat rows (last-20 window + PgUp/PgDn offset): plain
    // local signal, updated ONLY by the throttled live-event handler,
    // selection change, mount, and 'r' refresh — never by reading stores
    // in render. Selection change resets the offset to the latest window.
    const [chatRows, setChatRows] = createSignal<ChatRow[]>([])
    const [feedRows, setFeedRows] = createSignal<FeedEntry[]>([])
    const bump = () => setVersion((v) => v + 1)
    const selectedID = (): string | undefined => selID
    const selectedRow = (): Row | undefined => {
      try {
        return snapshotRows.find((r) => r.id === selID) ?? visibleRows()[0]
      } catch {
        return undefined
      }
    }
    // Running descendants for the feed: running snapshot rows except main.
    // Snapshot order preserved (the >8 sync cap takes the first 8 of these).
    const runningDescendants = (): Row[] =>
      snapshotRows.filter((r) => r.status === "running" && r.id !== mainID)
    // NOTE: `disposed` is declared further below (existing pattern);
    // it is only read at call time (mount/keypress/timer), after init.
    let chatFollowUp = false
    const refreshChatRows = (syncOnce: boolean) => {
      try {
        if (disposed) return
        const id = selectedID()
        if (!id) {
          setChatRows([])
          return
        }
        let syncP: any
        if (syncOnce) {
          // At most one sync per refresh, fire-and-forget.
          try {
            syncP = ctx?.data?.session?.message?.sync?.(id)
            if (syncP && typeof syncP.catch === "function") syncP.catch(() => {})
            else if (syncP && typeof syncP.then === "function") syncP.then(undefined, () => {})
          } catch {
            // sync is best-effort; list below still runs
          }
        }
        const built = buildChatRows(ctx, id, chatOffset, 20)
        setChatRows(built)
        // Also bump the local render signal: a data-only update (timer/event
        // path) must repaint even where signal writes alone are not flushed.
        bump()
        // sync resolves after the cache is warm: when the immediate read is
        // empty, re-read ONCE on settle (no extra timer, no loop).
        if (syncP && !chatFollowUp && built.length === 0 && typeof syncP.then === "function") {
          chatFollowUp = true
          const settle = () => {
            chatFollowUp = false
            if (disposed) return
            try {
              refreshChatRows(false)
            } catch {
              // a follow-up read must never throw
            }
          }
          syncP.then(settle, settle)
        }
      } catch {
        try {
          setChatRows([])
        } catch {
          // a chat refresh must never throw
        }
      }
    }
    // Activity feed: latest summary per running descendant.
    // CAP: at most the first 8 running descendants (snapshot order) are
    // synced/considered per refresh — each at most once per throttle tick
    // (skipID = the selected session, already synced by refreshChatRows
    // in the same tick, is not synced twice). message.sync resolves after the
    // cache is warm, so when the immediate read finds nothing we do ONE
    // non-syncing re-read when that sync settles (no extra timer, no loop).
    let feedFollowUp = false
    const refreshFeed = (syncOnce: boolean, skipSyncID?: string) => {
      try {
        if (disposed) return
        const targets = runningDescendants().slice(0, 8)
        let firstSync: any
        if (syncOnce) {
          for (const r of targets) {
            if (r.id === skipSyncID) continue
            try {
              const p: any = ctx?.data?.session?.message?.sync?.(r.id)
              if (!firstSync && p && typeof p.then === "function") firstSync = p
              if (p && typeof p.catch === "function") p.catch(() => {})
              else if (p && typeof p.then === "function") p.then(undefined, () => {})
            } catch {
              // sync is best-effort; list below still runs
            }
          }
        }
        const entries: FeedEntry[] = []
        for (const r of targets) {
          try {
            const e = latestFeedEntry(ctx, r)
            if (e) entries.push(e)
          } catch {
            // skip this descendant, keep going
          }
        }
        entries.sort((a, b) => (b.ts ?? -1) - (a.ts ?? -1))
        setFeedRows(entries.slice(0, 8))
        bump()
        if (firstSync && !feedFollowUp && entries.length === 0) {
          feedFollowUp = true
          const settle = () => {
            feedFollowUp = false
            if (disposed) return
            try {
              refreshFeed(false)
            } catch {
              // a follow-up read must never throw
            }
          }
          firstSync.then(settle, settle)
        }
      } catch {
        try {
          setFeedRows([])
        } catch {
          // a feed refresh must never throw
        }
      }
    }
    // 400ms trailing throttle: ONE pending timer (later events while a
    // timer is pending are coalesced into it), cleared on cleanup below.
    let chatTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleChatRefresh = () => {
      try {
        if (disposed) return
        if (chatTimer !== undefined) return
        chatTimer = setTimeout(() => {
          chatTimer = undefined
          try {
            const sid = selectedID()
            refreshChatRows(true)
            refreshFeed(true, sid)
          } catch {
            // never throw from a timer
          }
        }, 400)
      } catch {
        chatTimer = undefined
      }
    }
    const moveSel = (dir: 1 | -1) => {
      try {
        const vis = visibleRows()
        if (vis.length === 0) {
          bump()
          return
        }
        const before = selID
        const cur = vis.findIndex((r) => r.id === selID)
        // Selection hidden by the running-only filter (e.g. idle main):
        // ↓ enters at the first visible row, ↑ at the last visible row.
        const idx =
          cur < 0
            ? dir === 1
              ? 0
              : vis.length - 1
            : Math.max(0, Math.min(cur + dir, vis.length - 1))
        selID = vis[idx]?.id
        if (selID !== before) chatOffset = 0
        bump()
        if (selID !== before) refreshChatRows(true)
      } catch {
        // navigation must never throw
      }
    }
    const ctl = {
      mounted: false,
      next: () => moveSel(1),
      prev: () => moveSel(-1),
      open: (): boolean | void => {
        // While our dialog is open, Enter belongs to the dialog.
        if (swarmDialogOpen()) return false
        const id = selectedID() ?? mainID ?? anchorID ?? lastRows[0]?.id
        if (id) goToSession(ctx, id)
        else safeToast(ctx, "Swarm: no session selected", "warning")
      },
      // Guaranteed exit: Esc/q return to the anchor/main session regardless
      // of the current selection or filter state. Last resort is home, so the
      // plugin page is always left.
      exitToMain: (): boolean | void => {
        if (swarmDialogOpen()) return false
        try {
          mainID = resolveMainID(ctx, anchorID, snapshotRows) ?? mainID
          const target = mainID ?? anchorID ?? selectedID()
          if (target) {
            goToSession(ctx, target)
            return
          }
          try {
            ctx?.ui?.router?.navigate?.({ type: "home" })
            return
          } catch {
            // fall through to the toast
          }
          safeToast(ctx, "Swarm: no main session to return to", "warning")
        } catch (e) {
          safeToast(ctx, `Swarm: could not exit (${errMsg(e)})`, "error")
        }
      },
      refresh: () => {
        try {
          snapshotRows = computeRows()
        } catch {
          snapshotRows = []
        }
        try {
          mainID = resolveMainID(ctx, anchorID, snapshotRows)
        } catch {
          mainID = snapshotRows[0]?.id
        }
        // Keep the user's selection if it still exists; else fall back.
        if (!selID || !snapshotRows.some((r) => r.id === selID)) {
          selID = mainID ?? visibleRows()[0]?.id
          chatOffset = 0
        }
        lastRows = visibleRows()
        bump()
        const sid = selectedID()
        refreshChatRows(true)
        refreshFeed(true, sid)
      },
      toggleFilter: () => {
        // Selection (by ID) is preserved across the filter toggle, so an
        // idle main stays selected in chat while hidden from the side list.
        showAll = !showAll
        lastRows = visibleRows()
        bump()
      },
      goMain: () => {
        try {
          mainID = resolveMainID(ctx, anchorID, snapshotRows) ?? mainID
          if (mainID && mainID !== selID) {
            selID = mainID
            chatOffset = 0
            bump()
            refreshChatRows(true)
          } else {
            bump()
          }
        } catch {
          // never throw
        }
      },
      pageUp: () => {
        try {
          const id = selectedID()
          if (!id) return
          const total = chatTotalOf(ctx, id)
          chatOffset = Math.min(chatOffset + 20, Math.max(0, total - 1))
          bump()
          refreshChatRows(false)
        } catch {
          // never throw
        }
      },
      pageDown: () => {
        try {
          chatOffset = Math.max(0, chatOffset - 20)
          bump()
          refreshChatRows(false)
        } catch {
          // never throw
        }
      },
      // Send-box: documented APIs only — text input via
      // ctx.ui.dialog.prompt (TUI docs, Dialogs section) and delivery via
      // ctx.client.session.prompt({sessionID, text}) (client docs; the TUI
      // context.client is the generated client). No inline <input> element
      // is documented for plugins, so none is used. Draft lives in the
      // dialog: cancel/empty sends nothing; on success it is cleared by
      // the dialog closing. Errors toast; nothing throws.
      sendPrompt: async (): Promise<void> => {
        try {
          if (disposed || swarmDialogOpen()) return
          const id = selectedID()
          if (!id) {
            safeToast(ctx, "Swarm: no session selected to message", "warning")
            return
          }
          if (typeof ctx?.ui?.dialog?.prompt !== "function") {
            safeToast(ctx, "Swarm: send unavailable (no dialog.prompt in this host)", "warning")
            return
          }
          const name = selectedRow()?.title ?? id
          setSwarmDialogOpen(true)
          let draft: any
          try {
            draft = await ctx.ui.dialog.prompt({
              title: `Message ${name.slice(0, 40)}`,
              placeholder: "Type a message, Enter to send…",
            })
          } finally {
            setSwarmDialogOpen(false)
          }
          const text =
            typeof draft === "string"
              ? draft.trim()
              : typeof draft?.text === "string"
                ? draft.text.trim()
                : ""
          if (!text) return
          if (typeof ctx?.client?.session?.prompt !== "function") {
            safeToast(
              ctx,
              "Swarm: send unavailable (no client.session.prompt in this host)",
              "warning",
            )
            return
          }
          await ctx.client.session.prompt({ sessionID: id, text })
          safeToast(ctx, `Swarm: message sent to ${name.slice(0, 40)}`, "success")
          refreshChatRows(true)
          refreshFeed(true, id)
        } catch (e) {
          safeToast(ctx, `Swarm: send failed (${errMsg(e)})`, "error")
        }
      },
      selectedID,
      acceptsLiveEvent: (arg: any) => {
        try {
          if (isChatEventFor(arg, selID)) return true
          const ids = runningDescendants()
            .slice(0, 8)
            .map((r) => r.id)
          return isActivityEventFor(arg, ids)
        } catch {
          return false
        }
      },
      scheduleChatRefresh,
    }
    dashboardCtl = ctl
    let timer: ReturnType<typeof setInterval> | undefined
    let disposed = false
    onMount(() => {
      // Ground truth for the keymap layer: enabled exactly while mounted.
      ctl.mounted = true
      acquireSwarmMounted()
      try {
        timer = setInterval(() => {
          if (disposed) {
            if (timer !== undefined) clearInterval(timer)
            return
          }
          try {
            setFrame((f) => f + 1)
          } catch {
            // A tick must never throw.
          }
        }, 200)
      } catch {
        timer = undefined
      }
      // Initial chat + feed snapshots (chat shows the main session).
      try {
        const sid = selectedID()
        refreshChatRows(true)
        refreshFeed(true, sid)
      } catch {
        // chat/feed are best-effort; agent list still works
      }
    })
    onCleanup(() => {
      disposed = true
      ctl.mounted = false
      releaseSwarmMounted()
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
      if (chatTimer !== undefined) {
        clearTimeout(chatTimer)
        chatTimer = undefined
      }
      if (dashboardCtl === ctl) dashboardCtl = undefined
    })
    const fg = fgOf(ctx)
    // Livestream palette: plain, renderer-safe colors resolved ONCE here
    // (never inside a render thunk). Every token has its own fallback, so an
    // older or partial theme can never break rendering.
    const C = {
      text: fg,
      muted: colorOf(ctx, "text.muted", "#9ca3af"),
      faint: colorOf(ctx, "text.faint", "#6b7280"),
      live: colorOf(ctx, "text.feedback.error.base", "#ef4444"),
      ok: colorOf(ctx, "text.feedback.success.base", "#22c55e"),
      warn: colorOf(ctx, "text.feedback.warning.base", "#f59e0b"),
      info: colorOf(ctx, "text.feedback.info.base", "#38bdf8"),
      border: colorOf(ctx, "border.base", "#4b5563"),
      raised: colorOf(ctx, "background.raised.base", ""),
    }
    // Header counts come from the cached snapshot only (no store reads);
    // subscribes to version only, so ticks do not re-render it.
    const header = (): string => {
      version()
      try {
        const running = snapshotRows.filter((r) => r.status === "running").length
        const rest = Math.max(0, snapshotRows.length - running)
        return `${running} running · ${rest} idle/error · a: ${showAll ? "running only" : "show all"}`
      } catch (e) {
        return `Swarm header failed: ${errMsg(e)}`
      }
    }
    // Reactive thunk reads ONLY local version+frame signals + plain cached
    // vars, so ctx.data stores are never subscribed by the renderer.
    const lines = (): string => {
      version()
      const f = frame()
      try {
        if (snapshotRows.length === 0) return "No sessions found for this family."
        const vis = visibleRows()
        if (vis.length === 0) return "No running sessions. Press a: show all · r: refresh"
        const spinner = SPINNER[Math.abs(f) % SPINNER.length]
        return vis
          .map((row) => {
            const icon = row.status === "running" ? spinner : STATUS_ICON[row.status] ?? "?"
            const star = row.id === mainID ? " ★" : ""
            return `${row.id === selID ? "▸" : " "} ${icon} ${String(row.status).padEnd(7)} ${row.title}${star} · ${fmtAge(row.ts)}`
          })
          .join("\n")
      } catch (e) {
        return `Swarm rows failed: ${errMsg(e)}`
      }
    }

    // Chat thunks read ONLY local signals (chatRows/version) + plain cached
    // selection — no store reads, no frame subscription (chat must not
    // re-render on every 200ms spinner tick).
    const streamerLine = (): string => {
      version()
      try {
        const r = selectedRow()
        if (!r) return "no session selected"
        const tag = r.id === mainID ? " · STREAMER" : ""
        return `${r.title.slice(0, 48)}${tag}`
      } catch {
        return "no session"
      }
    }
    const chatHeader = (): string => {
      version()
      try {
        const r = selectedRow()
        if (!r) return "m: main · a: all/running"
        const win = chatOffset > 0 ? `older −${chatOffset} · PgDn: latest` : "last 20"
        return `${win} · a: ${showAll ? "all" : "running"} · m: streamer`
      } catch {
        return "chat"
      }
    }
    const sayLine = (): string => {
      version()
      try {
        const r = selectedRow()
        return `say › press s to message ${r ? r.title.slice(0, 40) : "the selected agent"}`
      } catch {
        return "say › press s"
      }
    }
    const roleLabel = (role: string): string =>
      role === "you" ? "YOU" : role === "tool" ? "TOOL" : role === "system" ? "SYS" : "AGENT"
    const roleColor = (role: string): any =>
      role === "you" ? C.info : role === "tool" ? C.warn : role === "system" ? C.faint : C.ok
    // Styled runs inside ONE <text>: the function child is the reactive
    // primitive proven in the host. Role labels are colored, message text gets
    // inline markdown styling. Falls back to a plain string on any error.
    const chatView = (): any => {
      version()
      try {
        const rows = chatRows()
        if (!selectedID()) return "No session selected."
        if (rows.length === 0) return "(no messages yet · s: say something · r: refresh)"
        const nodes: any[] = []
        rows.forEach((r, i) => {
          nodes.push(
            <span style={{ fg: roleColor(r.role), bold: true }}>{roleLabel(r.role).padEnd(5)}</span>,
          )
          nodes.push(<span style={{ fg: C.faint }}>│ </span>)
          for (const seg of mdSegments(r.text)) {
            nodes.push(
              <span
                style={{
                  fg: seg.code ? C.warn : C.text,
                  bold: seg.bold,
                  italic: seg.italic,
                  dim: seg.code,
                }}
              >
                {seg.text}
              </span>,
            )
          }
          if (i < rows.length - 1) nodes.push("\n")
        })
        return nodes
      } catch (e) {
        return `Chat failed: ${errMsg(e)}`
      }
    }

    // Feed thunks read ONLY local signals + plain cached vars.
    const feedHeader = (): string => {
      version()
      try {
        const n = runningDescendants().length
        const cap = n > 8 ? " (first 8 synced)" : ""
        return `activity · running descendants${cap}`
      } catch {
        return "activity"
      }
    }
    const feedLines = (): string => {
      version()
      try {
        const rows = feedRows()
        if (snapshotRows.length === 0) return "No sessions found for this family."
        if (runningDescendants().length === 0) return "No running descendants."
        if (rows.length === 0) return "(waiting for activity — press r)"
        return rows
          .map((r) => `${r.name.slice(0, 18)}: ${r.text}`)
          .join("\n")
      } catch (e) {
        return `Activity failed: ${errMsg(e)}`
      }
    }

    // Livestream layout: a LIVE banner on top, the streamer's chat as the
    // main stage (left), and swarm + activity panels on the right. All thunks
    // read only local signals + plain cached vars.
    return (
      <box flexDirection="column" padding={1} gap={1}>
        <box flexDirection="row" gap={2} alignItems="center">
          <text fg={C.live} attributes={ATTR_BOLD}>
            ● LIVE
          </text>
          <text fg={C.text}>{() => streamerLine()}</text>
          <text fg={C.muted}>{() => header()}</text>
        </box>
        <box flexDirection="row" gap={1} flexGrow={1}>
          <box
            flexDirection="column"
            flexGrow={2}
            gap={1}
            padding={1}
            border
            borderStyle="rounded"
            borderColor={C.border}
            title="chat"
            titleColor={C.info}
            backgroundColor={C.raised || undefined}
            overflow="hidden"
          >
            <text fg={C.muted}>{() => chatHeader()}</text>
            <text fg={C.text}>{() => chatView()}</text>
            <text fg={C.info}>{() => sayLine()}</text>
          </box>
          <box flexDirection="column" flexGrow={1} gap={1}>
            <box
              flexDirection="column"
              gap={1}
              padding={1}
              border
              borderStyle="rounded"
              borderColor={C.border}
              title="swarm"
              titleColor={C.ok}
              backgroundColor={C.raised || undefined}
              overflow="hidden"
            >
              <text fg={C.text}>{() => lines()}</text>
            </box>
            <box
              flexDirection="column"
              gap={1}
              padding={1}
              border
              borderStyle="rounded"
              borderColor={C.border}
              title="activity"
              titleColor={C.warn}
              backgroundColor={C.raised || undefined}
              overflow="hidden"
            >
              <text fg={C.muted}>{() => feedHeader()}</text>
              <text fg={C.warn}>{() => feedLines()}</text>
            </box>
          </box>
        </box>
        <text fg={C.faint}>
          ↑/↓ select · Enter/o open · Esc/q back · m streamer · a all/running · r refresh ·
          PgUp/PgDn · s say
        </text>
      </box>
    )
  } catch (e) {
    return <text fg="#ffffff">Swarm dashboard failed to load: {errMsg(e)}</text>
  }
}

// One-line footer summary. Snapshot computed once at mount (no memo over
// the reactive session stores — see Dashboard for why), refreshed whenever
// the footer (re)mounts.
function SwarmSummary() {
  // usePlugin() must stay INSIDE the try: a throw there is uncatchable
  // by this component. Whole body guarded now.
  try {
    const ctx: any = usePlugin() as any
    let summary = "swarm: —"
    try {
      const c = counts(ctx, currentSessionID(ctx))
      summary = `swarm: ${c.running} running · ${c.idle} idle`
    } catch {
      summary = "swarm: —"
    }
    return <text fg={fgOf(ctx)}>{summary}</text>
  } catch {
    return <text fg="#ffffff">swarm: —</text>
  }
}

export default Plugin.define({
  id: "swarm.dashboard",
  setup(context) {
    const ctx: any = context as any
    const stops: Array<() => void> = []
    try {
      try {
        const unreg = ctx?.ui?.router?.register?.({
          name: ROUTE_NAME,
          // No destructure in the signature: ({data}) throws before
          // Dashboard (and its try/catch) if host ever calls render() with
          // undefined/null. Shape otherwise matches docs exactly.
          render: (arg: any) => <Dashboard initialSessionID={arg?.data?.sessionID} />,
        })
        if (typeof unreg === "function") stops.push(unreg)
      } catch (e) {
        safeToast(ctx, `Swarm dashboard route failed: ${errMsg(e)}`, "error")
      }

      try {
        const unslot = ctx?.ui?.slot?.({
          append: "home.footer.status",
          render: () => <SwarmSummary />,
        })
        if (typeof unslot === "function") stops.push(unslot)
      } catch {
        // Footer slot is optional; dashboard + commands still work without it.
      }

      const openDashboard = async () => {
        try {
          const anchor = currentSessionID(ctx)
          // Best-effort freshness: warm the message cache, never block on it.
          try {
            const ids = familyIDs(ctx, anchor)
            for (const id of ids) {
              void ctx?.data?.session?.message?.sync?.(id)?.catch?.(() => {})
            }
          } catch {
            // freshness is best-effort
          }
          ctx?.ui?.router?.navigate?.({
            type: "plugin",
            name: ROUTE_NAME,
            data: anchor ? { sessionID: anchor } : {},
          })
        } catch (e) {
          safeToast(ctx, `Swarm dashboard failed to open: ${errMsg(e)}`, "error")
        }
      }

      const openTabs = async () => {
        try {
          let enabled = false
          try {
            enabled = Boolean(ctx?.ui?.tabs?.enabled?.())
          } catch {
            enabled = false
          }
          if (!enabled) {
            safeToast(ctx, "Swarm: session tabs are not enabled", "warning")
            return
          }
          const anchor = currentSessionID(ctx)
          const running = buildRows(ctx, anchor).filter((r) => r.status === "running")
          if (running.length === 0) {
            safeToast(ctx, "Swarm: no running sessions in this family", "warning")
            return
          }
          let opened = 0
          for (const r of running) {
            try {
              ctx?.ui?.tabs?.open?.(r.id)
              opened++
            } catch {
              // skip this one, keep going
            }
          }
          safeToast(ctx, `Swarm: opened ${opened} running tab(s)`, "success")
        } catch (e) {
          safeToast(ctx, `Swarm tabs failed: ${errMsg(e)}`, "error")
        }
      }

      // Live chat: subscribe ONCE here; the mounted Dashboard owns
      // the 400ms throttle timer + chat signal and decides, via its own
      // selectedID(), whether an event concerns the selected session.
      // Unsubscribe is stored in `stops` and run by the returned cleanup.
      // Degradation: if listen is unavailable/throws, toast ONCE (setup
      // runs once per load) and chat still refreshes on r / selection.
      try {
        const listen: any = ctx?.data?.listen
        if (typeof listen === "function") {
          const unsubChat = listen((arg: any) => {
            try {
              if (!dashboardCtl) return
              // One throttle refreshes selected chat + feed.
              if (dashboardCtl.acceptsLiveEvent(arg)) dashboardCtl.scheduleChatRefresh()
            } catch {
              // a chat event must never throw
            }
          })
          if (typeof unsubChat === "function") stops.push(unsubChat)
        } else {
          safeToast(ctx, "Swarm chat: live updates unavailable — press r to refresh chat", "warning")
        }
      } catch (e) {
        safeToast(ctx, `Swarm chat: live updates unavailable (${errMsg(e)}) — press r`, "warning")
      }

      // Keymap layer: dashboard commands are enabled by the mounted signal
      // (ground truth set in Dashboard's onMount/onCleanup) and are suspended
      // while our own dialog is open. No router.current() shape guessing.
      const onDashboard = () => swarmMounted() && !swarmDialogOpen()
      ctx.keymap.layer(() => ({
        mode: "global",
        priority: 10,
        commands: [
          {
            id: "swarm.dashboard.open",
            title: "Swarm dashboard",
            group: "Swarm",
            // ctrl+. : not used by this config; slash command is the safe path
            // (remove this bind if it ever collides with a built-in).
            bind: "ctrl+.",
            palette: true,
            slash: { name: "swarm", aliases: ["swarm-dashboard"] },
            suggested: true,
            run: openDashboard,
          },
          {
            id: "swarm.tabs.open",
            title: "Swarm: open tabs for running sessions",
            group: "Swarm",
            palette: true,
            slash: { name: "swarm-tabs" },
            run: openTabs,
          },
          {
            id: "swarm.exit",
            title: "Swarm: back to main session",
            group: "Swarm",
            bind: "escape",
            enabled: onDashboard,
            run: () => dashboardCtl?.exitToMain(),
          },
          {
            id: "swarm.exit.q",
            title: "Swarm: back to main session",
            group: "Swarm",
            bind: "q",
            enabled: onDashboard,
            run: () => dashboardCtl?.exitToMain(),
          },
          {
            id: "swarm.row.next",
            title: "Swarm: next row",
            group: "Swarm",
            bind: "down",
            enabled: onDashboard,
            run: () => dashboardCtl?.next(),
          },
          {
            id: "swarm.row.prev",
            title: "Swarm: previous row",
            group: "Swarm",
            bind: "up",
            enabled: onDashboard,
            run: () => dashboardCtl?.prev(),
          },
          {
            id: "swarm.row.open",
            title: "Swarm: open selected session",
            group: "Swarm",
            // Canonical OpenTUI key name ("enter" is only an alias).
            bind: "return",
            enabled: onDashboard,
            run: () => dashboardCtl?.open(),
          },
          {
            id: "swarm.row.open.o",
            title: "Swarm: open selected session",
            group: "Swarm",
            bind: "o",
            enabled: onDashboard,
            run: () => dashboardCtl?.open(),
          },
          {
            id: "swarm.row.refresh",
            title: "Swarm: refresh rows",
            group: "Swarm",
            bind: "r",
            enabled: onDashboard,
            run: () => dashboardCtl?.refresh(),
          },
          {
            id: "swarm.row.toggle-filter",
            title: "Swarm: toggle all / running only",
            group: "Swarm",
            bind: "a",
            enabled: onDashboard,
            run: () => dashboardCtl?.toggleFilter(),
          },
          {
            id: "swarm.main.go",
            title: "Swarm: select main session",
            group: "Swarm",
            bind: "m",
            enabled: onDashboard,
            run: () => dashboardCtl?.goMain(),
          },
          {
            id: "swarm.chat.pageup",
            title: "Swarm: scroll chat older",
            group: "Swarm",
            bind: "pageup",
            enabled: onDashboard,
            run: () => dashboardCtl?.pageUp(),
          },
          {
            id: "swarm.chat.pagedown",
            title: "Swarm: scroll chat newer",
            group: "Swarm",
            bind: "pagedown",
            enabled: onDashboard,
            run: () => dashboardCtl?.pageDown(),
          },
          {
            id: "swarm.send",
            title: "Swarm: send message to selected session",
            group: "Swarm",
            bind: "s",
            enabled: onDashboard,
            run: async () => {
              await dashboardCtl?.sendPrompt()
            },
          },
        ],
      }))
    } catch (e) {
      safeToast(ctx, `Swarm dashboard failed to load: ${errMsg(e)}`, "error")
    }
    return () => {
      for (const stop of stops) {
        try {
          stop()
        } catch {
          // ignore cleanup errors
        }
      }
    }
  },
})
