/** git: affected and hooks, end to end. */

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { copyFixture, gitAvailable, initGit, runCli } from "../helpers";

async function git(dir: string, ...args: string[]): Promise<{ code: number; out: string }> {
	const proc = Bun.spawn(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "ignore" });
	const out = (await new Response(proc.stdout).text()).trim();
	return { code: await proc.exited, out };
}

/** Run an installed hook file with sh, in `dir`, with only the system PATH. */
async function runHook(
	dir: string,
	file: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn(["sh", file, "msg-file"], {
		cwd: dir,
		env: { PATH: "/usr/bin:/bin", HOME: dir },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
}

describe.skipIf(!(await gitAvailable()))("git: affected, hooks", () => {
	test("install leaves git config alone: hooks go into core.hooksPath, foreign hooks are backed up and restored", async () => {
		const dir = copyFixture("release");
		expect(await initGit(dir)).toBe(true);
		mkdirSync(join(dir, ".githooks"));
		writeFileSync(join(dir, ".githooks", "pre-commit"), "#!/bin/sh\necho mine\n");
		expect((await git(dir, "config", "core.hooksPath", ".githooks")).code).toBe(0);
		const configBefore = readFileSync(join(dir, ".git", "config"), "utf8");

		const install = await runCli(dir, ["hooks", "install"]);
		expect(install.exitCode).toBe(0);
		expect(readFileSync(join(dir, ".git", "config"), "utf8")).toBe(configBefore);
		expect((await git(dir, "config", "--get", "core.hooksPath")).out).toBe(".githooks");
		expect(install.stdout).toContain("in .githooks");
		expect(install.stdout).toContain("git config is unchanged");
		expect(install.stdout).toContain("kept as pre-commit.pre-dun");
		expect(readFileSync(join(dir, ".githooks", "pre-commit"), "utf8")).toContain(
			"dun hooks run pre-commit",
		);
		expect(readFileSync(join(dir, ".githooks", "pre-commit.pre-dun"), "utf8")).toContain(
			"echo mine",
		);
		expect(existsSync(join(dir, ".git", "hooks", "pre-commit"))).toBe(false);

		const list = await runCli(dir, ["hooks", "list"]);
		expect(list.stdout).toContain("installed");

		const uninstall = await runCli(dir, ["hooks", "uninstall"]);
		expect(uninstall.stdout).toContain("removed pre-commit");
		expect(uninstall.stdout).toContain("put back your old pre-commit");
		expect(readFileSync(join(dir, ".githooks", "pre-commit"), "utf8")).toContain("echo mine");
		expect(readFileSync(join(dir, ".git", "config"), "utf8")).toBe(configBefore);
	});

	test.skipIf(process.platform === "win32")(
		"an installed hook runs the project's dun, and fails with one line when there is none",
		async () => {
			const dir = copyFixture("release");
			expect(await initGit(dir)).toBe(true);
			expect((await runCli(dir, ["hooks", "install"])).exitCode).toBe(0);
			const hook = join(dir, ".git", "hooks", "pre-commit");

			// No dun anywhere: one clear line, a failing exit, nothing fetched.
			const missing = await runHook(dir, hook);
			expect(missing.code).toBe(1);
			expect(missing.stdout).toBe("");
			expect(missing.stderr.trim().split("\n")).toHaveLength(1);
			expect(missing.stderr).toContain("the pre-commit hook needs dun");
			expect(missing.stderr.trim()).toBe(
				"dun: the pre-commit hook needs dun, which is not installed here: run 'bun install' (or 'dun hooks uninstall' to drop the hook)",
			);
			expect(readFileSync(hook, "utf8")).not.toContain("bunx");

			// The project's own install is used, with the hook's arguments.
			const bin = join(dir, "node_modules", ".bin");
			mkdirSync(bin, { recursive: true });
			writeFileSync(join(bin, "dun"), '#!/bin/sh\necho "local dun: $*"\n');
			chmodSync(join(bin, "dun"), 0o755);
			const local = await runHook(dir, hook);
			expect(local.code).toBe(0);
			expect(local.stdout.trim()).toBe("local dun: hooks run pre-commit -- msg-file");
		},
	);
});
