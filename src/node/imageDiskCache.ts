import { createHash } from "node:crypto"
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type {
  CachedImageEntry,
  ImageDiskCacheAdapter,
  ImageDiskCacheStats,
} from "../services/runtimeAdapters"

const MAX_SINGLE_IMAGE_BYTES = 10 * 1024 * 1024 // 10 MB per poster/backdrop guard
const PRUNE_INTERVAL_MS = 15 * 60 * 1000 // 15 minutes
const PRUNE_TARGET_RATIO = 0.85

export interface ImageDiskCacheOptions {
  dir: string
  maxBytes: number
  pruneIntervalMs?: number
}

export class ImageDiskCache implements ImageDiskCacheAdapter {
  private readonly dir: string
  private readonly maxBytes: number
  private pruneTimer: ReturnType<typeof setInterval> | null = null
  private pruning = false
  private cachedStats: ImageDiskCacheStats = { enabled: true, files: 0, bytes: 0 }
  private lastStatsAt = 0

  constructor(options: ImageDiskCacheOptions) {
    this.dir = options.dir
    this.maxBytes = Math.max(5 * 1024 * 1024, options.maxBytes)

    const interval = options.pruneIntervalMs ?? PRUNE_INTERVAL_MS
    if (interval > 0) {
      this.pruneTimer = setInterval(() => {
        void this.pruneIfNeeded()
      }, interval)
      this.pruneTimer.unref?.()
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

  async get(cacheKey: string): Promise<CachedImageEntry | null> {
    const { binPath, metaPath } = this.pathsForKey(cacheKey)
    try {
      const [body, contentTypeRaw] = await Promise.all([
        readFile(binPath),
        readFile(metaPath, "utf8").catch(() => "image/jpeg"),
      ])
      // Touch mtime asynchronously for approximate LRU eviction (ignore errors)
      const now = new Date()
      void utimes(binPath, now, now).catch(() => {})
      return {
        body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
        contentType: contentTypeRaw.trim() || "image/jpeg",
      }
    } catch {
      return null
    }
  }

  async set(cacheKey: string, body: Uint8Array, contentType: string): Promise<void> {
    if (body.byteLength === 0 || body.byteLength > MAX_SINGLE_IMAGE_BYTES) return
    const { shardDir, binPath, metaPath } = this.pathsForKey(cacheKey)
    const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
    const tmpBin = `${binPath}.${suffix}.tmp`
    const tmpMeta = `${metaPath}.${suffix}.tmp`

    try {
      await mkdir(shardDir, { recursive: true })
      await Promise.all([
        writeFile(tmpBin, body),
        writeFile(tmpMeta, contentType || "image/jpeg", "utf8"),
      ])
      await Promise.all([
        rename(tmpBin, binPath),
        rename(tmpMeta, metaPath),
      ])
      this.cachedStats.files += 1
      this.cachedStats.bytes += body.byteLength
      if (this.cachedStats.bytes > this.maxBytes) {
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
    try {
      const entries: Array<{ binPath: string; metaPath: string; size: number; mtimeMs: number }> = []
      let totalBytes = 0

      const shards = await readdir(this.dir).catch(() => [])
      for (const shard of shards) {
        const shardDir = join(this.dir, shard)
        const files = await readdir(shardDir).catch(() => [])
        for (const file of files) {
          if (!file.endsWith(".bin")) continue
          const binPath = join(shardDir, file)
          const metaPath = binPath.slice(0, -4) + ".type"
          try {
            const st = await stat(binPath)
            totalBytes += st.size
            entries.push({ binPath, metaPath, size: st.size, mtimeMs: st.mtimeMs })
          } catch {
            // File vanished concurrently
          }
        }
      }

      let removedFiles = 0
      if (totalBytes > this.maxBytes) {
        entries.sort((a, b) => a.mtimeMs - b.mtimeMs) // oldest first (LRU)
        const targetBytes = Math.floor(this.maxBytes * PRUNE_TARGET_RATIO)
        for (const item of entries) {
          if (totalBytes <= targetBytes) break
          await Promise.all([
            unlink(item.binPath).catch(() => {}),
            unlink(item.metaPath).catch(() => {}),
          ])
          totalBytes -= item.size
          removedFiles += 1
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
    }
  }

  async stats(): Promise<ImageDiskCacheStats> {
    if (Date.now() - this.lastStatsAt > 5 * 60 * 1000) {
      await this.pruneIfNeeded()
    }
    return { ...this.cachedStats }
  }

  async close(): Promise<void> {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer)
      this.pruneTimer = null
    }
  }
}
