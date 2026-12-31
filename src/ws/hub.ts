import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import { LRUCache } from "lru-cache"
import { WebSocket, WebSocketServer } from "ws"
import { config } from "../config"
import { verifyFirebaseIdToken } from "../middleware/security"
import { ensureWarmSwipeCandidates, getWarmSwipeCandidates, matchesSwipeCategory } from "../services/prewarmer"
import { getRuntimeAdapters } from "../services/runtimeAdapters"
import {
  isValidDmChatId,
  normalizeSwipeDeck,
  sanitizeReactionEmoji,
  sanitizeSafeId,
  sanitizeShortString,
  type PresenceStatusPayload,
  type WatchPartyPlaybackAction,
  type WatchPartyRoomState,
  type WsInboundMessage,
} from "./protocol"

const WS_PATH = "/ws"
const MAX_PAYLOAD_BYTES = 64 * 1024
const MAX_SOCKETS_PER_UID = 6
const MAX_GLOBAL_SOCKETS = 500
const HEARTBEAT_INTERVAL_MS = 20_000
const HEARTBEAT_TIMEOUT_MS = 50_000
const OFFLINE_GRACE_MS = 2_500
const PRESENCE_TTL_SEC = 90
const WATCH_PARTY_TTL_SEC = 6 * 60 * 60
const MAX_PRESENCE_SUBSCRIPTIONS = 100
const MAX_CHANNEL_SUBSCRIPTIONS = 60

interface SocketState {
  id: string
  uid: string
  isAdmin: boolean
  idToken: string
  authExpiresAtMs: number
  authDeadlineTimer: ReturnType<typeof setTimeout> | null
  authRefreshGeneration: number
  ws: WebSocket
  connectedAtMs: number
  lastPongAtMs: number
  msgWindowStartMs: number
  msgCountInWindow: number
  reactionTimestamps: number[]
  presenceSubscriptions: Set<string>
  channelSubscriptions: Set<string>
  watchPartyId: string | null
}

export interface WsHubStats {
  connectedSockets: number
  onlineUsers: number
  activeWatchParties: number
}

export interface WsHubOptions {
  appFetch?: (request: Request) => Promise<Response>
  verifyToken?: typeof verifyFirebaseIdToken
  verifyChannelOwner?: (channelId: string, uid: string, isAdmin: boolean, idToken: string) => Promise<boolean>
  offlineGraceMs?: number
  heartbeatIntervalMs?: number
}

export function extractWsAuthToken(req: IncomingMessage): { token: string | null; selectedProtocol?: string } {
  const authHeader = req.headers.authorization || req.headers["Authorization"]
  const headerStr = Array.isArray(authHeader) ? authHeader[0] : authHeader
  if (typeof headerStr === "string" && headerStr.toLowerCase().startsWith("bearer ")) {
    const token = headerStr.slice(7).trim()
    if (token) return { token }
  }

  const protoHeader = req.headers["sec-websocket-protocol"]
  const protoStr = Array.isArray(protoHeader) ? protoHeader.join(",") : protoHeader
  if (typeof protoStr === "string" && protoStr.trim()) {
    const parts = protoStr.split(",").map((p) => p.trim()).filter(Boolean)
    const bearerProto = parts.find((p) => p.startsWith("sloosh-bearer."))
    if (bearerProto) {
      const token = bearerProto.slice("sloosh-bearer.".length).trim()
      const selectedProtocol = parts.includes("sloosh-v1") ? "sloosh-v1" : undefined
      if (token) return { token, selectedProtocol }
    }
  }

  return { token: null }
}

function tokenDeadlineMs(exp: unknown): number | null {
  if (typeof exp !== "number" || !Number.isFinite(exp)) return null
  const deadlineMs = exp * 1000
  return Number.isFinite(deadlineMs) && deadlineMs > Date.now() ? deadlineMs : null
}

function rejectUpgrade(socket: Duplex, statusCode: 401 | 403 | 404 | 429 | 503, message: string): void {
  const reason =
    statusCode === 401
      ? "Unauthorized"
      : statusCode === 403
        ? "Forbidden"
        : statusCode === 429
          ? "Too Many Requests"
          : statusCode === 503
            ? "Service Unavailable"
            : "Not Found"
  const body = Buffer.from(message, "utf8")
  try {
    socket.end(
      `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.byteLength}\r\n\r\n${message}`
    )
    const destroyTimer = setTimeout(() => {
      if (!socket.destroyed) socket.destroy()
    }, 250)
    destroyTimer.unref?.()
  } catch {
    try {
      socket.destroy()
    } catch {
      // Ignore
    }
  }
}

export class SlooshWebSocketHub {
  private readonly wss: WebSocketServer
  private readonly appFetch?: (request: Request) => Promise<Response>
  private readonly verifyToken: typeof verifyFirebaseIdToken
  private readonly customVerifyChannelOwner?: (
    channelId: string,
    uid: string,
    isAdmin: boolean,
    idToken: string
  ) => Promise<boolean>
  private readonly offlineGraceMs: number
  private readonly heartbeatIntervalMs: number

  private readonly clients = new Set<SocketState>()
  private readonly socketsByUid = new Map<string, Set<SocketState>>()
  private readonly presenceWatchers = new Map<string, Set<SocketState>>()
  private readonly channelSubscribers = new Map<string, Set<SocketState>>()
  private readonly watchPartySockets = new Map<string, Set<SocketState>>()
  private readonly watchPartyRooms = new Map<string, WatchPartyRoomState>()
  private readonly inFlightRoomLoads = new Map<string, Promise<WatchPartyRoomState | null>>()
  private readonly presenceMemory = new LRUCache<string, PresenceStatusPayload>({ max: 5000 })
  private readonly channelOwnerCache = new LRUCache<string, string>({ max: 2000, ttl: 60_000 })
  private readonly offlineTimers = new Map<string, ReturnType<typeof setTimeout>>()

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private closed = false
  private socketSeq = 0

  constructor(options: WsHubOptions = {}) {
    this.appFetch = options.appFetch
    this.verifyToken = options.verifyToken ?? verifyFirebaseIdToken
    this.customVerifyChannelOwner = options.verifyChannelOwner
    this.offlineGraceMs = options.offlineGraceMs ?? OFFLINE_GRACE_MS
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_PAYLOAD_BYTES,
      handleProtocols: (protocols) => {
        if (protocols.has("sloosh-v1")) return "sloosh-v1"
        return false
      },
    })

    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        this.runHeartbeatSweep()
      }, this.heartbeatIntervalMs)
      this.heartbeatTimer.unref?.()
    }
  }

  stats(): WsHubStats {
    return {
      connectedSockets: this.clients.size,
      onlineUsers: this.socketsByUid.size,
      activeWatchParties: this.watchPartyRooms.size,
    }
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (this.closed) {
      rejectUpgrade(socket, 503, "Server shutting down")
      return
    }

    let pathname = "/"
    try {
      pathname = new URL(req.url || "/", "http://localhost").pathname
    } catch {
      rejectUpgrade(socket, 404, "Bad request")
      return
    }

    if (pathname !== WS_PATH) {
      rejectUpgrade(socket, 404, "Not found")
      return
    }

    if (this.clients.size >= MAX_GLOBAL_SOCKETS) {
      rejectUpgrade(socket, 429, "Too many active WebSocket connections")
      return
    }

    const { token } = extractWsAuthToken(req)
    if (!token) {
      rejectUpgrade(socket, 401, "Missing Firebase Bearer token")
      return
    }

    const verified = await this.verifyToken(token, { checkBan: true })
    if (!verified.ok) {
      rejectUpgrade(socket, verified.status, verified.message)
      return
    }

    if (this.closed || socket.destroyed) return
    const deadlineMs = tokenDeadlineMs(verified.payload.exp)
    if (deadlineMs === null) {
      rejectUpgrade(socket, 401, "Invalid or expired token")
      return
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.attachClient(ws, verified.uid, verified.isAdmin, token, deadlineMs)
    })
  }

  private attachClient(ws: WebSocket, uid: string, isAdmin: boolean, idToken: string, authExpiresAtMs: number): void {
    const now = Date.now()
    const client: SocketState = {
      id: `ws_${++this.socketSeq}_${now.toString(36)}`,
      uid,
      isAdmin,
      idToken,
      authExpiresAtMs,
      authDeadlineTimer: null,
      authRefreshGeneration: 0,
      ws,
      connectedAtMs: now,
      lastPongAtMs: now,
      msgWindowStartMs: now,
      msgCountInWindow: 0,
      reactionTimestamps: [],
      presenceSubscriptions: new Set(),
      channelSubscriptions: new Set(),
      watchPartyId: null,
    }

    this.clients.add(client)

    let uidSet = this.socketsByUid.get(uid)
    const wasOffline = !uidSet || uidSet.size === 0
    if (!uidSet) {
      uidSet = new Set()
      this.socketsByUid.set(uid, uidSet)
    }

    // Evict oldest socket cleanly if this user exceeds concurrent socket budget
    while (uidSet.size >= MAX_SOCKETS_PER_UID) {
      const oldest = uidSet.values().next().value as SocketState | undefined
      if (!oldest) break
      this.detachClient(oldest)
      try {
        oldest.ws.close(4001, "Session limit exceeded")
      } catch {
        oldest.ws.terminate()
      }
    }

    uidSet.add(client)
    this.armAuthDeadline(client)

    // Cancel any pending offline grace transition (e.g. Wi-Fi <-> cellular handoff)
    const pendingOffline = this.offlineTimers.get(uid)
    let hadPendingOffline = false
    if (pendingOffline) {
      clearTimeout(pendingOffline)
      this.offlineTimers.delete(uid)
      hadPendingOffline = true
    }

    void this.setPresence(uid, true, now, wasOffline && !hadPendingOffline)

    this.sendJson(client, {
      type: "hello",
      uid,
      serverNowMs: now,
      pingIntervalMs: this.heartbeatIntervalMs,
      capabilities: ["presence", "messenger", "watch_party", "watch_party_swipe"],
    })

    ws.on("pong", () => {
      if (!this.ensureClientAuthenticated(client)) return
      client.lastPongAtMs = Date.now()
      void this.refreshPresenceHeartbeat(client.uid)
    })

    ws.on("message", (rawData) => {
      void this.handleMessage(client, rawData)
    })

    ws.on("close", () => {
      this.detachClient(client)
    })

    ws.on("error", () => {
      this.detachClient(client)
    })
  }

  private armAuthDeadline(client: SocketState): void {
    if (client.authDeadlineTimer) clearTimeout(client.authDeadlineTimer)
    // Cap the timer argument to Node's supported interval; recheck the absolute deadline.
    const delay = Math.min(2_147_483_647, Math.max(0, client.authExpiresAtMs - Date.now()))
    client.authDeadlineTimer = setTimeout(() => {
      client.authDeadlineTimer = null
      if (this.ensureClientAuthenticated(client)) this.armAuthDeadline(client)
    }, delay)
    client.authDeadlineTimer.unref?.()
  }

  private ensureClientAuthenticated(client: SocketState): boolean {
    if (!this.clients.has(client) || this.closed) return false
    if (client.authExpiresAtMs > Date.now()) return true
    this.detachClient(client)
    try {
      client.ws.close(4002, "Authentication expired")
    } catch {
      client.ws.terminate()
    }
    return false
  }

  private detachClient(client: SocketState): void {
    if (!this.clients.delete(client)) return
    if (client.authDeadlineTimer) clearTimeout(client.authDeadlineTimer)
    client.authDeadlineTimer = null

    for (const targetUid of client.presenceSubscriptions) {
      const watchers = this.presenceWatchers.get(targetUid)
      if (watchers) {
        watchers.delete(client)
        if (watchers.size === 0) this.presenceWatchers.delete(targetUid)
      }
    }
    client.presenceSubscriptions.clear()

    for (const channelId of client.channelSubscriptions) {
      const subs = this.channelSubscribers.get(channelId)
      if (subs) {
        subs.delete(client)
        if (subs.size === 0) this.channelSubscribers.delete(channelId)
      }
    }
    client.channelSubscriptions.clear()

    if (client.watchPartyId) {
      void this.removeSocketFromWatchParty(client, client.watchPartyId, false)
    }

    const uidSet = this.socketsByUid.get(client.uid)
    if (uidSet) {
      uidSet.delete(client)
      if (uidSet.size === 0) {
        this.socketsByUid.delete(client.uid)
        const disconnectedAtMs = Date.now()
        if (this.offlineGraceMs <= 0) {
          void this.setPresence(client.uid, false, disconnectedAtMs, true)
        } else {
          const timer = setTimeout(() => {
            this.offlineTimers.delete(client.uid)
            if (!this.socketsByUid.has(client.uid)) {
              void this.setPresence(client.uid, false, disconnectedAtMs, true)
            }
          }, this.offlineGraceMs)
          timer.unref?.()
          this.offlineTimers.set(client.uid, timer)
        }
      }
    }
  }

  private runHeartbeatSweep(): void {
    const now = Date.now()
    for (const client of this.clients) {
      if (!this.ensureClientAuthenticated(client)) continue
      if (now - client.lastPongAtMs > HEARTBEAT_TIMEOUT_MS) {
        this.detachClient(client)
        client.ws.terminate()
        continue
      }
      if (client.ws.readyState === WebSocket.OPEN) {
        try {
          client.ws.ping()
        } catch {
          // Ignore write errors during shutdown
        }
      }
    }
    for (const [partyId, room] of this.watchPartyRooms) {
      const hasLiveSockets = (this.watchPartySockets.get(partyId)?.size ?? 0) > 0
      if (!hasLiveSockets && now - room.updatedAtMs > WATCH_PARTY_TTL_SEC * 1000) {
        this.watchPartyRooms.delete(partyId)
      }
    }
  }

  private sendJson(client: SocketState, payload: Record<string, unknown>): void {
    if (!this.ensureClientAuthenticated(client) || client.ws.readyState !== WebSocket.OPEN) return
    try {
      client.ws.send(JSON.stringify(payload))
    } catch {
      // Ignore send errors on closing socket
    }
  }

  private sendToUid(uid: string, payload: Record<string, unknown>, excludeSocketId?: string): void {
    const sockets = this.socketsByUid.get(uid)
    if (!sockets) return
    for (const sock of sockets) {
      if (excludeSocketId && sock.id === excludeSocketId) continue
      this.sendJson(sock, payload)
    }
  }

  private sendToWatchParty(partyId: string, payload: Record<string, unknown>, excludeSocketId?: string): void {
    const sockets = this.watchPartySockets.get(partyId)
    if (!sockets) return
    for (const sock of sockets) {
      if (excludeSocketId && sock.id === excludeSocketId) continue
      this.sendJson(sock, payload)
    }
  }

  private checkInboundRateLimit(client: SocketState): boolean {
    const now = Date.now()
    if (now - client.msgWindowStartMs > 10_000) {
      client.msgWindowStartMs = now
      client.msgCountInWindow = 0
    }
    client.msgCountInWindow += 1
    return client.msgCountInWindow <= 60
  }

  private checkReactionRateLimit(client: SocketState): boolean {
    const now = Date.now()
    client.reactionTimestamps = client.reactionTimestamps.filter((t) => now - t < 2000)
    if (client.reactionTimestamps.length >= 6) return false
    client.reactionTimestamps.push(now)
    return true
  }

  private async setPresence(
    uid: string,
    isOnline: boolean,
    timestampMs: number,
    broadcast: boolean
  ): Promise<void> {
    const payload: PresenceStatusPayload = {
      uid,
      isOnline,
      lastSeenMs: timestampMs,
    }
    this.presenceMemory.set(uid, payload)

    const kv = getRuntimeAdapters().kvStore
    if (kv) {
      void kv.setJson(`presence:v1:${uid}`, payload, isOnline ? PRESENCE_TTL_SEC : 24 * 60 * 60).catch(() => {})
    }

    if (broadcast) {
      const watchers = this.presenceWatchers.get(uid)
      if (watchers) {
        const msg = {
          type: "presence:update",
          uid,
          isOnline,
          lastSeenMs: timestampMs,
        }
        for (const watcher of watchers) {
          this.sendJson(watcher, msg)
        }
      }
    }
  }

  private async refreshPresenceHeartbeat(uid: string): Promise<void> {
    if (!this.socketsByUid.has(uid)) return
    const now = Date.now()
    const payload: PresenceStatusPayload = { uid, isOnline: true, lastSeenMs: now }
    this.presenceMemory.set(uid, payload)
    const kv = getRuntimeAdapters().kvStore
    if (kv) {
      void kv.setJson(`presence:v1:${uid}`, payload, PRESENCE_TTL_SEC).catch(() => {})
    }
  }

  private async resolvePresenceSnapshot(uids: string[]): Promise<Record<string, PresenceStatusPayload>> {
    const out: Record<string, PresenceStatusPayload> = {}
    const kv = getRuntimeAdapters().kvStore
    const now = Date.now()

    await Promise.all(
      uids.map(async (uid) => {
        if (this.socketsByUid.has(uid)) {
          const mem = this.presenceMemory.get(uid)
          out[uid] = {
            uid,
            isOnline: true,
            lastSeenMs: mem?.lastSeenMs ?? now,
          }
          return
        }

        if (kv) {
          const stored = await kv.getJson<PresenceStatusPayload>(`presence:v1:${uid}`).catch(() => null)
          if (stored) {
            // Live socket map on this single node already proves offline if absent there;
            // still preserve lastSeenMs from Redis across server restarts.
            out[uid] = {
              uid,
              isOnline: false,
              lastSeenMs: stored.lastSeenMs || 0,
            }
            return
          }
        }

        const mem = this.presenceMemory.get(uid)
        out[uid] = {
          uid,
          isOnline: false,
          lastSeenMs: mem?.lastSeenMs ?? 0,
        }
      })
    )

    return out
  }

  private async loadWatchPartyRoom(partyId: string): Promise<WatchPartyRoomState | null> {
    const inMem = this.watchPartyRooms.get(partyId)
    if (inMem) return inMem

    const inFlight = this.inFlightRoomLoads.get(partyId)
    if (inFlight) return inFlight

    const kv = getRuntimeAdapters().kvStore
    if (!kv) return null

    const promise = (async (): Promise<WatchPartyRoomState | null> => {
      const stored = await kv.getJson<WatchPartyRoomState>(`wp:room:v1:${partyId}`).catch(() => null)
      if (stored && stored.status !== "closed") {
        // Re-check in case another writer created it while KV load was in flight
        const concurrent = this.watchPartyRooms.get(partyId)
        if (concurrent) return concurrent
        this.watchPartyRooms.set(partyId, stored)
        return stored
      }
      return null
    })().finally(() => {
      this.inFlightRoomLoads.delete(partyId)
    })

    this.inFlightRoomLoads.set(partyId, promise)
    return promise
  }

  private async saveWatchPartyRoom(room: WatchPartyRoomState): Promise<void> {
    this.watchPartyRooms.set(room.partyId, room)
    const kv = getRuntimeAdapters().kvStore
    if (kv) {
      await kv.setJson(`wp:room:v1:${room.partyId}`, room, WATCH_PARTY_TTL_SEC).catch(() => {})
    }
  }

  private async deleteWatchPartyRoom(partyId: string): Promise<void> {
    this.watchPartyRooms.delete(partyId)
    const kv = getRuntimeAdapters().kvStore
    if (kv) {
      await kv.del(`wp:room:v1:${partyId}`).catch(() => {})
    }
  }

  private async removeSocketFromWatchParty(
    client: SocketState,
    partyId: string,
    explicitClose: boolean
  ): Promise<void> {
    const socks = this.watchPartySockets.get(partyId)
    if (socks) {
      socks.delete(client)
      if (socks.size === 0) {
        this.watchPartySockets.delete(partyId)
      }
    }
    if (client.watchPartyId === partyId) {
      client.watchPartyId = null
    }

    const room = await this.loadWatchPartyRoom(partyId)
    if (!room) return

    const remainingSocketsForUid = Array.from(this.watchPartySockets.get(partyId) ?? []).some(
      (s) => s.uid === client.uid
    )

    if (explicitClose && room.hostUid === client.uid) {
      room.status = "closed"
      room.updatedAtMs = Date.now()
      this.sendToWatchParty(partyId, {
        type: "wp:closed",
        partyId,
        closedByUid: client.uid,
        serverNowMs: Date.now(),
      })
      this.watchPartySockets.delete(partyId)
      await this.deleteWatchPartyRoom(partyId)
      return
    }

    if (!remainingSocketsForUid) {
      room.participantUids = room.participantUids.filter((id) => id !== client.uid)
      room.updatedAtMs = Date.now()
      await this.saveWatchPartyRoom(room)
      this.sendToWatchParty(partyId, {
        type: "wp:participant",
        partyId,
        uid: client.uid,
        action: "left",
        participantUids: room.participantUids,
        serverNowMs: Date.now(),
      })
    }
  }

  private async handleMessage(client: SocketState, rawData: unknown): Promise<void> {
    if (!this.ensureClientAuthenticated(client)) return
    client.lastPongAtMs = Date.now()

    if (!this.checkInboundRateLimit(client)) {
      this.sendJson(client, { type: "error", code: "rate_limited", message: "Too many messages" })
      return
    }

    let msg: WsInboundMessage
    try {
      const text =
        typeof rawData === "string"
          ? rawData
          : Buffer.isBuffer(rawData)
            ? rawData.toString("utf8")
            : Array.isArray(rawData)
              ? Buffer.concat(rawData).toString("utf8")
              : ""
      if (!text) return
      msg = JSON.parse(text) as WsInboundMessage
      if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return
    } catch {
      this.sendJson(client, { type: "error", code: "bad_json", message: "Invalid JSON payload" })
      return
    }

    switch (msg.type) {
      case "ping": {
        this.sendJson(client, {
          type: "pong",
          clientTsMs: typeof msg.clientTsMs === "number" ? msg.clientTsMs : undefined,
          serverNowMs: Date.now(),
        })
        void this.refreshPresenceHeartbeat(client.uid)
        return
      }

      case "auth:refresh": {
        const nextToken = typeof msg.token === "string" ? msg.token.trim() : ""
        if (!nextToken) return
        const generation = ++client.authRefreshGeneration
        const verified = await this.verifyToken(nextToken, { checkBan: true })
        if (!this.ensureClientAuthenticated(client)) return
        // A slower, older refresh cannot overwrite the newest request's result.
        if (generation !== client.authRefreshGeneration) return
        if (!verified.ok) {
          if (verified.status === 403) {
            this.detachClient(client)
            try {
              client.ws.close(4003, "Account suspended")
            } catch {
              client.ws.terminate()
            }
          }
          return
        }
        if (verified.uid !== client.uid) {
          this.sendJson(client, { type: "error", code: "forbidden_auth", message: "UID mismatch" })
          return
        }
        const deadlineMs = tokenDeadlineMs(verified.payload.exp)
        // Never shorten a live lease on a stale but still-valid token.
        if (deadlineMs === null || deadlineMs < client.authExpiresAtMs) return
        client.idToken = nextToken
        client.isAdmin = verified.isAdmin
        client.authExpiresAtMs = deadlineMs
        this.armAuthDeadline(client)
        this.sendJson(client, { type: "auth:refreshed", serverNowMs: Date.now() })
        return
      }

      case "presence:subscribe": {
        const uids = Array.isArray(msg.uids)
          ? Array.from(
              new Set(
                msg.uids
                  .map((u) => sanitizeSafeId(u, 128))
                  .filter((u): u is string => Boolean(u))
              )
            ).slice(0, MAX_PRESENCE_SUBSCRIPTIONS)
          : []

        // Replace prior subscriptions cleanly
        for (const prev of client.presenceSubscriptions) {
          const watchers = this.presenceWatchers.get(prev)
          if (watchers) {
            watchers.delete(client)
            if (watchers.size === 0) this.presenceWatchers.delete(prev)
          }
        }
        client.presenceSubscriptions.clear()

        for (const uid of uids) {
          client.presenceSubscriptions.add(uid)
          let watchers = this.presenceWatchers.get(uid)
          if (!watchers) {
            watchers = new Set()
            this.presenceWatchers.set(uid, watchers)
          }
          watchers.add(client)
        }

        const users = await this.resolvePresenceSnapshot(uids)
        this.sendJson(client, {
          type: "presence:snapshot",
          users,
          serverNowMs: Date.now(),
        })
        return
      }

      case "presence:query": {
        const uids = Array.isArray(msg.uids)
          ? Array.from(
              new Set(
                msg.uids
                  .map((u) => sanitizeSafeId(u, 128))
                  .filter((u): u is string => Boolean(u))
              )
            ).slice(0, MAX_PRESENCE_SUBSCRIPTIONS)
          : []
        const users = await this.resolvePresenceSnapshot(uids)
        this.sendJson(client, {
          type: "presence:snapshot",
          users,
          serverNowMs: Date.now(),
        })
        return
      }

      case "chat:typing": {
        const chatId = sanitizeSafeId(msg.chatId, 260)
        const peerUid = sanitizeSafeId(msg.peerUid, 128)
        if (!chatId || !peerUid || peerUid === client.uid || !isValidDmChatId(chatId, client.uid, peerUid)) return
        const payload = {
          type: "chat:typing",
          chatId,
          senderUid: client.uid,
          isTyping: Boolean(msg.isTyping),
          serverNowMs: Date.now(),
        }
        this.sendToUid(peerUid, payload)
        return
      }

      case "chat:event": {
        const chatId = sanitizeSafeId(msg.chatId, 260)
        const peerUid = sanitizeSafeId(msg.peerUid, 128)
        if (!chatId || !peerUid || peerUid === client.uid || !isValidDmChatId(chatId, client.uid, peerUid)) return
        const allowedActions = new Set(["message", "edit", "delete", "reaction", "read"])
        if (!allowedActions.has(msg.action)) return

        const messageId = sanitizeSafeId(msg.messageId, 128) ?? undefined
        let validatedMessage: Record<string, unknown> | undefined
        if (msg.action === "message" || msg.action === "edit") {
          if (!msg.message || typeof msg.message !== "object" || Array.isArray(msg.message)) return
          const msgObj = msg.message as Record<string, unknown>
          if (typeof msgObj.senderId === "string" && msgObj.senderId !== client.uid) {
            this.sendJson(client, { type: "error", code: "forbidden_sender", message: "Sender mismatch" })
            return
          }
          if (typeof msgObj.receiverId === "string" && msgObj.receiverId !== peerUid) {
            return
          }
          if (messageId && typeof msgObj.id === "string" && msgObj.id !== messageId) {
            return
          }
          validatedMessage = {
            ...msgObj,
            senderId: client.uid,
            receiverId: peerUid,
            ...(messageId ? { id: messageId } : {}),
          }
        }

        const payload = {
          type: "chat:event",
          chatId,
          senderUid: client.uid,
          peerUid,
          action: msg.action,
          messageId,
          message: validatedMessage,
          reactions: msg.reactions && typeof msg.reactions === "object" ? msg.reactions : undefined,
          emoji: msg.emoji === undefined ? undefined : sanitizeReactionEmoji(msg.emoji) ?? "",
          readUpToMs: typeof msg.readUpToMs === "number" ? msg.readUpToMs : undefined,
          conversationPreview: sanitizeShortString(msg.conversationPreview, 160),
          serverNowMs: Date.now(),
        }

        this.sendToUid(peerUid, payload)
        this.sendToUid(client.uid, payload, client.id)
        return
      }

      case "channel:subscribe": {
        const channelIds = Array.isArray(msg.channelIds)
          ? Array.from(
              new Set(
                msg.channelIds
                  .map((id) => sanitizeSafeId(id, 128))
                  .filter((id): id is string => Boolean(id))
              )
            ).slice(0, MAX_CHANNEL_SUBSCRIPTIONS)
          : []

        for (const prev of client.channelSubscriptions) {
          const subs = this.channelSubscribers.get(prev)
          if (subs) {
            subs.delete(client)
            if (subs.size === 0) this.channelSubscribers.delete(prev)
          }
        }
        client.channelSubscriptions.clear()

        for (const chId of channelIds) {
          client.channelSubscriptions.add(chId)
          let subs = this.channelSubscribers.get(chId)
          if (!subs) {
            subs = new Set()
            this.channelSubscribers.set(chId, subs)
          }
          subs.add(client)
        }
        return
      }

      case "channel:event": {
        const channelId = sanitizeSafeId(msg.channelId, 128)
        const postId = sanitizeSafeId(msg.postId, 128)
        const allowedActions = new Set(["post", "edit", "delete", "pin", "reaction"])
        if (!channelId || !postId || !allowedActions.has(msg.action)) return

        if (msg.action !== "reaction") {
          const isOwner = await this.isChannelOwner(channelId, client)
          if (!this.ensureClientAuthenticated(client)) return
          if (!isOwner) {
            this.sendJson(client, {
              type: "error",
              code: "forbidden_channel",
              message: "Only channel owner can publish or modify posts",
            })
            return
          }
        }

        const subs = this.channelSubscribers.get(channelId)
        if (!subs || subs.size === 0) return

        const postObj =
          (msg.action === "post" || msg.action === "edit") &&
          msg.post &&
          typeof msg.post === "object" &&
          !Array.isArray(msg.post)
            ? { ...(msg.post as Record<string, unknown>), id: postId, channelId }
            : undefined

        const payload = {
          type: "channel:event",
          channelId,
          postId,
          action: msg.action,
          actorUid: client.uid,
          post: postObj,
          emoji: msg.emoji === undefined ? undefined : sanitizeReactionEmoji(msg.emoji) ?? "",
          serverNowMs: Date.now(),
        }
        for (const sub of subs) {
          if (sub.id !== client.id) {
            this.sendJson(sub, payload)
          }
        }
        return
      }

      case "wp:create": {
        const partyId = sanitizeSafeId(msg.partyId, 96)
        const mediaId = sanitizeSafeId(msg.mediaId, 96)
        const title = sanitizeShortString(msg.title, 180)
        if (!partyId || !mediaId || !title) {
          this.sendJson(client, { type: "error", code: "invalid_wp", message: "Invalid watch party parameters" })
          return
        }

        const existing = await this.loadWatchPartyRoom(partyId)
        if (!this.ensureClientAuthenticated(client)) return
        if (existing && existing.status === "active" && existing.hostUid !== client.uid) {
          this.sendJson(client, { type: "error", code: "forbidden_wp", message: "Watch party already exists" })
          return
        }

        const now = Date.now()
        const guestUid = sanitizeSafeId(msg.guestUid, 128)
        const swipePartyId = sanitizeSafeId(msg.swipePartyId, 96)
        const hostName = sanitizeShortString(msg.hostName, 80) || "Участник"

        // If launching from a Swipe Room that already launched an active Watch Party, join/redirect cleanly instead of forking
        if (swipePartyId && (!existing || existing.status !== "active")) {
          const swipeRoom = await this.loadWatchPartyRoom(swipePartyId)
          if (!this.ensureClientAuthenticated(client)) return
          const priorLaunchedId = swipeRoom?.swipe?.launchedPartyId
          if (
            swipeRoom &&
            swipeRoom.status === "active" &&
            priorLaunchedId &&
            priorLaunchedId !== partyId &&
            (swipeRoom.hostUid === client.uid || swipeRoom.allowedUids.includes(client.uid))
          ) {
            const activeLaunched = await this.loadWatchPartyRoom(priorLaunchedId)
            if (!this.ensureClientAuthenticated(client)) return
            if (activeLaunched && activeLaunched.status === "active") {
              this.sendJson(client, {
                type: "wp:swipe:launched",
                swipePartyId,
                watchPartyId: activeLaunched.partyId,
                launchedByUid: activeLaunched.hostUid,
                serverNowMs: now,
              })
              return
            }
          }
        }

        if (client.watchPartyId && client.watchPartyId !== partyId) {
          await this.removeSocketFromWatchParty(client, client.watchPartyId, false)
          if (!this.ensureClientAuthenticated(client)) return
        }

        const isReconnectingExisting = Boolean(
          existing && existing.status === "active" && existing.hostUid === client.uid
        )

        const mergedAllowed = new Set<string>(existing?.allowedUids ?? [])
        mergedAllowed.add(client.uid)
        if (guestUid && guestUid !== client.uid) {
          mergedAllowed.add(guestUid)
        }
        const mergedParticipants = new Set<string>(existing?.participantUids ?? [])
        mergedParticipants.add(client.uid)

        const room: WatchPartyRoomState = isReconnectingExisting && existing
          ? {
              ...existing,
              hostName: hostName || existing.hostName,
              allowedUids: Array.from(mergedAllowed),
              participantUids: Array.from(mergedParticipants),
              updatedAtMs: now,
              playback: {
                ...existing.playback,
                seq: Math.max(existing.playback.seq, 1),
              },
            }
          : {
              partyId,
              hostUid: client.uid,
              hostName,
              allowedUids: Array.from(mergedAllowed),
              participantUids: [client.uid],
              mediaId,
              mediaType: msg.mediaType === "tv" ? "tv" : "movie",
              title,
              posterUrl:
                typeof msg.posterUrl === "string" && msg.posterUrl.startsWith("http")
                  ? msg.posterUrl.slice(0, 500)
                  : undefined,
              season: typeof msg.season === "number" ? msg.season : undefined,
              episode: typeof msg.episode === "number" ? msg.episode : undefined,
              translationName: sanitizeShortString(msg.translationName, 96),
              streamSource: msg.streamSource === "source2" ? "source2" : "source1",
              status: "active",
              createdAtMs: now,
              updatedAtMs: now,
              playback: {
                isPlaying: Boolean(msg.isPlaying),
                positionSec: typeof msg.positionSec === "number" && Number.isFinite(msg.positionSec) ? Math.max(0, msg.positionSec) : 0,
                playbackRate:
                  typeof msg.playbackRate === "number" && msg.playbackRate >= 0.25 && msg.playbackRate <= 4
                    ? msg.playbackRate
                    : 1.0,
                actionType: "create",
                updatedByUid: client.uid,
                updatedByName: hostName,
                updatedAtMs: now,
                seq: 1,
              },
            }

        await this.saveWatchPartyRoom(room)
        if (!this.ensureClientAuthenticated(client)) return
        client.watchPartyId = partyId
        let socks = this.watchPartySockets.get(partyId)
        if (!socks) {
          socks = new Set()
          this.watchPartySockets.set(partyId, socks)
        }
        socks.add(client)

        this.sendJson(client, {
          type: "wp:state",
          room,
          serverNowMs: now,
        })

        if (swipePartyId && !isReconnectingExisting) {
          const swipeRoom = await this.loadWatchPartyRoom(swipePartyId)
          if (!this.ensureClientAuthenticated(client)) return
          if (
            swipeRoom &&
            swipeRoom.status === "active" &&
            swipeRoom.swipe &&
            (swipeRoom.hostUid === client.uid || swipeRoom.allowedUids.includes(client.uid))
          ) {
            swipeRoom.swipe.launchedPartyId = partyId
            swipeRoom.updatedAtMs = now
            await this.saveWatchPartyRoom(swipeRoom)
            if (!this.ensureClientAuthenticated(client)) return
            this.sendToWatchParty(
              swipePartyId,
              {
                type: "wp:swipe:launched",
                swipePartyId,
                watchPartyId: partyId,
                launchedByUid: client.uid,
                serverNowMs: now,
              },
              client.id
            )
          }
        }

        if (!isReconnectingExisting && guestUid && guestUid !== client.uid) {
          this.sendToUid(guestUid, {
            type: "wp:invite",
            partyId,
            fromUid: client.uid,
            fromName: hostName,
            mode: "watch",
            mediaId: room.mediaId,
            mediaType: room.mediaType,
            title: room.title,
            posterUrl: room.posterUrl,
            season: room.season,
            episode: room.episode,
            translationName: room.translationName,
            streamSource: room.streamSource,
            serverNowMs: now,
          })
        }
        return
      }

      case "wp:join": {
        const partyId = sanitizeSafeId(msg.partyId, 96)
        if (!partyId) return

        const room = await this.loadWatchPartyRoom(partyId)
        if (!this.ensureClientAuthenticated(client)) return
        if (!room) {
          this.sendJson(client, {
            type: "wp:not_found",
            partyId,
            serverNowMs: Date.now(),
          })
          return
        }
        if (room.status === "closed") {
          this.sendJson(client, {
            type: "wp:closed",
            partyId,
            serverNowMs: Date.now(),
          })
          return
        }

        // Authorize host, explicitly invited friend, or 1-on-1 room awaiting its guest
        const isAuthorized =
          room.hostUid === client.uid ||
          room.allowedUids.includes(client.uid) ||
          (room.allowedUids.length <= 1 && !room.swipe)

        if (!isAuthorized) {
          this.sendJson(client, { type: "error", code: "forbidden_wp", message: "Access denied for watch party" })
          return
        }

        if (!room.allowedUids.includes(client.uid)) {
          room.allowedUids.push(client.uid)
        }
        if (!room.participantUids.includes(client.uid)) {
          room.participantUids.push(client.uid)
        }
        room.updatedAtMs = Date.now()
        await this.saveWatchPartyRoom(room)
        if (!this.ensureClientAuthenticated(client)) return

        if (client.watchPartyId && client.watchPartyId !== partyId) {
          await this.removeSocketFromWatchParty(client, client.watchPartyId, false)
          if (!this.ensureClientAuthenticated(client)) return
        }

        client.watchPartyId = partyId
        let socks = this.watchPartySockets.get(partyId)
        if (!socks) {
          socks = new Set()
          this.watchPartySockets.set(partyId, socks)
        }
        socks.add(client)

        const now = Date.now()
        this.sendJson(client, {
          type: "wp:state",
          room,
          serverNowMs: now,
        })

        this.sendToWatchParty(
          partyId,
          {
            type: "wp:participant",
            partyId,
            uid: client.uid,
            displayName: sanitizeShortString(msg.displayName, 80),
            action: "joined",
            participantUids: room.participantUids,
            serverNowMs: now,
          },
          client.id
        )
        return
      }

      case "wp:sync": {
        const partyId = sanitizeSafeId(msg.partyId, 96)
        if (!partyId) return

        const room = await this.loadWatchPartyRoom(partyId)
        if (!this.ensureClientAuthenticated(client)) return
        if (!room || room.status === "closed") return
        if (!room.allowedUids.includes(client.uid) && room.hostUid !== client.uid) return

        const now = Date.now()
        const allowedActions: Set<WatchPartyPlaybackAction> = new Set([
          "play",
          "pause",
          "seek",
          "rate",
          "episode",
          "voiceover",
          "switch_media",
          "heartbeat",
        ])
        if (!allowedActions.has(msg.actionType)) return

        const rate =
          typeof msg.playbackRate === "number" && msg.playbackRate >= 0.25 && msg.playbackRate <= 4
            ? msg.playbackRate
            : room.playback.playbackRate

        const nextSeq = room.playback.seq + 1
        room.playback = {
          isPlaying: Boolean(msg.isPlaying),
          positionSec: typeof msg.positionSec === "number" && Number.isFinite(msg.positionSec) ? Math.max(0, msg.positionSec) : room.playback.positionSec,
          playbackRate: rate,
          actionType: msg.actionType,
          updatedByUid: client.uid,
          updatedByName: sanitizeShortString(msg.actorName, 80) || (client.uid === room.hostUid ? room.hostName : "Друг"),
          updatedAtMs: now,
          scheduledStartMs:
            typeof msg.scheduledStartMs === "number" && Number.isFinite(msg.scheduledStartMs)
              ? msg.scheduledStartMs
              : undefined,
          seq: nextSeq,
        }

        if (typeof msg.season === "number") room.season = msg.season
        if (typeof msg.episode === "number") room.episode = msg.episode
        if (msg.translationName !== undefined) {
          room.translationName = sanitizeShortString(msg.translationName, 96)
        }
        if (msg.streamSource === "source1" || msg.streamSource === "source2") {
          room.streamSource = msg.streamSource
        }
        if (msg.actionType === "switch_media") {
          const newMediaId = sanitizeSafeId(msg.mediaId, 96)
          const newTitle = sanitizeShortString(msg.title, 180)
          if (newMediaId && newTitle) {
            room.mediaId = newMediaId
            room.mediaType = msg.mediaType === "tv" ? "tv" : "movie"
            room.title = newTitle
            room.posterUrl =
              typeof msg.posterUrl === "string" && msg.posterUrl.startsWith("http")
                ? msg.posterUrl.slice(0, 500)
                : undefined
          }
        }
        room.updatedAtMs = now
        // The live room is authoritative. Broadcast this revision synchronously
        // before another frame can replace room.playback during the Redis await.

        this.sendToWatchParty(
          partyId,
          {
            type: "wp:sync",
            partyId,
            playback: room.playback,
            mediaId: room.mediaId,
            mediaType: room.mediaType,
            title: room.title,
            posterUrl: room.posterUrl,
            season: room.season,
            episode: room.episode,
            translationName: room.translationName,
            streamSource: room.streamSource,
            serverNowMs: now,
          },
          client.id
        )
        await this.saveWatchPartyRoom(room)
        return
      }

      case "wp:reaction": {
        const partyId = sanitizeSafeId(msg.partyId, 96)
        const emoji = sanitizeReactionEmoji(msg.emoji)
        if (!partyId || !emoji) return

        const room = await this.loadWatchPartyRoom(partyId)
        if (!this.ensureClientAuthenticated(client)) return
        if (!room || room.status === "closed") return
        if (!room.allowedUids.includes(client.uid) && room.hostUid !== client.uid) return
        if (!this.checkReactionRateLimit(client)) return

        const now = Date.now()
        this.sendToWatchParty(
          partyId,
          {
            type: "wp:reaction",
            partyId,
            id: `rx_${now}_${Math.random().toString(36).slice(2, 7)}`,
            emoji,
            senderUid: client.uid,
            senderName: sanitizeShortString(msg.senderName, 80) || "Друг",
            serverNowMs: now,
          },
          client.id
        )
        return
      }

      case "wp:leave": {
        const partyId = sanitizeSafeId(msg.partyId, 96)
        if (!partyId) return
        await this.removeSocketFromWatchParty(client, partyId, Boolean(msg.closeParty))
        return
      }

      case "wp:swipe:create": {
        const partyId = sanitizeSafeId(msg.partyId, 96)
        if (!partyId) return

        const existing = await this.loadWatchPartyRoom(partyId)
        if (!this.ensureClientAuthenticated(client)) return
        if (existing && existing.status === "active" && existing.hostUid !== client.uid) {
          this.sendJson(client, { type: "error", code: "forbidden_wp", message: "Swipe room already exists" })
          return
        }

        const category =
          msg.category === "movie" || msg.category === "tv" || msg.category === "anime"
            ? msg.category
            : "all"

        let deck = normalizeSwipeDeck(msg.deck, 24).filter(item => matchesSwipeCategory(item, category))
        if (deck.length < 4) {
          deck = this.appFetch
            ? await ensureWarmSwipeCandidates(this.appFetch, category, 20)
            : getWarmSwipeCandidates(category, 20)
        }
        if (!this.ensureClientAuthenticated(client)) return

        const now = Date.now()
        const guestUid = sanitizeSafeId(msg.guestUid, 128)
        const hostName = sanitizeShortString(msg.hostName, 80) || "Участник"
        const allowedUids = guestUid && guestUid !== client.uid ? [client.uid, guestUid] : [client.uid]

        const room: WatchPartyRoomState = {
          partyId,
          hostUid: client.uid,
          hostName,
          allowedUids,
          participantUids: [client.uid],
          mediaId: deck[0]?.id ?? "swipe_pending",
          mediaType: deck[0]?.mediaType ?? "movie",
          title: "Выбор фильма вдвоём",
          status: "active",
          createdAtMs: now,
          updatedAtMs: now,
          playback: {
            isPlaying: false,
            positionSec: 0,
            playbackRate: 1.0,
            actionType: "create",
            updatedByUid: client.uid,
            updatedByName: hostName,
            updatedAtMs: now,
            seq: 1,
          },
          swipe: {
            category,
            status: "voting",
            deck,
            votes: {},
            matchedMedia: null,
          },
        }

        await this.saveWatchPartyRoom(room)
        if (!this.ensureClientAuthenticated(client)) return
        if (client.watchPartyId && client.watchPartyId !== partyId) {
          await this.removeSocketFromWatchParty(client, client.watchPartyId, false)
          if (!this.ensureClientAuthenticated(client)) return
        }
        client.watchPartyId = partyId
        let socks = this.watchPartySockets.get(partyId)
        if (!socks) {
          socks = new Set()
          this.watchPartySockets.set(partyId, socks)
        }
        socks.add(client)

        this.sendJson(client, {
          type: "wp:swipe:state",
          partyId,
          hostUid: room.hostUid,
          participantUids: room.participantUids,
          swipe: room.swipe,
          serverNowMs: now,
        })

        if (guestUid && guestUid !== client.uid) {
          this.sendToUid(guestUid, {
            type: "wp:invite",
            partyId,
            fromUid: client.uid,
            fromName: hostName,
            mode: "swipe",
            mediaId: room.mediaId,
            mediaType: room.mediaType,
            title: "Выбор фильма вдвоём",
            serverNowMs: now,
          })
        }
        return
      }

      case "wp:swipe:join": {
        const partyId = sanitizeSafeId(msg.partyId, 96)
        if (!partyId) return
        const room = await this.loadWatchPartyRoom(partyId)
        if (!this.ensureClientAuthenticated(client)) return
        if (!room || !room.swipe) {
          this.sendJson(client, { type: "wp:not_found", partyId, serverNowMs: Date.now() })
          return
        }
        if (room.status === "closed") {
          this.sendJson(client, { type: "wp:closed", partyId, serverNowMs: Date.now() })
          return
        }

        const isAuthorized =
          room.hostUid === client.uid ||
          room.allowedUids.includes(client.uid) ||
          room.allowedUids.length <= 1
        if (!isAuthorized) {
          this.sendJson(client, { type: "error", code: "forbidden_wp", message: "Access denied" })
          return
        }

        if (!room.allowedUids.includes(client.uid)) room.allowedUids.push(client.uid)
        if (!room.participantUids.includes(client.uid)) room.participantUids.push(client.uid)
        room.updatedAtMs = Date.now()
        await this.saveWatchPartyRoom(room)
        if (!this.ensureClientAuthenticated(client)) return

        if (client.watchPartyId && client.watchPartyId !== partyId) {
          await this.removeSocketFromWatchParty(client, client.watchPartyId, false)
          if (!this.ensureClientAuthenticated(client)) return
        }
        client.watchPartyId = partyId
        let socks = this.watchPartySockets.get(partyId)
        if (!socks) {
          socks = new Set()
          this.watchPartySockets.set(partyId, socks)
        }
        socks.add(client)

        const now = Date.now()
        this.sendJson(client, {
          type: "wp:swipe:state",
          partyId,
          hostUid: room.hostUid,
          participantUids: room.participantUids,
          swipe: room.swipe,
          serverNowMs: now,
        })

        this.sendToWatchParty(
          partyId,
          {
            type: "wp:participant",
            partyId,
            uid: client.uid,
            action: "joined",
            participantUids: room.participantUids,
            serverNowMs: now,
          },
          client.id
        )
        return
      }

      case "wp:swipe:vote": {
        const partyId = sanitizeSafeId(msg.partyId, 96)
        const mediaId = sanitizeSafeId(msg.mediaId, 64)
        if (!partyId || !mediaId) return

        const room = await this.loadWatchPartyRoom(partyId)
        if (!this.ensureClientAuthenticated(client)) return
        if (!room || room.status === "closed" || !room.swipe) return
        if (!room.allowedUids.includes(client.uid) && room.hostUid !== client.uid) return
        if (room.swipe.status !== "voting") return

        const card = room.swipe.deck.find((item) => item.id === mediaId)
        if (!card) return

        const liked = Boolean(msg.liked)
        if (!room.swipe.votes[mediaId]) {
          room.swipe.votes[mediaId] = {}
        }
        room.swipe.votes[mediaId][client.uid] = liked
        room.updatedAtMs = Date.now()

        const likeCount = Object.values(room.swipe.votes[mediaId]).filter(Boolean).length
        const now = Date.now()

        if (liked && likeCount >= 2 && room.swipe.status === "voting") {
          room.swipe.status = "matched"
          room.swipe.matchedMedia = card
          room.mediaId = card.id
          room.mediaType = card.mediaType
          room.title = card.title
          room.posterUrl = card.posterUrl
          await this.saveWatchPartyRoom(room)
          if (!this.ensureClientAuthenticated(client)) return

          this.sendToWatchParty(partyId, {
            type: "wp:swipe:match",
            partyId,
            matchedMedia: card,
            serverNowMs: now,
          })
          return
        }

        await this.saveWatchPartyRoom(room)
        if (!this.ensureClientAuthenticated(client)) return
        const voterVotedCount = Object.values(room.swipe.votes).filter(
          (perMedia) => perMedia[client.uid] !== undefined
        ).length

        this.sendToWatchParty(
          partyId,
          {
            type: "wp:swipe:progress",
            partyId,
            voterUid: client.uid,
            mediaId,
            votedCount: voterVotedCount,
            totalDeck: room.swipe.deck.length,
            serverNowMs: now,
          },
          client.id
        )
        return
      }

      case "wp:swipe:reset": {
        const partyId = sanitizeSafeId(msg.partyId, 96)
        if (!partyId) return
        const room = await this.loadWatchPartyRoom(partyId)
        if (!this.ensureClientAuthenticated(client)) return
        if (!room || room.status === "closed" || !room.swipe) return
        if (!room.allowedUids.includes(client.uid) && room.hostUid !== client.uid) return

        if (client.watchPartyId && client.watchPartyId !== partyId) {
          await this.removeSocketFromWatchParty(client, client.watchPartyId, false)
          if (!this.ensureClientAuthenticated(client)) return
        }
        client.watchPartyId = partyId
        let socks = this.watchPartySockets.get(partyId)
        if (!socks) {
          socks = new Set()
          this.watchPartySockets.set(partyId, socks)
        }
        socks.add(client)
        if (!room.participantUids.includes(client.uid)) {
          room.participantUids.push(client.uid)
        }

        const category =
          msg.category === "movie" || msg.category === "tv" || msg.category === "anime" || msg.category === "all"
            ? msg.category
            : room.swipe.category

        let deck = this.appFetch
          ? await ensureWarmSwipeCandidates(this.appFetch, category, 20)
          : getWarmSwipeCandidates(category, 20)
        if (!this.ensureClientAuthenticated(client)) return
        if (deck.length < 4 && category === room.swipe.category) {
          const previous = room.swipe.deck.filter(item => matchesSwipeCategory(item, category))
          if (previous.length > deck.length) deck = previous.reverse()
        }

        const now = Date.now()
        room.swipe = {
          category,
          status: "voting",
          deck,
          votes: {},
          matchedMedia: null,
        }
        room.updatedAtMs = now
        await this.saveWatchPartyRoom(room)
        if (!this.ensureClientAuthenticated(client)) return

        this.sendToWatchParty(partyId, {
          type: "wp:swipe:state",
          partyId,
          hostUid: room.hostUid,
          participantUids: room.participantUids,
          swipe: room.swipe,
          serverNowMs: now,
        })
        return
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    for (const timer of this.offlineTimers.values()) {
      clearTimeout(timer)
    }
    this.offlineTimers.clear()

    for (const client of Array.from(this.clients)) {
      if (client.authDeadlineTimer) clearTimeout(client.authDeadlineTimer)
      client.authDeadlineTimer = null
      try {
        client.ws.close(1001, "Server restarting")
      } catch {
        client.ws.terminate()
      }
    }
    this.clients.clear()

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve())
    })
  }

  private async isChannelOwner(channelId: string, client: SocketState): Promise<boolean> {
    if (client.isAdmin) return true
    if (this.customVerifyChannelOwner) {
      return this.customVerifyChannelOwner(channelId, client.uid, client.isAdmin, client.idToken)
    }
    const cachedOwner = this.channelOwnerCache.get(channelId)
    if (cachedOwner !== undefined) {
      return cachedOwner === client.uid
    }
    if (process.env.FIREBASE_JWKS_URL) {
      return false
    }
    try {
      const url = `https://${config.firebaseProjectId}-default-rtdb.firebaseio.com/channels/${encodeURIComponent(
        channelId
      )}/ownerId.json?auth=${encodeURIComponent(client.idToken)}`
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(1500),
      })
      if (!res.ok) return false
      const ownerId = (await res.json().catch(() => null)) as unknown
      if (typeof ownerId !== "string" || !ownerId.trim()) return false
      this.channelOwnerCache.set(channelId, ownerId.trim())
      return ownerId.trim() === client.uid
    } catch {
      return false
    }
  }
}

let activeWsHub: SlooshWebSocketHub | null = null

export function setActiveWsHub(hub: SlooshWebSocketHub | null): void {
  activeWsHub = hub
}

export function getActiveWsHubStats(): WsHubStats | null {
  return activeWsHub ? activeWsHub.stats() : null
}
