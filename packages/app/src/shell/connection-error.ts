/** Classify the reported failure without treating connectivity as proof of model access. */
export function connectionError(message: string) {
  if (/free usage limit|quotaexceeded|quota exceeded|subscription_sharing_usage_limit_exceeded|provider\.(free-limit|quota|go-limit)/i.test(message))
    return "quota"
  if (/rate.?limit|too many requests|\b429\b/i.test(message)) return "rate"
  if (/econnreset|econnrefused|err_connection|socket hang up|socket connection was closed|connection reset by peer|und_err_socket|timed? ?out|network error|provider\.transport/i.test(message))
    return "network"
  if (/unauthorized|invalid.?api.?key|provider\.auth|\b401\b/i.test(message)) return "auth"
  return "unknown"
}

/** Keep provider cooldowns visible even if the local server is healthy. */
export function limitResetStatus(error: string | undefined, resetAt: number | undefined, now: number) {
  const kind = connectionError(error ?? "")
  if (kind !== "quota" && kind !== "rate") return undefined
  if (resetAt === undefined || !Number.isFinite(resetAt))
    return "Reset limit: provider reported a limit without a retry time. Check your provider usage."
  if (resetAt <= now) return undefined
  return `Reset limit: provider asked you to wait until ${new Date(resetAt).toLocaleString()}.`
}
