import { Hono } from "hono"
import { COLLAPS_SCRAPER_CODE, COLLAPS_SCRAPER_VERSION } from "../scrapers/collapsCode"

export const scrapersRouter = new Hono()

// GET /api/v1/scrapers (manifest of all available scrapers)
scrapersRouter.get("/", (c) => {
  c.header("Cache-Control", "public, max-age=300, s-maxage=600")
  return c.json({
    status: "success",
    data: {
      scrapers: [
        {
          id: "collaps",
          name: "Collaps Scraper",
          version: COLLAPS_SCRAPER_VERSION,
          url: "/api/v1/scrapers/collaps.js",
          jsonUrl: "/api/v1/scrapers/collaps",
        },
      ],
    },
  })
})

// GET /api/v1/scrapers/collaps (JSON envelope with code and version for mobile clients)
scrapersRouter.get("/collaps", (c) => {
  c.header("Cache-Control", "public, max-age=1800, s-maxage=3600")
  return c.json({
    status: "success",
    data: {
      id: "collaps",
      version: COLLAPS_SCRAPER_VERSION,
      code: COLLAPS_SCRAPER_CODE,
    },
  })
})

// GET /api/v1/scrapers/collaps.js (Raw JavaScript module)
scrapersRouter.get("/collaps.js", (c) => {
  c.header("Content-Type", "application/javascript; charset=utf-8")
  c.header("Cache-Control", "public, max-age=1800, s-maxage=3600")
  return c.text(COLLAPS_SCRAPER_CODE)
})
