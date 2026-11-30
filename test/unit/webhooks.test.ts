import { describe, expect, test } from "bun:test";
import {
	verifyCheckWebhook,
	verifyPayWebhook,
	verifyReceiptWebhook,
	verifyRecurrentWebhook,
	verifyWebhook,
} from "../../src/webhooks/index.js";

const API_SECRET = "supersecret";

// HMAC-SHA256 + base64 эталон (рассчитан Bun.CryptoHasher для проверки совпадения):
async function makeSig(secret: string, body: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
	let bin = "";
	for (const b of new Uint8Array(sig)) bin += String.fromCharCode(b);
	return btoa(bin);
}

function payBody(overrides: Record<string, string> = {}): string {
	const params = new URLSearchParams({
		TransactionId: "123",
		Amount: "10.5",
		Currency: "RUB",
		PaymentAmount: "10.50",
		PaymentCurrency: "RUB",
		DateTime: "2026-08-24T10:00:00Z",
		CardFirstSix: "424242",
		CardLastFour: "4242",
		CardType: "Visa",
		CardExpDate: "12/30",
		TestMode: "1",
		Status: "Completed",
		OperationType: "Payment",
		GatewayName: "Test",
		...overrides,
	});
	return params.toString();
}

function recurrentBody(overrides: Record<string, string> = {}): string {
	return new URLSearchParams({
		Id: "subscription-1",
		AccountId: "account-1",
		Description: "Subscription",
		Email: "customer@example.test",
		Amount: "10",
		Currency: "RUB",
		RequireConfirmation: "true",
		StartDate: "2026-08-24T10:00:00Z",
		Interval: "Month",
		Period: "1",
		Status: "Active",
		SuccessfulTransactionsNumber: "0",
		FailedTransactionsNumber: "0",
		...overrides,
	}).toString();
}

describe("verifyWebhook", () => {
	test("throws on missing signature", async () => {
		await expect(
			verifyWebhook({ rawBody: "x=1", signature: null, apiSecret: API_SECRET }),
		).rejects.toMatchObject({
			reason: "missing_signature",
			stage: "signature_verification",
			signatureVerified: false,
		});
	});

	test("throws on signature mismatch", async () => {
		await expect(
			verifyWebhook({
				rawBody: "TransactionId=",
				signature: "deadbeef",
				apiSecret: API_SECRET,
			}),
		).rejects.toMatchObject({
			reason: "signature_mismatch",
			stage: "signature_verification",
			signatureVerified: false,
		});
	});

	test.each(["Uint8Array", "Buffer", "signature"] as const)(
		"verifies the original webhook input if the caller changes its %s while verification is pending",
		async (changed) => {
			const body = "TransactionId=123";
			const signature = await makeSig(API_SECRET, body);
			const rawBody = changed === "Buffer" ? Buffer.from(body) : new TextEncoder().encode(body);
			const input = { rawBody, signature, apiSecret: API_SECRET };
			const verification = verifyWebhook<{ TransactionId: number }>(input);

			if (changed === "signature") input.signature = "changed";
			else rawBody.fill(0);

			await expect(verification).resolves.toEqual({ TransactionId: 123 });
		},
	);

	test("parses form-urlencoded body on valid signature", async () => {
		const body =
			"TransactionId=123&Amount=10.5&Currency=RUB&PaymentAmount=10.50&PaymentCurrency=RUB" +
			"&DateTime=2026-08-24T10%3A00%3A00Z&TestMode=1&Status=Completed&OperationType=Payment" +
			"&AccountId=000123&InvoiceId=000456&CardFirstSix=012345&CardLastFour=0007" +
			"&CardType=Visa&CardExpDate=12%2F30" +
			"&Data=%7B%22source%22%3A%22sdk%22%7D";
		const sig = await makeSig(API_SECRET, body);
		const payload = await verifyCheckWebhook({
			rawBody: body,
			signature: sig,
			apiSecret: API_SECRET,
		});
		expect(payload.TransactionId).toBe(123);
		expect(payload.Amount).toBe(10.5);
		expect(payload.TestMode).toBe(1);
		expect(payload.Status).toBe("Completed");
		expect(payload.PaymentAmount).toBe("10.50");
		expect(payload.AccountId).toBe("000123");
		expect(payload.InvoiceId).toBe("000456");
		expect(payload.CardFirstSix).toBe("012345");
		expect(payload.CardLastFour).toBe("0007");
		expect(payload.Data).toEqual({ source: "sdk" });
	});

	test("parses JSON body when contentType=application/json", async () => {
		const body = JSON.stringify({ TransactionId: 77, Amount: 42 });
		const sig = await makeSig(API_SECRET, body);
		const payload = await verifyWebhook<{ TransactionId: number; Amount: number }>({
			rawBody: body,
			signature: sig,
			apiSecret: API_SECRET,
			contentType: "application/json; charset=utf-8",
		});
		expect(payload.TransactionId).toBe(77);
		expect(payload.Amount).toBe(42);
	});

	test("classifies malformed signed JSON as an authenticated parse failure", async () => {
		const body = "{";
		const sig = await makeSig(API_SECRET, body);

		await expect(
			verifyWebhook({
				rawBody: body,
				signature: sig,
				apiSecret: API_SECRET,
				contentType: "application/json",
			}),
		).rejects.toMatchObject({
			reason: "bad_body",
			stage: "body_parsing",
			signatureVerified: true,
		});
	});

	test("classifies an unsupported content type before signature verification", async () => {
		await expect(
			verifyWebhook({
				rawBody: "TransactionId=1",
				signature: "not-verified",
				apiSecret: API_SECRET,
				contentType: "text/plain",
			}),
		).rejects.toMatchObject({
			reason: "bad_content_type",
			stage: "pre_verification",
			signatureVerified: false,
		});
	});

	test("verifies X-Content-HMAC against decoded form body", async () => {
		const body = "AccountId=user%2B42&Description=Hello+World";
		const decodedBody = "AccountId=user+42&Description=Hello World";
		const sig = await makeSig(API_SECRET, decodedBody);

		const payload = await verifyWebhook<{ AccountId: string; Description: string }>({
			rawBody: body,
			signature: sig,
			signatureKind: "x-content-hmac",
			apiSecret: API_SECRET,
		});

		expect(payload).toEqual({ AccountId: "user+42", Description: "Hello World" });
	});

	test("coerces form values from the generated webhook schema", async () => {
		const body =
			"Amount=10.5&Period=2&RequireConfirmation=true" +
			"&CustomFields=%5B%7B%22name%22%3A%22source%22%7D%5D";
		const sig = await makeSig(API_SECRET, body);

		const payload = await verifyWebhook<{
			Amount: number;
			Period: number;
			RequireConfirmation: boolean;
			CustomFields: unknown[];
		}>({
			rawBody: body,
			signature: sig,
			apiSecret: API_SECRET,
		});

		expect(payload).toEqual({
			Amount: 10.5,
			Period: 2,
			RequireConfirmation: true,
			CustomFields: [{ name: "source" }],
		});
	});

	test("omits empty optional numeric fields from a signed Pay webhook", async () => {
		const body = payBody({
			ProcessorAndPartnerFee: "",
			FallBackScenarioDeclinedTransactionId: "",
		});
		const sig = await makeSig(API_SECRET, body);

		const payload = await verifyPayWebhook({
			rawBody: body,
			signature: sig,
			apiSecret: API_SECRET,
		});

		expect(payload.TransactionId).toBe(123);
		expect("ProcessorAndPartnerFee" in payload).toBe(false);
		expect("FallBackScenarioDeclinedTransactionId" in payload).toBe(false);
	});

	test("preserves zero in an optional numeric field", async () => {
		const body = payBody({ ProcessorAndPartnerFee: "0" });
		const sig = await makeSig(API_SECRET, body);

		const payload = await verifyPayWebhook({
			rawBody: body,
			signature: sig,
			apiSecret: API_SECRET,
		});

		expect(payload.ProcessorAndPartnerFee).toBe(0);
	});

	test("does not omit malformed optional field values", async () => {
		for (const body of [
			payBody({ ProcessorAndPartnerFee: " " }),
			payBody({ ProcessorAndPartnerFee: "invalid" }),
			payBody({ Data: "{" }),
		]) {
			const sig = await makeSig(API_SECRET, body);

			await expect(
				verifyPayWebhook({
					rawBody: body,
					signature: sig,
					apiSecret: API_SECRET,
				}),
			).rejects.toMatchObject({
				reason: "bad_body",
				stage: "body_parsing",
				signatureVerified: true,
			});
		}
	});

	test("rejects an empty required numeric field after signature verification", async () => {
		const body = payBody({ TransactionId: "" });
		const sig = await makeSig(API_SECRET, body);

		await expect(
			verifyPayWebhook({
				rawBody: body,
				signature: sig,
				apiSecret: API_SECRET,
			}),
		).rejects.toMatchObject({
			reason: "bad_body",
			stage: "body_parsing",
			signatureVerified: true,
		});
	});

	test("rejects an empty required boolean field after signature verification", async () => {
		const body = recurrentBody({ RequireConfirmation: "" });
		const sig = await makeSig(API_SECRET, body);

		await expect(
			verifyRecurrentWebhook({
				rawBody: body,
				signature: sig,
				apiSecret: API_SECRET,
			}),
		).rejects.toMatchObject({
			reason: "bad_body",
			stage: "body_parsing",
			signatureVerified: true,
		});
	});

	test("rejects a signed typed webhook with missing required fields", async () => {
		const body = "TransactionId=123";
		const sig = await makeSig(API_SECRET, body);

		await expect(
			verifyPayWebhook({ rawBody: body, signature: sig, apiSecret: API_SECRET }),
		).rejects.toMatchObject({ reason: "bad_body", signatureVerified: true });
	});

	test("rejects duplicate known fields and invalid bit values", async () => {
		for (const body of [`${payBody()}&TransactionId=456`, payBody({ TestMode: "2" })]) {
			const sig = await makeSig(API_SECRET, body);
			await expect(
				verifyPayWebhook({ rawBody: body, signature: sig, apiSecret: API_SECRET }),
			).rejects.toMatchObject({ reason: "bad_body", signatureVerified: true });
		}
	});

	test("validates typed JSON webhook payload shapes", async () => {
		const body = JSON.stringify({ TransactionId: "123" });
		const sig = await makeSig(API_SECRET, body);

		await expect(
			verifyPayWebhook({
				rawBody: body,
				signature: sig,
				apiSecret: API_SECRET,
				contentType: "application/json",
			}),
		).rejects.toMatchObject({ reason: "bad_body", signatureVerified: true });
	});

	test("omits an empty optional JSON field", async () => {
		const body = payBody({ Data: "" });
		const sig = await makeSig(API_SECRET, body);
		const payload = await verifyPayWebhook({
			rawBody: body,
			signature: sig,
			apiSecret: API_SECRET,
		});

		expect("Data" in payload).toBe(false);
	});

	test("does not authenticate a malformed X-Content-HMAC body", async () => {
		await expect(
			verifyWebhook({
				rawBody: "Description=%",
				signature: "not-verified",
				signatureKind: "x-content-hmac",
				apiSecret: API_SECRET,
			}),
		).rejects.toMatchObject({
			reason: "bad_body",
			stage: "signature_verification",
			signatureVerified: false,
		});
	});

	test("preserves leading zeroes in CloudKassir receipt identifiers", async () => {
		const receipt = encodeURIComponent(
			JSON.stringify({ Items: [{ label: "Товар", price: 10, quantity: 1, amount: 10 }] }),
		);
		const body =
			`Id=receipt-1&DocumentNumber=12&SessionNumber=3&Number=4` +
			`&FiscalSign=123&DeviceNumber=00000000000000000001&RegNumber=00001` +
			`&FiscalNumber=9999078900005430&Inn=0770880606&Type=Income&Ofd=ofd` +
			`&Url=https%3A%2F%2Freceipt.test&QrCodeUrl=https%3A%2F%2Fqr.test` +
			`&Amount=10&DateTime=2026-08-24T10%3A00%3A00Z&Receipt=${receipt}`;
		const sig = await makeSig(API_SECRET, body);

		const payload = await verifyReceiptWebhook({
			rawBody: body,
			signature: sig,
			apiSecret: API_SECRET,
		});

		expect(payload.DeviceNumber).toBe("00000000000000000001");
		expect(payload.Inn).toBe("0770880606");
		expect(payload.DocumentNumber).toBe(12);
		expect(payload.Receipt).toEqual({
			Items: [{ label: "Товар", price: 10, quantity: 1, amount: 10 }],
		});
	});
});
