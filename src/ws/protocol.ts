import type { SwipeMovieCandidate } from "../services/prewarmer"

export type PresenceStatusPayload = {
  uid: string
  isOnline: boolean
  lastSeenMs: number
}

export type WatchPartyPlaybackAction =
  | "create"
  | "play"
  | "pause"
  | "seek"
  | "rate"
  | "episode"
  | "voiceover"
  | "switch_media"
  | "heartbeat"

export interface WatchPartyPlaybackState {
  isPlaying: boolean
  positionSec: number
  playbackRate: number
  actionType: WatchPartyPlaybackAction
  updatedByUid: string
  updatedByName: string
  updatedAtMs: number
  scheduledStartMs?: number
  seq: number
}

export interface WatchPartySwipeState {
  category: "all" | "movie" | "tv" | "anime"
  status: "voting" | "matched"
  deck: SwipeMovieCandidate[]
  votes: Record<string, Record<string, boolean>>
  matchedMedia: SwipeMovieCandidate | null
  launchedPartyId?: string
}

export interface WatchPartyRoomState {
  partyId: string
  hostUid: string
  hostName: string
  allowedUids: string[]
  participantUids: string[]
  mediaId: string
  mediaType: "movie" | "tv"
  title: string
  posterUrl?: string
  season?: number
  episode?: number
  translationName?: string
  streamSource?: "source1" | "source2"
  status: "active" | "closed"
  createdAtMs: number
  updatedAtMs: number
  playback: WatchPartyPlaybackState
  swipe?: WatchPartySwipeState
}

export type WsInboundMessage =
  | { type: "ping"; clientTsMs?: number }
  | { type: "auth:refresh"; token: string }
  | { type: "presence:subscribe"; uids: string[] }
  | { type: "presence:query"; uids: string[] }
  | { type: "chat:typing"; chatId: string; peerUid: string; isTyping: boolean }
  | {
      type: "chat:event"
      chatId: string
      peerUid: string
      action: "message" | "edit" | "delete" | "reaction" | "read"
      messageId?: string
      message?: Record<string, unknown>
      reactions?: Record<string, string>
      emoji?: string
      readUpToMs?: number
      conversationPreview?: string
    }
  | { type: "channel:subscribe"; channelIds: string[] }
  | {
      type: "channel:event"
      channelId: string
      action: "post" | "edit" | "delete" | "pin" | "reaction"
      postId: string
      post?: Record<string, unknown>
      emoji?: string
    }
  | {
      type: "wp:create"
      partyId: string
      guestUid?: string
      swipePartyId?: string
      hostName?: string
      mediaId: string
      mediaType?: "movie" | "tv"
      title: string
      posterUrl?: string
      season?: number
      episode?: number
      translationName?: string
      streamSource?: "source1" | "source2"
      positionSec?: number
      isPlaying?: boolean
      playbackRate?: number
    }
  | { type: "wp:join"; partyId: string; displayName?: string }
  | {
      type: "wp:sync"
      partyId: string
      actionType: WatchPartyPlaybackAction
      isPlaying: boolean
      positionSec: number
      playbackRate?: number
      scheduledStartMs?: number
      season?: number
      episode?: number
      translationName?: string
      streamSource?: "source1" | "source2"
      mediaId?: string
      mediaType?: "movie" | "tv"
      title?: string
      posterUrl?: string
      actorName?: string
    }
  | { type: "wp:reaction"; partyId: string; emoji: string; senderName?: string }
  | { type: "wp:leave"; partyId: string; closeParty?: boolean }
  | {
      type: "wp:swipe:create"
      partyId: string
      guestUid?: string
      hostName?: string
      category?: "all" | "movie" | "tv" | "anime"
      deck?: SwipeMovieCandidate[]
    }
  | { type: "wp:swipe:join"; partyId: string }
  | { type: "wp:swipe:vote"; partyId: string; mediaId: string; liked: boolean }
  | { type: "wp:swipe:reset"; partyId: string; category?: "all" | "movie" | "tv" | "anime" }

export function sanitizeSafeId(raw: unknown, maxLen = 96): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > maxLen) return null
  if (!/^[a-zA-Z0-9_.:-]+$/.test(trimmed)) return null
  return trimmed
}

export function sanitizeShortString(raw: unknown, maxLen = 180): string | undefined {
  if (typeof raw !== "string") return undefined
  const cleaned = raw.replace(/[\r\n\t\x00-\x1f]/g, " ").trim()
  if (!cleaned) return undefined
  return cleaned.slice(0, maxLen)
}

export function sanitizeReactionEmoji(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const cleaned = raw.replace(/[\r\n\t\x00-\x1f\s]/g, "").trim()
  if (!cleaned || cleaned.length > 16) return null
  return cleaned
}

export function isValidDmChatId(chatId: string, uidA: string, uidB: string): boolean {
  if (!chatId || !uidA || !uidB) return false
  const expected = [uidA, uidB].sort().join("_")
  return chatId === expected
}

export function normalizeSwipeDeck(rawDeck: unknown, maxItems = 24): SwipeMovieCandidate[] {
  if (!Array.isArray(rawDeck)) return []
  const result: SwipeMovieCandidate[] = []
  const seen = new Set<string>()
  for (const item of rawDeck) {
    if (!item || typeof item !== "object") continue
    const obj = item as Record<string, unknown>
    const id = sanitizeSafeId(obj.id, 64)
    const title = sanitizeShortString(obj.title, 140)
    if (!id || !title || seen.has(id)) continue
    seen.add(id)
    const mediaType: "movie" | "tv" = obj.mediaType === "tv" ? "tv" : "movie"
    const yearNum = typeof obj.year === "number" && Number.isFinite(obj.year) ? Math.floor(obj.year) : undefined
    const ratingNum =
      typeof obj.rating === "number" && Number.isFinite(obj.rating)
        ? Math.round(obj.rating * 10) / 10
        : undefined
    result.push({
      id,
      mediaType,
      title,
      originalTitle: sanitizeShortString(obj.originalTitle, 140),
      posterUrl: typeof obj.posterUrl === "string" && obj.posterUrl.startsWith("http") ? obj.posterUrl.slice(0, 500) : undefined,
      backdropUrl:
        typeof obj.backdropUrl === "string" && obj.backdropUrl.startsWith("http")
          ? obj.backdropUrl.slice(0, 500)
          : undefined,
      year: yearNum && yearNum > 1900 && yearNum <= 2100 ? yearNum : undefined,
      rating: ratingNum && ratingNum > 0 && ratingNum <= 10 ? ratingNum : undefined,
      genres: Array.isArray(obj.genres)
        ? obj.genres
            .map((g) => sanitizeShortString(g, 40))
            .filter((g): g is string => Boolean(g))
            .slice(0, 4)
        : undefined,
      overview: sanitizeShortString(obj.overview, 220),
    })
    if (result.length >= maxItems) break
  }
  return result
}
