/**
 * Retry/backoff-примитивы для HTTP-транспорта.
 */

export interface RetryOptions {
	/** Максимум попыток (включая первую). По умолчанию 3. */
	maxAttempts?: number;
	/** Базовая задержка в мс (для полного jitter). По умолчанию 300. */
	baseDelayMs?: number;
	/** Backoff cap in ms. A larger Retry-After stops retries. Default: 10_000. */
	maxDelayMs?: number;
	/** Ретраить сетевые ошибки (fetch throw). По умолчанию true. */
	retryOnNetworkError?: boolean;
	/** Статусы, подлежащие ретраю. По умолчанию [429, 500, 502, 503, 504]. */
	retryableStatuses?: readonly number[];
}

export const DEFAULT_RETRY_OPTIONS: Required<RetryOptions> = {
	maxAttempts: 3,
	baseDelayMs: 300,
	maxDelayMs: 10_000,
	retryOnNetworkError: true,
	retryableStatuses: [429, 500, 502, 503, 504],
};

export function mergeRetryOptions(user?: RetryOptions): Required<RetryOptions> {
	const resolved = { ...DEFAULT_RETRY_OPTIONS, ...(user ?? {}) };
	if (!Number.isSafeInteger(resolved.maxAttempts) || resolved.maxAttempts < 1) {
		throw new RangeError("maxAttempts must be a positive safe integer");
	}
	for (const option of ["baseDelayMs", "maxDelayMs"] as const) {
		if (
			!Number.isFinite(resolved[option]) ||
			resolved[option] < 0 ||
			resolved[option] > 2_147_483_647
		) {
			throw new RangeError(`${option} must be finite, non-negative and <= 2147483647`);
		}
	}
	for (const status of resolved.retryableStatuses) {
		if (!Number.isInteger(status) || status < 100 || status > 599) {
			throw new RangeError(`retryableStatuses contains invalid HTTP status: ${status}`);
		}
	}
	return resolved;
}

/** Экспоненциальная задержка с full-jitter. Не превышает maxDelayMs. */
export function computeBackoffMs(attempt: number, base: number, max: number): number {
	const exp = Math.min(max, base * 2 ** attempt);
	return Math.floor(Math.random() * exp);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export function isAbortError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const name = (err as { name?: unknown }).name;
	return name === "AbortError";
}

const ASCTIME_DATE = /^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;
const RFC_850_YEAR = /-(\d{2})(?= \d{2}:\d{2}:\d{2} GMT$)/;
const HTTP_LEAP_SECOND = /(\d{2}:\d{2}):60(?= (?:GMT|\d{4})$)/;

function parseHttpDate(rawValue: string, now: number): number {
	const value = rawValue.replace(HTTP_LEAP_SECOND, "$1:59");
	const adjustmentMs = value === rawValue ? 0 : 1000;
	const parse = (input: string) => Date.parse(input) + adjustmentMs;
	if (ASCTIME_DATE.test(value)) return parse(`${value} GMT`);
	const shortYear = RFC_850_YEAR.exec(value)?.[1];
	if (shortYear === undefined) return parse(value);

	// RFC 9110 uses a rolling 50-year cutoff for two-digit HTTP years.
	const cutoff = new Date(now);
	const cutoffYear = cutoff.getUTCFullYear() + 50;
	cutoff.setUTCFullYear(cutoffYear);
	const year = Math.floor(cutoffYear / 100) * 100 + Number(shortYear);
	const date = parse(value.replace(RFC_850_YEAR, `-${year}`));
	return date > cutoff.getTime() ? parse(value.replace(RFC_850_YEAR, `-${year - 100}`)) : date;
}

/**
 * Парсит заголовок Retry-After. Возвращает задержку в мс или null, если
 * заголовок невалидный или отсутствует. Поддерживает числовую форму
 * («секунды») и HTTP-date. Positive overflow is Infinity and must stop retries.
 */
export function parseRetryAfter(header: string | null): number | null {
	if (!header) return null;
	const trimmed = header.trim();
	if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10) * 1000;
	const now = Date.now();
	const date = parseHttpDate(trimmed, now);
	if (Number.isNaN(date)) return null;
	return Math.max(0, date - now);
}
