import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import {
  approvalRecord,
  breakdownDigest,
  parseChatApproval,
  pendingRequests,
  selectRequest,
  type IssueComment,
} from "./lib"
import { PLAN_APPROVAL_RULES } from "../shared/lifecycle-policy"

/**
 * oc-plan-approval — approve Plan gates by saying so in chat (ADR 0020).
 *
 * Plan posts SPEC-APPROVAL-REQUEST / BREAKDOWN-APPROVAL-REQUEST comments. When
 * the user then types a short, unhedged "approve" (optionally "approve spec",
 * "approve epic", "approve #12") in a primary Plan session, this hook — plugin
 * code, not the model — finds the one pending request, checks it is still
 * current, and posts the SPEC-APPROVED / BREAKDOWN-APPROVED record with the
 * user's gh login. A note is appended to the prompt so the agent knows what
 * was posted and goes straight to the usual read-back.
 *
 * Provenance: the hook acts only on prompts admitted to a primary Plan session
 * (no parent), so subagent prompts the model writes never count. No plugin in
 * this config injects prompts into Plan sessions. The model itself cannot post
 * the records: the shell policy denies commands naming either keyword.
 */

export type Gh = (args: string[], cwd: string) => Promise<string>

const LOOKBACK_DAYS = PLAN_APPROVAL_RULES.chatApproval.lookbackDays
const PER_PAGE = 100
const MAX_PAGES = 10
const NOTE = PLAN_APPROVAL_RULES.chatApproval.note

const defaultGh: Gh = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile("gh", args, { cwd, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${String(stderr).trim() || error.message}`))
      else resolve(String(stdout))
    })
  })

/** Returns the note to append to the prompt, or null when the text is not an approval. */
export async function handleChatApproval(
  text: string,
  directory: string,
  gh: Gh,
  { now = new Date(), perPage = PER_PAGE }: { now?: Date; perPage?: number } = {},
): Promise<string | null> {
  const approval = parseChatApproval(text)
  if (!approval) return null
  const notRecorded = (why: string) =>
    `${NOTE} The user's chat approval was NOT recorded: ${why}. Do not treat it as approval; tell the user, and post or refresh the approval request if needed.`
  try {
    const repo = (await gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], directory)).trim()
    const login = (await gh(["api", "user", "--jq", ".login"], directory)).trim()
    const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000).toISOString()
    const comments: IssueComment[] = []
    for (let page = 1; ; page++) {
      if (page > MAX_PAGES) return notRecorded(`more than ${MAX_PAGES * perPage} recent comments, so the open requests could not all be read`)
      const batch = JSON.parse(
        await gh(["api", `repos/${repo}/issues/comments?sort=created&direction=desc&per_page=${perPage}&page=${page}&since=${since}`], directory),
      ) as IssueComment[]
      comments.push(...batch)
      if (batch.length < perPage) break
    }
    const pending = pendingRequests(comments, login)
    if (pending.length === 0) return null // nothing awaits approval: an ordinary chat reply
    const picked = selectRequest(pending, approval)
    if ("reason" in picked) return notRecorded(picked.reason)
    const request = picked.request

    if (request.gate === "spec") {
      const head = (await gh(["api", `repos/${repo}/pulls/${request.number}`, "--jq", ".state + \" \" + .head.sha"], directory)).trim()
      if (head !== `open ${request.sha}`)
        return notRecorded(`the spec request on #${request.number} names ${request.sha.slice(0, 12)} but the PR is now "${head}" (stale request)`)
    } else if (!request.lines?.length || breakdownDigest(request.lines) !== request.subject) {
      return notRecorded(`the breakdown request on #${request.number} has lines that do not hash to its digest`)
    }

    const record = approvalRecord(request, login)
    const body = `${record}\n\n<sub>Approved by ${login} in chat; posted by oc-plan-approval.</sub>`
    await gh(["api", `repos/${repo}/issues/${request.number}/comments`, "-f", `body=${body}`], directory)
    return `${NOTE} The user approved in chat. Posted \`${record}\` on #${request.number} for them. Do the mandatory read-back now and continue; no watcher wait is needed.`
  } catch (error) {
    return notRecorded(error instanceof Error ? error.message : String(error))
  }
}

export function createApprovalHook(ctx: any, gh: Gh = defaultGh) {
  return async (event: any) => {
    try {
      const text: string | undefined = event?.prompt?.text
      if (!event?.sessionID || !text || !parseChatApproval(text)) return
      const session: any = await ctx.session.get({ sessionID: event.sessionID })
      if (session?.agent !== "plan" || session?.parentID) return
      const directory: string = session?.location?.directory ?? ctx.location.directory
      const note = await handleChatApproval(text, directory, gh)
      if (!note) return
      event.prompt.text = `${text}\n\n${note}`
      console.log(`[oc-plan-approval] ${note}`)
    } catch (error) {
      console.error("[oc-plan-approval] approval hook failed:", error)
    }
  }
}

export default Plugin.define({
  id: "oc-plan-approval",
  async setup(ctx) {
    await ctx.session.hook("prompt", createApprovalHook(ctx))
    console.log("[oc-plan-approval] active")
    return () => { }
  },
})
