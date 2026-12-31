import { parseMediaRouteId, requireKpIdentity } from "../services/typedKpIdentity"
import { Hono } from "hono"
import { config } from "../config"
import { BrandLogoBusy, brandLogoUrl, getBrandLogoPngOverride, parseBrandId, resolveBrandLogoPath, resolveBrandScope } from "../services/brands"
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
    tmdbId: s.tmdbCompanyId,
    logo: s.tmdbCompanyId ? brandLogoUrl("company", s.tmdbCompanyId) : null,
  }))

  const networks = config.studios.filter((s) => s.isNetwork).map((s) => ({
    id: s.id,
    name: s.name,
    slug: s.slug,
    type: "tv" as const,
    backdrop: null,
    tmdbId: s.tmdbNetworkId,
    logo: s.tmdbNetworkId ? brandLogoUrl("network", s.tmdbNetworkId) : null,
  }))

  const sections: CategorySectionDto[] = [
    { section: "Studios", items: studios },
    { section: "Networks", items: networks },
  ]

  return c.json({ status: "success", data: sections })
})

// Public image-only resolver. Redirect to existing immutable TMDB image proxy;
// metadata gets its own finite cache and no-logo result is not permanent.
categoriesRouter.get("/brand-logos/:kind/:id", async (c) => {
  const kind = c.req.param("kind")
  const id = parseBrandId(c.req.param("id"))
  if ((kind !== "company" && kind !== "network") || !id) {
    c.header("Cache-Control", "no-store")
    return c.text("Invalid brand", 400)
  }
  try {
    // Resolve the appearance before the theme-neutral TMDB path cache. The query
    // is part of the image URL; the v query parameter lets clients invalidate old
    // image caches. It is not a feature gate: every explicit appearance works.
    const override = getBrandLogoPngOverride(kind, id, c.req.query("appearance"))
    if (override) {
      return new Response(override.buffer as ArrayBuffer, {
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=3600, s-maxage=86400",
          "X-Content-Type-Options": "nosniff",
        },
      })
    }
    const path = await resolveBrandLogoPath(kind, id)
    if (!path) {
      c.header("Cache-Control", "public, max-age=300, s-maxage=3600")
      return c.text("Logo not found", 404)
    }
    c.header("Cache-Control", "public, max-age=3600, s-maxage=86400")
    return c.redirect(`/api/v1/images/tmdb/w500${path}`, 302)
  } catch (error) {
    c.header("Cache-Control", "no-store")
    if (error instanceof BrandLogoBusy) {
      c.header("Retry-After", "1")
      return c.text("Logo temporarily unavailable", 503)
    }
    return c.text("Logo temporarily unavailable", 502)
  }
})

// GET /api/v1/collection/:id
categoriesRouter.get("/collection/:id", async (c) => {
  const scope = resolveBrandScope(c.req.param("id"))
  if (!scope) return c.json({ status: "error", message: "Studio or collection not found" }, 404)
  const page = Math.min(Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1), 500)
  const cacheKey = `collection:${scope.kind}:${scope.id}:${page}`
  const cached = getCached<MediaResponse>(listCache, cacheKey)
  if (cached) {
    await fetchRemoteOverridesIfNeeded()
    return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(cached) })
  }
  try {
    const result = scope.kind === "network"
      ? await tmdb.getByNetwork(scope.id, page)
      : await tmdb.getByCompany(scope.id, page)
    setCached(listCache, cacheKey, result)
    await fetchRemoteOverridesIfNeeded()
    return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(result) })
  } catch (err: any) {
    return handleCategoryError(c, err)
  }
})

// GET /api/v1/media/:type/:id/related/studio
categoriesRouter.get("/media/:type/:id/related/studio", async (c) => {
  const type = c.req.param("type") === "tv" ? "tv" : "movie"
  const routeId = c.req.param("id")
  const parsedId = parseMediaRouteId(routeId)
  const page = Math.min(Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1), 500)

  if (isNaN(parsedId)) {
    return c.json({ status: "error", message: "Invalid ID" }, 400)
  }

  try {
    const id = routeId.startsWith("kp_") ? (await requireKpIdentity(parsedId, type)).tmdbId : parsedId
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
            tmdbId: firstNetwork.id,
            type: "tv",
            logo: brandLogoUrl("network", firstNetwork.id),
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
        tmdbId: companyId,
        type: "movie",
        logo: brandLogoUrl("company", companyId),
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
  const routeId = c.req.param("id")
  const parsedId = routeId.startsWith("kp_") ? parseMediaRouteId(routeId) : parseInt(routeId.replace(/^(tmdb_|movie_)/, ""), 10)
  if (isNaN(parsedId)) {
    return c.json({ status: "error", message: "Invalid movie ID" }, 400)
  }

  try {
    const id = routeId.startsWith("kp_") ? (await requireKpIdentity(parsedId, "movie")).tmdbId : parsedId
    const movie = await getCachedDetails(id, "movie")
    if (movie.collection) {
      return c.json({ status: "success", data: movie.collection })
    }
    return c.json({ status: "success", data: null })
  } catch (err: any) {
    return handleCategoryError(c, err)
  }
})
