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
  /** false when the check list or the comments could not be read in full */
  complete: boolean
}

const QUERY = `
query($owner:String!,$name:String!,$number:Int!){
  viewer{login}
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      number url state mergeable headRefName headRefOid createdAt
      reviews(last:100){nodes{state author{__typename login}}}
      comments(last:100){pageInfo{hasPreviousPage startCursor} nodes{createdAt body author{__typename login}}}
      labels(first:50){nodes{name}}
      labelEvents:timelineItems(itemTypes:[LABELED_EVENT],last:50){nodes{... on LabeledEvent{createdAt label{name}}}}
      reviewThreads(first:100){nodes{id isResolved comments(last:1){nodes{body}}}}
      statusCheckRollup{state contexts(first:100){pageInfo{hasNextPage endCursor} nodes{... on CheckRun{name conclusion}... on StatusContext{context state}}}}
    }
  }
}`

const OLDER = `
query($owner:String!,$name:String!,$number:Int!,$before:String!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      comments(last:100,before:$before){pageInfo{hasPreviousPage startCursor} nodes{createdAt body author{__typename login}}}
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
  }
}

export async function fetchPRView(owner: string, name: string, number: number, cwd: string): Promise<PRView | undefined> {
  const base = ["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]
  try {
    const first = parsePRView(await gh([...base, "-f", `query=${QUERY}`], cwd))
    if (!first) return undefined
    // More than 100 checks: READY waits until a later read sees them all.
    let complete = !first.checkPage?.hasNextPage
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
    return { ...first, comments, complete }
  } catch (error: any) {
    console.error(`[oc-worktree] tick: could not read PR #${number}: ${String(error?.message ?? error).slice(0, 200)}`)
    return undefined
  }
}
