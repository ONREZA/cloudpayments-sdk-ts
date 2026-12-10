import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DOCS_SOURCES, type DocsSource } from "../../tools/docs-sources.js";
import { parseHtml } from "../../tools/parse.js";
import { makeSourceReport } from "../../tools/sync.js";

function html(includeQr: boolean, includePhone: boolean): string {
	const address = (path: string) =>
		`<h3 id="adres-metoda">Адрес метода</h3><p>https://api.cloudpayments.ru/${path}</p>`;
	return `<main class="content">
		<h1 id="t-pay">T-Pay</h1><h2 id="link">Link</h2>${address("tpay/link")}
		${includeQr ? `<h2 id="qr">QR</h2>${address("tpay/image")}` : ""}
		<h1 id="sberpay">SberPay</h1><h2 id="link">Link</h2>${address("sberpay/link")}
		<h3 id="params">Параметры запроса</h3>
		<table><thead><tr><th>Параметр</th><th>Формат</th><th>Применение</th><th>Описание</th></tr></thead>
		<tbody><tr><td>Amount</td><td>Decimal</td><td>Обязательный</td><td>Amount</td></tr>
		${includePhone ? "<tr><td>Phone</td><td>String</td><td>Необязательный</td><td>Required on DesktopWeb</td></tr>" : ""}</tbody></table>
		${includeQr ? `<h2 id="qr">QR</h2>${address("sberpay/image")}` : ""}
	</main>`;
}

async function reportBetween(
	before: string,
	after: string,
	source: DocsSource = DOCS_SOURCES.cloudpayments,
): Promise<string> {
	const directory = await mkdtemp("/var/tmp/cloudpayments-report-test-");
	const fixture = {
		...source,
		irPath: resolve(directory, "ir.json"),
		previousIrPath: resolve(directory, "ir.prev.json"),
	};
	try {
		await writeFile(fixture.previousIrPath, JSON.stringify(parseHtml(before, fixture.url)));
		await writeFile(fixture.irPath, JSON.stringify(parseHtml(after, fixture.url)));
		return (await makeSourceReport(fixture)).join("\n");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

test("docs report identifies endpoints by their full section path and includes nested request parameters", async () => {
	const report = await reportBetween(html(true, false), html(false, true));
	expect(report).toContain("`t-pay/qr/adres-metoda`");
	expect(report).toContain("`sberpay/qr/adres-metoda`");
	expect(report).toContain(
		"`sberpay/link/adres-metoda` — SberPay → Link → Адрес метода (2 params)",
	);
	expect(report).not.toContain("`t-pay/link/adres-metoda`");
});

test("docs report flags changed nested request tables and response examples", async () => {
	const snapshot = (includeMachine: boolean) => {
		const nested = `<h3 id="receipt-data">Параметры чека</h3>
			<table><thead><tr><th>Параметр</th><th>Формат</th><th>Применение</th><th>Описание</th></tr></thead>
			<tbody><tr><td>Items</td><td>JSON</td><td>Обязательный</td><td>Позиции</td></tr>
			${includeMachine ? "<tr><td>MachineNumber</td><td>Строка</td><td>Необязательный</td><td>Номер АУР</td></tr>" : ""}</tbody></table>
			<h2 id="receipt-get">Данные чека</h2><h3 id="adres-metoda">Адрес метода</h3>
			<p>https://api.cloudpayments.ru/kkt/receipt/get</p>
			<p><strong>Пример ответа:</strong></p><div class="highlight"><pre class="highlight json"><code>{"Id":"receipt-1"${includeMachine ? ',"MachineNumber":"123"' : ""}}</code></pre></div>`;
		return html(false, false).replace("</main>", nested + "</main>");
	};
	const report = await reportBetween(snapshot(false), snapshot(true), DOCS_SOURCES.cloudkassir);
	expect(report).toContain("Changed endpoint documentation");
	expect(report).toContain("`sberpay/link/adres-metoda`");
	expect(report).toContain("`sberpay/receipt-get/adres-metoda`");
	expect(report).not.toContain("`t-pay/link/adres-metoda`");
});

test("docs report flags swapped address labels with the same URLs", async () => {
	const snapshot = (charge: string, auth: string) => `<main class="content">
		<h1 id="pay">Оплата</h1><h2 id="card">Оплата картой</h2>
		<p>Адреса метода</p>
		<p>https://api.cloudpayments.ru/payments/cards/charge — для ${charge} оплаты<br>
		https://api.cloudpayments.ru/payments/cards/auth — для ${auth} оплаты</p>
	</main>`;
	const report = await reportBetween(
		snapshot("одностадийной", "двухстадийной"),
		snapshot("двухстадийной", "одностадийной"),
	);
	expect(report).toContain("Changed endpoint contracts");
	expect(report).toContain("`pay/card`");
});

test("docs report flags changes to response conditions in prose", async () => {
	const snapshot = (status: number) => `<main class="content">
		<h1 id="kkt">API Кассы</h1><h2 id="receipt">Формирование чека</h2>
		<p>Адрес метода</p><p>https://api.cloudpayments.ru/kkt/receipt</p>
		<h3 id="response">Ответ на запрос</h3><p>Метод возвращает HTTP ${status}.</p>
	</main>`;
	const report = await reportBetween(snapshot(200), snapshot(401), DOCS_SOURCES.cloudkassir);
	expect(report).toContain("Changed endpoint documentation");
	expect(report).toContain("`kkt/receipt`");
});
