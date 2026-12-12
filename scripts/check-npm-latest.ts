const npmRegistryUrl = "https://registry.npmjs.org/amira"

interface RegistryLatest {
  npmLatest: string
  githubTag: string
}

export function stripTagPrefix(tag: string) {
  return tag.startsWith("v") ? tag.slice(1) : tag
}

/** Pure comparison of the two latest versions; the caller decides how to report a mismatch. */
export function checkNpmLatest({ npmLatest, githubTag }: RegistryLatest): string | undefined {
  const githubVersion = stripTagPrefix(githubTag)
  if (npmLatest === githubVersion) return undefined
  return (
    `npm latest (${npmLatest}) does not match the latest GitHub release (${githubTag}).\n` +
    `The npm publication for ${githubVersion} is missing or stale; re-run the npm job of the release workflow after fixing credentials.`
  )
}

function requiredString(value: unknown, path: string): string {
  if (typeof value !== "string" || !value) throw new Error(`Missing or invalid ${path} in registry response`)
  return value
}

async function fetchJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const response = await fetch(url, { headers })
  if (!response.ok) throw new Error(`GET ${url} failed with HTTP ${response.status}`)
  return response.json()
}

/**
 * Compare npm's `latest` dist-tag with the latest non-prerelease GitHub release.
 * GitHub's `/releases/latest` already excludes prereleases and drafts. The repository
 * comes from `GITHUB_REPOSITORY` (or `--repo owner/repository`); `GH_TOKEN` is sent
 * only when set in the environment, so the check also works unauthenticated locally.
 */
export async function fetchLatestVersions(repo: string): Promise<RegistryLatest> {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repo))
    throw new Error(`Invalid repository: ${repo}`)
  const npmPayload = (await fetchJson(npmRegistryUrl)) as { "dist-tags"?: { latest?: unknown } }
  const npmLatest = requiredString(npmPayload?.["dist-tags"]?.latest, "dist-tags.latest")
  const headers: Record<string, string> = { Accept: "application/vnd.github+json" }
  if (process.env.GH_TOKEN) headers.Authorization = `Bearer ${process.env.GH_TOKEN}`
  const releasePayload = (await fetchJson(
    `https://api.github.com/repos/${repo}/releases/latest`,
    headers,
  )) as {
    tag_name?: unknown
  }
  const githubTag = requiredString(releasePayload?.tag_name, "tag_name")
  return { npmLatest, githubTag }
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let repo = env.GITHUB_REPOSITORY
  let index = 0
  while (index < argv.length) {
    const flag = argv[index]!
    if (flag === "--repo" && argv[index + 1]) {
      repo = argv[index + 1]
      index += 2
    } else {
      throw new Error(`Usage: check-npm-latest.ts [--repo owner/repository] (unknown argument: ${flag})`)
    }
  }
  if (!repo) throw new Error("Set GITHUB_REPOSITORY or pass --repo owner/repository")
  const latest = await fetchLatestVersions(repo)
  const problem = checkNpmLatest(latest)
  if (problem) {
    console.error(problem)
    return 1
  }
  console.log(`npm latest (${latest.npmLatest}) matches the latest GitHub release (${latest.githubTag}).`)
  return 0
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
