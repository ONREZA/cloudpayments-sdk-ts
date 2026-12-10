import { describe, expect, test } from "bun:test";
import type { ErrorContext, RequestContext, ResponseContext } from "../../src/core/http.js";
import { CloudPaymentsHttpClient } from "../../src/core/http.js";

const creds = { publicId: "pk_test", apiSecret: "secret" };

function mockFetch(fn: (url: string, init: RequestInit) => Promise<Response>): typeof fetch {
	return (async (url: string | URL | Request, init: RequestInit = {}) =>
		fn(url.toString(), init)) as unknown as typeof fetch;
}

describe("telemetry hooks", () => {
	test("onRequest + onResponse fire on success", async () => {
		const requests: RequestContext[] = [];
		const responses: ResponseContext[] = [];
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			baseUrl: "https://x.test",
			retry: { maxAttempts: 1 },
			fetch: mockFetch(
				async () => new Response(JSON.stringify({ Success: true }), { status: 200 }),
			),
			hooks: {
				onRequest: (ctx) => {
					requests.push(ctx);
				},
				onResponse: (ctx) => {
					responses.push(ctx);
				},
			},
		});
		await client.post("https://x.test/", {});
		expect(requests).toHaveLength(1);
		expect(requests[0]?.method).toBe("POST");
		expect(requests[0]?.url).toBe("https://x.test/");
		expect(requests[0]?.headers.Authorization).toBeUndefined();
		expect(responses).toHaveLength(1);
		expect(responses[0]?.status).toBe(200);
		expect(responses[0]?.durationMs).toBeGreaterThanOrEqual(0);
	});

	test("onError fires on network throw", async () => {
		const errors: ErrorContext[] = [];
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			baseUrl: "https://x.test",
			retry: { maxAttempts: 1 },
			fetch: mockFetch(async () => {
				throw new Error("ECONNREFUSED");
			}),
			hooks: {
				onError: (ctx) => {
					errors.push(ctx);
				},
			},
		});
		await expect(client.post("https://x.test/", {})).rejects.toThrow();
		expect(errors).toHaveLength(1);
		const telemetryError = errors[0];
		if (!telemetryError) {
			throw new Error("Telemetry error was not captured");
		}
		expect((telemetryError.error as Error).message).toContain("outcome is unknown");
	});

	test("onRequest called for each retry attempt", async () => {
		const requests: RequestContext[] = [];
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			baseUrl: "https://x.test",
			retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
			fetch: mockFetch(async () => {
				calls++;
				return calls < 3
					? new Response("boom", { status: 503 })
					: new Response(JSON.stringify({ Success: true }), { status: 200 });
			}),
			hooks: {
				onRequest: (ctx) => {
					requests.push(ctx);
				},
			},
		});
		await client.post("https://x.test/", {}, { replaySafety: "safe" });
		expect(requests).toHaveLength(3);
		expect(requests[0]?.attempt).toBe(0);
		expect(requests[1]?.attempt).toBe(1);
		expect(requests[2]?.attempt).toBe(2);
	});

	test("hook failures are reported without changing the response", async () => {
		const hookErrors: string[] = [];
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			baseUrl: "https://x.test",
			retry: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
			fetch: mockFetch(async () => {
				calls++;
				return new Response(JSON.stringify({ Success: true }), { status: 200 });
			}),
			hooks: {
				onResponse: () => {
					throw new Error("telemetry unavailable");
				},
				onHookError: (hook) => {
					hookErrors.push(hook);
				},
			},
		});

		const response = await client.post<{ Success: boolean }>("/", {});

		expect(response.Success).toBe(true);
		expect(calls).toBe(1);
		expect(hookErrors).toEqual(["onResponse"]);
	});

	test("aborting a request blocked in telemetry releases its concurrency slot", async () => {
		const abort = new AbortController();
		abort.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
		const hookStarted = Promise.withResolvers<void>();
		const firstHook = Promise.withResolvers<void>();
		const hookFailure = Promise.withResolvers<{ hook: string; error: unknown }>();
		const errors: unknown[] = [];
		const fetched: string[] = [];
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			baseUrl: "https://x.test",
			concurrency: 1,
			fetch: mockFetch(async (url) => {
				fetched.push(url);
				return Response.json({ Success: true });
			}),
			hooks: {
				onRequest: ({ url }) => {
					if (url !== "https://x.test/first") return;
					hookStarted.resolve();
					return firstHook.promise;
				},
				onError: ({ error }) => {
					errors.push(error);
					return new Promise<void>(() => {});
				},
				onHookError: (hook, error) => hookFailure.resolve({ hook, error }),
			},
		});

		const first = client.post("/first", {}, { signal: abort.signal });
		await hookStarted.promise;
		const next = client.post("/next", {});
		const outcome = first.then(
			(value) => ({ value }),
			(reason: unknown) => ({ reason }),
		);
		abort.abort(null);
		expect(await outcome).toEqual({ reason: null });
		expect(await next).toEqual({ Success: true });
		expect(errors).toEqual([null]);

		const lateError = new Error("telemetry unavailable");
		firstHook.reject(lateError);
		const failure = await hookFailure.promise;
		expect(failure.hook).toBe("onRequest");
		expect(failure.error).toBe(lateError);
		expect(fetched).toEqual(["https://x.test/next"]);
	});

	test("aborting during onError preserves the reason and skips retry", async () => {
		const abort = new AbortController();
		const reason = new Error("caller cancelled");
		const hookStarted = Promise.withResolvers<void>();
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			baseUrl: "https://x.test",
			retry: { maxAttempts: 2, retryOnNetworkError: true, baseDelayMs: 0, maxDelayMs: 0 },
			fetch: mockFetch(async () => {
				calls++;
				throw new Error("connection lost");
			}),
			hooks: {
				onError: () => {
					hookStarted.resolve();
					return new Promise<void>(() => {});
				},
			},
		});

		const outcome = client
			.post("/", {}, { replaySafety: "safe", signal: abort.signal })
			.catch((error: unknown) => error);
		await hookStarted.promise;
		abort.abort(reason);
		expect(await outcome).toBe(reason);
		expect(calls).toBe(1);
	});

	test("fetch waits for onRequest to finish", async () => {
		const hookStarted = Promise.withResolvers<void>();
		const hook = Promise.withResolvers<void>();
		const fetched: string[] = [];
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			baseUrl: "https://x.test",
			fetch: mockFetch(async (url) => {
				fetched.push(url);
				return Response.json({ Success: true });
			}),
			hooks: {
				onRequest: () => {
					hookStarted.resolve();
					return hook.promise;
				},
			},
		});

		const request = client.post("/", {}, { signal: new AbortController().signal });
		await hookStarted.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(fetched).toBeEmpty();
		hook.resolve();
		expect(await request).toEqual({ Success: true });
		expect(fetched).toEqual(["https://x.test/"]);
	});

	test("slow hooks do not consume the request timeout", async () => {
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			baseUrl: "https://x.test",
			timeoutMs: 1,
			retry: { maxAttempts: 1 },
			fetch: mockFetch(async (_url, init) => {
				if (init.signal?.aborted) throw init.signal.reason;
				return {
					ok: true,
					status: 200,
					statusText: "OK",
					text: async () => JSON.stringify({ Success: true }),
				} as Response;
			}),
			hooks: {
				onRequest: () => new Promise((resolve) => setTimeout(resolve, 5)),
				onResponse: () => new Promise((resolve) => setTimeout(resolve, 5)),
			},
		});

		const response = await client.post<{ Success: boolean }>("/", {});

		expect(response.Success).toBe(true);
	});
});
