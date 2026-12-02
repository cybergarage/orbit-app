import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { command, dockerPath } from "../src/worker";
import { observeWorkspaceEdit } from "../src/workspace-edit-observer";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const owner = `orbit-app-${randomUUID()}`;
const image = `sha256:${"a".repeat(64)}`;
const id = "b".repeat(64);

async function fixture() {
	const root = await fs.mkdtemp(
		path.join(await fs.realpath(os.tmpdir()), "orbit-edit-observe-"),
	);
	const target = path.join(root, "note.txt");
	const staged = path.join(root, ".orbit-workspace-staged.tmp");
	const unrelated = path.join(root, "unrelated.txt");
	await fs.writeFile(staged, "staged");
	await fs.writeFile(unrelated, "unrelated");
	return {
		root,
		target,
		staged,
		unrelated,
		evidence: {
			target,
			preimageSha256: sha("old"),
			resultSha256: sha("new"),
		},
	};
}

test("edit observer uses a fixed read-only invocation, bounded output and scoped cleanup", async (t) => {
	const { root, evidence } = await fixture();
	t.after(() => fs.rm(root, { recursive: true }));
	let mode = "valid";
	let created = false;
	let calls: string[][] = [];
	const run: typeof command = async (_exe, args) => {
		calls.push(args);
		switch (args[0]) {
			case "image":
				assert.equal(args.at(-1), image);
				return mode === "old-image" ? `${image} <no value>` : `${image} 1`;
			case "create":
				assert.deepEqual(args.slice(-3), [
					"/usr/local/bin/node",
					image,
					"/opt/workspace-edit-observer.mjs",
				]);
				assert.equal(args.filter((arg) => arg === "--mount").length, 1);
				assert.ok(
					args.includes(
						`type=bind,src=${root},dst=/workspace,readonly,bind-recursive=disabled`,
					),
				);
				assert.ok(args.includes("--read-only"));
				assert.equal(args[args.indexOf("--network") + 1], "none");
				assert.ok(!args.includes("--rm"));
				created = true;
				return id;
			case "inspect":
				assert.equal(args.at(-1), id);
				return `${id} ${image} exited ${mode === "bad-exit" ? "1" : "0"} ${owner}`;
			case "ps":
				assert.ok(
					args.includes(
						`label=org.cybergarage.orbit-app.workspace-parent=${owner}`,
					),
				);
				assert.ok(
					args.includes(
						"label=org.cybergarage.orbit-app.role=workspace-edit-observation",
					),
				);
				return created ? id : "";
			case "rm":
				assert.deepEqual(args, ["rm", "-f", id]);
				created = false;
				return "";
			default:
				throw new Error("Unexpected Docker invocation");
		}
	};
	const start = async (
		...args: Parameters<NonNullable<Parameters<typeof observeWorkspaceEdit>[6]>>
	) => {
		assert.equal(args[1], id);
		assert.deepEqual(JSON.parse(args[2]), {
			...evidence,
			target: "/workspace/note.txt",
		});
		assert.equal(args[4], 5000);
		assert.equal(args[5], 128);
		return mode === "bad-reply"
			? { observation: "expected-bytes-observed" }
			: "expected-bytes-observed";
	};
	const signal = new AbortController().signal;
	for (const [kind, expected] of [
		["valid", "expected-bytes-observed"],
		["bad-exit", "unverified"],
		["bad-reply", "unverified"],
		["old-image", "unverified"],
	]) {
		mode = kind;
		calls = [];
		assert.equal(
			await observeWorkspaceEdit(
				owner,
				root,
				image,
				evidence,
				signal,
				run,
				start,
			),
			expected,
		);
		assert.equal(created, false);
		if (kind === "old-image")
			assert.deepEqual(
				calls.map(([name]) => name),
				["image"],
			);
	}
	calls = [];
	assert.equal(
		await observeWorkspaceEdit(
			owner,
			root,
			image,
			{ ...evidence, target: path.join(root, "..", "other") },
			signal,
			run,
			start,
		),
		"unverified",
	);
	assert.equal(
		await observeWorkspaceEdit(
			owner,
			root,
			"mutable:latest",
			evidence,
			signal,
			run,
			start,
		),
		"unverified",
	);
	assert.equal(calls.length, 0);
});

test("edit observer never substitutes for the recorded writer image", async (t) => {
	const { root, target, evidence } = await fixture();
	t.after(() => fs.rm(root, { recursive: true }));
	await fs.writeFile(target, "new");

	for (const returnedImage of [undefined, `sha256:${"c".repeat(64)}`]) {
		const calls: string[][] = [];
		let starts = 0;
		const run: typeof command = async (_exe, args) => {
			calls.push(args);
			if (args[0] !== "image" || args[1] !== "inspect")
				throw new Error("Only a read-only image lookup is expected");
			if (!returnedImage) throw new Error("Recorded image not found");
			return `${returnedImage} 1`;
		};
		const result = await observeWorkspaceEdit(
			owner,
			root,
			image,
			evidence,
			new AbortController().signal,
			run,
			async () => {
				starts += 1;
				return "expected-bytes-observed";
			},
		);
		assert.equal(result, "unverified");
		assert.deepEqual(calls, [
			[
				"image",
				"inspect",
				"--format",
				'{{.Id}} {{index .Config.Labels "org.cybergarage.orbit-app.workspace-edit-observer"}}',
				image,
			],
		]);
		assert.equal(starts, 0);
		assert.equal(await fs.readFile(target, "utf8"), "new");
	}
});

test("Docker edit observer leaves target and neighboring files unchanged", {
	skip: process.env.ORBIT_APP_TEST_EDIT_OBSERVER_DOCKER !== "1",
	timeout: 90_000,
}, async (t) => {
	const { root, target, staged, unrelated, evidence } = await fixture();
	t.after(() => fs.rm(root, { recursive: true }));
	const artifact = await command(dockerPath, [
		"image",
		"inspect",
		"--format",
		"{{.Id}}",
		"orbit-app-workspace:edit-observer-test",
	]);
	// Both entry points are image-owned and must be readable by the default
	// non-root user, independent of the host checkout's permissions.
	assert.equal(
		await command(dockerPath, [
			"run",
			"--rm",
			"--network=none",
			"--read-only",
			"--entrypoint",
			"/usr/local/bin/node",
			artifact.trim(),
			"-e",
			'const fs=require("node:fs"); for(const file of process.argv.slice(1)){fs.accessSync(file,fs.constants.R_OK); console.log((fs.statSync(file).mode & 0o777).toString(8));}',
			"/opt/workspace-mutation.mjs",
			"/opt/workspace-edit-observer.mjs",
		]),
		"444\n444\n",
	);
	const signal = new AbortController().signal;
	const inspect = () =>
		observeWorkspaceEdit(owner, root, artifact.trim(), evidence, signal);
	assert.equal(await inspect(), "unverified");
	for (const [bytes, expected] of [
		["old", "original-bytes-observed"],
		["new", "expected-bytes-observed"],
		["external", "different-bytes-observed"],
	]) {
		await fs.writeFile(target, bytes);
		assert.equal(await inspect(), expected);
		assert.equal(await fs.readFile(target, "utf8"), bytes);
	}
	await fs.unlink(target);
	await fs.symlink("unrelated.txt", target);
	assert.equal(await inspect(), "unverified");
	assert.equal(await fs.readlink(target), "unrelated.txt");
	assert.deepEqual(
		(await fs.readdir(root)).sort(),
		[staged, target, unrelated].map((f) => path.basename(f)).sort(),
	);
	assert.equal(await fs.readFile(staged, "utf8"), "staged");
	assert.equal(await fs.readFile(unrelated, "utf8"), "unrelated");
	assert.equal(
		await command(dockerPath, [
			"ps",
			"-a",
			"--filter",
			`label=org.cybergarage.orbit-app.workspace-parent=${owner}`,
			"-q",
		]),
		"",
	);
});
