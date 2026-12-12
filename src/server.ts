import dns from "node:dns"
import net from "node:net"
import { serve } from "@hono/node-server"
import app from "./index"
import { config } from "./config"
import { setRuntimeAdapters } from "./services/runtimeAdapters"
import { fetchRemoteOverridesIfNeeded } from "./services/overrides"
import { CatalogPrewarmer, setActivePrewarmer } from "./services/prewarmer"
import { createRedisAdapters, type RedisAdaptersBundle } from "./node/redisAdapter"
import { ImageDiskCache } from "./node/imageDiskCache"
import { createIpv4CachedAgent, installGlobalIpv4Fetch } from "./node/ipv4Dispatcher"
import { SlooshWebSocketHub, setActiveWsHub } from "./ws/hub"

// VPS has IPv4-only routing on Alpine/musl; lock all outbound fetches strictly to
// IPv4 with an in-memory 60s single-flight DNS cache and 60s HTTP keep-alive pool.
dns.setDefaultResultOrder("ipv4first")
if (typeof net.setDefaultAutoSelectFamily === "function") {
  net.setDefaultAutoSelectFamily(false)
}
const ipv4Dispatcher = createIpv4CachedAgent()
installGlobalIpv4Fetch(ipv4Dispatcher)
console.log("[sloosh-server] IPv4-only cached DNS + keep-alive fetch dispatcher enabled")

const redisUrl = (process.env.REDIS_URL || "").trim()
const imageCacheDir = (process.env.IMAGE_CACHE_DIR || "").trim()
const imageCacheMaxMb = Math.max(64, parseInt(process.env.IMAGE_CACHE_MAX_MB || "3500", 10) || 3500)

let redisBundle: RedisAdaptersBundle | null = null
let imageCache: ImageDiskCache | null = null

if (redisUrl) {
  redisBundle = createRedisAdapters(redisUrl)
  console.log(`[sloosh-server] Redis cache + rate limit enabled`)
}

if (imageCacheDir) {
  imageCache = new ImageDiskCache({
    dir: imageCacheDir,
    maxBytes: imageCacheMaxMb * 1024 * 1024,
  })
  console.log(`[sloosh-server] Disk image cache enabled at ${imageCacheDir} (cap=${imageCacheMaxMb} MB)`)
}

const wsHub = new SlooshWebSocketHub({
  appFetch: (req) => Promise.resolve(app.fetch(req)),
})
setActiveWsHub(wsHub)

let prewarmer: CatalogPrewarmer | null = null
if (process.env.ENABLE_PREWARMER !== "0" && process.env.NODE_ENV !== "test") {
  prewarmer = new CatalogPrewarmer({
    appFetch: (req) => Promise.resolve(app.fetch(req)),
    imageCache,
  })
  setActivePrewarmer(prewarmer)
  prewarmer.start()
  console.log("[sloosh-server] Gentle background cache prewarmer scheduled")
}

setRuntimeAdapters({
  responseCache: redisBundle?.responseCache,
  rateLimit: redisBundle?.rateLimit,
  imageCache: imageCache ?? undefined,
  kvStore: redisBundle?.kvStore,
  getWsStats: () => wsHub.stats(),
  getPrewarmerStats: () => {
    if (!prewarmer) return null
    const s = prewarmer.status()
    return {
      running: s.running,
      cycles: s.cyclesCompleted,
      lastDurationMs: s.lastDurationMs,
      lastWarmedRoutes: s.lastWarmedRoutes,
      lastWarmedImages: s.lastWarmedImages,
      swipeDeckSize: s.swipeDeckSize,
    }
  },
  runtimeName: "node-docker",
})

// Prewarm curated artwork overrides in the background on startup so the very
// first user request never waits for Firebase RTDB.
void fetchRemoteOverridesIfNeeded(true).catch(() => {})

const hostname = process.env.HOST || "0.0.0.0"
const server = serve(
  {
    fetch: app.fetch,
    port: config.port,
    hostname,
  },
  (info) => {
    console.log(`[sloosh-server] Listening on http://${hostname}:${info.port} (WS /ws ready)`)
  }
)

server.on("upgrade", (req, socket, head) => {
  void wsHub.handleUpgrade(req, socket, head).catch(() => {
    try {
      socket.destroy()
    } catch {
      // Ignore
    }
  })
})

let shuttingDown = false
async function shutdown(signal: string) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[sloosh-server] Received ${signal}, shutting down gracefully...`)

  const forceTimer = setTimeout(() => {
    console.error("[sloosh-server] Forced exit after graceful shutdown timeout")
    process.exit(1)
  }, 10_000)
  forceTimer.unref()

  try {
    await Promise.all([
      prewarmer?.stop().catch(() => {}),
      wsHub.close().catch(() => {}),
    ])
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      // Close idle HTTP/1.1 keep-alive sockets immediately (e.g. Caddy upstream pool)
      // so graceful shutdown completes in milliseconds instead of hitting the 10s forced exit.
      if (typeof (server as any).closeIdleConnections === "function") {
        ;(server as any).closeIdleConnections()
      }
    })
    await Promise.all([
      redisBundle?.close().catch(() => {}),
      imageCache?.close().catch(() => {}),
      ipv4Dispatcher.close().catch(() => {}),
    ])
    console.log("[sloosh-server] Shutdown complete")
    process.exit(0)
  } catch (err) {
    console.error("[sloosh-server] Shutdown error:", err)
    process.exit(1)
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"))
process.on("SIGINT", () => void shutdown("SIGINT"))
