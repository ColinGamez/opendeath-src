import { Service } from "@opencode/client/service"
import { callControl, type Result, type Status } from "@opencode/util/opendeath-control"

const file = process.env.WORKBENCH_FILE
if (!file || !process.env.OPENCODE_DESKTOP_TEST_ROOT) throw new Error("An isolated Workbench is required")
const endpoint = await Service.discover({ file })
if (!endpoint) throw new Error("Workbench is offline before Reset limit")
const registration = await Bun.file(file).text()
const before = await callControl<Status>("/status", {})
if (before.mode !== "NONE") throw new Error("Expected Direct mode in the isolated profile")

const stream = await fetch(new URL("/api/event", endpoint.url), {
  headers: Service.headers(endpoint),
  signal: AbortSignal.timeout(60_000),
})
if (!stream.ok || !stream.body) throw new Error(`Event stream unavailable: ${stream.status}`)
const reader = stream.body.getReader()
try {
  if ((await reader.read()).done) throw new Error("No initial service event")
  const reset = await callControl<Result>("/reset", { method: "POST", timeoutMs: 45_000 })
  if (!reset.ok) throw new Error(reset.message)
  if ((await Bun.file(file).text()) !== registration) throw new Error("Reset replaced the active service")
  if (!(await Service.discover({ file }))) throw new Error("Service failed health check after reset")
  const after = await callControl<Status>("/status", {})
  if (after.mode !== before.mode) throw new Error("Reset changed the selected route")
  if ((await reader.read()).done) throw new Error("Reset closed the active event stream")
  console.log("Reset limit kept the original service, Direct route and event stream alive")
} finally {
  await reader.cancel()
}
