# @onreza/cloudpayments-sdk

Типизированный TypeScript SDK для [API CloudPayments](https://developers.cloudpayments.ru) и [CloudKassir](https://developers.cloudkassir.ru). Требует Node.js 24+; package artifact проверяется на минимальном и актуальном Node 24, unit-контракты — в Bun. Транспорт использует стандартные `fetch` и WebCrypto API.
Публикуется один ESM artifact; `require()` поддержан встроенным в Node 24 механизмом `require(esm)`.

- ✅ Покрытие распознанных методов CloudPayments/CloudKassir и 8 типов webhook-уведомлений
- ✅ Строгая типизация запросов и ответов: `Transaction`, `Subscription`, `Order`, `TokenRecord`, `ThreeDsChallenge`
- ✅ Типизированные Widget, PaymentBlocks и Checkout через отдельный browser subpath
- ✅ Union-типы из справочников: `Currency`, `ReasonCode`, `TransactionStatus`, `CultureName`, …
- ✅ Кроссрантайм WebCrypto для HMAC верификации webhook'ов
- ✅ Безопасный retry: read-only операции и mutation с `X-Request-ID`
- ✅ Идемпотентность через `X-Request-ID`
- ✅ Автоматическое распознавание 3-D Secure challenge → `CloudPayments3DsRequiredError`

Прежние QR image методы T-Pay/SberPay сохранены отдельным источником совместимости:
текущая документация больше их не описывает. Это не квалификация их доступности
у провайдера; подробности — в [CONTRIBUTING.md](./CONTRIBUTING.md).

## Установка

```bash
npm install @onreza/cloudpayments-sdk
# или
bun add @onreza/cloudpayments-sdk
```

## Браузерные интеграции

Browser API вынесены в `@onreza/cloudpayments-sdk/browser`. Импорт безопасен для
SSR: `document` используется только при явном вызове загрузчика. Скрипты всегда
загружаются с официальных CloudPayments CDN; произвольный URL загрузчик не
принимает.

### Платёжный Widget

```ts
import { loadCloudPaymentsWidget, waitForWidgetResult } from "@onreza/cloudpayments-sdk/browser";

const { CloudPayments } = await loadCloudPaymentsWidget({ nonce: cspNonce });
const widget = new CloudPayments();
const paymentResult = widget.start({
	publicTerminalId: "test_api_00000000000000000000002",
	amount: 1_001,
	currency: "RUB",
	paymentSchema: "Single",
	description: "Заказ #42",
	externalId: "order-42",
	retryPayment: false,
});
const observation = await waitForWidgetResult(paymentResult, { timeoutMs: 30_000 });
// Reconcile this checkout on your backend for BOTH reported and pending outcomes.
// To wait again, reuse paymentResult; do not call widget.start() again.
```

SDK намеренно типизирует только современный `start()`: устаревшие
`pay`/`charge`/`auth` не входят в публичный контракт. Для управления актуальным
виджетом доступны `close` и коллбэки экземпляра.

`waitForWidgetResult` ограничивает только ожидание интерфейса. Если Promise
виджета не завершился, отменён сигнал ожидания или Promise отклонён, результат —
`{ status: "pending", reason }` (`timeout`, `aborted` или `error`; последний
сохраняет исходный `error`). Завершившийся Promise возвращается как
`{ status: "reported", result }` без потери полей провайдера. `reported` означает
сообщение виджета: даже `success`, `fail` и `cancel` требуют серверной сверки;
`wait`, `appointment`, `isAwaitingResult` и криптограмма не подтверждают списание.
По умолчанию ожидание ограничено 30 секундами; можно передать `signal`.
`CloudPaymentsClient.timeoutMs` ограничивает HTTP-запросы и не ограничивает
ожидание виджета или банковскую аутентификацию.

Наблюдатель не закрывает виджет, не меняет callbacks и не запускает оплату.
Поздний ответ остаётся доступен через сохранённый `paymentResult`; повторный
вызов наблюдателя ждёт этот же Promise. Сохраняйте именно Promise одного
`widget.start()`, а не функцию, повторно запускающую оплату. После перезагрузки
страницы восстанавливайте checkout по его серверному идентификатору.

### Платёжный конструктор PaymentBlocks

```ts
import { loadCloudPaymentsPaymentBlocks } from "@onreza/cloudpayments-sdk/browser";

const { PaymentBlocks } = await loadCloudPaymentsPaymentBlocks();
const blocks = new PaymentBlocks({
	publicTerminalId: "test_api_00000000000000000000002",
	amount: 1_001,
	currency: "RUB",
	paymentSchema: "Single",
});
blocks.on("success", (result) => console.log(result.data?.transactionId));
blocks.mount(document.getElementById("payment-form")!);
```

### Checkout и криптограмма

```ts
import { loadCloudPaymentsCheckout } from "@onreza/cloudpayments-sdk/browser";

const { Checkout } = await loadCloudPaymentsCheckout();
const checkout = new Checkout({ publicId: "test_api_00000000000000000000002" });
const cryptogram = await checkout.createPaymentCryptogram({
	cardNumber: "4242 4242 4242 4242",
	expDateMonthYear: "12/30",
	cvv: "911",
});
```

Checkout необходимо загружать именно с CDN CloudPayments. Не копируйте и не
собирайте `checkout.js` внутрь своего bundle; требования HTTPS, PCI DSS и запрет
на хранение криптограммы остаются ответственностью интеграции. Устаревшие
positional-конструктор и `createCryptogramPacket()` намеренно не типизированы.

## Быстрый старт

### 1. Инициализация клиента

```ts
import { CloudPaymentsClient } from "@onreza/cloudpayments-sdk";

const cp = new CloudPaymentsClient({
	publicId: process.env.CP_PUBLIC_ID!,
	apiSecret: process.env.CP_API_SECRET!,
});
```

### Публичный API Долями

Этот endpoint не использует API Secret и поэтому намеренно доступен через
отдельный клиент, который не отправляет `Authorization`:

```ts
import { CloudPaymentsPublicClient } from "@onreza/cloudpayments-sdk";

const publicCp = new CloudPaymentsPublicClient();
const payment = await publicCp.dolyame.createPaymentLink(
	{
		PublicId: "pk_0fe1d5c9cb47e8cf8d96102201419",
		AltPayType: "TcsBnplDolyame",
		Amount: 1_000,
		Scheme: "1",
		InvoiceId: "order-42",
	},
	{ idempotencyKey: "dolyame-order-42" },
);

res.redirect(payment.Link);
```

### 2. Оплата по криптограмме

```ts
import {
	CloudPaymentsClient,
	CloudPayments3DsRequiredError,
	CloudPaymentsBusinessError,
} from "@onreza/cloudpayments-sdk";

try {
	const tx = await cp.payments.chargeCryptogram(
		{
			Amount: 100,
			Currency: "RUB",
			IpAddress: req.ip,
			CardCryptogramPacket: req.body.cryptogram, // от Checkout.js на фронте
			AccountId: "user_123",
			Description: "Заказ #42",
		},
		{ idempotencyKey: "payment-order-42" },
	);
	// tx.Status === "Completed", tx.TransactionId, tx.Token, …
} catch (err) {
	if (err instanceof CloudPayments3DsRequiredError) {
		// Редирект плательщика на err.acsUrl с передачей MD=transactionId, PaReq=err.paReq
		res.render("3ds-redirect", { acsUrl: err.acsUrl, md: err.transactionId, paReq: err.paReq });
	} else if (err instanceof CloudPaymentsBusinessError) {
		// err.reasonCode — числовой код из справочника ReasonCode (5051, 5206, …)
		// err.apiErrorCode — отдельный верхнеуровневый ErrorCode ответа API, если он был
		// err.model — Transaction с деталями отказа
		console.error("Отказ:", err.apiMessage, "code:", err.reasonCode);
	}
}
```

### 3. Завершение 3-D Secure

После того как плательщик вернулся с TermUrl с `PaRes`:

```ts
const tx = await cp.payments.post3ds(
	{
		TransactionId: Number(req.body.MD),
		PaRes: req.body.PaRes,
	},
	{ idempotencyKey: `post3ds-${req.body.MD}` },
);
```

### 4. Webhook handler

CloudPayments и CloudKassir шлют уведомления разных типов (Check/Pay/Fail/Confirm/Refund/Recurrent/Cancel/Receipt) на разные URL. Заголовок подписи — `Content-HMAC` (или `X-Content-HMAC`).

```ts
import { verifyCheckWebhook, WebhookVerificationError } from "@onreza/cloudpayments-sdk/webhooks";

app.post("/cp-webhook/check", async (req, res) => {
	const contentHmac = req.get("content-hmac");
	const signature = contentHmac ?? req.get("x-content-hmac");

	try {
		const payload = await verifyCheckWebhook({
			rawBody: req.rawBody, // сырое тело — НЕ parsed JSON
			signature,
			signatureKind: contentHmac ? "content-hmac" : "x-content-hmac",
			apiSecret: process.env.CP_API_SECRET!,
			contentType: req.get("content-type"),
		});
		// payload типизирован как CheckNotificationPayload
		res.json({ code: 0 }); // одобряем платёж
	} catch (e) {
		if (e instanceof WebhookVerificationError) {
			console.warn("Reject webhook:", e.reason);
			// Authenticated parse failure можно retry; поддельную подпись — нельзя.
			res.status(e.signatureVerified ? 500 : 401).end();
		} else {
			throw e;
		}
	}
});
```

### Восстановление платежа и ожидание 3-D Secure

`Success` в envelope сообщает об API-вызове, а не о факте списания. Методы
`payments.get`, `find` и `findLegacy` возвращают найденную транзакцию и при
`Success: false`. SDK сохраняет исходные `Status`, `Reason`, `ReasonCode`,
`TransactionId` и даты; адаптер приложения должен сохранять их вместе со своим
состоянием, а не заменять одним `pending`.

| `Transaction.Status`                                | Значение для восстановления                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `AwaitingAuthentication`                            | Ожидается банковская аутентификация 3-D Secure; отдельное объяснение пользователю, наблюдение той же попытки |
| `Authorized`                                        | Средства авторизованы; двухстадийный платёж ещё не подтверждён                                               |
| `Completed`                                         | Операция завершена; сверьте её принадлежность, сумму, валюту и тип                                           |
| `Cancelled`, `Declined`                             | Операция отменена или отклонена; решение о следующей попытке принимает backend                               |
| Незнакомый статус, ошибка чтения, отсутствие ответа | Исход не установлен; сохраняйте запрет на повторное списание и продолжайте сверку                            |

По [контракту CloudPayments](https://developers.cloudpayments.ru/#statusy-operatsiy)
для `AwaitingAuthentication` нет серверной команды восстановления. Сам статус
не содержит URL банковской формы. `ThreeDomainSecure` в `Reason` сохраняется как
исходная строка и не является кодом отказа. Если при первоначальной оплате
получен `CloudPayments3DsRequiredError`, сохраните `transactionId` и данные
challenge для текущего flow; после возврата банка завершайте **ту же транзакцию**
через `post3ds`. Нельзя обещать возобновление банковской формы по одному ID
транзакции или автоматически вызывать новую оплату.

```ts
const tx = await cp.payments.get({ TransactionId: savedTransactionId });
if (tx.Status === "AwaitingAuthentication") {
	// Persist tx.Status, tx.Reason and tx.TransactionId with the existing attempt.
	// Show: "Complete 3-D Secure in your bank. We are checking this payment."
}
```

Сверка должна начинаться при запуске checkout, независимо от callbacks виджета,
и продолжаться на backend после таймаута, закрытия формы или ухода со страницы.
При известном `TransactionId` используйте `get`: `find` возвращает последнюю
операцию по `InvoiceId`, а v2 включает также возвраты и выплаты. Ответ `Not found`
на поиск не доказывает, что ранее отправленный запрос не исполнялся.

`Check` — предварительная проверка, не подтверждение авторизации или списания.
Одобрение Check, истечение счёта, отмена HTTP-запроса и таймаут интерфейса не
делают поданную попытку безопасной для повторной оплаты. Не отмечайте такие
попытки как отказ только по возрасту.

Backend приложения отвечает за атомарное восстановление существующего checkout
без создания нового платёжного намерения и без расходования лимита создания.
Он также задаёт срок эскалации оператору, учитывает возраст поданных попыток в
health check и сохраняет их блокировку до установления исхода. Эти правила
требуют состояния приложения и не выполняются браузерным или HTTP-клиентом SDK.

### 5. Рекуррентные подписки

```ts
// 1. Сначала сделать charge с SaveCard=true, получить Token
const initial = await cp.payments.chargeCryptogram(
	{
		Amount: 100,
		Currency: "RUB",
		IpAddress: req.ip,
		CardCryptogramPacket: req.body.cryptogram,
		AccountId: "user_123",
		SaveCard: true,
	},
	{ idempotencyKey: "initial-user-123" },
);

// 2. Создать подписку
const sub = await cp.subscriptions.create(
	{
		Token: initial.Token!,
		AccountId: "user_123",
		Description: "Месячная подписка Pro",
		Email: "user@example.com",
		Amount: 499,
		Currency: "RUB",
		RequireConfirmation: false,
		StartDate: new Date().toISOString(),
		Interval: "Month",
		Period: 1,
	},
	{ idempotencyKey: "subscription-user-123" },
);
```

### 6. Разовое списание по сохранённому токену

```ts
const tx = await cp.payments.chargeToken(
	{
		Amount: 499,
		Currency: "RUB",
		AccountId: "user_123",
		Token: savedToken,
		TrInitiatorCode: 0, // 0 — инициирован ТСП, 1 — пользователем
		PaymentScheduled: 0, // 0 — без расписания
	},
	{ idempotencyKey: "renewal-subscription-42-period-7" },
);
```

### 7. Онлайн-чек CloudKassir

```ts
const submitted = await cp.kkt.submitReceipt(
	{
		Inn: "7700000000",
		Type: "Income",
		InvoiceId: "order-42",
		CustomerReceipt: {
			Items: [{ label: "Подписка Pro", price: 499, quantity: 1, amount: 499, vat: 20 }],
			taxationSystem: 0,
			amounts: { electronic: 499 },
		},
	},
	{ idempotencyKey: "receipt-order-42" },
);

const status = await cp.kkt.getReceiptStatus({ Id: submitted.Id });
// status.Status: "Processed" | "Error" | "Queued" | "NotFound"
// status.Warnings содержит эксплуатационные предупреждения кассы.
```

## Модули клиента

- `cp.payments` — оплата, выплаты, 3DS, просмотр/выгрузка транзакций
- `cp.subscriptions` — create / get / findByAccount / update / cancel
- `cp.orders` — счета с оплатой по email-ссылке
- `cp.settings` — настройки уведомлений в ЛК
- `cp.escrow` — сведения о безопасных сделках
- `cp.tPay`, `cp.sbp`, `cp.sberPay` — ссылки и QR для альтернативных способов оплаты
- `cp.kkt` — чеки, чеки коррекции, маркировка и состояние касс CloudKassir
- `new CloudPaymentsPublicClient().dolyame` — публичная ссылка на оплату Долями без Basic Auth

## Обработка ошибок

Иерархия (все наследуются от `CloudPaymentsError`):

| Класс                              | Когда                                                                                                                                    |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `CloudPaymentsNetworkError`        | DNS, connection или timeout для read/idempotent запроса                                                                                  |
| `CloudPaymentsUnknownOutcomeError` | Mutation без действующей гарантии идемпотентности получила неоднозначный network/5xx или некорректный ответ; перед повтором нужна сверка |
| `CloudPaymentsHttpError`           | HTTP non-2xx (до разбора тела)                                                                                                           |
| `CloudPaymentsAuthError`           | 401 — неверный publicId/apiSecret                                                                                                        |
| `CloudPaymentsRateLimitError`      | 429 — превышен лимит CP (5/30 concurrent)                                                                                                |
| `CloudPaymentsBusinessError`       | `{Success:false}` от CP; сохраняет `Message`, `Model`, `ReasonCode` и отдельный `ErrorCode`                                              |
| `CloudPayments3DsRequiredError`    | Требуется 3-D Secure; содержит `acsUrl` + `paReq` + `transactionId`                                                                      |
| `CloudPaymentsSdkError`            | Внутренние инварианты SDK                                                                                                                |

## Справочники и типы

Все перечисления CP доступны как union-типы и label-maps:

```ts
import {
	type TransactionStatus, // "AwaitingAuthentication" | "Authorized" | "Completed" | "Cancelled" | "Declined"
	type ReasonCode, // 5001 | 5051 | ... актуальные коды провайдера
	type Currency, // "RUB" | "USD" | ... 28 валют
	type CultureName, // "ru-RU" | "en-US" | "kk-KZ"
	transactionStatusLabels, // { Authorized: "Авторизована", ... }
	reasonCodeLabels, // { 5051: "Insufficient Funds", ... }
	currencyLabels,
} from "@onreza/cloudpayments-sdk";
```

## Расширенные опции

### Идемпотентность

```ts
await cp.payments.chargeCryptogram(body, {
	idempotencyKey: `order-${orderId}`, // X-Request-ID, результат кэшируется CP 1 час
});
```

### Retry override

```ts
const cp = new CloudPaymentsClient({
	publicId,
	apiSecret,
	retry: { maxAttempts: 5, baseDelayMs: 500 },
	timeoutMs: 30_000,
});

// Отключить retry для конкретного запроса
await cp.payments.get(body, { retry: false });
```

Mutation без `idempotencyKey` никогда не повторяется автоматически. При сетевом
обрыве, transient `5xx` или повреждённом успешном ответе SDK возвращает
`CloudPaymentsUnknownOutcomeError`: сначала сверяйте транзакцию через
`payments.get`/реестр, затем принимайте решение о новой операции.

Некорректный ответ mutation с действующим ключом может дать
`CloudPaymentsSdkError`: это также не доказывает отказ платежа. Сверьте исход;
повтор допустим только с прежними параметрами и ключом в пределах его срока.

Ключ должен быть непустым значением HTTP-заголовка без пробелов по краям и
управляющих символов; некорректный ключ отклоняется до отправки. Сохраните ключ
вместе с попыткой **до** запроса и используйте его только для повторения той же
операции с теми же параметрами. Новый ключ — новое намерение, а `InvoiceId` сам
по себе не обеспечивает идемпотентность. Ключ для `post3ds` отличается от ключа
первоначального `charge`/`auth`.

CloudPayments хранит результат [только один час](https://developers.cloudpayments.ru/#idempotentnost-api).
Наличие прежнего ключа после этого срока не гарантирует защиту от повторного
списания: восстанавливайте исход по сохранённой транзакции и серверному checkout.
SDK прекращает автоматические повторы mutation, если следующий запрос выйдет
за час от первой отправки текущего вызова. Если исход одной из отправок остался
неизвестным, SDK возвращает `CloudPaymentsUnknownOutcomeError`. Это также относится
к последнему `429`, когда окно уже истекло или `Retry-After` выводит следующий допустимый
повтор за его пределы. В `cause` сохраняется `CloudPaymentsRateLimitError`
с задержкой. Если все попытки получили только `429`, SDK возвращает ошибку
лимита напрямую. Приложение контролирует возраст ключа до вызова SDK.
Read-only сверки этим окном не ограничены.
Если `Retry-After` превышает `retry.maxDelayMs`, автоматические повторы
завершаются. SDK сохраняет исходную ошибку и запрошенную задержку
`retryAfterMs`, при необходимости в `cause`. Заголовок `Retry-After` задаёт
минимальное ожидание перед повтором. Непредставимо большое
значение задержки обозначается `Infinity` и никогда не передаётся таймеру.
Отмена HTTP-запроса сохраняет переданную причину abort; после отправки mutation
это также требует сверки и не подтверждает отмену платежа.
При отмене SDK прекращает ожидание асинхронных `onRequest` и `onError`
и освобождает слот запроса. Уже запущенные хуки могут завершиться позже.
Их ошибки передаются в `onHookError`.

### Региональный API

```ts
import { CloudPaymentsClient, CP_BASE_URL_KZ } from "@onreza/cloudpayments-sdk";

const cp = new CloudPaymentsClient({
	publicId,
	apiSecret,
	baseUrl: CP_BASE_URL_KZ,
});
```

Абсолютный URL другого origin отклоняется, чтобы Basic credentials нельзя было
случайно отправить внешнему сервису. HTTP redirects также отклоняются.

### Telemetry

Hooks получают URL, attempt, status и безопасные заголовки. `Authorization` и
request body не передаются. Ошибка hook не влияет на платёж; её можно получить
через `onHookError`.

### Кастомный fetch

```ts
const cp = new CloudPaymentsClient({
	publicId,
	apiSecret,
	fetch: customFetch,
});
```

### Отмена запроса

```ts
const ctrl = new AbortController();
const promise = cp.payments.listByDay({ Date: "2026-04-22" }, { signal: ctrl.signal });
setTimeout(() => ctrl.abort(), 5000);
```

Причина пользовательского abort пробрасывается без подмены на SDK-ошибку.

## Документация

- Полная документация CloudPayments: https://developers.cloudpayments.ru
- Документация Widget: https://widget.cloudpayments.ru/docs/widget.html
- Полная документация CloudKassir: https://developers.cloudkassir.ru
- Разработка, устройство и релизы: см. [CONTRIBUTING.md](./CONTRIBUTING.md)
- Примеры: [examples/](./examples/)

## Лицензия

MIT © ONREZA
