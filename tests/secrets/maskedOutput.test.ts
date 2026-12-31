import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";

import { runCli, tempProject } from "../helpers";

const made: string[] = [];
afterAll(() => {
	for (const dir of made) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function project(files: Record<string, string>): string {
	const dir = tempProject("run", files);
	made.push(dir);
	return dir;
}

/** A do.ts body, wrapped in defineTasks with optional options. */
function doTs(tasks: string, options = ""): string {
	return `import { defineTasks } from "{{dun}}";\nexport default defineTasks({\n${tasks}\n}${options === "" ? "" : `, ${options}`});\n`;
}

describe("secret masking", () => {
	const dir = project({
		".env":
			"API_TOKEN=supersecretvalue123\nPLAIN=visiblevalue123\nDATABASE_URL=postgres://app:dbpassword99@localhost/app\n",
		"do.ts": doTs(`
	show: "echo token=$API_TOKEN plain=$PLAIN url=$DATABASE_URL",
	fn: { run: ({ log }) => { log.info(process.env.API_TOKEN); } },`),
	});

	/** The suite itself may run under GitHub Actions, which adds `::add-mask::` lines (tested on their own below). */
	const OUTSIDE_ACTIONS = { GITHUB_ACTIONS: "" };

	test("piped output masks env-file secrets and URL passwords", async () => {
		const r = await runCli(dir, ["show"], OUTSIDE_ACTIONS);
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toContain(
			"token=*** plain=visiblevalue123 url=postgres://app:***@localhost/app",
		);
		expect(r.stdout).not.toContain("supersecretvalue123");
		expect(r.stdout).not.toContain("dbpassword99");
	});

	test("under GitHub Actions each secret is announced with ::add-mask:: before any output", async () => {
		const r = await runCli(dir, ["show"], { GITHUB_ACTIONS: "true" });
		expect(r.exitCode).toBe(0);
		const lines = r.stdout.split("\n");
		expect(lines.slice(0, 2).sort()).toEqual([
			"::add-mask::dbpassword99",
			"::add-mask::supersecretvalue123",
		]);
		expect(lines.slice(2).join("\n")).not.toContain("supersecretvalue123");
		const json = await runCli(dir, ["--json", "show"], { GITHUB_ACTIONS: "true" });
		// stdout stays one JSON document; the mask commands go to stderr.
		expect(() => JSON.parse(json.stdout)).not.toThrow();
		expect(json.stderr).toContain("::add-mask::supersecretvalue123");
	});

	test("a finally task's own env files are masked too", async () => {
		const owed = project({
			".env.platform": "PLATFORM_TOKEN=finallysecret456\n",
			"do.ts": doTs(`
	deploy: { finally: ["cleanup"], run: "echo deployed" },
	cleanup: { envFiles: [".env.platform"], run: "echo leak=$PLATFORM_TOKEN" },`),
		});
		const r = await runCli(owed, ["deploy"], OUTSIDE_ACTIONS);
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toContain("leak=***");
		expect(r.stdout).not.toContain("finallysecret456");
	});

	test("a function task's logger is masked too", async () => {
		const r = await runCli(dir, ["fn"], OUTSIDE_ACTIONS);
		expect(r.exitCode).toBe(0);
		expect(r.stderr).toContain("[fn] ***");
		expect(r.stderr).not.toContain("supersecretvalue123");
	});
});
