import { isLegacyStreamTokenDistributionDisabled } from "./ops/stream-token-policy"

export const config = {
  port: parseInt(process.env.PORT || "3000", 10),
  firebaseProjectId: (process.env.FIREBASE_PROJECT_ID || "sloosh-77434").trim(),
  // UIDs allowed to call admin endpoints (CSV). Verified against the Firebase JWT `sub` claim.
  adminUids: (process.env.ADMIN_UIDS || "")
    .split(",")
    .map((u: string) => u.trim())
    .filter(Boolean) as string[],
  tmdb: {
    baseUrl: "https://api.themoviedb.org/3",
    imageBaseUrl: process.env.IMAGES_BASE_URL || "https://api.slooshapp.ru/api/v1/images/tmdb",
    token: process.env.TMDB_TOKEN || "",
    defaultLanguage: process.env.DEFAULT_LANGUAGE || "ru-RU",
  },
  alloha: {
    baseUrl: "https://api.alloha.tv",
    // Set DISABLE_CLIENT_STREAM_TOKENS=true in Vercel env after clients migrate to /api/v1/streams/alloha
    disableClientTokenDistribution: isLegacyStreamTokenDistributionDisabled(process.env.DISABLE_CLIENT_STREAM_TOKENS),
    token: (process.env.ALLOHA_TOKEN || "").trim(),
    get backupTokens(): string[] {
      const fromComma = (process.env.ALLOHA_BACKUP_TOKENS || "")
        .split(",")
        .map((t: string) => t.trim())
        .filter(Boolean)

      const individual: string[] = []
      for (let i = 1; i <= 10; i++) {
        const b = process.env[`ALLOHA_BACKUP_TOKEN_${i}`]?.trim()
        if (b) individual.push(b)
        const t = process.env[`ALLOHA_TOKEN_${i}`]?.trim()
        if (t && i > 1) individual.push(t) // TOKEN_1 is primary
      }

      return Array.from(new Set([...fromComma, ...individual]))
    },
    get allTokens(): string[] {
      // Check if all tokens were provided in a single comma-separated variable ALLOHA_TOKENS
      const fromAll = (process.env.ALLOHA_TOKENS || "")
        .split(",")
        .map((t: string) => t.trim())
        .filter(Boolean)

      const primary = (process.env.ALLOHA_TOKEN || process.env.ALLOHA_TOKEN_1 || fromAll[0] || "").trim()
      const list = [primary, ...fromAll.slice(1), ...this.backupTokens].filter(Boolean)
      return Array.from(new Set(list))
    }
  },
  studios: [
    { id: "marvel", name: "Marvel", slug: "marvel", tmdbCompanyId: 420, isNetwork: false },
    { id: "dc", name: "DC", slug: "dc", tmdbCompanyId: 128064, isNetwork: false },
    { id: "a24", name: "A24", slug: "a24", tmdbCompanyId: 41077, isNetwork: false },
    { id: "pixar", name: "Pixar", slug: "pixar", tmdbCompanyId: 3, isNetwork: false },
    { id: "disney", name: "Disney", slug: "disney", tmdbCompanyId: 2, isNetwork: false },
    { id: "warner-bros", name: "Warner Bros.", slug: "warner-bros", tmdbCompanyId: 174, isNetwork: false },
    { id: "universal", name: "Universal", slug: "universal", tmdbCompanyId: 33, isNetwork: false },
    { id: "paramount", name: "Paramount", slug: "paramount", tmdbCompanyId: 4, isNetwork: false },
    { id: "20th-century-studios", name: "20th Century", slug: "20th-century-studios", tmdbCompanyId: 127928, isNetwork: false },
    { id: "sony-pictures", name: "Sony Pictures", slug: "sony-pictures", tmdbCompanyId: 34, isNetwork: false, aliases: ["sony"] },
    { id: "dreamworks", name: "DreamWorks", slug: "dreamworks", tmdbCompanyId: 521, isNetwork: false },
    { id: "legendary", name: "Legendary Pictures", slug: "legendary", tmdbCompanyId: 923, isNetwork: false },
    { id: "lionsgate", name: "Lionsgate", slug: "lionsgate", tmdbCompanyId: 1632, isNetwork: false },
    { id: "lucasfilm", name: "Lucasfilm", slug: "lucasfilm", tmdbCompanyId: 1, isNetwork: false },
    { id: "new-line-cinema", name: "New Line Cinema", slug: "new-line-cinema", tmdbCompanyId: 12, isNetwork: false },
    { id: "illumination", name: "Illumination", slug: "illumination", tmdbCompanyId: 6704, isNetwork: false },
    { id: "studio-ghibli", name: "Studio Ghibli", slug: "studio-ghibli", tmdbCompanyId: 10342, isNetwork: false },
    { id: "searchlight-pictures", name: "Searchlight Pictures", slug: "searchlight-pictures", tmdbCompanyId: 127929, isNetwork: false },
    { id: "blumhouse", name: "Blumhouse", slug: "blumhouse", tmdbCompanyId: 3172, isNetwork: false },
    { id: "netflix", name: "Netflix", slug: "netflix", tmdbNetworkId: 213, isNetwork: true },
    { id: "hbo", name: "HBO", slug: "hbo", tmdbNetworkId: 49, isNetwork: true },
    { id: "apple-tv-plus", name: "Apple TV+", slug: "apple-tv-plus", tmdbNetworkId: 2552, isNetwork: true, aliases: ["apple-tv"] },
    { id: "prime-video", name: "Prime Video", slug: "prime-video", tmdbNetworkId: 1024, isNetwork: true, aliases: ["amazon"] },
    { id: "cartoon-network", name: "Cartoon Network", slug: "cartoon-network", tmdbNetworkId: 56, isNetwork: true },
    { id: "adult-swim", name: "Adult Swim", slug: "adult-swim", tmdbNetworkId: 80, isNetwork: true },
    { id: "disney-plus", name: "Disney+", slug: "disney-plus", tmdbNetworkId: 2739, isNetwork: true },
    { id: "hbo-max", name: "HBO Max", slug: "hbo-max", tmdbNetworkId: 3186, isNetwork: true },
    { id: "hulu", name: "Hulu", slug: "hulu", tmdbNetworkId: 453, isNetwork: true },
    { id: "paramount-plus", name: "Paramount+", slug: "paramount-plus", tmdbNetworkId: 4330, isNetwork: true },
    { id: "peacock", name: "Peacock", slug: "peacock", tmdbNetworkId: 3353, isNetwork: true },
    { id: "crunchyroll", name: "Crunchyroll", slug: "crunchyroll", tmdbNetworkId: 1112, isNetwork: true },
  ]
}
