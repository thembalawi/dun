/** Which words a task gets, which the runner keeps, and that neither takes the other's. */

import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";

import { extractRunnerFlags } from "~/cli/parse";
import { DunError } from "~/core/errors";

import { copyFixture, runCli, tempProject } from "../helpers";

const BASIC = copyFixture("basic");
const LIST = tempProject("arguments", {
	"do.ts": `import { defineTasks } from "{{dun}}";
export default defineTasks({ rest: { run: ["echo dep-side", "echo last"] } });
`,
});

afterAll(() => {
	for (const dir of [BASIC, LIST]) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("words after the task", () => {
	test("rest goes only to the requested task, never deps", async () => {
		const { exitCode, stdout } = await runCli(BASIC, ["rest:echo", "--", "--raw", "-x", "pos"]);
		expect(exitCode).toBe(0);
		expect(stdout).toContain('echo-rest:["--raw","-x","pos"]');
		expect(stdout).toContain("dep-rest:[]");
	});

	test("passthrough args go to the last command, escaped", async () => {
		const r = await runCli(LIST, ["rest", "--", "a b", "$HOME"]);
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toBe("dep-side\nlast a b $HOME\n");
	});

	test("multi-task runs keep declared arg defaults", async () => {
		const result = await runCli(BASIC, ["greet", "build"]);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("hello world");
		expect(result.stdout).not.toContain("hello undefined");
	});

	test("global-looking tokens after the task name reach the task untouched", async () => {
		const result = await runCli(BASIC, ["greet", "--no-color"]);
		expect(result.exitCode).toBe(2);
		expect(result.stderr).toContain("--no-color");
		expect(result.stderr).not.toContain("--color=never");
	});
});

describe("runner flags after the task", () => {
	test("pulls runner flags out of a task's argv", () => {
		expect(
			extractRunnerFlags(["--mode", "prod", "--dry-run", "--yes", "--from=typegen"], new Set()),
		).toEqual({ argv: ["--dry-run"], mode: "prod", yes: true, from: "typegen" });
	});

	test("a task that declares the flag keeps it", () => {
		expect(extractRunnerFlags(["--mode", "fast"], new Set(["mode"]))).toEqual({
			argv: ["--mode", "fast"],
		});
	});

	test("a value-less --mode is a usage error", () => {
		expect(() => extractRunnerFlags(["--mode"], new Set())).toThrow(DunError);
	});

	test("-y and -m after the task name, unless the task claims the alias", () => {
		expect(extractRunnerFlags(["-m", "prod", "-y"], new Set())).toEqual({
			argv: [],
			mode: "prod",
			yes: true,
		});
		expect(extractRunnerFlags(["-y"], new Set(), new Set(["y"]))).toEqual({ argv: ["-y"] });
	});
});
