import { expect, test } from "bun:test"
import { connectionError, limitResetStatus } from "./connection-error"

test.each([
  ["AI.Error.QuotaExceeded: Free usage limit reached", "quota"],
  ["subscription_sharing_usage_limit_exceeded", "quota"],
  ["provider.quota: rate limit exceeded", "quota"],
  ["429 Too many requests", "rate"],
  ["ECONNRESET: The socket connection was closed unexpectedly", "network"],
  ["socket hang up", "network"],
  ["The socket connection was closed unexpectedly", "network"],
  ["read ECONNRESET", "network"],
  ["UND_ERR_SOCKET", "network"],
  ["ECONNREFUSED: Unable to connect", "network"],
  ["net::ERR_CONNECTION_TIMED_OUT", "network"],
  ["401 Unauthorized", "auth"],
  ["Connected", "unknown"],
  ["", "unknown"],
] as const)("diagnoses %s as %s", (message, expected) => {
  expect(connectionError(message)).toBe(expected)
})

test("a local reconnect does not clear a provider cooldown or infer one from a socket reset", () => {
  expect(limitResetStatus("429", 2000, 1000)).toContain(new Date(2000).toLocaleString())
  expect(limitResetStatus("provider.free-limit", undefined, 1000)).toContain("without a retry time")
  expect(limitResetStatus("429", 2000, 2000)).toBeUndefined()
  expect(limitResetStatus("ECONNRESET", 2000, 1000)).toBeUndefined()
})
