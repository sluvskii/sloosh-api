import { Hono } from "hono"
import { resolveCollapsStream } from "../services/collaps"

export const streamsRouter = new Hono()

// GET /api/v1/streams/collaps & /api/v2/streams/collaps
streamsRouter.get("/streams/collaps", async (c) => {
  const kpQuery = c.req.query("kp") || c.req.query("kpId")
  const kpId = kpQuery ? parseInt(kpQuery, 10) : null
  const imdbId = c.req.query("imdb") || c.req.query("imdbId") || null
  const title = c.req.query("title") || null
  const typeParam = c.req.query("type")
  const isTvParam = c.req.query("isTv")

  let isTv: boolean | null = null
  if (isTvParam !== undefined) {
    isTv = isTvParam === "true" || isTvParam === "1"
  } else if (typeParam) {
    isTv = typeParam.toLowerCase() === "tv"
  }

  if ((!kpId || isNaN(kpId) || kpId <= 0) && !imdbId) {
    return c.json({ status: "error", message: "Не указан kpId или imdbId" }, 400)
  }

  try {
    const stream = await resolveCollapsStream({
      kpId: kpId && !isNaN(kpId) ? kpId : null,
      imdbId,
      title,
      isTv,
    })

    if (!stream) {
      return c.json({ status: "error", message: "Поток не найден" }, 404)
    }

    c.header("Cache-Control", "public, max-age=300, s-maxage=1800, stale-while-revalidate=3600")
    return c.json({ status: "success", data: stream })
  } catch (err: any) {
    return c.json({ status: "error", message: err?.message || "Ошибка получения потока" }, 500)
  }
})
