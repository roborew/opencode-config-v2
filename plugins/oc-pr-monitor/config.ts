/**
 * The optional `review.reviewers` block of a repo's AGENTS.md front matter
 * (ADR 0018). Pure and dependency-free, like the other front-matter readers:
 * a small parser for the YAML subset the block uses.
 *
 * Any error means the repo has no gates at all: bad config never blocks a PR.
 * The project health check reports the errors.
 */

export type ThreadsReviewer = {
  name: string
  kind: "threads"
  authors: string[]
  /**
   * The text the shared CodeRabbit queue posts to ask for a review (ADR 0032).
   * The first reviewer with a request is waited for through the queue: its
   * rate limits and missing reviews hold the PR until it has reviewed. Any
   * later one's request is never posted.
   */
  request?: string
  timeoutHours: number
  /** how long the queue waits for an answer to its ask before it moves on (default 15) */
  queueAskTimeoutMinutes?: number
}

export type ClaudeReviewer = {
  name: string
  kind: "claude-contract"
  authors: string[]
  timeoutHours: number
}

export type ReviewConfig = {
  threads: ThreadsReviewer[]
  claude: ClaudeReviewer | undefined
  /**
   * GitHub logins whose `Owner decision` / `Owner feedback` PR comments are
   * work for the slice's worker (ADR 0036). `review.owners`; when unset, the
   * Claude reviewer's authors.
   */
  owners?: string[]
  errors: string[]
}

export type ReviewDefaults = {
  threadsTimeoutHours: number
  claudeTimeoutHours: number
}

export const REVIEW_DEFAULTS: ReviewDefaults = {
  threadsTimeoutHours: 1,
  claudeTimeoutHours: 3,
}

type Line = { indent: number; text: string }

/** Drop a trailing `# comment` that is not inside quotes. */
function stripComment(line: string): string {
  let quote = ""
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (quote) {
      if (c === quote) quote = ""
    } else if (c === '"' || c === "'") quote = c
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i)
  }
  return line
}

/** Split a flow collection's inside on top-level commas. */
function splitFlow(inner: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote = ""
  let start = 0
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!
    if (quote) {
      if (c === quote) quote = ""
    } else if (c === '"' || c === "'") quote = c
    else if (c === "[" || c === "{") depth++
    else if (c === "]" || c === "}") depth--
    else if (c === "," && depth === 0) {
      parts.push(inner.slice(start, i))
      start = i + 1
    }
  }
  parts.push(inner.slice(start))
  return parts.map((p) => p.trim()).filter(Boolean)
}

const unquote = (text: string): string => text.replace(/^(["'])(.*)\1$/s, "$2")

const KEY = /^("[^"]*"|'[^']*'|[^:{}\[\]]+?):(?:\s+(.*))?$/
// Inside { } a space after the colon is not required (compact, JSON-like form).
const FLOW_KEY = /^("[^"]*"|'[^']*'|[^:{}\[\]"']+?)\s*:\s*(.*)$/s

// Prototype-free, so a name such as __proto__ stays an ordinary entry. A line or
// entry that cannot be read is kept with a null value, to be reported.
const emptyMap = (): Record<string, unknown> => Object.create(null)

function scalar(text: string): unknown {
  const value = text.trim()
  if (value.startsWith("[") && value.endsWith("]")) return splitFlow(value.slice(1, -1)).map(scalar)
  if (value.startsWith("{") && value.endsWith("}")) {
    const map = emptyMap()
    for (const part of splitFlow(value.slice(1, -1))) {
      const match = part.match(FLOW_KEY)
      if (match) map[unquote(match[1]!.trim())] = scalar(match[2] ?? "")
      else map[part] = null
    }
    return map
  }
  return unquote(value)
}

/** Net count of unclosed [ and { on a line, ignoring quoted text. */
function openBrackets(text: string): number {
  const bare = text.replace(/"[^"]*"|'[^']*'/g, "")
  return (bare.match(/[[{]/g)?.length ?? 0) - (bare.match(/[\]}]/g)?.length ?? 0)
}

/** Join flow collections that wrap over several lines into their first line. */
function joinFlows(lines: Line[]): Line[] {
  const joined: Line[] = []
  let depth = 0
  for (const line of lines) {
    if (depth > 0) joined.at(-1)!.text += ` ${line.text}`
    else joined.push({ ...line })
    depth = Math.max(0, depth + openBrackets(line.text))
  }
  return joined
}

/** Parse the block of lines indented deeper than `parent`. */
function block(lines: Line[], from: number, parent: number): { value: unknown; next: number } {
  const first = lines[from]
  // A block sequence may sit at its key's own indentation.
  const isItem = (line: Line) => line.text === "-" || line.text.startsWith("- ")
  if (!first || first.indent < parent || (first.indent === parent && !isItem(first))) return { value: "", next: from }
  const indent = first.indent
  let i = from
  // A flow collection written on the line below its key.
  if (/^[[{]/.test(first.text)) return { value: scalar(first.text), next: from + 1 }
  if (isItem(first)) {
    const list: unknown[] = []
    while (lines[i] && lines[i]!.indent === indent && isItem(lines[i]!)) list.push(scalar(lines[i++]!.text.slice(1)))
    return { value: list, next: i }
  }
  const map = emptyMap()
  while (lines[i] && lines[i]!.indent >= indent) {
    const line = lines[i++]!
    if (line.indent !== indent) continue
    const match = line.text.match(KEY)
    if (!match) {
      map[line.text] = null
      continue
    }
    const key = unquote(match[1]!.trim())
    if (match[2]?.trim()) map[key] = scalar(match[2])
    else {
      const child = block(lines, i, indent)
      map[key] = child.value
      i = child.next
    }
  }
  return { value: map, next: i }
}

/** The value of the top-level `review:` key, or undefined when there is none. */
function reviewValue(frontMatter: string): unknown {
  const physical: Line[] = frontMatter
    .split(/\r?\n/)
    .map((raw) => stripComment(raw).trimEnd())
    .filter((line) => line.trim() !== "")
    .map((line) => ({ indent: line.length - line.trimStart().length, text: line.trim() }))
  const lines = joinFlows(physical)
  const start = lines.findIndex((line) => line.indent === 0 && line.text.startsWith("review:"))
  if (start === -1) return undefined
  const inline = lines[start]!.text.slice("review:".length).trim()
  if (inline) return scalar(inline)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => line.indent === 0)
  return block(end === -1 ? rest : rest.slice(0, end), 0, 0).value
}

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === "" || (isMap(value) && Object.keys(value).length === 0)

export function parseReviewConfig(frontMatter: string, defaults: ReviewDefaults = REVIEW_DEFAULTS): ReviewConfig {
  const errors: string[] = []
  const threads: ThreadsReviewer[] = []
  const claude: ClaudeReviewer[] = []
  const none = (): ReviewConfig => ({ threads: [], claude: undefined, errors })

  const review = reviewValue(frontMatter)
  if (isEmpty(review)) return none()
  if (!isMap(review)) {
    errors.push("review: must be a map with a reviewers: key")
    return none()
  }
  const unknown = Object.keys(review).filter((key) => key !== "reviewers" && key !== "owners")
  if (unknown.length) errors.push(`review: unknown key(s) ${unknown.join(", ")} — declare reviewers under review.reviewers`)
  let owners: string[] | undefined
  if (review.owners !== undefined) {
    const listed = Array.isArray(review.owners) ? review.owners : []
    owners = listed.filter((a): a is string => typeof a === "string" && a.trim() !== "")
    if (owners.length === 0 || owners.length !== listed.length) errors.push("review.owners: must be a non-empty list of logins")
  }
  if (isEmpty(review.reviewers)) return errors.length ? none() : { threads: [], claude: undefined, ...(owners ? { owners } : {}), errors }
  if (!isMap(review.reviewers)) {
    errors.push("review.reviewers: must be a map of reviewer name to settings")
    return none()
  }

  for (const [name, entry] of Object.entries(review.reviewers)) {
    const where = `review.reviewers.${name}`
    // Names reach the READY comment, so keep them to a safe character set.
    if (!/^[A-Za-z0-9_-]+$/.test(name)) errors.push(`${where}: names may use only letters, digits, - and _`)
    if (!isMap(entry)) {
      errors.push(`${where}: must be a map`)
      continue
    }
    const unread = Object.keys(entry).filter((key) => entry[key] === null)
    if (unread.length) errors.push(`${where}: could not read ${unread.join(", ")}`)
    const listed = Array.isArray(entry.authors) ? entry.authors : []
    const authors = listed.filter((a): a is string => typeof a === "string" && a.trim() !== "")
    if (authors.length === 0 || authors.length !== listed.length) errors.push(`${where}: authors must be a non-empty list of logins`)
    const positive = (key: string, fallback: number): number => {
      if (entry[key] === undefined) return fallback
      const value = Number(entry[key])
      if (!(Number.isFinite(value) && value > 0)) errors.push(`${where}: ${key} must be a positive number`)
      return value
    }
    if (entry.kind === "threads") {
      threads.push({
        name,
        kind: "threads",
        authors,
        request: typeof entry.request === "string" && entry.request ? entry.request : undefined,
        timeoutHours: positive("timeout_hours", defaults.threadsTimeoutHours),
        queueAskTimeoutMinutes: positive("queue_ask_timeout_minutes", 15),
      })
    } else if (entry.kind === "claude-contract") {
      claude.push({ name, kind: "claude-contract", authors, timeoutHours: positive("timeout_hours", defaults.claudeTimeoutHours) })
    } else {
      errors.push(`${where}: unknown kind "${String(entry.kind ?? "")}" (use threads or claude-contract)`)
    }
  }
  if (claude.length > 1) errors.push("review.reviewers: only one claude-contract reviewer is supported")

  return errors.length ? none() : { threads, claude: claude[0], ...(owners ? { owners } : {}), errors }
}
