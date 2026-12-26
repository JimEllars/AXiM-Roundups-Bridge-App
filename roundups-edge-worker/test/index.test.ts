import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";

const ctx = { waitUntil() {} } as unknown as ExecutionContext;

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    TEMPORAL_REST_URL: "https://temporal.example/trigger",
    TEMPORAL_API_KEY: "temporal-key",
    ROUNDUPS_API_KEY: "roundups-key",
    ROUNDUPS_API_URL: "https://roundups.example/jobs",
    SUPABASE_SERVICE_ROLE_KEY: "supabase-key",
    SUPABASE_URL: "https://supabase.example",
    ...overrides,
  };
}

describe("roundups-edge-worker auth", () => {
  it("returns 503 when API_SECRET is not configured even with Bearer undefined", async () => {
    const req = new Request("https://worker.example/api/v1/roundups/trigger", {
      method: "POST",
      headers: {
        Authorization: "Bearer undefined",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ campaign_id: "camp-1", headline: "Test" }),
    });

    const res = await worker.fetch(req, makeEnv(), ctx);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: "API_SECRET is not configured",
      code: 503,
    });
  });

  it("returns 401 when bearer token is wrong", async () => {
    const req = new Request("https://worker.example/api/v1/roundups/trigger", {
      method: "POST",
      headers: {
        Authorization: "Bearer wrong-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ campaign_id: "camp-1", headline: "Test" }),
    });

    const res = await worker.fetch(req, makeEnv({ API_SECRET: "super-secret" }), ctx);
    expect(res.status).toBe(401);
  });

  it("returns 400 when bearer token is valid but body is invalid JSON", async () => {
    const req = new Request("https://worker.example/api/v1/roundups/trigger", {
      method: "POST",
      headers: {
        Authorization: "Bearer super-secret",
        "Content-Type": "application/json",
      },
      body: "{not-valid-json",
    });

    const res = await worker.fetch(req, makeEnv({ API_SECRET: "super-secret" }), ctx);
    expect(res.status).toBe(400);
  });

  it("returns 400 when bearer token is valid but campaign_id is not a string", async () => {
    const req = new Request("https://worker.example/api/v1/roundups/trigger", {
      method: "POST",
      headers: {
        Authorization: "Bearer super-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ campaign_id: 123 }),
    });

    const res = await worker.fetch(req, makeEnv({ API_SECRET: "super-secret" }), ctx);
    expect(res.status).toBe(400);
  });
});

describe("roundups-edge-worker CORS", () => {
  const allowedOrigin = "https://app.axim.example";

  it("echoes ACAO and sets Vary: Origin on GET /healthz for matching Origin", async () => {
    const req = new Request("https://worker.example/healthz", {
      method: "GET",
      headers: { Origin: allowedOrigin },
    });

    const res = await worker.fetch(req, makeEnv({ ALLOWED_ORIGIN: allowedOrigin }), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(allowedOrigin);
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("omits ACAO on GET /healthz for disallowed Origin", async () => {
    const req = new Request("https://worker.example/healthz", {
      method: "GET",
      headers: { Origin: "https://evil.example" },
    });

    const res = await worker.fetch(req, makeEnv({ ALLOWED_ORIGIN: allowedOrigin }), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("omits ACAO on GET /healthz when ALLOWED_ORIGIN is unset", async () => {
    const req = new Request("https://worker.example/healthz", {
      method: "GET",
      headers: { Origin: allowedOrigin },
    });

    const res = await worker.fetch(req, makeEnv(), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("returns 204 with ACAO and Vary: Origin on OPTIONS for matching Origin", async () => {
    const req = new Request("https://worker.example/api/v1/roundups/trigger", {
      method: "OPTIONS",
      headers: { Origin: allowedOrigin },
    });

    const res = await worker.fetch(req, makeEnv({ ALLOWED_ORIGIN: allowedOrigin }), ctx);
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(allowedOrigin);
    expect(res.headers.get("Access-Control-Allow-Methods")).toBe("GET, POST, OPTIONS");
    expect(res.headers.get("Access-Control-Allow-Headers")).toBe(
      "Content-Type, Authorization, x-idempotency-key, x-axim-trace-id"
    );
    expect(res.headers.get("Access-Control-Max-Age")).toBe("86400");
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("returns 403 without ACAO on OPTIONS for disallowed Origin", async () => {
    const req = new Request("https://worker.example/api/v1/roundups/trigger", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });

    const res = await worker.fetch(req, makeEnv({ ALLOWED_ORIGIN: allowedOrigin }), ctx);
    expect(res.status).toBe(403);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("returns 403 without ACAO on OPTIONS when ALLOWED_ORIGIN is unset", async () => {
    const req = new Request("https://worker.example/api/v1/roundups/trigger", {
      method: "OPTIONS",
      headers: { Origin: allowedOrigin },
    });

    const res = await worker.fetch(req, makeEnv(), ctx);
    expect(res.status).toBe(403);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("roundups-edge-worker idempotency", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubSuccessfulTriggerFetch() {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes("/rest/v1/affiliate_campaigns")) {
        return new Response(JSON.stringify([{ id: "camp-1", headline: "Test Headline" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url === "https://roundups.example/jobs") {
        return new Response(JSON.stringify({ id: "job-123" }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.includes("/rest/v1/roundups_audit_logs")) {
        return new Response(null, { status: 201 });
      }

      if (url === "https://temporal.example/trigger") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("does not cache idempotency key on 400 invalid payload so retry also gets 400", async () => {
    const env = makeEnv({ API_SECRET: "super-secret" });
    const makeInvalidReq = () =>
      new Request("https://worker.example/api/v1/roundups/trigger", {
        method: "POST",
        headers: {
          Authorization: "Bearer super-secret",
          "Content-Type": "application/json",
          "x-idempotency-key": "k1",
        },
        body: JSON.stringify({ campaign_id: 123 }),
      });

    const first = await worker.fetch(makeInvalidReq(), env, ctx);
    expect(first.status).toBe(400);

    const second = await worker.fetch(makeInvalidReq(), env, ctx);
    expect(second.status).toBe(400);
  });

  it("caches idempotency key after a 2xx trigger and returns 409 on immediate repeat", async () => {
    stubSuccessfulTriggerFetch();
    const env = makeEnv({ API_SECRET: "super-secret" });
    const makeValidReq = () =>
      new Request("https://worker.example/api/v1/roundups/trigger", {
        method: "POST",
        headers: {
          Authorization: "Bearer super-secret",
          "Content-Type": "application/json",
          "x-idempotency-key": "k2",
        },
        body: JSON.stringify({ campaign_id: "camp-1", headline: "Test Headline" }),
      });

    const first = await worker.fetch(makeValidReq(), env, ctx);
    expect(first.status).toBeGreaterThanOrEqual(200);
    expect(first.status).toBeLessThan(300);
    expect(first.status).toBe(202);

    const second = await worker.fetch(makeValidReq(), env, ctx);
    expect(second.status).toBe(409);
  });

  it("succeeds when x-idempotency-key header is omitted", async () => {
    stubSuccessfulTriggerFetch();
    const env = makeEnv({ API_SECRET: "super-secret" });
    const req = new Request("https://worker.example/api/v1/roundups/trigger", {
      method: "POST",
      headers: {
        Authorization: "Bearer super-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ campaign_id: "camp-1", headline: "Test Headline" }),
    });

    const res = await worker.fetch(req, env, ctx);
    expect(res.status).toBe(202);
  });
});
