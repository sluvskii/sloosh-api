import { createHash } from "node:crypto"
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { LRUCache } from "lru-cache"
import type {
  CachedImageEntry,
  ImageDiskCacheAdapter,
  ImageDiskCacheStats,
} from "../services/runtimeAdapters"

const MAX_SINGLE_IMAGE_BYTES = 10 * 1024 * 1024 // 10 MB per poster/backdrop guard
const PRUNE_INTERVAL_MS = 15 * 60 * 1000 // 15 minutes
const PRUNE_TARGET_RATIO = 0.85
const STATS_REFRESH_INTERVAL_MS = 5 * 60 * 1000
const UTIMES_THROTTLE_MS = 60 * 60 * 1000 // Touch mtime at most once per hour per file
const ORPHAN_TMP_AGE_MS = 5 * 60 * 1000 // Sweep crashed .tmp files older than 5 minutes
const STAT_BATCH_SIZE = 16

export interface ImageDiskCacheOptions {
  dir: string
  maxBytes: number
  pruneIntervalMs?: number
}

export class ImageDiskCache implements ImageDiskCacheAdapter {
  private readonly dir: string
  readonly maxBytes: number
  private readonly autoPruneEnabled: boolean
  private pruneTimer: ReturnType<typeof setInterval> | null = null
  private pruning = false
  private activePrune: Promise<{ removedFiles: number; totalBytes: number }> | null = null
  private closed = false
  private cachedStats: ImageDiskCacheStats = { enabled: true, files: 0, bytes: 0 }
  private lastStatsAt = 0
  private readonly recentlyTouched = new LRUCache<string, true>({
    max: 5000,
    ttl: UTIMES_THROTTLE_MS,
  })

  constructor(options: ImageDiskCacheOptions) {
    this.dir = options.dir
    this.maxBytes = Math.max(5 * 1024 * 1024, options.maxBytes)

    const interval = options.pruneIntervalMs ?? PRUNE_INTERVAL_MS
    this.autoPruneEnabled = interval > 0
    if (interval > 0) {
      this.pruneTimer = setInterval(() => {
        void this.pruneIfNeeded()
      }, interval)
      this.pruneTimer.unref?.()

      // Populate stats in the background shortly after boot without blocking /health
      const bootScanTimer = setTimeout(() => {
        if (!this.closed) {
          void this.pruneIfNeeded()
        }
      }, 1000)
      bootScanTimer.unref?.()
    }
  }

  private pathsForKey(cacheKey: string): { shardDir: string; binPath: string; metaPath: string } {
    const hash = createHash("sha256").update(cacheKey).digest("hex")
    const shard = hash.slice(0, 2)
    const shardDir = join(this.dir, shard)
    return {
      shardDir,
      binPath: join(shardDir, `${hash}.bin`),
      metaPath: join(shardDir, `${hash}.type`),
    }
  }

  async has(cacheKey: string): Promise<boolean> {
    if (this.closed) return false
    const { binPath } = this.pathsForKey(cacheKey)
    try {
      const s = await stat(binPath)
      return s.isFile() && s.size > 0
    } catch {
      return false
    }
  }

  async get(cacheKey: string): Promise<CachedImageEntry | null> {
    const { binPath, metaPath } = this.pathsForKey(cacheKey)
    try {
      const [body, contentTypeRaw] = await Promise.all([
        readFile(binPath),
        readFile(metaPath, "utf8").catch(() => "image/jpeg"),
      ])
      // Throttle mtime touches to at most once per hour per hot file to save NVMe metadata I/O
      if (!this.recentlyTouched.has(binPath)) {
        this.recentlyTouched.set(binPath, true)
        const now = new Date()
        void utimes(binPath, now, now).catch(() => {})
      }
      return {
        body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
        contentType: contentTypeRaw.trim() || "image/jpeg",
      }
    } catch {
      return null
    }
  }

  async set(cacheKey: string, body: Uint8Array, contentType: string): Promise<void> {
    if (this.closed || body.byteLength === 0 || body.byteLength > MAX_SINGLE_IMAGE_BYTES) return
    const { shardDir, binPath, metaPath } = this.pathsForKey(cacheKey)
    const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
    const tmpBin = `${binPath}.${suffix}.tmp`
    const tmpMeta = `${metaPath}.${suffix}.tmp`

    try {
      await mkdir(shardDir, { recursive: true })
      const existingStat = await stat(binPath).catch(() => null)
      await Promise.all([
        writeFile(tmpBin, body),
        writeFile(tmpMeta, contentType || "image/jpeg", "utf8"),
      ])
      await Promise.all([
        rename(tmpBin, binPath),
        rename(tmpMeta, metaPath),
      ])
      this.recentlyTouched.set(binPath, true)
      if (existingStat) {
        this.cachedStats.bytes = Math.max(0, this.cachedStats.bytes + (body.byteLength - existingStat.size))
      } else {
        this.cachedStats.files += 1
        this.cachedStats.bytes += body.byteLength
      }
      if (this.cachedStats.bytes > this.maxBytes && !this.closed) {
        void this.pruneIfNeeded()
      }
    } catch {
      await Promise.all([
        unlink(tmpBin).catch(() => {}),
        unlink(tmpMeta).catch(() => {}),
      ])
    }
  }

  async pruneIfNeeded(): Promise<{ removedFiles: number; totalBytes: number }> {
    if (this.pruning) {
      return { removedFiles: 0, totalBytes: this.cachedStats.bytes }
    }
    this.pruning = true
    const run = (async (): Promise<{ removedFiles: number; totalBytes: number }> => {
      try {
        const entries: Array<{ binPath: string; metaPath: string; size: number; mtimeMs: number }> = []
        let totalBytes = 0
        const now = Date.now()

        const shards = await readdir(this.dir).catch(() => [])
        for (const shard of shards) {
          if (this.closed) break
          const shardDir = join(this.dir, shard)
          const files = await readdir(shardDir).catch(() => [])

          // Process files in concurrency-capped batches to avoid flooding libuv threadpool
          for (let i = 0; i < files.length; i += STAT_BATCH_SIZE) {
            if (this.closed) break
            const batch = files.slice(i, i + STAT_BATCH_SIZE)
            await Promise.all(
              batch.map(async (file) => {
                if (file.endsWith(".tmp")) {
                  const tmpPath = join(shardDir, file)
                  try {
                    const st = await stat(tmpPath)
                    if (now - st.mtimeMs > ORPHAN_TMP_AGE_MS) {
                      await unlink(tmpPath).catch(() => {})
                    }
                  } catch {
                    // Already removed
                  }
                  return
                }
                if (!file.endsWith(".bin")) return
                const binPath = join(shardDir, file)
                const metaPath = binPath.slice(0, -4) + ".type"
                try {
                  const st = await stat(binPath)
                  totalBytes += st.size
                  entries.push({ binPath, metaPath, size: st.size, mtimeMs: st.mtimeMs })
                } catch {
                  // File vanished concurrently
                }
              })
            )
          }

          // Yield to event loop between shard directories so HTTP requests stay responsive
          await new Promise<void>((resolve) => setImmediate(resolve))
        }

        let removedFiles = 0
        if (!this.closed && totalBytes > this.maxBytes) {
          entries.sort((a, b) => a.mtimeMs - b.mtimeMs) // oldest first (LRU)
          const targetBytes = Math.floor(this.maxBytes * PRUNE_TARGET_RATIO)
          const toRemove: Array<{ binPath: string; metaPath: string; size: number }> = []
          for (const item of entries) {
            if (totalBytes <= targetBytes) break
            toRemove.push(item)
            totalBytes -= item.size
          }
          for (let i = 0; i < toRemove.length; i += STAT_BATCH_SIZE) {
            if (this.closed) break
            const batch = toRemove.slice(i, i + STAT_BATCH_SIZE)
            await Promise.all(
              batch.map(async (item) => {
                await Promise.all([
                  unlink(item.binPath).catch(() => {}),
                  unlink(item.metaPath).catch(() => {}),
                ])
                this.recentlyTouched.delete(item.binPath)
              })
            )
            removedFiles += batch.length
            await new Promise<void>((resolve) => setImmediate(resolve))
          }
        }

        this.cachedStats = {
          enabled: true,
          files: Math.max(0, entries.length - removedFiles),
          bytes: Math.max(0, totalBytes),
        }
        this.lastStatsAt = Date.now()
        return { removedFiles, totalBytes: this.cachedStats.bytes }
      } finally {
        this.pruning = false
        this.activePrune = null
      }
    })()

    this.activePrune = run
    return run
  }

  /**
   * Non-blocking stats snapshot for /health: NEVER awaits a full disk scan on the request path.
   * Schedules an async background scan/prune if stale.
   */
  async stats(): Promise<ImageDiskCacheStats> {
    if (
      this.autoPruneEnabled &&
      !this.closed &&
      !this.pruning &&
      Date.now() - this.lastStatsAt > STATS_REFRESH_INTERVAL_MS
    ) {
      void this.pruneIfNeeded().catch(() => {})
    }
    return { ...this.cachedStats }
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer)
      this.pruneTimer = null
    }
    if (this.activePrune) {
      await this.activePrune.catch(() => {})
    }
  }
}
