import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

test("release publication checks out the commit verified from the release tag", async () => {
	const root = resolve(import.meta.dir, "../..");
	const workflow = Bun.YAML.parse(
		await readFile(resolve(root, ".github/workflows/release.yml"), "utf8"),
	) as {
		jobs: Record<
			string,
			{
				needs?: string | string[];
				outputs?: Record<string, string>;
				steps: { id?: string; uses?: string; run?: string; with?: Record<string, string> }[];
			}
		>;
	};
	const verify = workflow.jobs.verify;
	const publish = workflow.jobs.publish;
	expect(verify).toBeDefined();
	expect(publish).toBeDefined();
	expect([publish?.needs].flat()).toContain("verify");
	expect(verify?.steps.some((step) => step.run === "bun run verify")).toBe(true);
	const checkout = (steps: NonNullable<typeof verify>["steps"]) =>
		steps.find((step) => step.uses?.startsWith("actions/checkout@"));
	const verifyCheckout = checkout(verify?.steps ?? []);
	expect(verifyCheckout?.with?.ref).toBe("refs/tags/${{ needs.release.outputs.tag }}");
	expect(verifyCheckout?.id).toBeDefined();
	expect(verify?.outputs?.commit).toBe(`\${{ steps.${verifyCheckout?.id}.outputs.commit }}`);
	expect(checkout(publish?.steps ?? [])?.with?.ref).toBe("${{ needs.verify.outputs.commit }}");
});
