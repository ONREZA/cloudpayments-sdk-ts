/**
 * Модуль payments — платежи, выплаты, 3DS, получение/выгрузка транзакций.
 * Соответствует разделу «API» из документации CloudPayments.
 */

import type {
	PaymentsAuthCryptogramRequest,
	PaymentsAuthTokenRequest,
	PaymentsChargeCryptogramRequest,
	PaymentsChargeTokenRequest,
	PaymentsConfirmRequest,
	PaymentsFindLegacyRequest,
	PaymentsFindRequest,
	PaymentsGetRequest,
	PaymentsListByDayRequest,
	PaymentsListByPeriodRequest,
	PaymentsListClaimsByPeriodRequest,
	PaymentsListTokensRequest,
	PaymentsPayoutCryptogramRequest,
	PaymentsPayoutSbpRequest,
	PaymentsPayoutTokenRequest,
	PaymentsPost3dsRequest,
	PaymentsRefundRequest,
	PaymentsTestRequest,
	PaymentsVoidRequest,
} from "../_generated/endpoints.js";
import {
	PAYMENTS_AUTH_CRYPTOGRAM_URL,
	PAYMENTS_AUTH_TOKEN_URL,
	PAYMENTS_CHARGE_CRYPTOGRAM_URL,
	PAYMENTS_CHARGE_TOKEN_URL,
	PAYMENTS_CONFIRM_URL,
	PAYMENTS_FIND_LEGACY_URL,
	PAYMENTS_FIND_URL,
	PAYMENTS_GET_URL,
	PAYMENTS_LIST_BY_DAY_URL,
	PAYMENTS_LIST_BY_PERIOD_URL,
	PAYMENTS_LIST_CLAIMS_BY_PERIOD_URL,
	PAYMENTS_LIST_TOKENS_URL,
	PAYMENTS_PAYOUT_CRYPTOGRAM_URL,
	PAYMENTS_PAYOUT_SBP_URL,
	PAYMENTS_PAYOUT_TOKEN_URL,
	PAYMENTS_POST3DS_URL,
	PAYMENTS_REFUND_URL,
	PAYMENTS_TEST_URL,
	PAYMENTS_VOID_URL,
} from "../_generated/endpoints.js";
import { CloudPaymentsBusinessError, CloudPaymentsSdkError } from "../errors/index.js";
import type { ApiEnvelope, Chargeback, TokenRecord, Transaction } from "../types.js";
import { BaseModule, type ExecOptions } from "./base.js";

export class PaymentsModule extends BaseModule {
	/**
	 * Тестовый пинг. Возвращает GUID сервера, лежащий в поле Message (редкий
	 * случай — у CP только /test кладёт ответ туда, без Model). Бросает
	 * {@link CloudPaymentsBusinessError} если Success=false.
	 */
	async test(body: PaymentsTestRequest = {}, opts?: ExecOptions): Promise<string> {
		const env = await this.http.post<ApiEnvelope<never>>(PAYMENTS_TEST_URL, body, {
			...opts,
			replaySafety: "safe",
		});
		this.validateEnvelope(env);
		if (!env.Success)
			throw new CloudPaymentsBusinessError(env.Message ?? "", null, undefined, env.ErrorCode);
		if (typeof env.Message !== "string" || !env.Message)
			throw new CloudPaymentsSdkError("CloudPayments test response has no Message");
		return env.Message;
	}

	/** Одностадийная оплата по криптограмме. Бросает 3DsRequiredError при необходимости 3DS. */
	chargeCryptogram(
		body: PaymentsChargeCryptogramRequest,
		opts?: ExecOptions,
	): Promise<Transaction> {
		return this.execTransaction(PAYMENTS_CHARGE_CRYPTOGRAM_URL, body, opts, true);
	}

	/** Двухстадийная оплата по криптограмме (auth). Требует последующего {@link confirm}. */
	authCryptogram(body: PaymentsAuthCryptogramRequest, opts?: ExecOptions): Promise<Transaction> {
		return this.execTransaction(PAYMENTS_AUTH_CRYPTOGRAM_URL, body, opts, true);
	}

	/** Завершить 3DS: после того как плательщик вернулся с TermUrl с PaRes. */
	post3ds(body: PaymentsPost3dsRequest, opts?: ExecOptions): Promise<Transaction> {
		return this.execTransaction(PAYMENTS_POST3DS_URL, body, opts);
	}

	/** Одностадийная оплата по сохранённому токену (рекарринг). */
	chargeToken(body: PaymentsChargeTokenRequest, opts?: ExecOptions): Promise<Transaction> {
		return this.execTransaction(PAYMENTS_CHARGE_TOKEN_URL, body, opts, true);
	}

	/** Двухстадийная оплата по сохранённому токену. */
	authToken(body: PaymentsAuthTokenRequest, opts?: ExecOptions): Promise<Transaction> {
		return this.execTransaction(PAYMENTS_AUTH_TOKEN_URL, body, opts, true);
	}

	/** Подтверждение двухстадийного платежа (списание после auth). */
	confirm(body: PaymentsConfirmRequest, opts?: ExecOptions): Promise<void> {
		return this.exec<PaymentsConfirmRequest, void>(PAYMENTS_CONFIRM_URL, body, opts, {
			allowMissingModel: true,
		});
	}

	/** Отмена авторизации (до confirm). */
	void(body: PaymentsVoidRequest, opts?: ExecOptions): Promise<void> {
		return this.exec<PaymentsVoidRequest, void>(PAYMENTS_VOID_URL, body, opts, {
			allowMissingModel: true,
		});
	}

	/** Возврат денег по завершённой транзакции. */
	refund(body: PaymentsRefundRequest, opts?: ExecOptions): Promise<{ TransactionId: number }> {
		return this.exec<PaymentsRefundRequest, { TransactionId: number }>(
			PAYMENTS_REFUND_URL,
			body,
			opts,
			{ validateModel: validateTransactionId },
		);
	}

	/** Выплата на карту по криптограмме. */
	payoutCryptogram(
		body: PaymentsPayoutCryptogramRequest,
		opts?: ExecOptions,
	): Promise<Transaction> {
		return this.execTransaction(PAYMENTS_PAYOUT_CRYPTOGRAM_URL, body, opts);
	}

	/** Выплата на карту по сохранённому токену. */
	payoutToken(body: PaymentsPayoutTokenRequest, opts?: ExecOptions): Promise<Transaction> {
		return this.execTransaction(PAYMENTS_PAYOUT_TOKEN_URL, body, opts);
	}

	/** Выплата по СБП. */
	payoutSbp(body: PaymentsPayoutSbpRequest, opts?: ExecOptions): Promise<Transaction> {
		return this.execTransaction(PAYMENTS_PAYOUT_SBP_URL, body, opts);
	}

	private async execTransaction<TReq>(
		url: string,
		body: TReq,
		opts: ExecOptions = {},
		detect3ds = false,
	): Promise<Transaction> {
		return this.exec<TReq, Transaction>(url, body, opts, {
			detect3ds,
			validateModel: validateTransaction,
		});
	}

	/**
	 * Получить одну транзакцию по ID. Возвращает Transaction независимо от
	 * того в каком она статусе (Completed/Authorized/Cancelled/Declined). CP
	 * для read-запросов возвращает Success=false если транзакция не в
	 * «успешном» статусе, но в Model всё равно лежит полноценный Transaction —
	 * мы его и отдаём. Бросаем {@link CloudPaymentsBusinessError} только если
	 * Model пуст (транзакция не найдена, неверный ID и т.п.).
	 */
	get(body: PaymentsGetRequest, opts?: ExecOptions): Promise<Transaction> {
		return this.readTransaction(PAYMENTS_GET_URL, body, opts);
	}

	private async readTransaction(
		url: string,
		body: PaymentsGetRequest | PaymentsFindRequest | PaymentsFindLegacyRequest,
		opts?: ExecOptions,
	): Promise<Transaction> {
		const expectedTransactionId = "TransactionId" in body ? body.TransactionId : undefined;
		const env = await this.http.post<ApiEnvelope<Transaction>>(url, body, {
			...opts,
			replaySafety: "safe",
		});
		this.validateEnvelope(env);
		if (env.Model !== undefined && env.Model !== null) {
			const model = validateTransaction(env.Model);
			if (expectedTransactionId !== undefined && model.TransactionId !== expectedTransactionId) {
				throw new CloudPaymentsSdkError("CloudPayments returned a different transaction");
			}
			return model;
		}
		if (env.Success)
			throw new CloudPaymentsSdkError("CloudPayments successful response has no Model");
		throw new CloudPaymentsBusinessError(
			env.Message ?? "Transaction not found",
			env.Model,
			undefined,
			env.ErrorCode,
		);
	}

	/** Найти последнюю операцию по InvoiceId через актуальный v2 endpoint. */
	find(body: PaymentsFindRequest, opts?: ExecOptions): Promise<Transaction> {
		return this.readTransaction(PAYMENTS_FIND_URL, body, opts);
	}

	/** @deprecated Старый endpoint не ищет возвраты и выплаты. Используйте {@link find}. */
	findLegacy(body: PaymentsFindLegacyRequest, opts?: ExecOptions): Promise<Transaction> {
		return this.readTransaction(PAYMENTS_FIND_LEGACY_URL, body, opts);
	}

	/** Список транзакций за сутки. */
	listByDay(body: PaymentsListByDayRequest, opts?: ExecOptions): Promise<Transaction[]> {
		return this.exec<PaymentsListByDayRequest, Transaction[]>(
			PAYMENTS_LIST_BY_DAY_URL,
			body,
			opts,
			{ replaySafety: "safe" },
		);
	}

	/** Список транзакций за произвольный период. */
	listByPeriod(body: PaymentsListByPeriodRequest, opts?: ExecOptions): Promise<Transaction[]> {
		return this.exec<PaymentsListByPeriodRequest, Transaction[]>(
			PAYMENTS_LIST_BY_PERIOD_URL,
			body,
			opts,
			{ replaySafety: "safe" },
		);
	}

	/**
	 * Async-iterator по всем страницам `listByPeriod`. Останавливается когда
	 * очередная страница приходит пустой. Каждая итерация — один батч Transaction[],
	 * чтобы caller сам решил collect в array или stream-process.
	 * A supplied idempotency key applies to page 1 only. Later pages are read-only.
	 *
	 * @example
	 * for await (const batch of cp.payments.iterateByPeriod({
	 *   CreatedDateGte: "2026-04-01",
	 *   CreatedDateLte: "2026-04-30",
	 * })) {
	 *   for (const tx of batch) { ... }
	 * }
	 */
	async *iterateByPeriod(
		body: Omit<PaymentsListByPeriodRequest, "PageNumber">,
		opts?: ExecOptions,
	): AsyncGenerator<Transaction[], void, void> {
		const { idempotencyKey, ...readOptions } = opts ?? {};
		let page = 1;
		while (true) {
			const pageOptions =
				page === 1 && idempotencyKey !== undefined
					? { ...readOptions, idempotencyKey }
					: readOptions;
			const batch = await this.listByPeriod({ ...body, PageNumber: page }, pageOptions);
			if (batch.length === 0) return;
			yield batch;
			page++;
		}
	}

	/** Список претензий за период. */
	listClaimsByPeriod(
		body: PaymentsListClaimsByPeriodRequest,
		opts?: ExecOptions,
	): Promise<Chargeback[]> {
		return this.exec<PaymentsListClaimsByPeriodRequest, Chargeback[]>(
			PAYMENTS_LIST_CLAIMS_BY_PERIOD_URL,
			body,
			opts,
			{ replaySafety: "safe" },
		);
	}

	/** Выгрузка сохранённых токенов. */
	listTokens(
		body: PaymentsListTokensRequest = { PageNumber: 1 },
		opts?: ExecOptions,
	): Promise<TokenRecord[]> {
		return this.exec<PaymentsListTokensRequest, TokenRecord[]>(
			PAYMENTS_LIST_TOKENS_URL,
			body,
			opts,
			{ replaySafety: "safe" },
		);
	}
}

function validateTransaction(model: Transaction): Transaction {
	validateTransactionId(model);
	if (typeof model.Status !== "string" || !model.Status) {
		throw new CloudPaymentsSdkError("CloudPayments response has an invalid transaction Model");
	}
	return model;
}

function validateTransactionId(model: { TransactionId: number }): void {
	if (
		!model ||
		typeof model !== "object" ||
		!Number.isSafeInteger(model.TransactionId) ||
		model.TransactionId <= 0
	) {
		throw new CloudPaymentsSdkError("CloudPayments response has an invalid transaction Model");
	}
}
