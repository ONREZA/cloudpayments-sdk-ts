/**
 * HTTP-транспорт CloudPayments SDK.
 *
 * Реализует:
 *  - POST к API с Basic Auth заголовком
 *  - идемпотентность через X-Request-ID
 *  - retry с backoff для 429/5xx/сетевых ошибок
 *  - timeout через AbortController
 *  - маппинг HTTP-ответов в доменные ошибки
 *  - client-side concurrency limit (семafore)
 *  - telemetry hooks (onRequest / onResponse / onError)
 *
 * НЕ обрабатывает распаковку { Success, Message, Model } — это уровень модулей.
 */

import { CP_SDK_NAME, CP_SDK_VERSION } from "../_generated/meta.js";
import { buildBasicAuthHeader, type CloudPaymentsCredentials } from "../auth/basic.js";
import {
	CloudPaymentsAuthError,
	CloudPaymentsHttpError,
	CloudPaymentsNetworkError,
	CloudPaymentsRateLimitError,
	CloudPaymentsSdkError,
	CloudPaymentsUnknownOutcomeError,
} from "../errors/index.js";
import {
	computeBackoffMs,
	isAbortError,
	mergeRetryOptions,
	parseRetryAfter,
	type RetryOptions,
	sleep,
} from "./retry.js";
import {
	createReplayDeadline,
	getRequestState,
	isReplayDeadlineReached,
	type ReplayDeadline,
	type RequestState,
} from "./request-state.js";
import { Semaphore } from "./semaphore.js";

export interface RequestContext {
	method: "POST";
	url: string;
	/** Безопасные для логирования заголовки. Authorization намеренно исключён. */
	headers: Record<string, string>;
	attempt: number;
}

export interface ResponseContext {
	request: RequestContext;
	status: number;
	statusText: string;
	/** Время от начала запроса до получения ответа, мс. */
	durationMs: number;
}

export interface ErrorContext {
	request: RequestContext;
	error: unknown;
	durationMs: number;
}

export interface TelemetryHooks {
	onRequest?: (ctx: RequestContext) => void | Promise<void>;
	onResponse?: (ctx: ResponseContext) => void | Promise<void>;
	onError?: (ctx: ErrorContext) => void | Promise<void>;
	/** Ошибки telemetry не влияют на сетевой запрос и передаются только сюда. */
	onHookError?: (
		hook: "onRequest" | "onResponse" | "onError",
		error: unknown,
	) => void | Promise<void>;
}

export type RequestReplaySafety = "safe" | "requires-idempotency";

export interface HttpTransportOptions {
	/** API origin для относительных endpoint paths. По умолчанию `https://api.cloudpayments.ru`. */
	baseUrl?: string;
	/** Timeout на запрос в мс. По умолчанию 60_000. */
	timeoutMs?: number;
	/** Retry-опции. См. {@link RetryOptions}. */
	retry?: RetryOptions;
	/**
	 * Максимум одновременных in-flight запросов. У CP лимит 5 для test / 30
	 * для prod терминалов — при превышении возвращают 429. Клиентский
	 * semaphore позволяет self-throttle. По умолчанию без ограничений.
	 */
	concurrency?: number;
	/** Кастомный fetch для совместимого runtime или тестов. */
	fetch?: typeof fetch;
	/** User-Agent, по умолчанию `@onreza/cloudpayments-sdk/<version>`. */
	userAgent?: string;
	/** Хуки для логирования / трейсинга. */
	hooks?: TelemetryHooks;
}

export interface HttpClientOptions extends HttpTransportOptions {
	credentials: CloudPaymentsCredentials;
}

/** Опции транспорта для публичных методов, не использующих HTTP Basic Auth. */
export type PublicHttpClientOptions = HttpTransportOptions;

export interface PostOptions {
	/** X-Request-ID для идемпотентности — CP хранит результат 1 час. */
	idempotencyKey?: string;
	/** AbortSignal от пользователя. */
	signal?: AbortSignal;
	/** Разрешить retry для этого конкретного запроса (переопределяет клиентский retry). */
	retry?: RetryOptions | false;
	/**
	 * `safe` разрешает replay без X-Request-ID и предназначен только для
	 * семантически read-only endpoint-ов. Mutation по умолчанию требует ключ.
	 */
	replaySafety?: RequestReplaySafety;
}

const DEFAULT_USER_AGENT = `${CP_SDK_NAME}/${CP_SDK_VERSION}`;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// eslint-disable-next-line no-control-regex -- Request IDs must not contain HTTP control characters.
const REQUEST_ID_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

abstract class BaseCloudPaymentsHttpClient {
	readonly #authorization: string | undefined;
	readonly #baseUrl: URL;
	readonly #timeoutMs: number;
	readonly #retry: Required<RetryOptions>;
	readonly #fetch: typeof fetch;
	readonly #userAgent: string;
	readonly #semaphore: Semaphore | null;
	readonly #hooks: TelemetryHooks;

	protected constructor(opts: HttpTransportOptions, authorization?: string) {
		this.#authorization = authorization;
		this.#baseUrl = new URL(opts.baseUrl ?? "https://api.cloudpayments.ru");
		this.#timeoutMs = opts.timeoutMs ?? 60_000;
		if (
			!Number.isFinite(this.#timeoutMs) ||
			this.#timeoutMs <= 0 ||
			this.#timeoutMs > 2_147_483_647
		) {
			throw new RangeError("timeoutMs must be finite, positive and <= 2147483647");
		}
		this.#retry = mergeRetryOptions(opts.retry);
		const fetch = opts.fetch ?? globalThis.fetch;
		this.#fetch = fetch === globalThis.fetch ? fetch.bind(globalThis) : fetch;
		this.#userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
		this.#semaphore = opts.concurrency === undefined ? null : new Semaphore(opts.concurrency);
		this.#hooks = opts.hooks ?? {};
	}

	/**
	 * Отправляет POST на абсолютный или относительный URL. Возвращает JSON body.
	 * HTTP-уровень — не бизнес: { Success: false } здесь НЕ бросается.
	 */
	async post<T>(url: string, body: unknown, opts: PostOptions = {}): Promise<T> {
		const requestState = getRequestState(opts);
		opts = { ...opts };
		const absoluteUrl = this.#resolveUrl(url);
		if (opts.idempotencyKey !== undefined) {
			try {
				if (
					typeof opts.idempotencyKey !== "string" ||
					!opts.idempotencyKey ||
					REQUEST_ID_CONTROL_CHARACTERS.test(opts.idempotencyKey) ||
					new Headers({ "X-Request-ID": opts.idempotencyKey }).get("X-Request-ID") !==
						opts.idempotencyKey
				) {
					throw new Error("Idempotency key must be a nonempty, unchanged HTTP header value");
				}
			} catch (cause) {
				throw new CloudPaymentsSdkError("Invalid idempotency key", cause);
			}
		}

		const configuredRetry =
			opts.retry === false
				? { ...this.#retry, maxAttempts: 1 }
				: mergeRetryOptions({ ...this.#retry, ...(opts.retry ?? {}) });
		const replayAllowed = opts.replaySafety === "safe" || Boolean(opts.idempotencyKey);
		const retryCfg = replayAllowed ? configuredRetry : { ...configuredRetry, maxAttempts: 1 };

		let payload: string | undefined;
		try {
			payload = JSON.stringify(body ?? {});
		} catch (cause) {
			throw new CloudPaymentsSdkError("Request body is not JSON-serializable", cause);
		}
		if (payload === undefined) {
			throw new CloudPaymentsSdkError("Request body is not JSON-serializable");
		}
		let abortScope: AbortController | undefined;
		if (opts.signal) {
			// Caller listeners may stop propagation on the original signal.
			abortScope = new AbortController();
			opts.signal = AbortSignal.any([opts.signal, abortScope.signal]);
		}
		const exec = () =>
			this.#executeWithRetry<T>(absoluteUrl, payload, retryCfg, opts, requestState);
		try {
			return await (this.#semaphore ? this.#semaphore.run(exec, opts.signal) : exec());
		} finally {
			// Unlink the dependent signal even if the caller reuses a long-lived signal.
			abortScope?.abort();
		}
	}

	async #executeWithRetry<T>(
		absoluteUrl: string,
		payload: string,
		retryCfg: Required<RetryOptions>,
		opts: PostOptions,
		requestState?: RequestState,
	): Promise<T> {
		const baseHeaders: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json",
			"User-Agent": this.#userAgent,
		};
		if (this.#authorization) baseHeaders.Authorization = this.#authorization;
		if (opts.idempotencyKey) baseHeaders["X-Request-ID"] = opts.idempotencyKey;
		const telemetryHeaders = { ...baseHeaders };
		delete telemetryHeaders.Authorization;

		let lastError: unknown = null;
		let earlierAttemptUncertain = false;
		let replayDeadline: ReplayDeadline | undefined;
		const checkReplayWindow = (delayMs = 0, error = lastError) => {
			if (isReplayDeadlineReached(replayDeadline, delayMs)) {
				if (!earlierAttemptUncertain && error instanceof CloudPaymentsRateLimitError) {
					throw error;
				}
				throw new CloudPaymentsUnknownOutcomeError(absoluteUrl, error);
			}
		};
		const waitBeforeRetry = async (error: unknown, delayMs: number) => {
			lastError = error;
			opts.signal?.throwIfAborted();
			checkReplayWindow(delayMs);
			await sleep(delayMs, opts.signal);
		};
		for (let attempt = 0; attempt < retryCfg.maxAttempts; attempt++) {
			const reqCtx: RequestContext = {
				method: "POST",
				url: absoluteUrl,
				headers: { ...telemetryHeaders },
				attempt,
			};
			const timeoutCtrl = new AbortController();
			const onUserAbort = () => timeoutCtrl.abort(opts.signal?.reason);
			let timedOut = false;
			let redirectError: CloudPaymentsNetworkError | CloudPaymentsUnknownOutcomeError | undefined;
			let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
			const stopAttempt = () => {
				if (timeoutHandle !== undefined) {
					clearTimeout(timeoutHandle);
					timeoutHandle = undefined;
				}
				opts.signal?.removeEventListener("abort", onUserAbort);
			};
			let startedAt = Date.now();
			try {
				opts.signal?.throwIfAborted();
				if (this.#hooks.onRequest) {
					await waitForHook(
						this.#invokeHook("onRequest", () => this.#hooks.onRequest?.(reqCtx)),
						opts.signal,
					);
				}
				opts.signal?.throwIfAborted();
				opts.signal?.addEventListener("abort", onUserAbort, { once: true });
				timeoutHandle = setTimeout(() => {
					timedOut = true;
					timeoutCtrl.abort(new DOMException("Request timeout", "TimeoutError"));
				}, this.#timeoutMs);
				startedAt = Date.now();
				checkReplayWindow();
				if (opts.replaySafety !== "safe" && opts.idempotencyKey) {
					replayDeadline ??= createReplayDeadline();
					if (requestState) requestState.replayDeadline = replayDeadline;
				}

				const res = await this.#fetch(absoluteUrl, {
					method: "POST",
					headers: { ...baseHeaders },
					body: payload,
					signal: timeoutCtrl.signal,
					redirect: "manual",
				});
				// Reject redirects on runtimes that only support manual or follow.
				if (REDIRECT_STATUSES.has(res.status) || res.type === "opaqueredirect") {
					void res.body?.cancel().catch(() => undefined);
					const message = "CloudPayments HTTP redirect rejected";
					const cause =
						res.type === "opaqueredirect"
							? new TypeError(message)
							: new CloudPaymentsHttpError(
									res.status,
									res.statusText,
									"",
									parseRetryAfter(res.headers.get("Retry-After")),
								);
					redirectError = this.#networkError(message, cause, absoluteUrl, opts, replayDeadline);
					throw redirectError;
				}

				const text = res.ok ? await res.text() : await safeText(res);
				stopAttempt();
				const durationMs = Date.now() - startedAt;
				const respCtx: ResponseContext = {
					request: reqCtx,
					status: res.status,
					statusText: res.statusText,
					durationMs,
				};
				await this.#invokeHook("onResponse", () => this.#hooks.onResponse?.(respCtx));

				if (res.ok) {
					if (!text) return {} as T;
					try {
						return JSON.parse(text) as T;
					} catch (cause) {
						const contractError = new CloudPaymentsSdkError(
							"CloudPayments returned invalid JSON",
							cause,
						);
						throw this.#ambiguousOutcomeError(contractError, absoluteUrl, opts, replayDeadline);
					}
				}

				// non-2xx
				if (res.status === 401 && this.#authorization) {
					throw new CloudPaymentsAuthError(res.statusText, text);
				}
				const retryAfterMs = parseRetryAfter(res.headers.get("Retry-After"));
				const rateLimited = res.status === 429;
				const retryable = retryCfg.retryableStatuses.includes(res.status);
				const httpErr = rateLimited
					? new CloudPaymentsRateLimitError(res.statusText, text, retryAfterMs)
					: new CloudPaymentsHttpError(res.status, res.statusText, text, retryAfterMs);
				if (rateLimited) checkReplayWindow(retryAfterMs ?? 0, httpErr);
				if (!rateLimited && (res.status >= 500 || retryable)) {
					const outcomeError = this.#ambiguousOutcomeError(
						httpErr,
						absoluteUrl,
						opts,
						replayDeadline,
					);
					if (outcomeError !== httpErr) throw outcomeError;
				}
				if (
					retryable &&
					attempt + 1 < retryCfg.maxAttempts &&
					(retryAfterMs === null || retryAfterMs <= retryCfg.maxDelayMs)
				) {
					earlierAttemptUncertain ||= !rateLimited;
					await waitBeforeRetry(
						httpErr,
						retryAfterMs ?? computeBackoffMs(attempt, retryCfg.baseDelayMs, retryCfg.maxDelayMs),
					);
					continue;
				}
				throw httpErr;
			} catch (err) {
				stopAttempt();
				const durationMs = Date.now() - startedAt;
				if (opts.signal?.aborted) {
					const abortReason: unknown = opts.signal.reason;
					void this.#invokeHook("onError", () =>
						this.#hooks.onError?.({ request: reqCtx, error: abortReason, durationMs }),
					);
					throw abortReason;
				}
				// A stalled error body does not invalidate the HTTP status or Retry-After.
				const terminal =
					err instanceof CloudPaymentsHttpError ||
					(redirectError !== undefined && err === redirectError) ||
					err instanceof CloudPaymentsSdkError ||
					err instanceof CloudPaymentsUnknownOutcomeError;
				const error = terminal
					? err
					: this.#networkError(
							timedOut || isAbortError(err) ? "Request timeout" : "Network error",
							err,
							absoluteUrl,
							opts,
							replayDeadline,
						);
				if (this.#hooks.onError) {
					await waitForHook(
						this.#invokeHook("onError", () =>
							this.#hooks.onError?.({ request: reqCtx, error, durationMs }),
						),
						opts.signal,
					);
					opts.signal?.throwIfAborted();
				}
				if (!terminal && retryCfg.retryOnNetworkError && attempt + 1 < retryCfg.maxAttempts) {
					earlierAttemptUncertain = true;
					await waitBeforeRetry(
						error,
						computeBackoffMs(attempt, retryCfg.baseDelayMs, retryCfg.maxDelayMs),
					);
					continue;
				}
				throw error;
			} finally {
				stopAttempt();
			}
		}
		throw lastError ?? new CloudPaymentsNetworkError("Retry limit exhausted", null);
	}

	#resolveUrl(url: string): string {
		const resolved = new URL(url, this.#baseUrl);
		if (resolved.origin !== this.#baseUrl.origin) {
			throw new CloudPaymentsSdkError(
				`Refusing to send a CloudPayments request to external origin: ${resolved.origin}`,
			);
		}
		return resolved.toString();
	}

	#networkError(
		message: string,
		cause: unknown,
		endpoint: string,
		opts: PostOptions,
		replayDeadline?: ReplayDeadline,
	): CloudPaymentsNetworkError | CloudPaymentsUnknownOutcomeError {
		if (this.#isUnprotectedMutation(opts, replayDeadline))
			return new CloudPaymentsUnknownOutcomeError(endpoint, cause);
		return new CloudPaymentsNetworkError(message, cause);
	}

	#ambiguousOutcomeError<T extends CloudPaymentsHttpError | CloudPaymentsSdkError>(
		error: T,
		endpoint: string,
		opts: PostOptions,
		replayDeadline?: ReplayDeadline,
	): T | CloudPaymentsUnknownOutcomeError {
		return this.#isUnprotectedMutation(opts, replayDeadline)
			? new CloudPaymentsUnknownOutcomeError(endpoint, error)
			: error;
	}

	#isUnprotectedMutation(opts: PostOptions, replayDeadline?: ReplayDeadline): boolean {
		return (
			opts.replaySafety !== "safe" &&
			(!opts.idempotencyKey || isReplayDeadlineReached(replayDeadline))
		);
	}

	async #invokeHook(
		name: "onRequest" | "onResponse" | "onError",
		invoke: () => void | Promise<void> | undefined,
	): Promise<void> {
		try {
			await invoke();
		} catch (error) {
			try {
				await this.#hooks.onHookError?.(name, error);
			} catch {
				// Telemetry не является частью платёжного результата.
			}
		}
	}
}

/** HTTP-клиент для серверных методов с Basic Auth. */
export class CloudPaymentsHttpClient extends BaseCloudPaymentsHttpClient {
	constructor(opts: HttpClientOptions) {
		const { credentials, ...transportOptions } = opts;
		super(transportOptions, buildBasicAuthHeader(credentials));
	}
}

/** HTTP-клиент для публичных методов без Authorization-заголовка. */
export class CloudPaymentsPublicHttpClient extends BaseCloudPaymentsHttpClient {
	constructor(opts: PublicHttpClientOptions = {}) {
		super(opts);
	}
}

async function waitForHook(completion: Promise<void>, signal?: AbortSignal): Promise<void> {
	if (!signal) return completion;
	if (signal.aborted) return;
	// The hook may finish later. Its own handler still reports any failure.
	const aborted = Promise.withResolvers<void>();
	const onAbort = () => aborted.resolve();
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		await Promise.race([completion, aborted.promise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

async function safeText(res: Response): Promise<string> {
	try {
		return await res.text();
	} catch {
		return "";
	}
}
