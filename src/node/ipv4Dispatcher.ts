import dns from "node:dns"
import { Agent, fetch as undiciFetch, setGlobalDispatcher } from "undici"

interface CachedDnsEntry {
  addresses: Array<{ address: string; family: 4 }>
  expiresAt: number
  cursor: number
}

export interface Ipv4DispatcherHandle {
  agent: Agent
  close: () => Promise<void>
  clearDnsCache: () => void
  stats: () => { cachedHosts: number }
}

const DEFAULT_DNS_TTL_MS = 60_000

/**
 * Creates an Undici Agent locked strictly to IPv4 (`family: 4`) with an in-memory
 * single-flight DNS cache and 60s HTTP keep-alive pooling.
 *
 * Why this matters on Alpine Linux (`musl`) inside Docker on IPv4-only VPS hosts:
 * default `getaddrinfo(..., family=0)` issues parallel A + AAAA UDP queries over
 * a single socket to Docker's 127.0.0.11 resolver. Under burst traffic (10+ posters
 * at once), dropped AAAA replies cause 5-second stalls and `EAI_AGAIN` errors.
 * Querying `family: 4` exclusively and caching answers for 60s eliminates both.
 */
export function createIpv4CachedAgent(options?: {
  dnsTtlMs?: number
  keepAliveTimeoutMs?: number
  maxConnectionsPerOrigin?: number
  lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: 4 }>>
}): Ipv4DispatcherHandle {
  const dnsTtlMs = options?.dnsTtlMs ?? DEFAULT_DNS_TTL_MS
  const cache = new Map<string, CachedDnsEntry>()
  const inFlight = new Map<string, Promise<Array<{ address: string; family: 4 }>>>()

  const rawLookup =
    options?.lookupFn ??
    (async (hostname: string): Promise<Array<{ address: string; family: 4 }>> => {
      const results = await dns.promises.lookup(hostname, { family: 4, all: true })
      return results.map((r) => ({ address: r.address, family: 4 as const }))
    })

  async function resolveIpv4(hostname: string): Promise<Array<{ address: string; family: 4 }>> {
    const key = hostname.toLowerCase()
    const now = Date.now()
    const cached = cache.get(key)
    if (cached && now < cached.expiresAt && cached.addresses.length > 0) {
      return cached.addresses
    }

    let pending = inFlight.get(key)
    if (!pending) {
      pending = rawLookup(hostname)
        .then((addresses) => {
          if (addresses.length > 0) {
            cache.set(key, {
              addresses,
              expiresAt: Date.now() + dnsTtlMs,
              cursor: 0,
            })
            return addresses
          }
          if (cached && cached.addresses.length > 0) {
            return cached.addresses
          }
          throw new Error(`No IPv4 addresses resolved for ${hostname}`)
        })
        .catch((err) => {
          // Stale-if-error DNS fallback keeps requests flowing during transient resolver hiccups
          if (cached && cached.addresses.length > 0) {
            return cached.addresses
          }
          throw err
        })
        .finally(() => {
          inFlight.delete(key)
        })
      inFlight.set(key, pending)
    }
    return pending
  }

  const customLookup = (
    hostname: string,
    opts: any,
    callback: (err: NodeJS.ErrnoException | null, address: any, family?: number) => void
  ) => {
    const cb = typeof opts === "function" ? opts : callback
    const lookupOpts = typeof opts === "object" && opts !== null ? opts : {}

    resolveIpv4(hostname)
      .then((addresses) => {
        if (lookupOpts.all) {
          cb(null, addresses.map((a) => ({ address: a.address, family: 4 })))
          return
        }
        const entry = cache.get(hostname.toLowerCase())
        const idx = entry ? entry.cursor++ % addresses.length : 0
        cb(null, addresses[idx].address, 4)
      })
      .catch((err) => {
        cb(err as NodeJS.ErrnoException, undefined)
      })
  }

  const agent = new Agent({
    keepAliveTimeout: options?.keepAliveTimeoutMs ?? 60_000,
    keepAliveMaxTimeout: 120_000,
    connections: options?.maxConnectionsPerOrigin ?? 32,
    pipelining: 1,
    connect: {
      family: 4,
      timeout: 5_000,
      lookup: customLookup as any,
    },
  })

  return {
    agent,
    async close() {
      await agent.close()
    },
    clearDnsCache() {
      cache.clear()
    },
    stats() {
      return { cachedHosts: cache.size }
    },
  }
}

export function installGlobalIpv4Fetch(handle: Ipv4DispatcherHandle): void {
  setGlobalDispatcher(handle.agent)
  globalThis.fetch = ((input: any, init?: any) => {
    const mergedInit = init ? { ...init, dispatcher: handle.agent } : { dispatcher: handle.agent }
    return undiciFetch(input, mergedInit)
  }) as unknown as typeof fetch
}
