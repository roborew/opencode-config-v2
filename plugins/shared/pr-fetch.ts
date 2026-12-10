import { execFile } from "node:child_process"
import { parsePRGraphql, type PRSnapshot } from "../oc-pr-monitor/lib"

/**
 * One read of a slice PR for the slice tick (ADR 0021): everything the
 * reconciler decides on, in one GraphQL call plus older comment pages.
 * Returns undefined on any error, so a partial read never triggers an action.
 */

export type PRView = PRSnapshot & {
  number: number
  url: string
  headRefName: string
  /** MERGEABLE | CONFLICTING | UNKNOWN */
  mergeable: string
  /** the base branch's tip, so a conflict with a newer main is a new conflict */
  baseRefOid?: string
  /** false when the check list or the comments could not be read in full */
  complete: boolean
}

const QUERY = `
query($owner:String!,$name:String!,$number:Int!){
  viewer{login}
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      number url state mergeable headRefName headRefOid baseRefOid createdAt
      reviews(last:100){nodes{state submittedAt author{__typename login}}}
      comments(last:100){pageInfo{hasPreviousPage startCursor} nodes{createdAt updatedAt body author{__typename login}}}
      labels(first:50){nodes{name}}
      labelEvents:timelineItems(itemTypes:[LABELED_EVENT],last:50){nodes{... on LabeledEvent{createdAt label{name}}}}
      reviewThreads(first:100){pageInfo{hasNextPage endCursor} nodes{id isResolved comments(last:1){nodes{body}}}}
      statusCheckRollup{state contexts(first:100){pageInfo{hasNextPage endCursor} nodes{... on CheckRun{name conclusion}... on StatusContext{context state}}}}
    }
  }
}`

const CHECKS = `
query($owner:String!,$name:String!,$number:Int!,$after:String!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      statusCheckRollup{state contexts(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{... on CheckRun{name conclusion}... on StatusContext{context state}}}}
    }
  }
}`

const THREADS = `
query($owner:String!,$name:String!,$number:Int!,$after:String!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved comments(last:1){nodes{body}}}}
    }
  }
}`

const OLDER = `
query($owner:String!,$name:String!,$number:Int!,$before:String!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      comments(last:100,before:$before){pageInfo{hasPreviousPage startCursor} nodes{createdAt updatedAt body author{__typename login}}}
    }
  }
}`

const gh = (args: string[], cwd: string): Promise<any> =>
  new Promise((resolve, reject) => {
    execFile("gh", args, { cwd, timeout: 60_000, maxBuffer: 10 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(error)
      try {
        resolve(JSON.parse(String(stdout)))
      } catch (e) {
        reject(e)
      }
    })
  })

export function parsePRView(json: any): Omit<PRView, "complete"> | undefined {
  const pr = json?.data?.repository?.pullRequest
  if (!pr) return undefined
  return {
    ...parsePRGraphql(json),
    number: Number(pr.number),
    url: String(pr.url ?? ""),
    headRefName: String(pr.headRefName ?? ""),
    mergeable: String(pr.mergeable ?? "UNKNOWN").toUpperCase(),
    baseRefOid: pr.baseRefOid ? String(pr.baseRefOid) : undefined,
  }
}

const MAX_PAGES = 50

/**
 * Follow a connection's `after` cursors until it ends. `read` returns one
 * page's raw JSON; `pick` finds the connection in it. false when a page could
 * not be read in full, so the caller never acts on a partial list.
 */
async function follow(
  firstPage: any,
  read: (after: string) => Promise<any>,
  pick: (json: any) => any,
  collect: (json: any) => void,
): Promise<boolean> {
  let page = pick(firstPage)?.pageInfo
  let cursor: string | undefined
  for (let pages = 0; page?.hasNextPage; pages++) {
    const next = page.endCursor ? String(page.endCursor) : undefined
    if (!next || next === cursor || pages >= MAX_PAGES) return false
    cursor = next
    const json = await read(next)
    if (!pick(json)) return false
    collect(json)
    page = pick(json)?.pageInfo
  }
  return true
}

export async function fetchPRView(owner: string, name: string, number: number, cwd: string): Promise<PRView | undefined> {
  const base = ["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]
  try {
    const raw = await gh([...base, "-f", `query=${QUERY}`], cwd)
    const first = parsePRView(raw)
    if (!first) return undefined
    if (first.state === "MERGED" || first.state === "CLOSED") return { ...first, complete: true }
    // Every check and every review thread, however many: READY needs them all.
    const pr = (json: any) => json?.data?.repository?.pullRequest
    const checks = [...first.checks]
    const threads = [...first.threads]
    let complete = await follow(
      raw,
      (after) => gh([...base, "-f", `query=${CHECKS}`, "-f", `after=${after}`], cwd),
      (json) => pr(json)?.statusCheckRollup?.contexts,
      (json) => checks.push(...parsePRGraphql(json).checks),
    )
    complete = (await follow(
      raw,
      (after) => gh([...base, "-f", `query=${THREADS}`, "-f", `after=${after}`], cwd),
      (json) => pr(json)?.reviewThreads,
      (json) => threads.push(...parsePRGraphql(json).threads),
    )) && complete
    let comments = first.comments ?? []
    let before = first.commentCursor
    for (let pages = 0; before; pages++) {
      if (pages >= 50) {
        complete = false
        break
      }
      const older = parsePRGraphql(await gh([...base, "-f", `query=${OLDER}`, "-f", `before=${before}`], cwd))
      comments = [...(older.comments ?? []), ...comments]
      before = older.commentCursor === before ? undefined : older.commentCursor
    }
    return { ...first, checks, threads, comments, complete }
  } catch (error: any) {
    console.error(`[oc-worktree] tick: could not read PR #${number}: ${String(error?.message ?? error).slice(0, 200)}`)
    return undefined
  }
}
