import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { copyFixture, runCli, tempProject } from "../helpers";

const BASIC = copyFixture("basic");
const ENV = copyFixture("env-cascade");

describe("dun run", () => {
	test("unknown task flag exits 2 with a hint", async () => {
		const { exitCode, stderr } = await runCli(BASIC, ["greet", "--nmae", "x"]);
		expect(exitCode).toBe(2);
		expect(stderr).toContain('Did you mean "--name"?');
	});
});

describe("env cascade + validation", () => {
	test("missing required env exits 3 before any side effect", async () => {
		const marker = join(ENV, "should-not-exist.txt");
		const { exitCode, stderr } = await runCli(ENV, ["side-effect"]);
		expect(exitCode).toBe(3);
		expect(stderr).toContain("Environment validation failed");
		expect(stderr).toContain("NEVER_SET_VAR_XYZ");
		expect(existsSync(marker)).toBe(false);
	});
});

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

describe("command tasks", () => {
	const dir = project({
		"do.ts": doTs(`
	list: { run: ["echo first", "echo second"] },
	failing: { run: ["echo before", "bun -e \\"process.exit(4)\\"", "echo never"] },
	rest: { run: ["echo dep-side", "echo last"] },
	script: "bun -e \\"console.log(process.argv.slice(1).join(','))\\"",`),
	});

	test("the first failing command stops the list and is named", async () => {
		const r = await runCli(dir, ["failing"]);
		expect(r.exitCode).toBe(1);
		expect(r.stdout).toContain("before");
		expect(r.stdout).not.toContain("never");
		expect(r.stderr).toContain(
			'Task "failing" failed: `bun -e "process.exit(4)"` exited with code 4',
		);
	});
});

describe("per-task modes", () => {
	const dir = project({
		"do.ts": doTs(
			`
	release: { modes: ["prod"], run: "echo released" },
	ship: { deps: ["release"], run: "echo shipped" },
	dev: { modes: ["dev"], run: "echo dev-only" },`,
			`{ modes: ["dev", "prod"] }`,
		),
	});

	test("a task refuses any mode it does not list, before anything runs", async () => {
		const r = await runCli(dir, ["release"]);
		expect(r.exitCode).toBe(2);
		expect(r.stderr).toContain('"release" runs only in prod mode');
		expect(r.stderr).toContain("--mode prod");
		expect(r.stdout).not.toContain("released");
	});

	test("a dependency's modes refuse the whole plan", async () => {
		const r = await runCli(dir, ["ship"]);
		expect(r.exitCode).toBe(2);
		expect(r.stdout).not.toContain("shipped");
	});

	test("in a listed mode the task runs", async () => {
		const prod = await runCli(dir, ["--mode", "prod", "ship"]);
		expect(prod.exitCode).toBe(0);
		expect(prod.stdout).toContain("released");
		const dev = await runCli(dir, ["dev"]);
		expect(dev.exitCode).toBe(0);
		expect(dev.stdout).toContain("dev-only");
	});
});
