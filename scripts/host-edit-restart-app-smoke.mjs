import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { _electron as electron, expect } from "@playwright/test";
import {
	checkGone,
	docker,
	fixtureAppEnv,
	fixtureDockerEnv,
	fixtureProvider,
	releaseImages,
	snapshot,
	stageFixtureImages,
} from "./host-file-changes-app-smoke.mjs";
import {
	confirmTestDisplay,
	killFixtureApp,
	operationEvents,
	readRegistry,
	registryPath,
	runEvidencePaths,
} from "./host-readiness-app-smoke.mjs";

const model = { provider: "openai", model: "gpt-4o" };
const ownerLabel = "org.cybergarage.orbit-app.workspace-parent";
const writerAlias = "orbit-app-workspace:local";
const observerLabel =
	"org.cybergarage.orbit-app.role=workspace-edit-observation";
const cases = [
	{ id: "before-writer", phase: "before-writer", current: "original\n" },
	{ id: "before-receipt", phase: "before-receipt", current: "edited\n" },
	{
		id: "independent-expected",
		phase: "before-writer",
		current: "edited\n",
	},
	{
		id: "expected",
		current: "edited\n",
		observeAgain: true,
		observation: "expected-bytes-observed",
		copy: "The file currently matches the expected after-edit contents.",
	},
	{
		id: "restored",
		current: "original\n",
		observation: "original-bytes-observed",
		copy: "The file currently matches the before-edit contents.",
	},
	{
		id: "different",
		current: "an independent change\n",
		observation: "different-bytes-observed",
		copy: "The file currently differs from both the before-edit and expected after-edit contents.",
	},
	{
		id: "missing",
		current: null,
		observation: "unverified",
		copy: "The current file contents could not be checked.",
	},
	{
		id: "mismatched-receipt",
		current: "edited\n",
		mismatch: true,
		copy: "New runs remain blocked. Current workspace contents have not been verified.",
	},
	{
		id: "missing-recorded-image",
		current: "edited\n",
		missingImage: true,
		observation: "unverified",
		copy: "The current file contents could not be checked.",
	},
];

function call(page, name, input) {
	return page.evaluate(
		([name, input]) => window.orbit.call(name, input),
		[name, input],
	);
}

async function stopAtSavedEdit(app, base, owner, childName, marker) {
	await app.evaluate(
		(_, { registry, owner, childName, marker }) => {
			const fs = process.getBuiltinModule("node:fs");
			const children = process.getBuiltinModule("node:child_process");
			const { spawn } = children;
			children.spawn = function (file, args, ...options) {
				if (
					file === "/usr/local/bin/docker" &&
					args?.length === 3 &&
					args[0] === "rm" &&
					args[1] === "-f" &&
					args[2] === childName
				) {
					const { active } = JSON.parse(fs.readFileSync(registry, "utf8"));
					const [receipt] = active?.hostEditReceipts ?? [];
					if (receipt?.executorOwner === owner) {
						fs.writeFileSync(marker, receipt.containerId, {
							flag: "wx",
							mode: 0o600,
						});
						process.kill(process.pid, "SIGSTOP");
						throw Error("The synthetic crash fixture must not resume");
					}
				}
				return spawn.call(this, file, args, ...options);
			};
		},
		{ registry: registryPath(base), owner, childName, marker },
	);
}

// Interrupt only the synthetic App at real Docker boundaries. In particular,
// the post-edit barrier is after the attached writer replied, before the
// metadata inspection that precedes saving the receipt.
async function stopBeforeReceipt(app, owner, childName, marker, phase) {
	await app.evaluate(
		(_, { owner, childName, marker, phase }) => {
			const fs = process.getBuiltinModule("node:fs");
			const children = process.getBuiltinModule("node:child_process");
			const { spawn } = children;
			let created = false;
			let id;
			children.spawn = function (file, args, ...options) {
				const stop = (value) => {
					fs.writeFileSync(marker, value, { flag: "wx", mode: 0o600 });
					process.kill(process.pid, "SIGSTOP");
					throw Error("The synthetic crash fixture must not resume");
				};
				if (file === "/usr/local/bin/docker") {
					const ownerLabel = `org.cybergarage.orbit-app.workspace-parent=${owner}`;
					if (
						args?.[0] === "create" &&
						args[args.indexOf("--name") + 1] === childName &&
						args.includes(ownerLabel)
					) {
						if (phase === "before-writer") stop("before-writer");
						created = true;
					}
					if (
						created &&
						args?.[0] === "start" &&
						args[1] === "--attach" &&
						args[2] === "--interactive" &&
						/^[a-f0-9]{64}$/.test(args[3])
					) {
						id = args[3];
					}
					if (
						id &&
						args?.[0] === "inspect" &&
						args[1] === "--format" &&
						args[2].includes("{{.State.ExitCode}}") &&
						args[3] === id
					) {
						stop(id);
					}
				}
				return spawn.call(this, file, args, ...options);
			};
		},
		{ owner, childName, marker, phase },
	);
}

function childEvents(env, owner, event, observeOnly = false) {
	const events = docker(
		[
			"events",
			"--since",
			"10m",
			"--until",
			new Date().toISOString(),
			"--filter",
			"type=container",
			"--filter",
			`event=${event}`,
			"--filter",
			`label=${ownerLabel}=${owner}`,
			...(observeOnly ? ["--filter", `label=${observerLabel}`] : []),
			"--format",
			"{{.Actor.ID}}",
		],
		env,
	);
	return events ? events.split("\n") : [];
}

function startedChildren(env, owner, observeOnly = false) {
	return childEvents(env, owner, "start", observeOnly);
}

async function runCase(
	executablePath,
	base,
	port,
	env,
	provider,
	{ id: writerImage, replace: replaceWriterImage },
	scenario,
) {
	const { mismatch, current, observation, copy, phase } = scenario;
	await fs.mkdir(base, { mode: 0o700 });
	const launch = () =>
		electron.launch({
			executablePath,
			env: {
				...fixtureAppEnv(env, base, port, true, true),
				ORBIT_APP_TEST_DISPLAY: process.env.ORBIT_APP_TEST_DISPLAY,
			},
			timeout: 25_000,
		});
	let app = await launch();
	let armed = false;
	let childName;
	let owner;
	try {
		const page = await app.firstWindow();
		await confirmTestDisplay(app, "before edit interruption");
		assert.equal((await snapshot(page)).executionBackend, "host-files");
		const project = await call(page, "create-project", {
			name: "Synthetic edit restart",
		});
		await call(page, "knowledge-control", {
			projectId: project.id,
			enabled: false,
		});
		const chat = await call(page, "create-session", { projectId: project.id });
		const other = await call(page, "create-session", { projectId: project.id });
		assert.notEqual(chat.name, other.name);
		const profile = await fs.realpath(`${base}-host-agent-native-v2`);
		const workspace = await fs.realpath(chat.workspace);
		assert.ok(workspace.startsWith(profile + path.sep));
		const target = path.join(workspace, "fixture.txt");
		await fs.writeFile(target, "original\n", { flag: "wx" });
		const select = (window, session) =>
			window.getByRole("button", { name: session.name, exact: true }).click();
		await select(page, chat);
		const offset = provider.requests.length;
		provider.plan(
			["glob", "grep", "list", "read", "edit", "write"],
			[
				[
					"edit",
					{ path: "fixture.txt", oldText: "original", newText: "edited" },
				],
			],
		);
		const submit = (window) =>
			call(window, "submit", {
				projectId: project.id,
				sessionId: chat.id,
				requestId: randomUUID(),
				prompt: "Edit the synthetic fixture.",
				...model,
			});
		await submit(page);
		await expect(page.locator(".approval pre")).toContainText('"name": "edit"');
		owner = (await snapshot(page)).active.readerOwner;
		assert.match(owner, /^orbit-app-[a-f0-9-]{36}$/);
		childName = owner.replace("orbit-app-", "orbit-app-workspace-");
		checkGone(env, owner);
		assert.equal(await fs.readFile(target, "utf8"), "original\n");
		const marker = path.join(base, "edit-crash-barrier");
		if (phase) await stopBeforeReceipt(app, owner, childName, marker, phase);
		else await stopAtSavedEdit(app, base, owner, childName, marker);
		armed = true;
		await page.getByRole("button", { name: "Approve", exact: true }).click();
		await expect
			.poll(
				async () => (await fs.stat(marker).catch(() => undefined))?.isFile(),
				{ timeout: 15_000 },
			)
			.toBe(true);
		await killFixtureApp(app);
		app = undefined;
		armed = false;

		const registry = await readRegistry(base);
		const { active } = registry;
		const [receipt] = active.hostEditReceipts ?? [];
		const [approval] = active.hostApprovalAttempts;
		assert.equal(active.hostApprovalAttempts.length, 1);
		assert.equal(active.hostEditReceipts?.length, phase ? undefined : 1);
		const barrier = await fs.readFile(marker, "utf8");
		const child = phase === "before-writer" ? undefined : barrier;
		if (receipt) {
			assert.equal(receipt.containerId, child);
			assert.equal(receipt.executorOwner, owner);
			assert.equal(receipt.image, writerImage);
			assert.equal(receipt.target, target);
			assert.equal(receipt.approval.operationId, approval.operationId);
		}
		if (child) {
			assert.match(child, /^[a-f0-9]{64}$/);
			assert.equal(
				docker(
					[
						"inspect",
						"--format",
						`{{.Id}} {{.Image}} {{.State.Status}} {{.State.ExitCode}} {{index .Config.Labels "${ownerLabel}"}}`,
						childName,
					],
					env,
				),
				`${child} ${writerImage} exited 0 ${owner}`,
			);
		} else {
			assert.equal(barrier, "before-writer");
			checkGone(env, owner);
		}
		const atCrash = child ? "edited\n" : "original\n";
		assert.equal(await fs.readFile(target, "utf8"), atCrash);
		const { journal, writer } = runEvidencePaths(workspace, active);
		const [journalBefore, writerBefore, writerStat] = await Promise.all([
			fs.readFile(journal),
			fs.readFile(writer),
			fs.stat(writer),
		]);
		const events = operationEvents(journalBefore, approval.operationId);
		assert.ok(events.some(({ kind }) => kind === "operation-intent"));
		assert.ok(!events.some(({ kind }) => kind === "operation-result"));
		const originalChildren = child ? [child] : [];
		await expect
			.poll(() => startedChildren(env, owner))
			.toEqual(originalChildren);
		provider.verify();
		assert.equal(provider.requests.length, offset + 1);

		if (mismatch) {
			assert.ok(receipt);
			receipt.image = `sha256:${"0".repeat(64)}`;
			assert.notEqual(receipt.image, writerImage);
			await fs.writeFile(registryPath(base), JSON.stringify(registry));
		}
		// These are independent changes to the disposable fixture while the App
		// is stopped; a saved receipt alone must never select the current result.
		if (current === null) await fs.unlink(target);
		else if (current !== atCrash) await fs.writeFile(target, current);

		if (scenario.missingImage) {
			assert.equal(receipt.image, writerImage);
			// Remove only the exited container just verified above. The
			// persisted receipt still names the original image and container.
			docker(["rm", child], env);
			replaceWriterImage();
		}

		app = await launch();
		const reopened = await app.firstWindow();
		await confirmTestDisplay(app, "after edit restart");
		const status = mismatch ? "unverified" : "app-record-matched";
		await expect
			.poll(async () => (await snapshot(reopened)).hostRestartDiagnostic)
			.toEqual({
				journal: "open",
				unresolvedOperations: 1,
				...(phase ? {} : { editReceipt: status }),
				...(observation ? { editContent: observation } : {}),
			});
		const state = await snapshot(reopened);
		assert.equal(state.recoveryBlockReason, "host-writer-retained");
		assert.equal(state.active.sessionId, chat.id);
		await expect(reopened.locator(".recovery-notice")).toContainText(
			"new runs are blocked",
		);
		assert.equal(state.active.hostEditReceipts, undefined);
		await assert.rejects(
			submit(reopened),
			/already active|recovery is blocked/,
		);
		const debug = async (window, session) => {
			// App assigns a provisional title at submission; resolve the current
			// title by stable session ID instead of assuming that "Chat 1" survives.
			const current = (await snapshot(window)).projects
				.find(({ id }) => id === project.id)
				?.sessions.find(({ id }) => id === session.id);
			assert.ok(current);
			await select(window, current);
			await window.getByRole("button", { name: "Debug", exact: true }).click();
			const panel = window.getByRole("region", { name: "Debug details" });
			await expect(panel).toContainText(`Current chat · ${current.name}`);
			return panel.locator(".restart-evidence-log");
		};
		const log = await debug(reopened, chat);
		if (phase) {
			// Without a receipt the UI shows no edit verdict at all. The
			// retained-run warning and admission rejection still apply.
			await expect(log).toHaveCount(0);
		} else {
			assert.ok(receipt);
			await expect(log).toContainText(
				mismatch
					? "The saved file edit report could not be matched to this run."
					: "A saved file edit report matches this run’s App records. Core has not independently verified the edit.",
			);
			await expect(log).toContainText(copy);
			await expect(log).not.toContainText(receipt.target);
			await expect(log).not.toContainText(receipt.preimageSha256);
			await expect(log).not.toContainText(receipt.resultSha256);
			await expect(log).toContainText("New runs remain blocked.");
		}
		await reopened
			.getByRole("button", { name: "Close Debug", exact: true })
			.click();
		await expect(await debug(reopened, other)).toHaveCount(0);

		assert.deepEqual(
			(await readRegistry(base)).active.hostEditReceipts,
			phase ? undefined : [receipt],
		);
		assert.deepEqual(await fs.readFile(journal), journalBefore);
		assert.deepEqual(await fs.readFile(writer), writerBefore);
		assert.equal((await fs.stat(writer)).ino, writerStat.ino);
		if (current === null)
			await assert.rejects(fs.stat(target), { code: "ENOENT" });
		else assert.equal(await fs.readFile(target, "utf8"), current);
		assert.equal(provider.requests.length, offset + 1);
		provider.verify();
		const observationCount = phase || mismatch || scenario.missingImage ? 0 : 1;
		await expect
			.poll(() => startedChildren(env, owner).length)
			.toBe(originalChildren.length + observationCount);
		const observations = startedChildren(env, owner, true);
		assert.equal(observations.length, observationCount);
		if (scenario.missingImage)
			assert.deepEqual(childEvents(env, owner, "create"), originalChildren);
		assert.deepEqual(startedChildren(env, owner), [
			...originalChildren,
			...observations,
		]);
		assert.equal(
			docker(
				[
					"ps",
					"-aq",
					"--filter",
					`label=${ownerLabel}=${owner}`,
					"--filter",
					`label=${observerLabel}`,
				],
				env,
			),
			"",
		);
		checkGone(env, owner);

		if (scenario.observeAgain) {
			assert.ok(receipt);
			await app.close();
			app = undefined;

			const external = "edited independently after the first restart\n";
			await fs.writeFile(target, external);
			app = await launch();
			const second = await app.firstWindow();
			await confirmTestDisplay(app, "after repeated edit observation");
			await expect
				.poll(async () => (await snapshot(second)).hostRestartDiagnostic)
				.toEqual({
					journal: "open",
					unresolvedOperations: 1,
					editReceipt: "app-record-matched",
					editContent: "different-bytes-observed",
				});
			assert.equal(
				(await snapshot(second)).recoveryBlockReason,
				"host-writer-retained",
			);
			await assert.rejects(
				submit(second),
				/already active|recovery is blocked/,
			);
			const secondLog = await debug(second, chat);
			await expect(secondLog).toContainText(
				"The file currently differs from both the before-edit and expected after-edit contents.",
			);
			await expect(secondLog).not.toContainText(copy);
			await expect(secondLog).toContainText("New runs remain blocked.");
			assert.deepEqual((await readRegistry(base)).active.hostEditReceipts, [
				receipt,
			]);
			assert.deepEqual(await fs.readFile(journal), journalBefore);
			assert.deepEqual(await fs.readFile(writer), writerBefore);
			assert.equal((await fs.stat(writer)).ino, writerStat.ino);
			assert.equal(await fs.readFile(target, "utf8"), external);
			assert.equal(provider.requests.length, offset + 1);
			provider.verify();
			await expect
				.poll(() => startedChildren(env, owner, true).length)
				.toBe(observations.length + 1);
			const repeatedObservations = startedChildren(env, owner, true);
			assert.deepEqual(repeatedObservations.slice(0, -1), observations);
			assert.deepEqual(startedChildren(env, owner), [
				...originalChildren,
				...repeatedObservations,
			]);
			checkGone(env, owner);
		}
	} finally {
		try {
			if (app && armed) await killFixtureApp(app);
			else await app?.close();
		} finally {
			if (childName) {
				const id = docker(
					[
						"ps",
						"-aq",
						"--no-trunc",
						"--filter",
						`name=^/${childName}$`,
						"--filter",
						`label=${ownerLabel}=${owner}`,
					],
					env,
				);
				if (id) {
					assert.match(id, /^[a-f0-9]{64}$/);
					docker(["rm", "-f", id], env);
				}
			}
		}
	}
}

export async function verifyPackagedEditRestart(executablePath, scratch, root) {
	assert.ok(
		process.env.ORBIT_APP_TEST_DISPLAY,
		"Set ORBIT_APP_TEST_DISPLAY to the designated display",
	);
	const env = await fixtureDockerEnv(scratch);
	const provider = fixtureProvider();
	const { server } = provider;
	const images = [];
	try {
		stageFixtureImages(
			env,
			[
				{
					alias: "orbit-app-workspace-reader:local",
					kind: "edit-restart-reader",
					build: [
						"-f",
						path.join(root, "worker/reader/Dockerfile"),
						path.join(root, "worker"),
					],
				},
				{
					alias: writerAlias,
					kind: "edit-restart-writer",
					build: ["--network=none", path.join(root, "worker/workspace")],
				},
			],
			images,
		);
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const [, writer] = images;
		const replaceWriterImage = () => {
			releaseImages(env, [writer]);
			assert.throws(
				() => docker(["image", "inspect", writer.id], env),
				/No such image/i,
			);
			stageFixtureImages(
				env,
				[
					{
						alias: writerAlias,
						kind: "edit-restart-substitute",
						build: [
							"--network=none",
							"--label",
							`org.cybergarage.orbit-app.test-fixture=${randomUUID()}`,
							path.join(root, "worker/workspace"),
						],
					},
				],
				images,
			);
			assert.notEqual(images.at(-1).id, writer.id);
		};
		for (const scenario of cases) {
			await runCase(
				executablePath,
				path.join(scratch, `edit-${scenario.id}`),
				address.port,
				env,
				provider,
				{ id: writer.id, replace: replaceWriterImage },
				scenario,
			);
		}
		console.log(
			"Packaged Orbit App: actual interrupted edits, content observations, missing and mismatched receipts, missing recorded image with another image under the current alias, and no replay verified.",
		);
	} finally {
		try {
			if (server.listening)
				await new Promise((resolve) => server.close(resolve));
		} finally {
			releaseImages(env, images);
		}
	}
}
