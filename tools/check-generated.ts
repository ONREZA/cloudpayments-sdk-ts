#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { directorySnapshot, sameSnapshot, withRollback } from "./artifacts.js";
import { DOCS_SOURCES } from "./docs-sources.js";
import { type IR, parseHtml } from "./parse.js";

const root = resolve(import.meta.dir, "..");
const generatedDir = resolve(root, "src", "_generated");

for (const source of Object.values(DOCS_SOURCES)) {
	const [html, savedIr] = await Promise.all([
		readFile(source.rawPath, "utf8"),
		readFile(source.irPath, "utf8"),
	]);
	const { url } = (JSON.parse(savedIr) as IR).source;
	const parsed = parseHtml(html, url);
	if (savedIr !== `${JSON.stringify(parsed, null, 2)}\n`) {
		throw new Error(`${source.label} IR was stale; run bun run docs:parse ${source.name}`);
	}
}

await withRollback([generatedDir], async () => {
	const before = await directorySnapshot(generatedDir);
	await new Promise<void>((ok, fail) => {
		const child = spawn(process.execPath, ["tools/gen.ts"], {
			cwd: root,
			stdio: "inherit",
		});
		child.on("error", fail);
		child.on("close", (code) =>
			code === 0 ? ok() : fail(new Error(`Generator exited with ${code}`)),
		);
	});
	const after = await directorySnapshot(generatedDir);
	if (!sameSnapshot(before, after)) throw new Error("Generated files were stale; run bun run gen");
});
