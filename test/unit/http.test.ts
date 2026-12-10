import { describe, expect, spyOn, test } from "bun:test";
import {
	CloudPaymentsHttpClient,
	CloudPaymentsPublicHttpClient,
	type PostOptions,
} from "../../src/core/http.js";
import {
	CloudPaymentsAuthError,
	CloudPaymentsHttpError,
	CloudPaymentsNetworkError,
	CloudPaymentsRateLimitError,
	CloudPaymentsSdkError,
	CloudPaymentsUnknownOutcomeError,
} from "../../src/errors/index.js";

function mockFetch(fn: (url: string, init: RequestInit) => Promise<Response>): typeof fetch {
	return (async (url: string | URL | Request, init: RequestInit = {}) =>
		fn(url.toString(), init)) as unknown as typeof fetch;
}

const creds = { publicId: "pk_test", apiSecret: "secret" };

describe("CloudPaymentsHttpClient.post", () => {
	test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
		"rejects invalid timeoutMs at construction: %s",
		(timeoutMs) => {
			expect(() => new CloudPaymentsHttpClient({ credentials: creds, timeoutMs })).toThrow(
				RangeError,
			);
		},
	);
	test("rejects invalid retry and concurrency at construction", () => {
		expect(
			() => new CloudPaymentsHttpClient({ credentials: creds, retry: { maxAttempts: 0 } }),
		).toThrow(RangeError);
		expect(() => new CloudPaymentsPublicHttpClient({ concurrency: Number.NaN })).toThrow(
			RangeError,
		);
	});
	test("rejects per-call retry options before serialization or fetch", async () => {
		let calls = 0;
		let serialized = false;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			fetch: mockFetch(async () => {
				calls++;
				return Response.json({ Success: true });
			}),
		});
		await expect(
			client.post(
				"/",
				{
					toJSON: () => {
						serialized = true;
						return {};
					},
				},
				{ retry: { maxAttempts: 0 } },
			),
		).rejects.toBeInstanceOf(RangeError);
		expect(serialized).toBe(false);
		expect(calls).toBe(0);
	});
	test("sends POST with Basic auth, JSON body, Content-Type", async () => {
		const captured: { init?: RequestInit } = {};
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 1 },
			fetch: mockFetch(async (_url, init) => {
				captured.init = init;
				return new Response(JSON.stringify({ Success: true, Model: { ok: true } }), {
					status: 200,
				});
			}),
		});
		const body = { Amount: 100 };
		const res = await client.post<{ Success: true; Model: { ok: boolean } }>(
			"https://api.cloudpayments.ru/test",
			body,
		);
		expect(res.Success).toBe(true);
		expect(captured.init?.method).toBe("POST");
		const headers = captured.init?.headers as Record<string, string>;
		expect(headers.Authorization).toMatch(/^Basic /);
		expect(headers["Content-Type"]).toBe("application/json");
		expect(JSON.parse(captured.init?.body as string)).toEqual(body);
	});

	test.each(["default", "explicit"])(
		"binds %s native fetch to the runtime global",
		async (mode) => {
			const nativeFetch = async function (this: typeof globalThis) {
				if (this !== globalThis) throw new TypeError("Illegal invocation");
				return Response.json({ Success: true });
			};
			const fetch = spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(nativeFetch, { preconnect: globalThis.fetch.preconnect }),
			);
			try {
				const client = new CloudPaymentsHttpClient({
					credentials: creds,
					retry: { maxAttempts: 1 },
					...(mode === "explicit" ? { fetch: globalThis.fetch } : {}),
				});
				await expect(client.post("/", {})).resolves.toEqual({ Success: true });
			} finally {
				fetch.mockRestore();
			}
		},
	);

	test.each([
		{ replaySafety: "safe", name: "CloudPaymentsNetworkError" },
		{ replaySafety: "requires-idempotency", name: "CloudPaymentsUnknownOutcomeError" },
	] as const)(
		"rejects an HTTP redirect as $name without following or retrying",
		async (scenario) => {
			const requests: RequestInit[] = [];
			const client = new CloudPaymentsHttpClient({
				credentials: creds,
				retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
				fetch: mockFetch(async (_url, init) => {
					requests.push(init);
					if (requests.length > 1) return Response.json({ Success: true });
					return new Response("redirect", {
						status: 307,
						headers: { Location: "https://redirect.example/", "Retry-After": "3600" },
					});
				}),
			});

			await expect(
				client.post("/", {}, { replaySafety: scenario.replaySafety }),
			).rejects.toMatchObject({
				name: scenario.name,
				cause: { status: 307, retryAfterMs: 3_600_000 },
			});
			expect(requests).toHaveLength(1);
			expect(requests[0]?.redirect).toBe("manual");
		},
	);

	test("passes X-Request-ID when idempotencyKey set", async () => {
		let capturedHeaders: Record<string, string> = {};
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 1 },
			fetch: mockFetch(async (_url, init) => {
				capturedHeaders = init.headers as Record<string, string>;
				return new Response("{}", { status: 200 });
			}),
		});
		await client.post("https://api.cloudpayments.ru/test", {}, { idempotencyKey: "abc-123" });
		expect(capturedHeaders["X-Request-ID"]).toBe("abc-123");
	});

	test("rebuilds the dispatched headers from the original values on every retry", async () => {
		const keys: Array<string | null> = [];
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
			fetch: mockFetch(async (_url, init) => {
				keys.push(new Headers(init.headers).get("X-Request-ID"));
				if (keys.length === 2) return Response.json({ Success: true });
				delete (init.headers as Record<string, string>)["X-Request-ID"];
				return new Response("retry", { status: 503 });
			}),
		});

		await expect(client.post("/", {}, { idempotencyKey: "payment-42" })).resolves.toEqual({
			Success: true,
		});
		expect(keys).toEqual(["payment-42", "payment-42"]);
	});

	test("preserves abort reason when the replay deadline expires in onError", async () => {
		const clock = spyOn(performance, "now").mockReturnValue(0);
		const abort = new AbortController();
		let calls = 0;
		try {
			const client = new CloudPaymentsHttpClient({
				credentials: creds,
				fetch: mockFetch(async () => {
					calls++;
					throw new Error("Connection lost");
				}),
				hooks: {
					onError: () => {
						clock.mockReturnValue(3_600_000);
						abort.abort(null);
					},
				},
			});
			await expect(
				client.post("/", {}, { idempotencyKey: "payment-42", signal: abort.signal }),
			).rejects.toBeNull();
			expect(calls).toBe(1);
		} finally {
			clock.mockRestore();
		}
	});

	test("still retries a network error thrown by custom fetch on a safe request", async () => {
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
			fetch: mockFetch(async () => {
				if (++calls === 1) throw new CloudPaymentsNetworkError("Connection lost", null);
				return Response.json({ Success: true });
			}),
		});
		await expect(client.post("/", {}, { replaySafety: "safe" })).resolves.toEqual({
			Success: true,
		});
		expect(calls).toBe(2);
	});

	test.each([
		"",
		" ",
		" payment-42 ",
		"payment\t42",
		"payment\r\n42",
		"payment\u000042",
		"payment-💳",
	])("rejects an invalid idempotency key before sending: %j", async (idempotencyKey) => {
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 2, baseDelayMs: 0 },
			fetch: mockFetch(async () => {
				calls++;
				return new Response("retry", { status: 503 });
			}),
		});

		await expect(client.post("/", {}, { idempotencyKey })).rejects.toBeInstanceOf(
			CloudPaymentsSdkError,
		);
		expect(calls).toBe(0);
	});

	test("snapshots the idempotency key before request serialization can mutate options", async () => {
		const opts: PostOptions = { idempotencyKey: "payment-42" };
		const requestIds: Array<string | null> = [];
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
			fetch: mockFetch(async (_url, init) => {
				requestIds.push(new Headers(init.headers).get("X-Request-ID"));
				return requestIds.length === 1
					? new Response("retry", { status: 503 })
					: Response.json({ Success: true });
			}),
		});

		await client.post(
			"/",
			{
				toJSON() {
					delete opts.idempotencyKey;
					return {};
				},
			},
			opts,
		);
		expect(requestIds).toEqual(["payment-42", "payment-42"]);
	});

	test("throws CloudPaymentsAuthError on 401", async () => {
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 1 },
			fetch: mockFetch(
				async () => new Response("denied", { status: 401, statusText: "Unauthorized" }),
			),
		});
		await expect(client.post("/", {})).rejects.toBeInstanceOf(CloudPaymentsAuthError);
	});

	test("retries 5xx up to maxAttempts and throws", async () => {
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
			fetch: mockFetch(async () => {
				calls++;
				return new Response("boom", { status: 503, statusText: "Service Unavailable" });
			}),
		});
		await expect(client.post("/", {}, { replaySafety: "safe" })).rejects.toBeInstanceOf(
			CloudPaymentsHttpError,
		);
		expect(calls).toBe(3);
	});

	test("retries 429 with Retry-After", async () => {
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 },
			fetch: mockFetch(async () => {
				calls++;
				if (calls === 1) {
					return new Response("rate-limited", {
						status: 429,
						statusText: "Too Many Requests",
						headers: { "Retry-After": "0" },
					});
				}
				return new Response(JSON.stringify({ Success: true }), { status: 200 });
			}),
		});
		const res = await client.post<{ Success: boolean }>("/", {}, { replaySafety: "safe" });
		expect(res.Success).toBe(true);
		expect(calls).toBe(2);
	});

	test("does not retry 429 excluded by per-call retryableStatuses", async () => {
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
			fetch: mockFetch(async () => {
				calls++;
				return new Response("limited", { status: 429, headers: { "Retry-After": "0" } });
			}),
		});
		await expect(
			client.post("/", {}, { replaySafety: "safe", retry: { retryableStatuses: [] } }),
		).rejects.toBeInstanceOf(CloudPaymentsRateLimitError);
		expect(calls).toBe(1);
	});

	test.each([429, 503])(
		"HTTP %d Retry-After above the budget stops without waiting",
		async (status) => {
			for (const header of [
				"3600",
				"9".repeat(400),
				new Date(Date.now() + 3_600_000).toUTCString(),
			]) {
				let calls = 0;
				const client = new CloudPaymentsHttpClient({
					credentials: creds,
					retry: { maxAttempts: 3, maxDelayMs: 20, baseDelayMs: 0 },
					fetch: mockFetch(async () => {
						calls++;
						return new Response("provider failure", { status, headers: { "Retry-After": header } });
					}),
				});
				const timer = spyOn(globalThis, "setTimeout");
				try {
					await expect(
						client.post("/", {}, { replaySafety: "safe", signal: AbortSignal.timeout(20) }),
					).rejects.toMatchObject({
						status,
						body: "provider failure",
						retryAfterMs: /^9+$/.test(header) ? Number.POSITIVE_INFINITY : expect.any(Number),
					});
					expect(calls).toBe(1);
					expect(timer.mock.calls.every((call) => call[1] === 60_000)).toBe(true);
				} finally {
					timer.mockRestore();
				}
			}
		},
	);
	test("within-budget Retry-After uses the server delay for 503", async () => {
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxDelayMs: 1000 },
			fetch: mockFetch(async () =>
				++calls === 1
					? new Response("busy", { status: 503, headers: { "Retry-After": "1" } })
					: Response.json({ Success: true }),
			),
		});
		const original = globalThis.setTimeout;
		const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
			...args: Parameters<typeof setTimeout>
		) => original(args[0], args[1] === 1000 ? 0 : args[1], ...args.slice(2))) as typeof setTimeout);
		try {
			await expect(client.post("/", {}, { replaySafety: "safe" })).resolves.toEqual({
				Success: true,
			});
			expect(timer.mock.calls.some((call) => call[1] === 1000)).toBe(true);
			expect(calls).toBe(2);
		} finally {
			timer.mockRestore();
		}
	});

	test.each([429, 503])(
		"preserves HTTP %d Retry-After when reading the error body times out",
		async (status) => {
			let calls = 0;
			const client = new CloudPaymentsHttpClient({
				credentials: creds,
				timeoutMs: 1,
				retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
				fetch: mockFetch(async (_url, init) => {
					if (++calls > 1) return Response.json({ Success: true });
					return new Response(
						new ReadableStream({
							start(controller) {
								init.signal?.addEventListener(
									"abort",
									() => controller.error(init.signal?.reason),
									{ once: true },
								);
							},
						}),
						{ status, headers: { "Retry-After": "3600" } },
					);
				}),
			});

			await expect(client.post("/", {}, { replaySafety: "safe" })).rejects.toMatchObject({
				status,
				retryAfterMs: 3_600_000,
			});
			expect(calls).toBe(1);
		},
	);

	test("a mutation 503 retains unknown outcome with the server delay as its cause", async () => {
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			fetch: mockFetch(
				async () => new Response("busy", { status: 503, headers: { "Retry-After": "3600" } }),
			),
		});
		await expect(client.post("/", {})).rejects.toMatchObject({
			name: "CloudPaymentsUnknownOutcomeError",
			cause: { status: 503, retryAfterMs: 3_600_000 },
		});
	});

	test("throws CloudPaymentsRateLimitError after 429 retries exhausted", async () => {
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 2 },
			fetch: mockFetch(async () => new Response("", { status: 429, statusText: "TMR" })),
		});
		await expect(client.post("/", {})).rejects.toBeInstanceOf(CloudPaymentsRateLimitError);
	});

	test("reports unknown mutation outcome after fetch throws", async () => {
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 1 },
			fetch: mockFetch(async () => {
				throw new Error("ECONNREFUSED");
			}),
		});
		await expect(client.post("/", {})).rejects.toBeInstanceOf(CloudPaymentsUnknownOutcomeError);
	});

	test("reports a successful response with invalid JSON as an SDK contract error", async () => {
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			fetch: mockFetch(async () => new Response("<html>not json</html>", { status: 200 })),
		});

		await expect(client.post("/", {}, { replaySafety: "safe" })).rejects.toBeInstanceOf(
			CloudPaymentsSdkError,
		);
	});

	test("reports an ambiguous mutation response as an unknown outcome", async () => {
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			fetch: mockFetch(async () => new Response("<html>not json</html>", { status: 200 })),
		});

		await expect(client.post("/", {})).rejects.toBeInstanceOf(CloudPaymentsUnknownOutcomeError);
	});

	test("reports a mutation 5xx as an unknown outcome without replay", async () => {
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			fetch: mockFetch(async () => {
				calls++;
				return new Response("boom", { status: 503 });
			}),
		});

		await expect(client.post("/", {})).rejects.toBeInstanceOf(CloudPaymentsUnknownOutcomeError);
		expect(calls).toBe(1);
	});

	test.each([500, 501, 599])(
		"reports mutation HTTP %d as unknown even when retries exclude it",
		async (status) => {
			let calls = 0;
			const client = new CloudPaymentsHttpClient({
				credentials: creds,
				retry: { retryableStatuses: [] },
				fetch: mockFetch(async () => {
					calls++;
					return new Response("error", { status });
				}),
			});

			await expect(client.post("/", {})).rejects.toBeInstanceOf(CloudPaymentsUnknownOutcomeError);
			expect(calls).toBe(1);
		},
	);

	test("retries mutation with the same idempotency key", async () => {
		const requestIds: string[] = [];
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
			fetch: mockFetch(async (_url, init) => {
				requestIds.push((init.headers as Record<string, string>)["X-Request-ID"] ?? "");
				return requestIds.length === 1
					? new Response("retry", { status: 503 })
					: new Response(JSON.stringify({ Success: true }), { status: 200 });
			}),
		});

		await client.post("/", { Amount: 10 }, { idempotencyKey: "payment-42" });

		expect(requestIds).toEqual(["payment-42", "payment-42"]);
	});

	test("returns the provider refusal when Retry-After exceeds the retry budget", async () => {
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			fetch: mockFetch(async () => {
				calls++;
				return new Response("retry", { status: 429, headers: { "Retry-After": "3600" } });
			}),
		});

		await expect(
			client.post("/", {}, { idempotencyKey: "payment-42", signal: AbortSignal.timeout(10) }),
		).rejects.toMatchObject({ status: 429, retryAfterMs: 3_600_000 });
		expect(calls).toBe(1);
	});

	test.each([
		{
			name: "expired window after an intermediate 429",
			prior: ["network", 429],
			elapsed: 3_600_000,
			seconds: 0,
			maxAttempts: 3,
			maxDelayMs: 1_000,
			unknown: true,
		},
		{
			name: "Retry-After above the budget reaches the window boundary",
			prior: [503],
			elapsed: 3_599_000,
			seconds: 1,
			maxAttempts: 3,
			maxDelayMs: 0,
			unknown: true,
		},
		{
			name: "Retry-After still fits inside the window",
			prior: ["network"],
			elapsed: 3_598_999,
			seconds: 1,
			maxAttempts: 2,
			maxDelayMs: 1_000,
			unknown: false,
		},
		{
			name: "all attempts were refused",
			prior: [429],
			elapsed: 3_599_000,
			seconds: 1,
			maxAttempts: 3,
			maxDelayMs: 1_000,
			unknown: false,
		},
	] as const)("classifies the final 429 with $name", async (scenario) => {
		const clock = spyOn(performance, "now").mockReturnValue(0);
		let calls = 0;
		try {
			const client = new CloudPaymentsHttpClient({
				credentials: creds,
				retry: {
					maxAttempts: scenario.maxAttempts,
					baseDelayMs: 0,
					maxDelayMs: scenario.maxDelayMs,
				},
				fetch: mockFetch(async () => {
					const prior = scenario.prior[calls++];
					if (prior === "network") throw new Error("Response lost");
					if (prior !== undefined) return new Response("prior failure", { status: prior });
					clock.mockReturnValue(scenario.elapsed);
					return new Response("limited", {
						status: 429,
						headers: { "Retry-After": String(scenario.seconds) },
					});
				}),
			});
			const refusal = {
				name: "CloudPaymentsRateLimitError",
				status: 429,
				retryAfterMs: scenario.seconds * 1000,
			};
			await expect(client.post("/", {}, { idempotencyKey: "payment-42" })).rejects.toMatchObject(
				scenario.unknown ? { name: "CloudPaymentsUnknownOutcomeError", cause: refusal } : refusal,
			);
			expect(calls).toBe(scenario.prior.length + 1);
		} finally {
			clock.mockRestore();
		}
	});

	test.each(["network", "body", "json", "http"] as const)(
		"reports expired idempotency protection after the final ambiguous %s failure",
		async (failure) => {
			const clock = spyOn(performance, "now").mockReturnValue(0);
			try {
				const client = new CloudPaymentsHttpClient({
					credentials: creds,
					retry: { maxAttempts: 1 },
					fetch: mockFetch(async () => {
						clock.mockReturnValue(3_600_000);
						if (failure === "network") throw new Error("connection lost");
						if (failure === "body") {
							return new Response(
								new ReadableStream({
									start(controller) {
										controller.error(new Error("body lost"));
									},
								}),
							);
						}
						return new Response("bad response", { status: failure === "http" ? 503 : 200 });
					}),
				});
				await expect(client.post("/", {}, { idempotencyKey: "payment-42" })).rejects.toBeInstanceOf(
					CloudPaymentsUnknownOutcomeError,
				);
			} finally {
				clock.mockRestore();
			}
		},
	);

	test("preserves a pre-aborted request's null reason without sending the request", async () => {
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			fetch: mockFetch(async () => {
				calls++;
				return Response.json({ Success: true });
			}),
		});

		await expect(client.post("/", {}, { signal: AbortSignal.abort(null) })).rejects.toBeNull();
		expect(calls).toBe(0);
	});

	test.each([new Error("caller cancelled"), null])(
		"preserves the caller abort reason after idempotency protection expires (%s)",
		async (reason) => {
			const clock = spyOn(performance, "now").mockReturnValue(0);
			const abort = new AbortController();
			try {
				const client = new CloudPaymentsHttpClient({
					credentials: creds,
					fetch: mockFetch(async () => {
						clock.mockReturnValue(3_600_000);
						abort.abort(reason);
						throw new Error("fetch interrupted");
					}),
				});
				await expect(
					client.post(
						"/",
						{},
						{
							idempotencyKey: "payment-42",
							signal: abort.signal,
						},
					),
				).rejects.toBe(reason);
			} finally {
				clock.mockRestore();
			}
		},
	);

	test("keeps the timeout active while reading the response body", async () => {
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			timeoutMs: 1,
			retry: { maxAttempts: 1 },
			fetch: mockFetch(
				async (_url, init) =>
					new Response(
						new ReadableStream({
							start(controller) {
								init.signal?.addEventListener(
									"abort",
									() => controller.error(init.signal?.reason),
									{ once: true },
								);
							},
						}),
					),
			),
		});
		await expect(client.post("/", {}, { replaySafety: "safe" })).rejects.toBeInstanceOf(
			CloudPaymentsNetworkError,
		);
	});

	test("a keyed mutation network failure within the protection window stays a network error", async () => {
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 1 },
			fetch: mockFetch(async () => {
				throw new Error("connection lost");
			}),
		});
		await expect(client.post("/", {}, { idempotencyKey: "payment-42" })).rejects.toBeInstanceOf(
			CloudPaymentsNetworkError,
		);
	});

	test("does not resume a keyed mutation after the wall clock's protection window", async () => {
		const monotonic = spyOn(performance, "now").mockReturnValue(0);
		const wall = spyOn(Date, "now").mockReturnValue(0);
		const connectionError = new Error("connection lost");
		let calls = 0;
		try {
			const client = new CloudPaymentsHttpClient({
				credentials: creds,
				retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
				hooks: {
					onRequest: ({ attempt }) => {
						if (attempt === 1) wall.mockReturnValue(3_600_000);
					},
				},
				fetch: mockFetch(async () => {
					if (++calls === 1) throw connectionError;
					return Response.json({ Success: true });
				}),
			});
			await expect(client.post("/", {}, { idempotencyKey: "payment-42" })).rejects.toMatchObject({
				name: "CloudPaymentsUnknownOutcomeError",
				cause: { cause: connectionError },
			});
			expect(calls).toBe(1);
		} finally {
			wall.mockRestore();
			monotonic.mockRestore();
		}
	});

	test.each(["safe", "requires-idempotency"] as const)(
		"checks the idempotency deadline after a delayed hook only for mutation: %s",
		async (replaySafety) => {
			const clock = spyOn(performance, "now").mockReturnValue(0);
			let calls = 0;
			try {
				const client = new CloudPaymentsHttpClient({
					credentials: creds,
					retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
					hooks: {
						onRequest: ({ attempt }) => {
							if (attempt === 1) clock.mockReturnValue(3_600_000);
						},
					},
					fetch: mockFetch(async () => {
						calls++;
						return calls === 1
							? new Response("retry", { status: 503 })
							: Response.json({ Success: true });
					}),
				});
				const request = client.post("/", {}, { idempotencyKey: "payment-42", replaySafety });
				if (replaySafety === "safe") {
					await expect(request).resolves.toEqual({ Success: true });
					expect(calls).toBe(2);
				} else {
					await expect(request).rejects.toBeInstanceOf(CloudPaymentsUnknownOutcomeError);
					expect(calls).toBe(1);
				}
			} finally {
				clock.mockRestore();
			}
		},
	);

	test("partial request retry options preserve client maxAttempts", async () => {
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			retry: { maxAttempts: 4, baseDelayMs: 0, maxDelayMs: 0 },
			fetch: mockFetch(async () => {
				calls++;
				return calls < 4
					? new Response("retry", { status: 503 })
					: new Response(JSON.stringify({ Success: true }), { status: 200 });
			}),
		});

		const response = await client.post<{ Success: boolean }>(
			"/",
			{},
			{
				replaySafety: "safe",
				retry: { baseDelayMs: 0 },
			},
		);

		expect(response.Success).toBe(true);
		expect(calls).toBe(4);
	});

	test("routes relative endpoints through baseUrl", async () => {
		let requestedUrl = "";
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			baseUrl: "https://api.cp.kz",
			fetch: mockFetch(async (url) => {
				requestedUrl = url;
				return new Response("{}", { status: 200 });
			}),
		});

		await client.post("/test", {}, { replaySafety: "safe" });

		expect(requestedUrl).toBe("https://api.cp.kz/test");
	});

	test("rejects an external origin before credentials reach fetch", async () => {
		let calls = 0;
		const client = new CloudPaymentsHttpClient({
			credentials: creds,
			fetch: mockFetch(async () => {
				calls++;
				return new Response("{}");
			}),
		});

		await expect(client.post("https://example.com/pay", {})).rejects.toBeInstanceOf(
			CloudPaymentsSdkError,
		);
		expect(calls).toBe(0);
	});
});

describe("CloudPaymentsPublicHttpClient.post", () => {
	test("never sends an Authorization header", async () => {
		let capturedHeaders: Record<string, string> = {};
		const client = new CloudPaymentsPublicHttpClient({
			fetch: mockFetch(async (_url, init) => {
				capturedHeaders = init.headers as Record<string, string>;
				return new Response("{}", { status: 200 });
			}),
		});

		await client.post("/payments/altpay/pay", { PublicId: "pk_test" });

		expect(capturedHeaders.Authorization).toBeUndefined();
		expect(capturedHeaders["Content-Type"]).toBe("application/json");
	});

	test("does not report a missing API Secret for a public 401 response", async () => {
		const client = new CloudPaymentsPublicHttpClient({
			fetch: mockFetch(
				async () => new Response("denied", { status: 401, statusText: "Unauthorized" }),
			),
		});

		try {
			await client.post("/payments/altpay/pay", { PublicId: "pk_test" });
			throw new Error("request unexpectedly succeeded");
		} catch (error) {
			expect(error).toBeInstanceOf(CloudPaymentsHttpError);
			expect(error).not.toBeInstanceOf(CloudPaymentsAuthError);
		}
	});
});
