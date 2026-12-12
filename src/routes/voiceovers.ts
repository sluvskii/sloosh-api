import { Hono } from "hono"
import {
  getVoiceoverStats,
  recordVoiceoverVote,
  sanitizeMediaKey,
  type VoiceoverStatsPayload,
  type VoiceoverVoteMode,
} from "../services/voiceovers"

type AuthVariables = {
  authUser?: { sub?: string }
  authToken?: string
}

const voiceoversRouter = new Hono<{ Variables: AuthVariables }>()

// GET /voiceovers/stats/batch?keys=kp_1,kp_2 (must be registered BEFORE :mediaKey)
voiceoversRouter.get("/voiceovers/stats/batch", async (c) => {
  const rawKeys = (c.req.query("keys") || "").trim()
  if (!rawKeys) {
    return c.json({ status: "success", data: {} })
  }

  const keys = Array.from(
    new Set(
      rawKeys
        .split(",")
        .map((k) => sanitizeMediaKey(k))
        .filter((k): k is string => k !== null)
    )
  ).slice(0, 15)

  const authToken = c.get("authToken") as string | undefined
  const entries = await Promise.all(
    keys.map(async (key) => [key, await getVoiceoverStats(key, authToken)] as const)
  )

  const data: Record<string, VoiceoverStatsPayload> = {}
  for (const [key, stats] of entries) {
    if (stats) {
      data[key] = stats
    }
  }

  c.header("Cache-Control", "private, max-age=15")
  return c.json({ status: "success", data })
})

// GET /voiceovers/stats/:mediaKey
voiceoversRouter.get("/voiceovers/stats/:mediaKey", async (c) => {
  const mediaKey = sanitizeMediaKey(c.req.param("mediaKey") || "")
  if (!mediaKey) {
    return c.json({ status: "error", message: "Invalid mediaKey" }, 400)
  }

  const authToken = c.get("authToken") as string | undefined
  const stats = await getVoiceoverStats(mediaKey, authToken)
  if (!stats) {
    return c.json({ status: "error", message: "Invalid mediaKey" }, 400)
  }

  c.header("Cache-Control", "private, max-age=15")
  return c.json({ status: "success", data: stats })
})

// POST /voiceovers/vote
voiceoversRouter.post("/voiceovers/vote", async (c) => {
  const authUser = c.get("authUser") as { sub?: string } | undefined
  const authToken = c.get("authToken") as string | undefined
  const uid = typeof authUser?.sub === "string" ? authUser.sub.trim() : ""
  if (!uid) {
    return c.json({ status: "error", message: "Unauthorized" }, 401)
  }

  let body: any
  try {
    body = await c.req.json()
  } catch {
    return c.json({ status: "error", message: "Invalid JSON body" }, 400)
  }

  const mediaKey = typeof body?.mediaKey === "string" ? body.mediaKey : ""
  const voiceName = typeof body?.voiceName === "string" ? body.voiceName : ""
  const mode: VoiceoverVoteMode = body?.mode === "explicit" ? "explicit" : "auto"

  const stats = await recordVoiceoverVote({
    mediaKey,
    voiceName,
    uid,
    mode,
    idToken: authToken,
  })

  if (!stats) {
    return c.json(
      { status: "error", message: "Invalid mediaKey or voiceName" },
      400
    )
  }

  c.header("Cache-Control", "private, no-store")
  return c.json({ status: "success", data: stats })
})

export default voiceoversRouter
