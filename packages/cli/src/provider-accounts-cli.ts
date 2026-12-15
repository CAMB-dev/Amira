import {
  CHATGPT_FIRST_USE_TEXT,
  CHATGPT_FIRST_USE_TITLE,
  CHATGPT_PROVIDER,
  type ProviderAccount,
  type ProviderAdmin,
} from "@amira/api"
import { UsageError } from "./args.ts"
import type { PrintIO } from "./print.ts"
import { PROVIDER_USAGE as USAGE } from "./provider-command.ts"

/** How an account reads in lists: email, else name, else id. */
export function accountName(a: Pick<ProviderAccount, "id" | "email" | "name">): string {
  return a.email ?? a.name ?? a.id
}

/**
 * `amira provider login chatgpt`, `logout chatgpt [<email|id>] [--all]` and
 * `accounts chatgpt [--use <email|id>]`.
 */
export async function runProviderAccountCommand(
  sub: "login" | "logout" | "accounts",
  args: string[],
  admin: ProviderAdmin,
  io: PrintIO,
  signal?: AbortSignal,
): Promise<number> {
  const [provider, ...rest] = args
  if (provider !== CHATGPT_PROVIDER) {
    throw new UsageError(
      `${provider ? `"${provider}" does not sign in; ` : ""}use: amira provider ${sub} ${CHATGPT_PROVIDER}\n\n${USAGE}`,
    )
  }
  if (!admin.login || !admin.logout || !admin.accounts || !admin.useAccount) {
    throw new Error("this Amira cannot sign in to ChatGPT")
  }
  if (sub === "login") {
    const fresh = rest.includes("--new")
    const named = rest.filter((a) => a !== "--new")
    if (named.some((a) => a.startsWith("--")) || named.length > 1 || (fresh && named.length)) {
      throw new UsageError(`unexpected "${rest.join(" ")}"\n\n${USAGE}`)
    }
    io.stderr("Continue with ChatGPT: opening your browser to sign in…\n")
    const r = await admin.login(CHATGPT_PROVIDER, {
      ...(named[0] ? { account: named[0] } : {}),
      ...(fresh ? { new: true } : {}),
      onUrl: (url) => io.stderr(`If no browser opened, visit:\n  ${url}\n`),
      ...(signal ? { signal } : {}),
    })
    io.stdout(`${r.message}\n`)
    if (r.firstUse) {
      io.stdout(`\n${CHATGPT_FIRST_USE_TITLE}\n${CHATGPT_FIRST_USE_TEXT}\n`)
      await admin.noticeShown?.(CHATGPT_PROVIDER, r.account.id)
    }
    return 0
  }
  if (sub === "logout") {
    const all = rest.includes("--all")
    const named = rest.filter((a) => a !== "--all")
    if (named.some((a) => a.startsWith("--")) || named.length > 1 || (all && named.length)) {
      throw new UsageError(`unexpected "${rest.join(" ")}"\n\n${USAGE}`)
    }
    io.stdout(
      `${await admin.logout(CHATGPT_PROVIDER, { ...(named[0] ? { account: named[0] } : {}), ...(all ? { all } : {}) })}\n`,
    )
    return 0
  }
  let use: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!
    if (arg === "--use" && rest[i + 1] && !use) use = rest[++i]
    else if (arg.startsWith("--use=") && !use) use = arg.slice(6)
    else throw new UsageError(`unexpected "${rest.join(" ")}"\n\n${USAGE}`)
  }
  if (use) io.stdout(`${await admin.useAccount(CHATGPT_PROVIDER, use)}\n`)
  const accounts = admin.accounts(CHATGPT_PROVIDER)
  const remembered = admin.rememberedAccounts?.(CHATGPT_PROVIDER) ?? []
  if (!accounts.length)
    io.stdout("No ChatGPT accounts. Continue with ChatGPT: amira provider login chatgpt\n")
  else {
    io.stdout("ChatGPT accounts:\n")
    for (const a of accounts) {
      const state = [a.active ? "active" : "", a.signedOut ? "signed out" : ""].filter(Boolean).join(", ")
      io.stdout(`  ${a.active ? "*" : " "} ${accountName(a)} (${a.id})${state ? ` · ${state}` : ""}\n`)
    }
  }
  if (remembered.length) {
    io.stdout("Signed out earlier (sign in again with amira provider login chatgpt <email|id>):\n")
    for (const r of remembered) io.stdout(`    ${r.email ?? r.id} (${r.id})\n`)
  }
  return 0
}
