import { app } from "electron"
import { execFile, spawn } from "node:child_process"
import { constants, existsSync, readFileSync } from "node:fs"
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { connect as tcp, createServer, type Socket } from "node:net"
import os from "node:os"
import path from "node:path"
import { SidecarCredentials } from "../service/sidecar-credentials"
import { bringDownRoute64, bringUpRoute64, route64Status } from "./route64"
import { connectClient, disconnectClient, pickLocation, type Client } from "./vpn-clients"

// Port of the useful core of "OpenCode Infinite.bat": WARP / proxy rotation and session renewal.
// shortcut: VPNGATE from the .bat is not ported (it needs an admin OpenVPN helper). route64 (WireGuard) lives in route64.ts.

export type Mode = "WARP" | "PROXY" | "SOCKS" | "ROUTE64" | "MULLVAD" | "WINDSCRIBE" | "NONE"
export type Result = { ok: boolean; message: string; ip?: string }

const WARP_PORT = 40000
const WARP_PROXY = `http://127.0.0.1:${WARP_PORT}`
// Resolve at call time because configureApplication selects the profile after imports.
const socksPort = () => (process.env.OPENCODE_DESKTOP_TEST_ROOT ? 18129 : 18119)
type SocksTarget = { host: string; port: number; user?: string; pass?: string }
const KEEP_BACKUPS = 5
// Exit IPs remembered as already used; a proxy list shorter than this simply starts over once it is exhausted.
const BURNED_MAX = 200
// The used-IP memory expires on its own, so a proxy list gets a fresh round every day.
const BURNED_FORGET_MS = 24 * 60 * 60 * 1000
const TRACE = "https://www.cloudflare.com/cdn-cgi/trace"
const LISTS = [
  "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=protocolipport&format=text",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
]

/** The first free list that answers with something usable; one dead source must not take the mode down. */
async function anyList() {
  for (const url of LISTS) {
    const text = await fetch(url, { signal: AbortSignal.timeout(10_000) })
      .then((res) => (res.ok ? res.text() : ""))
      .catch(() => "")
    if (/\d{1,3}(\.\d{1,3}){3}:\d{2,5}/.test(text)) return text
  }
  return ""
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const settings = () => path.join(app.getPath("userData"), "infinite.json")

// --- saved mode ---------------------------------------------------------------------------------------------------

type Saved = {
  mode: Mode
  proxy?: string
  socksCurrent?: string
  custom?: string
  auto: boolean
  country: string
  fast: boolean
  /** How many IPs one Auto-rotate tries before it gives up. */
  attempts: number
  rotateUrl: string
  vpnLocations: string
  socks: string
  /** Exit IPs already used; a rotation does not hand out one of these again. */
  burned: string[]
  /** When the used-IP window started; after a day the whole list is forgotten. */
  burnedAt: number
  /** Modes used as a fallback, in order, when the current one cannot produce a fresh IP. */
  chain: string
  /** opendeath: keep chats that are waiting for an IP and continue them after the app is relaunched. */
  resume: boolean
}
let saved: Saved | undefined
const HUNT_DEFAULT = 10
/** IPs one Auto-rotate may try: a whole number from 1 to 50, the default when missing or invalid. */
const attemptsOf = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(50, Math.max(1, Math.round(value))) : HUNT_DEFAULT
const MODES: Mode[] = ["WARP", "PROXY", "SOCKS", "ROUTE64", "MULLVAD", "WINDSCRIBE"]

// A manual action asks a running hunt to stop; the hunt's own long waits check this, so the deck never stays locked
// behind a rotation the user already replaced.
let hunting = false
let huntCancelled = false
const stopped = () => hunting && huntCancelled
export function cancelHunt() {
  huntCancelled = true
}

function load(): Saved {
  if (saved) return saved
  try {
    // Sync on purpose: the first background-service spawn needs the mode before any IPC call arrives.
    const raw = JSON.parse(readFileSync(settings(), "utf8"))
    saved = {
      // Direct is a valid saved selection but never a fallback in the rotation list.
      mode: raw.mode === "NONE" || MODES.includes(raw.mode) ? raw.mode : "WARP",
      proxy: raw.proxy,
      socksCurrent: typeof raw.socksCurrent === "string" ? raw.socksCurrent : undefined,
      custom: typeof raw.custom === "string" ? raw.custom : undefined,
      // Auto-rotate is on unless the user turned it off.
      auto: raw.auto !== false,
      country: typeof raw.country === "string" && /^[A-Za-z]{2}$/.test(raw.country) ? raw.country.toUpperCase() : "",
      fast: raw.fast === true,
      attempts: attemptsOf(raw.attempts),
      rotateUrl: typeof raw.rotateUrl === "string" ? raw.rotateUrl : "",
      vpnLocations: typeof raw.vpnLocations === "string" ? raw.vpnLocations : "",
      socks: typeof raw.socks === "string" ? raw.socks : "",
      burned: Array.isArray(raw.burned) ? raw.burned.filter((ip: unknown) => typeof ip === "string").slice(-BURNED_MAX) : [],
      burnedAt: typeof raw.burnedAt === "number" ? raw.burnedAt : 0,
      chain: typeof raw.chain === "string" ? raw.chain : "",
      // On unless the user turned it off.
      resume: raw.resume !== false,
    }
  } catch {
    saved = {
      mode: "WARP",
      auto: true,
      country: "",
      fast: false,
      attempts: HUNT_DEFAULT,
      rotateUrl: "",
      vpnLocations: "",
      socks: "",
      burned: [],
      burnedAt: 0,
      chain: "",
      resume: true,
    }
  }
  // Old entries would keep a list blocked forever; a window older than a day starts empty again.
  if (burnedExpired(saved.burnedAt)) {
    saved.burned = []
    saved.burnedAt = 0
  }
  return saved
}

export type Options = {
  auto: boolean
  country: string
  custom: string
  fast: boolean
  /** How many IPs one Auto-rotate tries before it gives up (1 to 50). */
  attempts: number
  /** Optional URL that changes the IP when opened; called before each rotation in Proxy mode. */
  rotateUrl: string
  /** Mullvad country codes or Windscribe location names, separated by commas or spaces. Empty means the default. */
  vpnLocations: string
  /** SOCKS5 servers as host:port, socks5://host:port or socks5://user:password@host:port. Empty means none. */
  socks: string
  /** Modes to fall back to, in order, when the current one cannot get a fresh IP (for example "WARP,PROXY"). */
  chain: string
  /** opendeath: continue chats that were waiting for an IP when the app was relaunched. */
  resume: boolean
  /** Read only: how many exit IPs are currently remembered as used. */
  burned: number
}
export const getOptions = (): Options => ({
  auto: load().auto,
  country: load().country,
  custom: load().custom ?? "",
  fast: load().fast,
  attempts: load().attempts,
  rotateUrl: load().rotateUrl,
  vpnLocations: load().vpnLocations,
  socks: load().socks,
  chain: load().chain,
  resume: load().resume,
  burned: burnedList().length,
})

/** Modes the auto-rotate may switch to, in order; the current mode is never repeated. */
/** Keeps only real modes, in upper case, without duplicates or the mode already in use. */
const normalizeChain = (value: string) =>
  value
    .split(/[\s,;]+/)
    .map((entry) => entry.toUpperCase() as Mode)
    .filter((mode, index, all) => MODES.includes(mode) && mode !== getMode() && all.indexOf(mode) === index)
    .join(",")

const failover = () =>
  normalizeChain(load().chain)
    .split(",")
    .filter((entry): entry is Mode => entry !== "")

const LABELS: Partial<Record<Mode, string>> = {
  WARP: "WARP",
  PROXY: "Proxy",
  SOCKS: "SOCKS5",
  MULLVAD: "Mullvad",
  WINDSCRIBE: "Windscribe",
}

// --- used IPs -----------------------------------------------------------------------------------------------------

/** True once the used-IP window is a day old; an empty window never expires. */
export const burnedExpired = (burnedAt: number, now = Date.now()) => burnedAt > 0 && now - burnedAt > BURNED_FORGET_MS

const burnedList = () => load().burned ?? []
const isBurned = (ip: string | undefined) => !!ip && burnedList().includes(ip)
/**
 * What tells two proxies apart for the used-IP memory: the address when the host is an IP, else the whole entry.
 * A provider's gateway (p.webshare.io with user-1, user-2…) shares one host name across many different exits.
 */
const proxyKey = (proxy: string) => {
  const host = proxy.slice(proxy.indexOf("://") + 3).replace(/^.*@/, "").split(":")[0]!
  return /^[\d.]+$/.test(host) ? host : proxy
}

/** Remembers an IP as used, so the next rotation does not land on it again. */
function burn(ip: string | undefined) {
  if (!ip) return
  // The window starts with the first IP of the day and carries every later one.
  if (!load().burnedAt) load().burnedAt = Date.now()
  load().burned = [...burnedList().filter((entry) => entry !== ip), ip].slice(-BURNED_MAX)
}

/** A list this short uses every entry up: forget the burned IPs of that list instead of failing on them. */
function unburnList(list: string[]) {
  load().burned = burnedList().filter((ip) => !list.some((entry) => proxyKey(entry) === ip))
  if (!load().burned.length) load().burnedAt = 0
}

export const clearBurned = async (): Promise<Result> => {
  load().burned = []
  load().burnedAt = 0
  await save()
  return { ok: true, message: "Used IPs forgotten; they can be handed out again." }
}

const vpnLocations = () => load().vpnLocations.split(/[\s,;]+/).filter(Boolean)

const normalizeRotateUrl = (value: string) => {
  const text = value.trim()
  return /^https?:\/\//i.test(text) && URL.canParse(text) ? text : ""
}

/** Provider lists (Webshare and others) write host:port:user:password; this turns it into user:password@host:port. */
const fromColons = (text: string) => {
  const parts = /^([^:/@\s]+):(\d{1,5}):([^:\s]+):(\S+)$/.exec(text)
  return parts ? `${encodeURIComponent(parts[3]!)}:${encodeURIComponent(parts[4]!)}@${parts[1]}:${parts[2]}` : text
}

/** "host:port", "host:port:user:password" or a full http(s) URL (credentials allowed); anything else is dropped. */
const normalizeProxy = (value: string) => {
  const text = fromColons(value.trim())
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && !/^https?:\/\//i.test(text)) return undefined
  if (!/:\d{1,5}\/?$/.test(text)) return undefined // a proxy always names its port
  const url = /^https?:\/\//i.test(text) ? text : `http://${text}`
  return text && URL.canParse(url) && new URL(url).hostname ? url : undefined
}

/** Any pasted list or file content: separated by lines, spaces, commas or semicolons. Invalid entries are dropped. */
// shortcut: HTTP(S) proxies only (no socks://), at most 500 entries; fine for what OpenCode can use.
const normalizeProxies = (text: string) =>
  [...new Set(text.split(/[\s,;]+/).flatMap((token) => normalizeProxy(token) ?? []))].slice(0, 500)

/** "host:port", "host:port:user:password", "socks5://host:port" or "socks5://user:password@host:port"; else dropped. */
export function parseSocks(token: string): SocksTarget | undefined {
  const text = fromColons(token.trim())
  if (!text) return undefined
  const bare = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `socks5://${text}`
  if (!/^socks5h?:\/\//i.test(bare)) return undefined
  if (!URL.canParse(bare)) return undefined
  const url = new URL(bare)
  if (!url.hostname || !/^\d{1,5}$/.test(url.port)) return undefined
  const port = Number(url.port)
  if (port < 1 || port > 65_535) return undefined
  return {
    host: url.hostname,
    port,
    ...(url.username ? { user: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { pass: decodeURIComponent(url.password) } : {}),
  }
}

/** Same list rules as the HTTP proxies; a SOCKS5 server always needs its port. */
const normalizeSocks = (text: string) =>
  [...new Set(text.split(/[\s,;]+/).flatMap((token) => (parseSocks(token) ? [parseSocks(token)!] : [])))]
    .slice(0, 500)
    .map(formatSocks)

const formatSocks = (target: SocksTarget) =>
  `socks5://${target.user ? `${encodeURIComponent(target.user)}${target.pass ? `:${encodeURIComponent(target.pass)}` : ""}@` : ""}${target.host}:${target.port}`

const socksList = () => (load().socks ?? "").split(/[,\s;]+/).flatMap((line) => parseSocks(line) ?? [])

/** Downloads a proxy list from a URL the user typed (the renderer cannot: CORS). Text only, 2 MB at most. */
export async function fetchList(url: string): Promise<{ ok: boolean; text: string }> {
  if (!/^https?:\/\//i.test(url.trim()) || !URL.canParse(url.trim())) return { ok: false, text: "" }
  const text = await fetch(url.trim(), { signal: AbortSignal.timeout(10_000) })
    .then((res) => (res.ok ? res.text() : ""))
    .catch(() => "")
  return text && text.length <= 2_000_000 ? { ok: true, text } : { ok: false, text: "" }
}

const customList = () => (load().custom ?? "").split("\n").filter(Boolean)

export async function setOptions(next: Options) {
  load().auto = next.auto
  load().fast = next.fast === true
  load().attempts = attemptsOf(next.attempts)
  load().custom = normalizeProxies(next.custom).join("\n") || undefined
  load().country = /^[A-Za-z]{2}$/.test(next.country) ? next.country.toUpperCase() : ""
  load().rotateUrl = normalizeRotateUrl(next.rotateUrl ?? "")
  load().vpnLocations = (next.vpnLocations ?? "").split(/[\s,;]+/).filter(Boolean).join(", ")
  load().socks = normalizeSocks(next.socks ?? "").join("\n")
  load().chain = normalizeChain(next.chain ?? "")
  load().resume = next.resume !== false
  await save()
}

const save = () => writeFile(settings(), JSON.stringify(load()))

export const getMode = () => load().mode

export async function setMode(next: Mode) {
  load().mode = next
  await save()
}

function upstream() {
  const { mode, proxy } = load()
  // A tunnel-mode WARP client already carries every connection: pointing the service at a proxy port that does not
  // exist would break it, so direct is the correct answer there.
  if (mode === "WARP") return warpTunnel ? undefined : WARP_PROXY

  if (mode === "PROXY") return proxy
  if (mode === "SOCKS") return `http://127.0.0.1:${socksPort()}`
}

// Set when the proxy of the saved mode refuses connections at service start. Pointing the service at it anyway makes
// every request fail with ECONNREFUSED (WARP switched off or the proxy gone), so the service goes direct instead.
let proxyDead = false

/** True when something accepts connections at the proxy's address. */
function reachable(url: string) {
  return new Promise<boolean>((resolve) => {
    const { hostname, port } = new URL(url)
    const socket = tcp(Number(port), hostname)
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(2_000, () => done(false))
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })
}

const gatePort = () => (process.env.OPENCODE_DESKTOP_TEST_ROOT ? 18130 : 18120)
const GATE_WAIT_MS = 75_000
const gates = new Set<number>()
// Tunnels the door already handed to WARP. A WARP re-registration does not close them: they hang without an answer
// (seen in a live test), so the next request on a kept-alive connection stalls and ends in ECONNRESET.
const open = new Set<Socket>()

/** Closes the tunnels opened before a new WARP registration, so OpenCode reconnects on the new IP at once. */
function dropGateTunnels() {
  open.forEach((socket) => socket.destroy())
  open.clear()
}

/**
 * A local door in front of the HTTP proxy of the mode (WARP, or the picked proxy in Proxy mode). OpenCode always talks
 * to the door, so a new IP or a new proxy needs no service restart: `target` is read per connection. While WARP
 * re-registers its port refuses connections, which OpenCode shows as "ECONNREFUSED: Unable to connect"; the door holds
 * each request until the target answers again, so a rotation costs a short wait instead of an error.
 */
// shortcut: CONNECT (https) only, like the SOCKS bridge; waits at most GATE_WAIT_MS per request, then refuses.
export function proxyGate(listen: number, target: () => string | undefined) {
  if (gates.has(listen)) return
  gates.add(listen)
  createServer((client) => {
    client.on("error", () => client.destroy())
    client.once("data", (head) => {
      client.pause() // whatever follows the first bytes waits for the pipe below
      const until = Date.now() + GATE_WAIT_MS
      const later = () => (Date.now() < until ? void setTimeout(attempt, 400) : client.destroy())
      const attempt = () => {
        if (client.destroyed) return
        const url = URL.parse(target() ?? "")
        // No proxy picked yet (Proxy mode while it searches): wait for one like for a refused port.
        if (!url?.port) return later()
        const up = tcp(Number(url.port), url.hostname)
        let passed = false
        const retry = () => {
          if (passed) return
          passed = true
          up.destroy()
          later()
        }
        up.once("error", retry)
        up.once("close", retry)
        up.once("connect", () => {
          up.write(withProxyAuth(head, url))
          up.once("data", (reply) => {
            // A 5xx while WARP is still coming up is retried, not shown.
            if (/^HTTP\/1\.\d 5/.test(reply.toString("latin1", 0, 12))) return retry()
            passed = true
            up.removeListener("error", retry)
            up.removeListener("close", retry)
            up.on("error", () => client.destroy())
            open.add(client)
            client.once("close", () => open.delete(client))
            client.write(reply)
            client.pipe(up)
            up.pipe(client)
          })
        })
      }
      attempt()
    })
  })
    .on("error", () => undefined) // port already taken: another door is serving it
    .listen(listen, "127.0.0.1")
}

/** A proxy with a login gets it as a Proxy-Authorization header, which OpenCode would have sent from the proxy URL. */
function withProxyAuth(head: Buffer, url: URL) {
  if (!url.username) return head
  const text = head.toString("latin1")
  const end = text.indexOf("\r\n\r\n")
  if (end < 0) return head
  const login = Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")
  return Buffer.concat([
    Buffer.from(`${text.slice(0, end)}\r\nProxy-Authorization: Basic ${login}`, "latin1"),
    head.subarray(Buffer.byteLength(text.slice(0, end), "latin1")),
  ])
}

/** Environment handed to the background service so only OpenCode goes through the proxy. */
export function proxyEnv(): Record<string, string> {
  // WARP and Proxy go through the door, which follows the current target: a new IP or proxy needs no restart.
  const gated = getMode() === "WARP" || getMode() === "PROXY"
  if (gated) proxyGate(gatePort(), upstream)
  const url = gated ? `http://127.0.0.1:${gatePort()}` : upstream()
  if (!url || proxyDead) return {}
  const skip = "127.0.0.1,localhost,::1"
  return { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NO_PROXY: skip, no_proxy: skip }
}

// Context windows measured against the free models (largest prompt that passed, 2026-11). Only the ones whose
// declared window was wrong are listed; the rest (glm-5.3, iceman, flint at 262144, mimo-v2.6 at 327680, the 1M
// models) already declare what they take.
// shortcut: a fixed table, a model that changes upstream keeps this value; measure again if a model starts failing.
const MODEL_LIMITS: Record<string, { context: number; input?: number }> = {
  "deepseek-v4.1-flash-free": { context: 262_144 },
  "nemotron-3.5-lightning-free": { context: 490_000 },
  "big-pickle": { context: 305_000, input: 305_000 },
}

/**
 * Everything the background service gets from Infinite: the proxy, the context limits as inline config, and the
 * shared database. The CLI is built for a custom channel, which would otherwise open its own empty
 * `opencode-<channel>.db` and hide the user's existing chats in `opencode.db`.
 */
export function serviceEnv(): Record<string, string> {
  const base = {
    ...proxyEnv(),
    OPENCODE_DISABLE_CHANNEL_DB: "1",
    // The chat retries a spent free allowance instead of failing, and Auto-rotate changes the IP under that retry
    // (see core session/runner/retry.ts).
    ...(load().auto ? { OPENCODE_INFINITE_FREE_RETRY: "1" } : {}),
  }
  // A config the user passed in the environment themselves wins.
  if (process.env.OPENCODE_CONFIG_CONTENT) return base
  const models = Object.fromEntries(Object.entries(MODEL_LIMITS).map(([id, limit]) => [id, { limit }]))
  return { ...base, OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { opencode: { models } } }) }
}

function run(file: string, args: string[], timeout = 20_000) {
  return new Promise<{ ok: boolean; out: string }>((resolve) => {
    execFile(file, args, { timeout, windowsHide: true }, (error, stdout, stderr) =>
      resolve({ ok: !error, out: `${stdout}${stderr}` }),
    )
  })
}

// --- WARP ---------------------------------------------------------------------------------------------------------

const warpExe = () =>
  process.platform === "win32" ? "C:\\Program Files\\Cloudflare\\Cloudflare WARP\\warp-cli.exe" : "warp-cli"
// Linux installs warp-cli through the package manager, so it may live in /usr/bin or /usr/local/bin.
const onPath = (file: string) =>
  (process.env.PATH ?? "")
    .split(path.delimiter)
    .some((dir) => dir && existsSync(path.join(dir, file)))
const warpInstalled = () => existsSync(warpExe()) || onPath("warp-cli")
const warp = (...args: string[]) => run(warpExe(), ["--accept-tos", ...args])

// The WARP client routes everything through its tunnel. Proxy mode adds a local HTTP proxy on top; clients without
// that mode still route fine, so a working tunnel is a working route and the service then connects directly behind it.
let warpTunnel = false

// Cloudflare throttles registrations after a burst, and that 429 is what leaves the WARP app unable to connect.
// Re-registering is the expensive move: it gets a cooldown, and a refusal is remembered instead of retried in a loop.
const WARP_REFUSED_MS = 30 * 60 * 1000
const WARP_REG_MS = 10 * 60 * 1000
let warpRefusedAt = 0
let warpRegisteredAt = 0
const warpRefused = () => Date.now() - warpRefusedAt < WARP_REFUSED_MS
/** True when the last WARP connect had to use tunnel mode, so the service must go direct behind it. */
export const warpUsesTunnel = () => warpTunnel
const refusedMinutes = () => Math.max(1, Math.ceil((WARP_REFUSED_MS - (Date.now() - warpRefusedAt)) / 60_000))
const THROTTLE = /429|too many|rate.?limit/i
// `warp-cli status` exits 0 even when the daemon is down on some Linux packages; the text is the only signal.
const WARP_DAEMON_DOWN = /unable to connect|daemon|not running|service is not|no route to host/i

/** The exit IP seen through WARP: through the local proxy, or direct when the tunnel carries the traffic. */
async function trace(tunnel = warpTunnel) {
  const res = await run("curl", ["-s", "-m", "4", ...(tunnel ? [] : ["-x", WARP_PROXY]), TRACE], 6000)
  if (!res.ok || !/^warp=on$/m.test(res.out)) return undefined
  return { ip: /^ip=(.+)$/m.exec(res.out)?.[1], loc: /^loc=(.+)$/m.exec(res.out)?.[1] }
}

/** Polls every 400 ms for the given number of seconds, so the answer lands as soon as WARP is up. */
async function waitProxy(seconds = 30, tunnel = warpTunnel) {
  for (let i = 0; i < Math.ceil((seconds * 1000) / 400); i++) {
    if (stopped()) return undefined
    const found = await trace(tunnel)
    if (found?.ip) return found
    await sleep(400)
  }
  return undefined
}

type Connected = Result & { loc?: string }

// warp-cli exits 0 for some commands while printing the failure ("Registration missing", "Unable to connect"), so
// the text decides, not only the exit code. A missing registration is the one that leaves the WARP app unusable.
const WARP_CLI_ERROR = /registration (?:is )?missing|not registered|unable to|error|failed|429|too many/i
// An older client has no proxy mode at all: no point asking twice.
const WARP_NO_PROXY = /unknown|unrecognized|not supported|no such|invalid (?:mode|argument)/i

/**
 * A registration is only made when there is none. Three quick tries, no minute-long ramp: Cloudflare answers a burst
 * with 429, and waiting does not make a refusal go away. Once it refuses, the client is left alone for the cooldown.
 */
async function ensureRegistration(): Promise<{ ok: boolean; reason?: string }> {
  // An existing registration keeps working while new ones are being refused: never treat the throttle as "no WARP".
  const show = await warp("registration", "show")
  if (show.ok && /registration/i.test(show.out) && !WARP_CLI_ERROR.test(show.out)) return { ok: true }
  if (warpRefused()) return { ok: false, reason: `Cloudflare is throttling registrations, retry in ${refusedMinutes()} min` }
  for (const wait of [0, 1_500, 3_000]) {
    if (stopped()) return { ok: false, reason: "stopped" }
    await sleep(wait)
    const made = await warp("registration", "new")
    if (THROTTLE.test(made.out)) {
      warpRefusedAt = Date.now()
      return { ok: false, reason: "Cloudflare refused a new registration (429)" }
    }
    if (made.ok && !WARP_CLI_ERROR.test(made.out) && /registration/i.test(made.out)) {
      warpRegisteredAt = Date.now()
      return { ok: true }
    }
    if (made.ok && /success/i.test(made.out)) {
      warpRegisteredAt = Date.now()
      return { ok: true }
    }
  }
  return { ok: false, reason: detail(show.out) || "registration missing" }
}

/** First line of warp-cli output that says anything, so a failed connect can report the daemon's own words. */
function detail(out: string) {
  return (
    out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !/^success$/i.test(line)) ?? ""
  )
}

/**
 * warp-cli is there and the daemon answers. Right after an install, or on Linux right after `systemctl start warp-svc`,
 * the service can still be starting, so it gets a few seconds of grace; a machine without WARP answers at once.
 */
async function warpCliReady(seconds = 10) {
  const status = await warp("status")
  if (status.ok && !WARP_DAEMON_DOWN.test(status.out)) return true
  if (!warpInstalled()) return false
  for (let i = 0; i < seconds * 2; i++) {
    await sleep(500)
    const retry = await warp("status")
    if (retry.ok && !WARP_DAEMON_DOWN.test(retry.out)) return true
  }
  return false
}

async function connect(registered = false): Promise<Connected> {
  if (!(await warpCliReady()))
    return { ok: false, message: "warp-cli is not installed, or the Cloudflare WARP service is not running." }
  // A rotation that lost its new registration (or a fresh install) leaves WARP unable to connect: make one first.
  // A caller that just registered skips this, so the throttle never blocks a connection that already has credentials.
  if (!registered) {
    const reg = await ensureRegistration()
    if (!reg.ok) {
      return {
        ok: false,
        message: `WARP has no registration and Cloudflare would not issue one (${reg.reason}). Run "warp-cli --accept-tos registration new" in an elevated terminal, then Fix connection.`,
      }
    }
  }
  if (stopped()) return { ok: false, message: "auto-rotate stopped: the connection was changed by hand" }

  // Proxy mode first: the service can then point at 127.0.0.1 and rotate without a restart. A client too old to have
  // the mode says so at once, and that answer is not retried for a second cycle.
  let notice = ""
  let noProxy = false
  for (let cycle = 0; cycle < 2 && !noProxy; cycle++) {
    if (stopped()) return { ok: false, message: "auto-rotate stopped: the connection was changed by hand" }
    await warp("disconnect")
    const mode = await warp("mode", "proxy")
    if (WARP_NO_PROXY.test(mode.out)) noProxy = true
    const port = await warp("proxy", "port", String(WARP_PORT))
    const started = await warp("connect")
    if (!started.ok) notice = detail(started.out) || detail(port.out)
    if (!noProxy) {
      const found = await waitProxy(cycle === 0 ? 15 : 10, false)
      if (found?.ip) {
        warpTunnel = false
        return { ok: true, ip: found.ip, loc: found.loc, message: "WARP active" }
      }
    }
    if (!notice) notice = detail(started.out) || detail(port.out)
    await sleep(400)
  }

  // Tunnel mode: no local proxy to point at, but the traffic still leaves through WARP, so the service goes direct
  // behind the tunnel instead of reporting the deck dead.
  await warp("disconnect")
  await warp("mode", "warp")
  const tunnel = await warp("connect")
  if (!tunnel.ok) notice = detail(tunnel.out) || notice
  const found = await waitProxy(12, true)
  if (found?.ip) {
    warpTunnel = true
    return {
      ok: true,
      ip: found.ip,
      loc: found.loc,
      message: "WARP tunnel active (this client has no local proxy)",
    }
  }

  // Leave the machine with a usable WARP client, in the mode it was found in, instead of disconnected.
  warpTunnel = false
  await warp("mode", "warp")
  await warp("connect")

  return {
    ok: false,
    message: notice
      ? `WARP is on but no exit answers: ${notice}`
      : `WARP does not answer${noProxy ? "" : ` on 127.0.0.1:${WARP_PORT}`}.`,
  }
}

/**
 * A redial: drop the connection and connect again. Most exits change without touching the registration, which is what
 * keeps WARP usable instead of spending Cloudflare's registration budget on every click.
 */
async function reconnectWarp(previous?: string): Promise<Connected | undefined> {
  await warp("disconnect")
  // Requests that arrive from here on wait at the door and leave on the new IP; the ones already through it are dead.
  dropGateTunnels()
  await warp("connect")
  const found = await waitProxy()
  if (!found?.ip) return undefined
  if (previous && found.ip === previous) return undefined
  return { ok: true, ip: found.ip, loc: found.loc, message: "WARP active" }
}

/**
 * A new exit that spends no registration: WARP's key pair is local, and rotating it makes the edge assign a new
 * address. Cloudflare does not rate-limit this, so "New IP" keeps working even while registrations are refused.
 */
async function rotateWarpKeys(previous?: string): Promise<Connected | undefined> {
  const rotated = await warp("tunnel", "rotate-keys")
  if (!rotated.ok) return undefined
  // Pooled requests would otherwise leave on the old key's address.
  dropGateTunnels()
  const found = await waitProxy(8)
  if (!found?.ip) return undefined
  if (previous && found.ip === previous) return undefined
  return { ok: true, ip: found.ip, loc: found.loc, message: "WARP active" }
}

/** A new exit IP: rotate the local key first, redial second, and re-register only on cooldown. */
async function rotateWarp(): Promise<Result> {
  const want = load().country
  const matches = (result: Connected) => !want || result.loc?.toUpperCase() === want
  let last: Connected | undefined

  // Key rotation is unlimited and does not touch Cloudflare's registration API, which is what was failing with 429.
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (stopped()) return { ok: false, message: "auto-rotate stopped: the connection was changed by hand" }
    const next = await rotateWarpKeys(known.WARP ?? last?.ip)
    if (!next) break
    last = next
    if (matches(next))
      return want ? { ...next, message: `${next.message} (${want}, key ${attempt})` } : next
    await sleep(600)
  }

  // A redial moves to another edge on networks where the same key keeps its address.
  const dialed = await reconnectWarp(known.WARP ?? last?.ip)
  if (dialed) {
    last = dialed
    if (matches(dialed)) return dialed
  }

  if (warpRefused())
    return {
      ok: false,
      message: `WARP gave ${last?.ip ? `a new exit (${last.ip})` : "no new exit"} but not ${want}. Cloudflare is throttling registrations for ${refusedMinutes()} more min; try Proxy.`,
    }
  if (Date.now() - warpRegisteredAt < WARP_REG_MS)
    return {
      ok: false,
      message: `WARP kept the same exit and a new registration is on cooldown for ${Math.ceil((WARP_REG_MS - (Date.now() - warpRegisteredAt)) / 60_000)} min. Try Proxy or wait.`,
    }

  const tries = want ? 3 : 1
  for (let attempt = 1; attempt <= tries; attempt++) {
    last = await newWarpRegistration()
    if (!last.ok) return last
    if (!want || last.loc?.toUpperCase() === want)
      return want ? { ...last, message: `${last.message} (${want}, try ${attempt})` } : last
  }
  return { ...last!, ok: false, message: `No ${want} exit after ${tries} tries (last: ${last?.loc ?? "?"}, IP ${last?.ip ?? "?"}).` }
}

/**
 * The last resort: a new registration. The in-place call is tried first, because deleting the old registration and
 * then meeting a 429 leaves the user with no WARP at all. The old one is removed only when the daemon insists it
 * blocks the new one.
 */
async function newWarpRegistration(): Promise<Connected> {
  if (warpRefused())
    return {
      ok: false,
      message: `Cloudflare is throttling WARP registrations; try again in ${refusedMinutes()} min, or use Proxy.`,
    }
  await warp("disconnect")
  // Requests that arrive from here on wait at the door and leave on the new IP; the ones already through it are dead.
  dropGateTunnels()

  const inPlace = await warp("registration", "new")
  if (THROTTLE.test(inPlace.out)) {
    warpRefusedAt = Date.now()
    return {
      ok: false,
      message: "Cloudflare refused a new registration (429); the old one was kept. Rotate the key instead, or use Proxy.",
    }
  }
  if (inPlace.ok && !/error|failed|unable/i.test(inPlace.out)) {
    warpRegisteredAt = Date.now()
    return connect(true)
  }

  await warp("registration", "delete")
  // The delete returns before the daemon lets go; wait until `registration show` stops answering.
  for (let i = 0; i < 15 && (await warp("registration", "show")).ok; i++) await sleep(300)
  return connect() // creates the new registration before connecting
}

// --- session ------------------------------------------------------------------------------------------------------

const dataDir = () => path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"), "opencode")
const backupDir = () => {
  // A preview must never restore or prune the installed profile's sign-in.
  const root = process.env.OPENCODE_DESKTOP_TEST_ROOT
  const state = root ? path.join(root, "state") : process.env.LOCALAPPDATA ?? path.join(os.homedir(), ".local", "state")
  return path.join(state, "opencode-infinite", "backup", "auth")
}

async function backups() {
  const entries = await readdir(backupDir(), { withFileTypes: true })
  return entries
    .filter((entry) => entry.isDirectory() && /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(entry.name))
    .map((entry) => entry.name)
    .filter((name) => existsSync(path.join(backupDir(), name, "auth.json")))
    .sort()
}

/** Keep the live file in place so interruption cannot sign the user out. Returns false when there was none. */
export async function archiveAuth() {
  const file = path.join(dataDir(), "auth.json")
  if (!(await stat(file).catch(() => undefined))) return false
  const dir = path.join(backupDir(), new Date().toISOString().replace(/[:.]/g, "-"))
  await mkdir(dir, { recursive: true })
  const copy = path.join(dir, "auth.tmp")
  try {
    await copyFile(file, copy)
    const [a, b] = await Promise.all([readFile(file), readFile(copy)])
    if (!a.equals(b)) throw new Error("The auth.json backup does not match the original.")
    await rename(copy, path.join(dir, "auth.json"))
  } finally {
    await rm(copy, { force: true })
  }
  // The copies hold API keys in plain text: keep only the newest few.
  const old = (await backups()).slice(0, -KEEP_BACKUPS)
  await Promise.all(old.map((name) => rm(path.join(backupDir(), name), { recursive: true, force: true })))
  return true
}

/** Put back the newest auth.json backup made by "Reset limit"; never overwrites a live session. */
export async function restoreSession(): Promise<Result> {
  const target = path.join(dataDir(), "auth.json")
  if (await stat(target).catch(() => undefined)) return { ok: false, message: "A session already exists; nothing restored." }
  const newest = (await backups().catch(() => [] as string[])).at(-1)
  if (!newest) return { ok: false, message: "No session backup found." }
  await mkdir(dataDir(), { recursive: true })
  await copyFile(path.join(backupDir(), newest, "auth.json"), target, constants.COPYFILE_EXCL)
  return { ok: true, message: `Session restored from ${newest}.` }
}

// --- CONNECT -> SOCKS5 bridge -------------------------------------------------------------------------------------
// OpenCode (Bun) only speaks HTTP proxies, so every SOCKS route is served to it as a local HTTP proxy.
// One bridge serves the SOCKS5 servers the user supplied.

type Bridge = { tunnels: Set<Socket> }
const bridges = new Map<number, Bridge>()

/** Forgets open tunnels so the client reconnects: a new server is only used by a new connection. */
function dropTunnels(port: number) {
  bridges.get(port)?.tunnels.forEach((socket) => socket.destroy())
}

/** Minimal HTTP CONNECT -> SOCKS5 bridge. `target` is read per connection, so a rotation needs no restart. */
// shortcut: CONNECT (https) only, no plain-HTTP forwarding; fine for the API calls OpenCode makes.
function startBridge(localPort: number, target: () => SocksTarget | undefined) {
  if (bridges.has(localPort)) return
  const state: Bridge = { tunnels: new Set() }
  bridges.set(localPort, state)
  createServer((client) => {
    state.tunnels.add(client)
    client.once("close", () => state.tunnels.delete(client))
    client.once("data", (head) => {
      const match = /^CONNECT (\S+):(\d+) HTTP/.exec(head.toString("latin1"))
      const socks = match && target()
      if (!match || !socks) return client.destroy()
      const upstream = tcp(socks.port, socks.host)
      const fail = () => {
        client.destroy()
        upstream.destroy()
      }
      client.on("error", fail)
      upstream.on("error", fail)
      upstream.once("connect", () => {
        // Offer no-auth plus username/password only when the entry carries credentials.
        upstream.write(Buffer.from(socks.user ? [5, 2, 0, 2] : [5, 1, 0]))
      })
      upstream.once("data", (greeting) => {
        if (greeting[0] !== 5) return fail()
        if (greeting[1] === 2) {
          if (!socks.user) return fail()
          const user = Buffer.from(socks.user)
          const pass = Buffer.from(socks.pass ?? "")
          upstream.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]))
          upstream.once("data", (auth) => auth[1] === 0 ? connect() : fail())
          return
        }
        if (greeting[1] !== 0) return fail()
        connect()
      })
      const connect = () => {
        const host = Buffer.from(match[1]!)
        const port = Number(match[2])
        upstream.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([port >> 8, port & 255])]))
        upstream.once("data", (reply) => {
          if (reply[1] !== 0) return fail()
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
          client.pipe(upstream)
          upstream.pipe(client)
        })
      }
    })
  })
    .on("error", () => undefined) // port already taken: another bridge is serving it
    .listen(localPort, "127.0.0.1")
}

// --- free proxies -------------------------------------------------------------------------------------------------

// Free proxies that need more than 2 s are useless; paid residential ones are often that slow and still fine.
const proxyWorks = (p: string, seconds = load().custom ? 8 : 2) =>
  run("curl", ["-s", "-m", String(seconds), "-o", os.devNull, "-w", "%{http_code}", "-x", p, "https://opencode.ai"], seconds * 1000 + 1000).then(
    (c) => c.ok && /^[23]\d\d$/.test(c.out.trim()),
  )

/** The exit IP the internet sees through one proxy; a rotating gateway gives a new one per connection. */
const exitIp = (p: string) =>
  run("curl", ["-s", "-m", "10", "-x", p, TRACE], 12_000).then((res) => (res.ok ? /^ip=(.+)$/m.exec(res.out)?.[1] : undefined))

/** Resolves with the first proxy of the list that works, without waiting for the slow ones. */
const firstWorking = (list: string[]) =>
  new Promise<string | undefined>((resolve) => {
    let pending = list.length
    if (!pending) resolve(undefined)
    for (const p of list)
      void proxyWorks(p).then((ok) => {
        if (ok) resolve(p)
        else if (--pending === 0) resolve(undefined)
      })
  })

// Proxies that answered recently, so a rotation is instant instead of a fresh scan every time.
const POOL_TARGET = 30
const POOL_TTL = 10 * 60_000
// Free lists are mostly dead, so a refill tests a bounded slice against a deadline instead of the whole file.
const REFILL_MAX = 60
const REFILL_DEADLINE = 25_000
const pool = new Map<string, number>()
const poolLive = () => [...pool].filter(([, at]) => Date.now() - at < POOL_TTL).map(([proxy]) => proxy)
let filling: Promise<void> | undefined

const freeProxies = async () =>
  (await anyList())
    .split(/\s+/)
    .map((line) => line.replace(/^http:\/\//, ""))
    .filter((line) => /^[\d.]+:\d+$/.test(line))
    .map((line) => `http://${line}`)

/** Whatever the pool is filled from: your own list when there is one, the built-in free lists otherwise. */
const sources = async () => (load().custom ? customList() : await freeProxies())

/** Keeps a warm set of answering proxies; safe to call anywhere, it never runs twice at once. */
const refillPool = () =>
  (filling ??= (async () => {
    const deadline = Date.now() + REFILL_DEADLINE
    const list = (await sources())
      .filter((proxy) => !pool.has(proxy) && !isBurned(proxyKey(proxy)))
      .sort(() => Math.random() - 0.5)
      .slice(0, REFILL_MAX)
    for (let i = 0; i < list.length && poolLive().length < POOL_TARGET && Date.now() < deadline; i += 40)
      await Promise.all(
        list.slice(i, i + 40).map(async (proxy) => {
          const ip = proxyKey(proxy)
          if (await proxyWorks(proxy)) if (![...pool.keys()].some((entry) => proxyKey(entry) === ip)) pool.set(proxy, Date.now())
        }),
      )
  })().finally(() => (filling = undefined)))

const refillPoolIfProxy = () => {
  if (getMode() === "PROXY") void refillPool()
}

/** Hands out a proxy that was not used yet, preferring the validated pool over a fresh scan. */
async function pickProxy(): Promise<Result> {
  const own = customList()
  // A short list cannot avoid its own burned addresses forever; start its round again instead of giving up.
  if (own.length && own.every((proxy) => isBurned(proxyKey(proxy)))) unburnList(own)
  // A list of one is a rotating gateway: the same entry gives a new exit on every new connection.
  const usable = (proxy: string) =>
    (proxy !== load().proxy || own.length === 1) && proxyKey(proxy) !== known[getMode()] && !isBurned(proxyKey(proxy))
  const hot = () =>
    poolLive()
      .sort(() => Math.random() - 0.5)
      .find(usable)
  let hit = hot()
  if (!hit) {
    // Take the first proxy that answers instead of waiting for the whole pool to fill.
    let finished = false
    const running = refillPool().finally(() => (finished = true))
    while (!hit && !finished) {
      await sleep(250)
      hit = hot()
    }
    await running
    hit = hit ?? hot()
  }
  // A free list is luck: give a failed round a second, different draw before reporting nothing.
  for (let round = 0; !hit && round < 2; round++)
    hit = await firstWorking(
      (await sources())
        .filter(usable)
        .sort(() => Math.random() - 0.5)
        .slice(0, 60),
    )
  if (!hit)
    return {
      ok: false,
      message: own.length
        ? `None of your ${own.length} proxies answers (check host, port and login).`
        : "No working free proxy found; try again.",
    }
  load().proxy = hit
  await save()
  // Restock in the background so the next rotation finds something without waiting.
  refillPoolIfProxy()
  // The real exit, not the entry: a gateway's host name is not an IP, and an entry can carry a password.
  return { ok: true, ip: await exitIp(hit), message: own.length ? `Your proxy (${own.length} in the list)` : `Proxy ${hit}` }
}

// --- public -------------------------------------------------------------------------------------------------------

/** Kicks the current mode into shape before the background service starts behind it. */
export async function prepareMode() {
  // Warming the pool in the background makes the first rotation instant instead of a full scan.
  if (getMode() === "PROXY") void refillPool()
  // The SOCKS bridge serves a stored entry, so it has to be listening before the service starts.
  if (getMode() === "SOCKS") startBridge(socksPort(), () => parseSocks(load().socksCurrent ?? ""))
  proxyDead = false
  const url = upstream()
  if (!url || (await reachable(url))) return
  // WARP can be switched back on; the others were started above.
  if (getMode() === "WARP") {
    const up = await connect().catch(() => undefined)
    // A tunnel-mode client leaves the service direct, which is already correct: there is nothing to wait for.
    if (up?.ok && warpTunnel) return
    if (up?.ok && (await reachable(url))) return
  }
  // Proxy never falls back to the real IP: the door holds requests while another proxy is picked from the list.
  if (getMode() === "PROXY") {
    load().proxy = undefined
    autoStatus("the saved proxy is not answering, picking another one…")
    void pickProxy()
      .then(remember)
      .then((result) => autoStatus(result.ok ? `switched to another proxy` : result.message, true))
    return
  }
  proxyDead = true
  autoStatus(`${getMode()} is not answering; OpenCode connects directly until you pick it again`)
}

/** Proxy mode with a change-IP URL: open it first so the provider gives a new IP before the next proxy is picked. */
async function changeIpUrl(): Promise<Result | undefined> {
  const { rotateUrl } = load()
  if (!rotateUrl) return undefined
  const opened = await fetch(rotateUrl, { signal: AbortSignal.timeout(15_000) }).then(
    (res) => res.ok,
    () => false,
  )
  if (!opened) return { ok: false, message: "The change-IP URL did not answer." }
  await sleep(2_000) // give the provider a moment to apply the new IP before the probe
  return undefined
}

const socksTrace = (port: number) =>
  run("curl", ["-s", "-m", "8", "-x", `http://127.0.0.1:${port}`, TRACE], 10_000).then((res) =>
    res.ok ? /^ip=(.+)$/m.exec(res.out)?.[1] : undefined,
  )

/** SOCKS5: move to another server of the user's list and prove the bridge reaches the internet through it. */
async function rotateSocks(): Promise<Result> {
  const pool = socksList()
  if (!pool.length) return { ok: false, message: "Add SOCKS5 servers in Settings → Advanced first." }
  const current = load().socksCurrent
  const rest = pool.filter((entry) => formatSocks(entry) !== current)
  const order = (rest.length ? rest : pool).sort(() => Math.random() - 0.5)
  startBridge(socksPort(), () => parseSocks(load().socksCurrent ?? ""))
  for (const entry of order.slice(0, 20)) {
    load().socksCurrent = formatSocks(entry)
    const ip = await socksTrace(socksPort())
    // A server that hands out an IP this run already used is no better than the one it replaces.
    if (!ip || isBurned(ip)) continue
    dropTunnels(socksPort())
    await save()
    return { ok: true, ip, message: `SOCKS5 ${entry.host}:${entry.port}` }
  }
  return { ok: false, message: `None of the last ${Math.min(order.length, 20)} SOCKS5 servers answered.` }
}

async function rotateProxy(): Promise<Result> {
  const failed = await changeIpUrl()
  return failed ?? pickProxy()
}

const lastVpn: Partial<Record<Client, string>> = {}

/** Mullvad or Windscribe: switch to another location of the user's list and reconnect. */
async function rotateVpn(client: Client): Promise<Result> {
  const location = pickLocation(client, vpnLocations(), lastVpn[client])
  const up = await connectClient(client, location)
  if (!up.ok) return { ok: false, message: up.message }
  lastVpn[client] = location
  const net = await checkIp()
  return { ok: true, ip: net.ip, message: up.message }
}

export const rotate = (m: Mode): Promise<Result> => {
  if (m === "WARP") return rotateWarp()
  if (m === "PROXY") return rotateProxy()
  if (m === "SOCKS") return rotateSocks()
  if (m === "MULLVAD" || m === "WINDSCRIBE") return rotateVpn(m)
  // route64 gives one fixed IP; failing here stops the hunt instead of looping on the same address.
  if (m === "ROUTE64") return Promise.resolve({ ok: false, message: "route64 has a fixed IP: pick another mode to get a new one." })
  // None is a direct connection: it has no proxy to move, so it must never report a new IP. Reporting
  // success here is what made Auto-rotate look like it ran while the exit IP stayed the same.
  return Promise.resolve({ ok: false, message: "Direct connection: pick Auto, WARP or Proxy to change the IP." })
}

/** Apply a mode change before the service is restarted behind it. */
export async function applyMode(next: Mode): Promise<Result> {
  await setMode(next)
  if (next === "WARP") return remember(await connect())
  if (next === "SOCKS") {
    if (!socksList().length) return { ok: false, message: "Add SOCKS5 servers in Settings → Advanced first." }
    return remember(await rotateSocks())
  }
  if (next === "PROXY") {
    const kept = load().custom ? undefined : load().proxy
    const fresh = kept && !isBurned(proxyKey(kept)) && (await proxyWorks(kept))
    return remember(fresh ? { ok: true, ip: proxyKey(kept), message: `Proxy ${kept}` } : await pickProxy())
  }
  // The route64 tunnel carries all traffic itself, so the service needs no proxy; it only has to be up.
  if (next === "ROUTE64") {
    const status = await route64Status()
    if (!status.imported) return { ok: false, message: "Import a route64 .conf in Settings first." }
    if (!status.up) {
      const up = await bringUpRoute64()
      if (!up.ok) return up
    }
    return remember(await checkIp())
  }
  if (next === "MULLVAD" || next === "WINDSCRIBE") return remember(await rotateVpn(next))
  return { ok: true, message: "No proxy (NONE)." }
}

/** Undoes what the previous mode left running: the route64 tunnel and the VPN client connection. */
export async function leaveMode(previous: Mode, next: Mode) {
  if (previous === next) return
  if (previous === "ROUTE64") await bringDownRoute64()
  if (previous === "MULLVAD" || previous === "WINDSCRIBE") await disconnectClient(previous)
}

// The last IP each mode was seen with, shown when a check cannot reach the internet right now.
const known: Partial<Record<Mode, string>> = {}
/** Keeps the IP a mode is on and remembers the one it replaced as used. */
async function remember(result: Result) {
  const mode = getMode()
  // A mode that just worked has a live proxy again.
  if (result.ok) proxyDead = false
  // The IP being replaced must not come back from the next rotation, so it is remembered as used.
  if (result.ok && result.ip && result.ip !== known[mode]) {
    burn(known[mode])
    await save()
    // Connections still open through the door use the old IP or proxy; closing them moves OpenCode to the new one.
    dropGateTunnels()
  }
  if (result.ok && result.ip) known[mode] = result.ip
  return result
}

/** The exit IP as the internet sees it through the current mode (direct for NONE). */
export async function checkIp(): Promise<Result> {
  const mode = getMode()
  // The SOCKS bridge is what the service talks to, so it must exist even before a rotation picked an entry.
  if (mode === "SOCKS") startBridge(socksPort(), () => parseSocks(load().socksCurrent ?? ""))
  const url = upstream()
  // A proxy mode without a proxy would answer with the real IP; that is not what OpenCode uses.
  if (mode === "PROXY" && !url) return { ok: false, message: "connecting…" }
  const res = await run("curl", ["-s", "-m", "10", ...(url ? ["-x", url] : []), TRACE])
  const ip = /^ip=(.+)$/m.exec(res.out)?.[1]
  // Saved mode WARP but the daemon is not connected yet (fresh launch): bring it up instead of waiting for a click.
  // The reconnect takes the lock too, so it can never race a rotation that starts in the same moment.
  if (!ip && mode === "WARP") {
    const release = lock()
    const up = release ? await connect().finally(release) : undefined
    if (up?.ok && up.ip) {
      const done = await remember(up)
      return { ok: true, ip: done.ip, message: "" }
    }
  }
  // The IP is shown on its own by the bar, so the message only says what else is going on.
  if (res.ok && ip) {
    known[mode] = ip
    return { ok: true, ip, message: autoNote ?? "" }
  }
  // Not reachable right now (still connecting, or rotating): show the IP OpenCode was last using, not an error.
  const last = known[mode]
  // While a rotation holds the lock the network is down on purpose; saying "not answering" there looks like a failure.
  if (locked) return { ok: false, ip: last, message: autoNote || "changing the IP…" }
  return last ? { ok: false, ip: last, message: "not answering right now" } : { ok: false, message: "connecting…" }
}

// --- auto-rotate --------------------------------------------------------------------------------------------------

let locked = false
let autoNote = ""

/** One action at a time: a manual click and the watcher must never rotate the network at the same moment. */
export function lock() {
  if (locked) return undefined
  locked = true
  return () => void (locked = false)
}

/** Rotate the network without touching the sign-in file. */
export async function rotateOnly(): Promise<Result> {
  const mode = await rotatableMode()
  // Auto is on but nothing rotatable could be brought up (no WARP, proxy list unreachable).
  if (mode === "NONE")
    return { ok: false, message: "Direct connection has no IP to change: pick Auto, WARP or Proxy." }
  return remember(await rotate(mode))
}

/**
 * The mode that can hand out a new IP right now. None is a direct connection, so a rotation started
 * from it used to no-op; Auto mode lands on None whenever WARP is missing, which is exactly when the
 * user expects a rotation to work. Escalate instead of failing: WARP when the daemon exists, else
 * the free proxy list.
 */
async function rotatableMode(): Promise<Mode> {
  const mode = getMode()
  if (mode !== "NONE") return mode
  if (!load().auto) return "NONE"
  autoStatus("Direct connection: bringing up a proxy so the IP can change.")
  // A registration throttle no longer disqualifies WARP: rotation only needs `tunnel rotate-keys`.
  if (await warpCliReady(1)) {
    await setMode("WARP")
    return "WARP"
  }
  await setMode("PROXY")
  return "PROXY"
}

const PROBE_MODEL = "opencode/deepseek-v4.1-flash-free"
// Only what a new IP can lift. A budget or credit message is not one: it ends the hunt as a failed probe instead.
const PROBE_LIMIT = /free usage limit|rate limit|too many requests/i

/** One cheap message on a throwaway session (`run --standalone` has its own server) through the current proxy. */
export function probeIp(command: readonly string[], cancelled: () => boolean = () => false) {
  return new Promise<"ok" | "limit" | "failed">((resolve) => {
    // --archived keeps the probe sessions out of the session list.
    const args = ["run", "--standalone", "--archived", "-m", PROBE_MODEL, "Reply with exactly the word: pong"]
    const proc = spawn(command[0]!, [...command.slice(1), ...args], {
      env: { ...process.env, ...proxyEnv() },
      windowsHide: true,
      // stdin must be closed: `run` reads it when it is a pipe and would wait there until the timeout.
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    let err = ""
    proc.stdout.on("data", (chunk) => (out += chunk))
    proc.stderr.on("data", (chunk) => (err += chunk))
    const timer = setTimeout(() => proc.kill(), 45_000)
    // A manual action cancels the hunt; a probe that keeps running would hold the deck behind a dead IP for a minute.
    const killer = setInterval(() => {
      if (cancelled()) proc.kill()
    }, 400)
    const done = () => {
      clearTimeout(timer)
      clearInterval(killer)
    }
    proc.once("error", () => {
      done()
      resolve("failed")
    })
    proc.once("close", (code) => {
      done()
      // Only the answer that was asked for proves the IP works; only a limit text proves it is burned.
      if (code === 0 && /pong/i.test(out)) return resolve("ok")
      resolve(PROBE_LIMIT.test(err) || PROBE_LIMIT.test(out) ? "limit" : "failed")
    })
  })
}

/** Rotates until a probe on a throwaway session gets an answer, so the chat only ever meets a working IP. */
export async function huntIp(command: readonly string[]): Promise<Result> {
  hunting = true
  huntCancelled = false
  const result = await hunt(command).finally(() => (hunting = false))
  // A failure ends here; after a success the caller still has to send "continue" and reports that itself.
  if (!result.ok)
    autoStatus(
      result.message.startsWith("auto-rotate stopped") ? result.message : `auto-rotate failed: ${result.message}`,
      true,
    )
  return result
}

/** What the bar shows about Auto-rotate: only what has really happened, with the time once it is over. */
export function autoStatus(text: string, done = false) {
  autoNote = done ? `${text} (${new Date().toLocaleTimeString()})` : text
}

async function hunt(command: readonly string[]): Promise<Result> {
  // None has no IP to change. Escalating here is what makes one click of Auto-rotate do something on a
  // machine without WARP, instead of failing with "pick a proxy first" while Auto already picked one.
  await rotatableMode()
  const chain = [getMode(), ...failover()]
  if (!chain.length || (chain.length === 1 && getMode() === "NONE"))
    return { ok: false, message: "pick WARP or Proxy first (None cannot change the IP)" }
  // A dead free proxy fails the probe without being a limit, so Proxy keeps trying; elsewhere two in a row mean the probe is broken.
  const max = load().attempts
  // The deck is locked while a hunt runs, so it gets a wall clock as well as an attempt count.
  const deadline = Date.now() + 150_000
  const brokenMax = () => (getMode() === "PROXY" ? max : 2)
  let broken = 0
  let rotateFails = 0
  let stage = 0
  for (let attempt = 1; attempt <= max; attempt++) {
    if (huntCancelled) return { ok: false, message: "auto-rotate stopped: the connection was changed by hand" }
    if (Date.now() > deadline) return { ok: false, message: "auto-rotate gave up after 2.5 min; try again or pick a mode" }
    const mode = chain[stage] ?? getMode()
    // The fallback chain only moves on when the current mode gives nothing; a switch is one attempt less.
    if (mode !== getMode()) {
      autoStatus(`switching to ${LABELS[mode]} (${stage + 1}/${chain.length})…`)
      const applied = await applyMode(mode)
      if (!applied.ok) {
        if (++stage >= chain.length) return applied
        continue
      }
      refillPoolIfProxy()
    }
    autoStatus(`changing the IP (${attempt}/${max})…`)
    const net = await rotateOnly()
    // The user took over while this rotation was running; report it as the stop it is.
    if (stopped()) return { ok: false, message: "auto-rotate stopped: the connection was changed by hand" }
    // Cloudflare refusing a registration is not a slow connect: retrying spends minutes and locks the deck.
    if (!net.ok && /registration/i.test(net.message)) return net
    // One failed rotation can be a slow WARP registration; two in a row mean the network itself is down.
    if (!net.ok) {
      if (++rotateFails < 2) continue
      if (++stage >= chain.length) return net
      rotateFails = 0
      continue
    }
    rotateFails = 0
    // Fast mode: the new IP is used at once. If it is already limited, the chat hits the limit again and rotates again.
    if (load().fast) {
      console.info(`[auto-rotate] fast mode: ${net.ip} used without a probe`)
      return { ...net, message: `${net.message} - not checked (fast mode)` }
    }
    autoStatus(`testing ${net.ip ?? "the new IP"} on a temporary session (${attempt}/${max})…`)
    const probeStart = Date.now()
    // Two answers in a row, not one: shared WARP IPs often have a single free message left, which one probe spends,
    // and the chat's "continue" then meets the limit (seen 3 times out of 3 in a live run).
    const first = await probeIp(command, () => huntCancelled)
    if (huntCancelled) return { ok: false, message: "auto-rotate stopped: the connection was changed by hand" }
    const state = first === "ok" ? await probeIp(command, () => huntCancelled) : first
    console.info(`[auto-rotate] try ${attempt} ${net.ip}: ${state} (probe ${((Date.now() - probeStart) / 1000).toFixed(1)}s)`)
    if (state === "ok") return { ...net, message: `${net.message} - works after ${attempt} ${attempt === 1 ? "try" : "tries"}` }
    broken = state === "failed" ? broken + 1 : 0
    if (broken >= brokenMax()) {
      if (++stage >= chain.length) return { ok: false, message: "the IP probe failed for a reason that is not a limit" }
      broken = 0
    }
  }
  return { ok: false, message: `no free IP after ${max} tries` }
}

// What the server calls a limit: see toSessionError in packages/core/src/session/to-session-error.ts. Only the free
// allowance counts. A rate limit (429) passes by itself and may come from the user's own provider, and account
// budgets (Go, ChatGPT, quota) do not change with the IP: rotating for those would be a false alarm.
const LIMIT_ERROR = "provider.free-limit"
// An event older than this was replayed by a reconnect, not raised now.
const LIMIT_FRESH_MS = 60_000
/** When each chat last got "continue" from Auto-rotate. */
const resumedAt = new Map<string, number>()
// The renderer reports every limit it sees, including a replay or the twin of an event the stream already handled.
// Right after a "continue" only the stream (it carries the event time) may start another rotation for that chat.
const RENDERER_QUIET_MS = 5_000

/** The session a server-sent event block reports as stopped by a limit, `""` when it names none, else undefined. */
/**
 * True for a fresh "retry scheduled" event caused by the free limit: the chat is waiting to resend on its own, so only
 * the IP has to change, with no probe and no "continue".
 */
export function limitRetry(block: string) {
  const event = sseEvent(block)
  if (event?.type !== "session.retry.scheduled" || event.data?.error?.type !== LIMIT_ERROR) return false
  return typeof event.created !== "number" || Date.now() - event.created <= LIMIT_FRESH_MS
}

function sseEvent(block: string) {
  const data = block
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("")
  try {
    return JSON.parse(data)
  } catch {
    return undefined
  }
}

export function limitSession(block: string) {
  const event = sseEvent(block)
  if (event?.type !== "session.step.failed" && event?.type !== "session.error") return undefined
  // v2 events carry the error in `data`, the older ones in `properties`.
  const body = event.data ?? event.properties
  const type: unknown = body?.error?.type
  if (type !== LIMIT_ERROR) return undefined
  if (typeof event.created === "number" && Date.now() - event.created > LIMIT_FRESH_MS) return undefined
  const id = typeof body.sessionID === "string" ? body.sessionID : ""
  // A limit raised before the last "continue" belongs to the failure that "continue" already answered (a replay
  // after a reconnect or restart): it must not send the chat another one.
  if (typeof event.created === "number" && event.created < (resumedAt.get(id) ?? 0)) return undefined
  return id
}

/** Chats that reached the limit and are waiting for the next working IP. */
export const pending = new Set<string>()

// opendeath: the waiting chats survive a relaunch. The list is small (session IDs and a timestamp), so it lives in a
// JSON file next to infinite.json instead of the database; every change is written as it happens.
const PENDING_FORGET_MS = 12 * 60 * 60 * 1000
const pendingFile = () => path.join(app.getPath("userData"), "infinite", "pending.json")

type Waiting = { id: string; at: number }

function savePending() {
  const list: Waiting[] = [...pending].map((id) => ({ id, at: resumedAt.get(id) ?? Date.now() }))
  void mkdir(path.dirname(pendingFile()), { recursive: true })
    .then(() => writeFile(pendingFile(), JSON.stringify(list)))
    .catch(() => undefined)
}

/** Adds a chat to the waiting list and remembers it for the next run. */
export function waitForIp(sessionID: string) {
  if (!sessionID) return
  // Stamped now: this is the relaunch TTL, and it also throttles a duplicate renderer trigger for this chat.
  resumedAt.set(sessionID, Date.now())
  pending.add(sessionID)
  savePending()
}

/** Empties the waiting list, persisted file included. */
export function clearWaiting() {
  pending.clear()
  savePending()
}

/**
 * Restores the waiting chats of the previous run once, when the app starts. Entries older than half a day are
 * dropped: a chat that waited that long was surely dealt with by hand.
 */
export function loadWaiting() {
  if (!load().resume) return
  try {
    const raw: unknown = JSON.parse(readFileSync(pendingFile(), "utf8"))
    if (!Array.isArray(raw)) return
    const now = Date.now()
    for (const item of raw) {
      const entry = typeof item === "string" ? { id: item, at: now } : (item as Waiting)
      if (typeof entry?.id !== "string" || !entry.id) continue
      if (typeof entry.at === "number" && now - entry.at > PENDING_FORGET_MS) continue
      pending.add(entry.id)
    }
  } catch {
    // No file, or one from an older build: nothing to continue.
  }
}

/** Sends one prompt to a session. True when the server took it. */
export async function promptSession(sessionID: string, text: string) {
  if (!sessionID || !text) return false
  // After a service restart the new one needs a moment before it accepts requests.
  for (let attempt = 0; attempt < 20; attempt++) {
    const sidecar = SidecarCredentials.get()
    const url = sidecar && `${sidecar.url}/api/session/${encodeURIComponent(sessionID)}/prompt`
    const auth = url && SidecarCredentials.authorization(sidecar, url)
    const res = url
      ? await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...(auth ? { Authorization: auth } : {}) },
          body: JSON.stringify({ text }),
        }).catch(() => undefined)
      : undefined
    if (res?.ok) return true
    if (res && res.status < 500) break
    await sleep(500)
  }
  return false
}

/** Sends "continue" to a session so the conversation goes on after the IP changed. True when the server took it. */
export async function resumeSession(sessionID: string) {
  if (!sessionID) return false
  resumedAt.set(sessionID, Date.now())
  return promptSession(sessionID, "continue")
}

/**
 * Whether a limit or connection event may rotate now. Pure, so the rules are tested without Electron.
 * A busy lock or the 3 s window retries only while chats are waiting; 10 rotations in a row pause for 3 minutes.
 */
export function decide(state: {
  now: number
  last: number
  streak: number
  locked: boolean
  pending: boolean
}): { run: boolean; pause?: boolean; retryMs?: number } {
  const { now, last, streak, locked, pending } = state
  if (locked) return { run: false, retryMs: pending ? 2_000 : undefined }
  // A fresh IP can be burned too (WARP needed 4 tries in a test): repeat quickly, but not forever.
  if (now - last < 3_000) return { run: false, retryMs: pending ? 3_000 - (now - last) : undefined }
  if (streak >= 10) return { run: false, pause: true, retryMs: pending ? 180_000 : undefined }
  return { run: true }
}

/** Watches the service's event stream and the connection; `rotateNow` runs the rotation and resumes the session. */
export function startWatch(rotateNow: (sessionID: string) => void, swapNow: () => void) {
  let last = 0
  let streak = 0
  let fails = 0
  let swapped = 0
  // The chat is retrying a spent free allowance by itself: change the IP under it. Each failed retry asks again; one
  // already running (or just finished, within 3 s) answers them all.
  const swap = () => {
    if (!load().auto || locked || Date.now() - swapped < 3_000) return
    swapped = Date.now()
    autoStatus("free limit reached, changing the IP while the chat waits…")
    swapNow()
  }
  const trigger = (why: string, sessionID = "", fromStream = false, manual = false) => {
    if (sessionID && !fromStream && Date.now() - (resumedAt.get(sessionID) ?? 0) < RENDERER_QUIET_MS) return
    const now = Date.now()
    // The Auto-rotate checkbox gates the automatic paths only. A click on the button is the user
    // asking for a rotation, so it runs whether or not the automatic behaviour is enabled.
    if (!load().auto && !manual) return
    // Every chat that hit the limit is kept, even while a rotation is running; the finished rotation resumes them all.
    if (sessionID) waitForIp(sessionID)
    if (now - last > 180_000) streak = 0
    const decision = decide({ now, last, streak, locked, pending: pending.size > 0 })
    // A chat waiting behind a rotation is retried when the window opens, so it is never dropped.
    if (decision.retryMs !== undefined) return void setTimeout(() => trigger(why), decision.retryMs)
    if (!decision.run) {
      if (decision.pause) autoNote = "auto-rotate paused: 10 rotations in a row, it tries again in 3 minutes"
      return
    }
    last = now
    streak++
    autoStatus(`${why}, changing the IP…`)
    rotateNow(sessionID)
  }

  // A dead free proxy or a dropped tunnel looks like two failed checks in a row, about 30 s.
  // Without Auto-rotate a dead proxy of the user's own list is still replaced: that costs no free messages.
  const ownList = () => (load().mode === "PROXY" && !!load().custom) || load().mode === "SOCKS"
  setInterval(async () => {
    if (load().mode === "NONE" || locked || (!load().auto && !ownList())) return
    fails = (await checkIp()).ok ? 0 : fails + 1
    if (fails < 2) return
    fails = 0
    if (load().auto) return trigger("connection lost")
    const release = lock()
    if (!release) return
    autoStatus("the proxy stopped answering, moving to the next one…")
    const result = await rotateOnly().finally(release)
    autoStatus(result.ok ? "moved to the next proxy" : result.message, true)
  }, 15_000)

  let resumed = false
  const listen = async () => {
    const sidecar = SidecarCredentials.get()
    const url = sidecar && `${sidecar.url}/api/event`
    const auth = url && SidecarCredentials.authorization(sidecar, url)
    if (!url) return sleep(1000)
    const res = await fetch(url, { headers: auth ? { Authorization: auth } : {} })
    if (!res.ok || !res.body || res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/event-stream") {
      await res.body?.cancel()
      return
    }
    // opendeath: the event stream is up, so the service is ready. A chat left waiting by the previous run gets its
    // rotation now, once, without waiting for the next limit error.
    if (!resumed) {
      resumed = true
      loadWaiting()
      if (pending.size) trigger("the app restarted with a chat still waiting")
    }
    const decoder = new TextDecoder()
    let buffer = ""
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true })
      const blocks = buffer.split(/\r?\n\r?\n/)
      buffer = blocks.pop() ?? ""
      for (const block of blocks) {
        if (limitRetry(block)) swap()
        const session = limitSession(block)
        if (session !== undefined) trigger("limit reached", session, true)
      }
    }
  }
  void (async () => {
    for (;;) {
      await listen().catch(() => undefined)
      await sleep(1000)
    }
  })()
  // The renderer reports limits too (it sees the same event); both paths share the dedupe above.
  return trigger
}
