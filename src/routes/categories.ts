import { Hono } from "hono"
import { config } from "../config"
import { tmdb, TmdbHttpError } from "../services/tmdb"
import { listCache, detailsCache, getCached, setCached } from "../services/cache"
import { applyOverridesToMediaResponseCopy, fetchRemoteOverridesIfNeeded } from "../services/overrides"
import type { CategorySectionDto, MediaDetailsDto, MediaResponse } from "../types/models"

export const categoriesRouter = new Hono()

function handleCategoryError(c: any, err: any) {
  if (err instanceof TmdbHttpError && err.status === 404) {
    return c.json({ status: "error", message: "Медиа или ресурс не найден" }, 404)
  }
  const aborted = err?.name === "AbortError" || err?.name === "TimeoutError"
  if (aborted) {
    return c.json({ status: "error", message: "Каталог не ответил вовремя. Повторите запрос." }, 504)
  }
  if (err instanceof TmdbHttpError) {
    return c.json({ status: "error", message: "Каталог временно недоступен. Повторите запрос." }, 502)
  }
  console.error("[CategoriesRoute] Unexpected error:", err)
  return c.json({ status: "error", message: "Каталог временно недоступен" }, 500)
}

async function getCachedDetails(id: number, type: "movie" | "tv"): Promise<MediaDetailsDto> {
  const key = `${type}:v6:${id}`
  const cached = getCached<MediaDetailsDto>(detailsCache, key)
  if (cached) return cached
  const details = type === "tv" ? await tmdb.getTvDetails(id) : await tmdb.getMovieDetails(id)
  setCached(detailsCache, key, details)
  return details
}

// GET /api/v1/categories
categoriesRouter.get("/categories", (c) => {
  const studios = config.studios.filter((s) => !s.isNetwork).map((s) => ({
    id: s.id,
    name: s.name,
    slug: s.slug,
    type: "movie" as const,
    backdrop: null,
  }))

  const networks = config.studios.filter((s) => s.isNetwork).map((s) => ({
    id: s.id,
    name: s.name,
    slug: s.slug,
    type: "tv" as const,
    backdrop: null,
  }))

  const sections: CategorySectionDto[] = [
    { section: "Studios", items: studios },
    { section: "Networks", items: networks },
  ]

  return c.json({ status: "success", data: sections })
})

// GET /api/v1/collection/:id
categoriesRouter.get("/collection/:id", async (c) => {
  const idOrSlug = c.req.param("id").toLowerCase()
  const page = Math.min(Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1), 500)

  const studio = config.studios.find((s) => s.id === idOrSlug || s.slug === idOrSlug || String(s.tmdbCompanyId) === idOrSlug || String(s.tmdbNetworkId) === idOrSlug)

  if (studio) {
    const cacheKey = `collection:${studio.id}:${page}`
    const cached = getCached<MediaResponse>(listCache, cacheKey)
    if (cached) {
      await fetchRemoteOverridesIfNeeded()
      return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(cached) })
    }

    try {
      let result: MediaResponse
      if (studio.isNetwork && studio.tmdbNetworkId) {
        result = await tmdb.getByNetwork(studio.tmdbNetworkId, page)
      } else if (studio.tmdbCompanyId) {
        result = await tmdb.getByCompany(studio.tmdbCompanyId, page)
      } else {
        result = { results: [], items: [], page: 1, total_pages: 1, total_results: 0 }
      }

      setCached(listCache, cacheKey, result)
      await fetchRemoteOverridesIfNeeded()
      return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(result) })
    } catch (err: any) {
      return handleCategoryError(c, err)
    }
  }

  // If numeric ID and not in studios list, check if it's a numeric company ID
  const numId = parseInt(idOrSlug, 10)
  if (!isNaN(numId) && numId > 0) {
    const cacheKey = `collection:company:${numId}:${page}`
    const cached = getCached<MediaResponse>(listCache, cacheKey)
    if (cached) {
      await fetchRemoteOverridesIfNeeded()
      return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(cached) })
    }
    try {
      const result = await tmdb.getByCompany(numId, page)
      setCached(listCache, cacheKey, result)
      await fetchRemoteOverridesIfNeeded()
      return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(result) })
    } catch (err: any) {
      return handleCategoryError(c, err)
    }
  }

  return c.json({ status: "error", message: `Studio or collection '${idOrSlug}' not found` }, 404)
})

// GET /api/v1/media/:type/:id/related/studio
categoriesRouter.get("/media/:type/:id/related/studio", async (c) => {
  const type = c.req.param("type") === "tv" ? "tv" : "movie"
  const rawId = c.req.param("id").replace(/^(tmdb_|kp_|tv_|movie_)/, "")
  const id = parseInt(rawId, 10)
  const page = Math.min(Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1), 500)

  if (isNaN(id)) {
    return c.json({ status: "error", message: "Invalid ID" }, 400)
  }

  try {
    let companyId: number | null = null
    let companyName = ""

    if (type === "tv") {
      const tv = await getCachedDetails(id, "tv")
      const firstNetwork = tv.networks?.[0]
      if (firstNetwork) {
        const netKey = `related:net:${firstNetwork.id}:${page}`
        let response = getCached<MediaResponse>(listCache, netKey)
        if (!response) {
          response = await tmdb.getByNetwork(firstNetwork.id, page)
          setCached(listCache, netKey, response)
        }
        await fetchRemoteOverridesIfNeeded()
        const withOverrides = applyOverridesToMediaResponseCopy(response)
        const otherItems = withOverrides.results.filter((item) => item.id !== String(id))
        return c.json({
          status: "success",
          data: {
            results: otherItems,
            items: otherItems,
            label: firstNetwork.name,
            page: response.page,
            totalPages: response.total_pages,
            total_pages: response.total_pages,
            totalResults: otherItems.length,
            total_results: otherItems.length,
          }
        })
      }
    } else {
      const movie = await getCachedDetails(id, "movie")
      const firstCompany = movie.productionCompanies?.[0]
      if (firstCompany) {
        companyId = firstCompany.id
        companyName = firstCompany.name
      }
    }

    if (!companyId) {
      return c.json({ status: "success", data: { results: [], items: [], label: "", page: 1, total_pages: 1, total_results: 0 } })
    }

    const compKey = `related:comp:${companyId}:${page}`
    let response = getCached<MediaResponse>(listCache, compKey)
    if (!response) {
      response = await tmdb.getByCompany(companyId, page)
      setCached(listCache, compKey, response)
    }
    await fetchRemoteOverridesIfNeeded()
    const withOverrides = applyOverridesToMediaResponseCopy(response)
    const otherItems = withOverrides.results.filter((item) => item.id !== String(id))

    return c.json({
      status: "success",
      data: {
        results: otherItems,
        items: otherItems,
        label: companyName,
        page: response.page,
        totalPages: response.total_pages,
        total_pages: response.total_pages,
        totalResults: otherItems.length,
        total_results: otherItems.length,
      }
    })
  } catch (err: any) {
    return handleCategoryError(c, err)
  }
})

// GET /api/v1/media/movie/:id/collection
categoriesRouter.get("/media/movie/:id/collection", async (c) => {
  const rawId = c.req.param("id").replace(/^(tmdb_|kp_|movie_)/, "")
  const id = parseInt(rawId, 10)
  if (isNaN(id)) {
    return c.json({ status: "error", message: "Invalid movie ID" }, 400)
  }

  try {
    const movie = await getCachedDetails(id, "movie")
    if (movie.collection) {
      return c.json({ status: "success", data: movie.collection })
    }
    return c.json({ status: "success", data: null })
  } catch (err: any) {
    return handleCategoryError(c, err)
  }
})
