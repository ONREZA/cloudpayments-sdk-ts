import { describe, expect, spyOn, test } from "bun:test";
import {
	computeBackoffMs,
	DEFAULT_RETRY_OPTIONS,
	isAbortError,
	mergeRetryOptions,
	parseRetryAfter,
	sleep,
} from "../../src/core/retry.js";

describe("mergeRetryOptions", () => {
	test("returns defaults when nothing passed", () => {
		expect(mergeRetryOptions()).toEqual(DEFAULT_RETRY_OPTIONS);
	});
	test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])(
		"rejects invalid maxAttempts: %s",
		(maxAttempts) => {
			expect(() => mergeRetryOptions({ maxAttempts })).toThrow(RangeError);
		},
	);
	test.each(["baseDelayMs", "maxDelayMs"] as const)("validates %s", (option) => {
		for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
			expect(() => mergeRetryOptions({ [option]: value })).toThrow(RangeError);
		}
		expect(mergeRetryOptions({ [option]: 0 })[option]).toBe(0);
	});
	test.each([99, 600, 429.5, Number.NaN])("rejects invalid status: %s", (status) => {
		expect(() => mergeRetryOptions({ retryableStatuses: [status] })).toThrow(RangeError);
	});
	test("overrides selected fields", () => {
		const merged = mergeRetryOptions({ maxAttempts: 5 });
		expect(merged.maxAttempts).toBe(5);
		expect(merged.baseDelayMs).toBe(DEFAULT_RETRY_OPTIONS.baseDelayMs);
	});
});

describe("computeBackoffMs", () => {
	test("does not exceed maxDelayMs", () => {
		for (let i = 0; i < 100; i++) {
			expect(computeBackoffMs(10, 100, 1000)).toBeLessThanOrEqual(1000);
		}
	});
	test("is non-negative", () => {
		for (let i = 0; i < 50; i++) {
			expect(computeBackoffMs(3, 100, 10_000)).toBeGreaterThanOrEqual(0);
		}
	});
});

test("retry delay rejects with a null abort reason before and during the wait", async () => {
	await expect(sleep(1_000, AbortSignal.abort(null))).rejects.toBeNull();
	const controller = new AbortController();
	const delay = sleep(1_000, controller.signal);
	controller.abort(null);
	await expect(delay).rejects.toBeNull();
});

describe("parseRetryAfter", () => {
	test("preserves an overflowing positive delay so callers stop retrying", () => {
		expect(parseRetryAfter("9".repeat(400))).toBe(Number.POSITIVE_INFINITY);
	});
	test("null/empty returns null", () => {
		expect(parseRetryAfter(null)).toBeNull();
		expect(parseRetryAfter("")).toBeNull();
	});
	test("numeric seconds", () => {
		expect(parseRetryAfter("5")).toBe(5000);
	});
	test("HTTP-date form", () => {
		const future = new Date(Date.now() + 10_000).toUTCString();
		const ms = parseRetryAfter(future);
		expect(ms).toBeGreaterThan(5000);
		expect(ms).toBeLessThan(15_000);
	});
	test("interprets an asctime Retry-After as UTC outside the UTC time zone", () => {
		const previousTimeZone = process.env.TZ;
		const now = spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 13, 11, 59, 59));
		try {
			process.env.TZ = "Europe/Moscow";
			expect(parseRetryAfter("Sun Dec 13 12:00:00 2026")).toBe(1000);
		} finally {
			if (previousTimeZone === undefined) delete process.env.TZ;
			else process.env.TZ = previousTimeZone;
			now.mockRestore();
		}
	});
	test("uses the current date to interpret the two-digit RFC 850 year", () => {
		const reference = Date.UTC(2026, 0, 1);
		const now = spyOn(Date, "now").mockReturnValue(reference);
		try {
			expect(parseRetryAfter("Friday, 13-Dec-75 12:00:00 GMT")).toBe(
				Date.UTC(2075, 11, 13, 12) - reference,
			);
			expect(parseRetryAfter("Sunday, 13-Dec-76 12:00:00 GMT")).toBe(0);
		} finally {
			now.mockRestore();
		}
	});
	test("does not round a Retry-After leap second down to the previous second", () => {
		const now = spyOn(Date, "now").mockReturnValue(Date.UTC(2016, 11, 31, 23, 59, 58));
		try {
			for (const date of [
				"Sat, 31 Dec 2016 23:59:60 GMT",
				"Saturday, 31-Dec-16 23:59:60 GMT",
				"Sat Dec 31 23:59:60 2016",
			]) {
				expect(parseRetryAfter(date)).toBe(2000);
			}
		} finally {
			now.mockRestore();
		}
	});
	test("invalid returns null", () => {
		expect(parseRetryAfter("not-a-date-not-a-number")).toBeNull();
	});
});

describe("isAbortError", () => {
	test("true for DOMException AbortError", () => {
		const err = new DOMException("aborted", "AbortError");
		expect(isAbortError(err)).toBe(true);
	});
	test("false for plain errors", () => {
		expect(isAbortError(new Error("boom"))).toBe(false);
		expect(isAbortError(null)).toBe(false);
	});
});
