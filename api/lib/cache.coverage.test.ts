/**
 * Coverage suite for api/lib/cache.ts — the branches cache.test.ts leaves
 * uncovered: the Redis backend (client lifecycle, get/set/del, SCAN-paginated
 * delPattern with prefix→glob normalization), the getCache() backend switch,
 * fetchWithSWR (thundering-herd dedup + non-cachable results), the module's
 * periodic cleanup, and the cache-invalidation helpers.
 *
 * cacheInstance is a module singleton → every test resets the registry and
 * re-imports "./cache" dynamically (vi.resetModules), the same pattern
 * chatbot.test.ts uses for its own mutable module state. The ioredis default
 * export is mocked; NO real network is touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const envState = vi.hoisted(() => ({ REDIS_URL: "" as string | undefined }));
vi.mock("./env", () => ({ env: envState }));

/** Mock ioredis default export — each importCache() wires the wanted client. */
const RedisCtor = vi.hoisted(() => vi.fn());
vi.mock("ioredis", () => ({ default: RedisCtor }));

interface FakeRedis {
  on: (event: string, cb: (arg?: Error) => void) => FakeRedis;
  connect: () => Promise<void>;
  get: (key: string) => Promise<string | null>;
  set: (...args: unknown[]) => Promise<void>;
  del: (...keys: string[]) => Promise<number>;
  scan: (...args: unknown[]) => Promise<[string, string[]]>;
  /** Fire one of the event handlers the module registered. */
  emit: (event: string, arg?: Error) => void;
}

function makeRedisClient(overrides: Partial<FakeRedis> = {}): FakeRedis {
  const handlers = new Map<string, (arg?: Error) => void>();
  const client = {
    on: vi.fn((event: string, cb: (arg?: Error) => void) => {
      handlers.set(event, cb);
      return client;
    }),
    connect: vi.fn(async () => {
      // Real ioredis fires the connect event once the handshake completes —
      // the module flips its `connected` flag on THAT event, not the call.
      client.emit("connect");
    }),
    get: vi.fn(
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake ioredis signature parity
      async (_key: string) => null as string | null,
    ),
    set: vi.fn(
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake ioredis signature parity
      async (..._args: unknown[]) => {},
    ),
    del: vi.fn(async (...keys: string[]) => keys.length),
    scan: vi.fn(
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- fake ioredis signature parity
      async (..._args: unknown[]) => ["0", [] as string[]] as [string, string[]],
    ),
    emit(event: string, arg?: Error) {
      handlers.get(event)?.(arg);
    },
  };
  // Overridden methods stay spies so call assertions keep working.
  for (const [key, value] of Object.entries(overrides)) {
    if (key === "emit") continue;
    (client as unknown as Record<string, unknown>)[key] = vi.fn(value as (...args: never[]) => unknown);
  }
  return client as unknown as FakeRedis;
}

/** A constructible (non-arrow) implementation so `new Redis(url, opts)` yields the stub. */
function returnsClient(client: FakeRedis): () => FakeRedis {
  return function () {
    return client;
  };
}

type CacheModule = typeof import("./cache");

async function importCache(): Promise<CacheModule> {
  return await import("./cache");
}

describe("getCache() backend switch", () => {
  beforeEach(() => {
    vi.resetModules();
    RedisCtor.mockReset();
    envState.REDIS_URL = "";
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("falls back to the in-memory LRU when REDIS_URL is unset", async () => {
    const { getCache } = await importCache();
    const cache = getCache();
    await cache.set("mode:key", "memory", 60);
    expect(await cache.get("mode:key")).toBe("memory");
    expect(RedisCtor).not.toHaveBeenCalled();
  });

  it("treats the redis://localhost:6379 placeholder as no-Redis (memory mode)", async () => {
    envState.REDIS_URL = "redis://localhost:6379";
    const { getCache } = await importCache();
    getCache();
    expect(RedisCtor).not.toHaveBeenCalled();
  });

  it("treats a ≤20-char REDIS_URL as no-Redis (memory mode)", async () => {
    envState.REDIS_URL = "redis://tiny:1";
    const { getCache } = await importCache();
    getCache();
    expect(RedisCtor).not.toHaveBeenCalled();
  });

  it("selects the Redis backend for a real URL and reuses the singleton client", async () => {
    const client = makeRedisClient();
    RedisCtor.mockImplementation(returnsClient(client));
    envState.REDIS_URL = "redis://prod-cache.example.com:6379";
    const { getCache } = await importCache();
    const cache = getCache();

    await cache.set("redis:key", { a: 1 }, 30);
    expect(RedisCtor).toHaveBeenCalledTimes(1);
    expect(RedisCtor).toHaveBeenCalledWith("redis://prod-cache.example.com:6379", {
      maxRetriesPerRequest: 3,
      retryStrategy: expect.any(Function),
      lazyConnect: true,
    });
    // JSON-serialized value with an EX TTL rides the raw SET command.
    expect(client.set).toHaveBeenCalledWith("redis:key", JSON.stringify({ a: 1 }), "EX", 30);

    // Second op reuses the connected client (no second constructor call).
    await cache.get<typeof undefined>("redis:miss");
    expect(RedisCtor).toHaveBeenCalledTimes(1);
    expect(client.get).toHaveBeenCalledWith("redis:miss");
  });

  it("the retryStrategy stops after 5 attempts and caps the backoff at 2s", async () => {
    const client = makeRedisClient();
    RedisCtor.mockImplementation(returnsClient(client));
    envState.REDIS_URL = "redis://prod-cache.example.com:6379";
    const { getCache } = await importCache();
    const cache = getCache();
    await cache.set("r:x", 1, 5); // forces the client construction

    const options = RedisCtor.mock.calls[0][1] as { retryStrategy: (times: number) => number | null };
    expect(options.retryStrategy(1)).toBe(200);
    expect(options.retryStrategy(5)).toBe(1000);
    expect(options.retryStrategy(6)).toBeNull();
    expect(options.retryStrategy(10)).toBeNull();
  });
});

describe("Redis backend behavior", () => {
  beforeEach(() => {
    vi.resetModules();
    RedisCtor.mockReset();
    envState.REDIS_URL = "redis://prod-cache.example.com:6379";
  });

  async function importWithClient(overrides: Partial<FakeRedis> = {}) {
    const client = makeRedisClient(overrides);
    RedisCtor.mockImplementation(returnsClient(client));
    const mod = await importCache();
    return { mod, client };
  }

  it("get: parses JSON hits, maps misses and unreadable payloads to null", async () => {
    const { mod } = await importWithClient({
      get: vi.fn(async (key: string) => (key === "r:hit" ? JSON.stringify({ n: 5 }) : key === "r:bad" ? "{not-json" : null)),
    });
    const cache = mod.getCache();

    expect(await cache.get<{ n: number }>("r:hit")).toEqual({ n: 5 });
    expect(await cache.get("r:miss")).toBeNull();
    expect(await cache.get("r:bad")).toBeNull(); // JSON.parse throw → catch → null
  });

  it("get: a failed connection degrades to null without throwing", async () => {
    const failing = makeRedisClient({ connect: async () => { throw new Error("ECONNREFUSED"); } });
    RedisCtor.mockImplementation(returnsClient(failing));
    const { getCache } = await importCache();
    const cache = getCache();

    expect(await cache.get("r:any")).toBeNull();
  });

  it("set/del: a failed connection makes the ops silent no-ops", async () => {
    const failing = makeRedisClient({ connect: async () => { throw new Error("ECONNREFUSED"); } });
    RedisCtor.mockImplementation(returnsClient(failing));
    const { getCache } = await importCache();
    const cache = getCache();

    await expect(cache.set("r:k", 1, 10)).resolves.toBeUndefined();
    await expect(cache.del("r:k")).resolves.toBeUndefined();
    expect(failing.set).not.toHaveBeenCalled();
  });

  it("set/del: provider errors are swallowed (cache failures never break callers)", async () => {
    const { mod, client } = await importWithClient({
      set: async () => { throw new Error("OOM command not allowed"); },
      del: async () => { throw new Error("READONLY"); },
    });
    const cache = mod.getCache();
    await expect(cache.set("r:k", 1, 10)).resolves.toBeUndefined();
    await expect(cache.del("r:k")).resolves.toBeUndefined();
    expect(client.set).toHaveBeenCalled();
  });

  it("delPattern: normalizes a bare prefix to a glob and deletes each SCAN round", async () => {
    const { mod, client } = await importWithClient({
      scan: vi
        .fn()
        .mockResolvedValueOnce(["42", ["settings:section:contact", "settings:promotions:active"]])
        .mockResolvedValueOnce(["0", ["settings:theme:dark"]]),
    });
    const cache = mod.getCache();

    await cache.delPattern("settings:");

    // Prefix → glob normalization (the ADMIN-AUTH-01 security fix).
    expect(client.scan).toHaveBeenCalledWith("0", "MATCH", "settings:*", "COUNT", 100);
    expect(client.scan).toHaveBeenCalledWith("42", "MATCH", "settings:*", "COUNT", 100);
    // Cursor pagination: each round deletes its own keys, loop ends at cursor '0'.
    expect(client.del).toHaveBeenCalledTimes(2);
    expect(client.del).toHaveBeenNthCalledWith(1, "settings:section:contact", "settings:promotions:active");
    expect(client.del).toHaveBeenNthCalledWith(2, "settings:theme:dark");
  });

  it("delPattern: an already-glob pattern is passed through unchanged and empty rounds delete nothing", async () => {
    const { mod, client } = await importWithClient({
      scan: vi.fn().mockResolvedValue(["0", []]),
    });
    const cache = mod.getCache();

    await cache.delPattern("courses:list:*");
    expect(client.scan).toHaveBeenCalledWith("0", "MATCH", "courses:list:*", "COUNT", 100);
    expect(client.del).not.toHaveBeenCalled();
  });

  it("delPattern: with wildcard chars (?, [) the pattern stays a glob", async () => {
    const { mod, client } = await importWithClient({
      scan: vi.fn().mockResolvedValue(["0", []]),
    });
    const cache = mod.getCache();
    await cache.delPattern("rl:login:[0-9]*");
    expect(client.scan).toHaveBeenCalledWith("0", "MATCH", "rl:login:[0-9]*", "COUNT", 100);
  });

  it("delPattern: a failed connection is a silent no-op", async () => {
    const failing = makeRedisClient({ connect: async () => { throw new Error("ECONNREFUSED"); } });
    RedisCtor.mockImplementation(returnsClient(failing));
    const { getCache } = await importCache();
    const cache = getCache();
    await expect(cache.delPattern("settings:")).resolves.toBeUndefined();
    expect(failing.scan).not.toHaveBeenCalled();
  });

  it("delPattern: SCAN/del provider errors are swallowed", async () => {
    const { mod, client } = await importWithClient({
      scan: async () => { throw new Error("connection lost"); },
    });
    const cache = mod.getCache();
    await expect(cache.delPattern("settings:")).resolves.toBeUndefined();
    expect(client.del).not.toHaveBeenCalled();
  });

  it("the error event resets the connection so the next op re-dials (new client constructed)", async () => {
    const first = makeRedisClient();
    const second = makeRedisClient();
    RedisCtor
      .mockImplementationOnce(returnsClient(first))
      .mockImplementationOnce(returnsClient(second));
    const mod = await importCache();
    const cache = mod.getCache();

    await cache.set("r:1", "v", 10);
    first.emit("error", new Error("socket reset"));
    await cache.set("r:2", "v", 10);

    expect(RedisCtor).toHaveBeenCalledTimes(2);
  });

  it("the connect/close events drive the connected flag (logged + re-dial contract)", async () => {
    const first = makeRedisClient();
    RedisCtor.mockImplementation(returnsClient(first));
    const mod = await importCache();
    const cache = mod.getCache();

    await cache.set("r:1", "v", 10); // connected = true via connect()
    first.emit("close"); // drops the connection
    await cache.set("r:2", "v", 10); // reconnects → constructor called again
    expect(RedisCtor).toHaveBeenCalledTimes(2);
  });
});

describe("fetchWithSWR", () => {
  beforeEach(() => {
    vi.resetModules();
    RedisCtor.mockReset();
    envState.REDIS_URL = "";
  });

  it("serves a cache hit without calling the fetcher", async () => {
    const { getCache, fetchWithSWR } = await importCache();
    const cache = getCache();
    await cache.set("swr:hit", { price: 42 }, 60);

    const fetcher = vi.fn(async () => ({ price: 0 }));
    const value = await fetchWithSWR("swr:hit", fetcher, 60);
    expect(value).toEqual({ price: 42 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("fetches on a miss, stores the fresh value, and serves it from the cache next time", async () => {
    const { getCache, fetchWithSWR } = await importCache();
    const cache = getCache();
    const fetcher = vi.fn(async () => "fresh-data");

    expect(await fetchWithSWR("swr:fresh", fetcher, 60)).toBe("fresh-data");
    expect(await fetchWithSWR("swr:fresh", fetcher, 60)).toBe("fresh-data");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await cache.get("swr:fresh")).toBe("fresh-data");
  });

  it("deduplicates concurrent misses — one fetcher run shared by all callers", async () => {
    const { fetchWithSWR } = await importCache();
    let resolveFetch!: (v: string) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const p1 = fetchWithSWR("swr:herd", fetcher, 60);
    const p2 = fetchWithSWR("swr:herd", fetcher, 60);
    await Promise.resolve(); // let the first caller reach the inflight slot
    resolveFetch("shared");
    expect(await p1).toBe("shared");
    expect(await p2).toBe("shared");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not cache null results — every call re-fetches (and the inflight slot is freed)", async () => {
    const { getCache, fetchWithSWR } = await importCache();
    const cache = getCache();
    const fetcher = vi.fn(async () => null as string | null);

    expect(await fetchWithSWR("swr:null", fetcher, 60)).toBeNull();
    expect(await cache.get("swr:null")).toBeNull();
    expect(await fetchWithSWR("swr:null", fetcher, 60)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not cache undefined results either", async () => {
    const { fetchWithSWR } = await importCache();
    const fetcher = vi.fn(async () => undefined as unknown as string);
    expect(await fetchWithSWR("swr:undef", fetcher, 60)).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("clears the inflight slot when the fetcher rejects so later calls can retry", async () => {
    const { fetchWithSWR } = await importCache();
    const fetcher = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("db down"))
      .mockResolvedValueOnce("recovered");

    await expect(fetchWithSWR("swr:err", fetcher, 60)).rejects.toThrow("db down");
    expect(await fetchWithSWR("swr:err", fetcher, 60)).toBe("recovered");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("Memory LRU periodic cleanup", () => {
  beforeEach(() => {
    vi.resetModules();
    envState.REDIS_URL = "";
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("the 5-minute interval purges expired entries (fake-timer driven)", async () => {
    vi.useFakeTimers();
    const { getCache } = await importCache(); // constructor registers the interval on the fake clock
    const cache = getCache();
    await cache.set("cleanup:gone", "v", 1); // expires after 1s of virtual time

    await vi.advanceTimersByTimeAsync(5 * 60_000 + 10);
    expect(await cache.get("cleanup:gone")).toBeNull();
  });

  it("the interval keeps unexpired entries intact", async () => {
    vi.useFakeTimers();
    const { getCache } = await importCache();
    const cache = getCache();
    await cache.set("cleanup:kept", "v", 3600);

    await vi.advanceTimersByTimeAsync(5 * 60_000 + 10);
    expect(await cache.get("cleanup:kept")).toBe("v");
  });
});

describe("invalidation helpers (memory backend, behavioral)", () => {
  beforeEach(() => {
    vi.resetModules();
    RedisCtor.mockReset();
    envState.REDIS_URL = "";
  });

  it("invalidateCourseCache wipes stats, categories, course lists and details", async () => {
    const { getCache, cacheKeys, invalidateCourseCache } = await importCache();
    const cache = getCache();
    await cache.set(cacheKeys.stats(), "s", 60);
    await cache.set(cacheKeys.categories(), "c", 60);
    await cache.set("courses:list:page=1", "l", 60);
    await cache.set("courses:detail:slug-x", "d", 60);
    await cache.set("users:active", "keep", 60);

    await invalidateCourseCache();

    expect(await cache.get(cacheKeys.stats())).toBeNull();
    expect(await cache.get(cacheKeys.categories())).toBeNull();
    expect(await cache.get("courses:list:page=1")).toBeNull();
    expect(await cache.get("courses:detail:slug-x")).toBeNull();
    expect(await cache.get("users:active")).toBe("keep");
  });

  it("invalidateCourseDetailCache wipes only that slug's detail entry + stats", async () => {
    const { getCache, cacheKeys, invalidateCourseDetailCache } = await importCache();
    const cache = getCache();
    await cache.set(cacheKeys.courseDetail("target"), "d", 60);
    await cache.set(cacheKeys.courseDetail("other"), "keep", 60);
    await cache.set(cacheKeys.stats(), "s", 60);

    await invalidateCourseDetailCache("target");

    expect(await cache.get(cacheKeys.courseDetail("target"))).toBeNull();
    expect(await cache.get(cacheKeys.courseDetail("other"))).toBe("keep");
    expect(await cache.get(cacheKeys.stats())).toBeNull();
  });

  it("invalidateStatsCache / invalidateTestimonialCache are precise single-key wipes", async () => {
    const { getCache, cacheKeys, invalidateStatsCache, invalidateTestimonialCache } = await importCache();
    const cache = getCache();
    await cache.set(cacheKeys.stats(), "s", 60);
    await cache.set(cacheKeys.testimonials(), "t", 60);

    await invalidateStatsCache();
    expect(await cache.get(cacheKeys.stats())).toBeNull();
    expect(await cache.get(cacheKeys.testimonials())).toBe("t");

    await invalidateTestimonialCache();
    expect(await cache.get(cacheKeys.testimonials())).toBeNull();
  });

  it("invalidateSettingsCache wipes the settings: and theme: prefixes only", async () => {
    const { getCache, cacheKeys, invalidateSettingsCache } = await importCache();
    const cache = getCache();
    await cache.set(cacheKeys.settingsSection("contact"), "s", 60);
    await cache.set(cacheKeys.activePromotions(), "p", 60);
    await cache.set("theme:dark", "t", 60);
    await cache.set("courses:categories", "keep", 60);

    await invalidateSettingsCache();

    expect(await cache.get(cacheKeys.settingsSection("contact"))).toBeNull();
    expect(await cache.get(cacheKeys.activePromotions())).toBeNull();
    expect(await cache.get("theme:dark")).toBeNull();
    expect(await cache.get("courses:categories")).toBe("keep");
  });

  it("covers the remaining cacheKey generators + TTL constants", async () => {
    const { cacheKeys, CACHE_TTL } = await importCache();
    expect(cacheKeys.userProgress(1, 2)).toBe("progress:1:2");
    expect(cacheKeys.savedPosition(3, 4)).toBe("position:3:4");
    expect(cacheKeys.rateLimit("5.6.7.8", "poll")).toBe("rl:poll:5.6.7.8");
    expect(cacheKeys.settingsSection("approval")).toBe("settings:section:approval");
    expect(cacheKeys.activePromotions()).toBe("settings:promotions:active");
    expect(cacheKeys.healthCheck()).toBe("health:check");
    expect(CACHE_TTL.SETTINGS_SECTION).toBe(15 * 60);
    expect(CACHE_TTL.ACTIVE_PROMOTIONS).toBe(5 * 60);
    expect(CACHE_TTL.HEALTH_CHECK).toBe(30);
  });
});
