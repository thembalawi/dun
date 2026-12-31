/** protect, confirm and the read-only guard, end to end. */

import { describe, expect, test } from "bun:test";

import { copyFixture, runCli, runWithInput, tempProject } from "../helpers";

const RELEASE = copyFixture("release");

const FINALLY = tempProject("finally-guards", {
	"do.ts": `import { defineTasks } from "{{dun}}";
export default defineTasks({
	look: { readonly: true, finally: ["wipe"], run: "echo LOOKED" },
	wipe: "echo WIPED",
	ship: { finally: ["ask"], run: "echo SHIPPED" },
	ask: { confirm: "Really?", run: "echo ASK RAN" },
});
`,
});

describe("protect / confirm", () => {
	test("without a terminal, a protected task is refused", async () => {
		const r = await runCli(RELEASE, ["db", "reset", "--mode", "prod"]);
		expect(r.exitCode).toBe(2);
		expect(r.stdout).not.toContain("DB BACKUP"); // asked before any dep started
		expect(r.stderr).toContain("--yes");
	});

	test("--yes confirms", async () => {
		const r = await runCli(RELEASE, ["--mode", "prod", "--yes", "db:reset"]);
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toContain("DB RESET in prod");
	});

	test("a finally task that asks is refused before anything runs", async () => {
		const r = await runCli(FINALLY, ["ship"]);
		expect(r.exitCode).toBe(2);
		expect(r.stderr).toContain("--yes");
		expect(r.stdout).not.toContain("SHIPPED");
		expect(r.stdout).not.toContain("ASK RAN");
	});

	test("protect only applies in its modes", async () => {
		const r = await runCli(RELEASE, ["db:reset"]);
		expect(r.exitCode).toBe(0);
	});

	test("confirm asks every time; y runs, anything else does not", async () => {
		const yes = await runWithInput(RELEASE, ["nuke"], "y\n", { DUN_ASSUME_TTY: "1" });
		expect(yes.exitCode).toBe(0);
		expect(yes.stdout).toContain("Really nuke everything?");
		expect(yes.stdout).toContain("NUKED");
		const no = await runWithInput(RELEASE, ["nuke"], "n\n", { DUN_ASSUME_TTY: "1" });
		expect(no.exitCode).toBe(2);
		expect(no.stdout).not.toContain("NUKED");
	});
});

describe("readonly guard", () => {
	test("DUN_READONLY=1 refuses tasks not marked readonly", async () => {
		const refused = await runCli(RELEASE, ["hello"], { DUN_READONLY: "1" });
		expect(refused.exitCode).toBe(2);
		expect(refused.stderr).toContain("DUN_READONLY");
		const allowed = await runCli(RELEASE, ["audit"], { DUN_READONLY: "1" });
		expect(allowed.exitCode).toBe(0);
		expect(allowed.stdout).toContain("AUDIT OK");
	});

	test("a finally task not marked readonly is refused before anything runs", async () => {
		const r = await runCli(FINALLY, ["look"], { DUN_READONLY: "1" });
		expect(r.exitCode).toBe(2);
		expect(r.stderr).toContain("DUN_READONLY");
		expect(r.stdout).not.toContain("LOOKED");
		expect(r.stdout).not.toContain("WIPED");
	});
});
