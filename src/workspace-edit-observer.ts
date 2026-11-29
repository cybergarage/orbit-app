import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { EditContentObservation } from "./types";
import {
	admitDockerImage,
	assertWorkspaceMountPath,
	command,
	dockerIsolationArgs,
	dockerPath,
	workerUserArgs,
} from "./worker";
import { startAttached } from "./workspace-mutation-client";
import { mapPath } from "./workspace-request";

const label = "org.cybergarage.orbit-app.workspace-edit-observer";
const ownerLabel = "org.cybergarage.orbit-app.workspace-parent";
const role = "workspace-edit-observation";
const imageId = /^sha256:[a-f0-9]{64}$/;
const idPattern = /^[a-f0-9]{64}$/;
const controlTimeout = 5_000;

interface EditEvidence {
	target: string;
	preimageSha256: string;
	resultSha256: string;
}

const observations = [
	"original-bytes-observed",
	"expected-bytes-observed",
	"different-bytes-observed",
] as const;

function observationFrame(workspace: string, evidence: EditEvidence) {
	const target = mapPath(workspace, evidence.target);
	if (
		target === "/workspace" ||
		!idPattern.test(evidence.preimageSha256) ||
		!idPattern.test(evidence.resultSha256) ||
		evidence.preimageSha256 === evidence.resultSha256
	)
		throw new Error("Invalid edit evidence");
	const frame = JSON.stringify({
		target,
		preimageSha256: evidence.preimageSha256,
		resultSha256: evidence.resultSha256,
	});
	if (Buffer.byteLength(frame) > 8192)
		throw new Error("Edit evidence too large");
	return frame;
}

function observationArgs(
	name: string,
	owner: string,
	workspace: string,
	image: string,
) {
	const base = dockerIsolationArgs(
		name,
		`org.cybergarage.orbit-app.role=${role}`,
	);
	return [
		"create",
		...base.slice(1).filter((arg) => arg !== "--rm"),
		"--label",
		`${ownerLabel}=${owner}`,
		"--mount",
		`type=bind,src=${workspace},dst=/workspace,readonly,bind-recursive=disabled`,
		"--workdir",
		"/workspace",
		...workerUserArgs(),
		...[
			"HTTP_PROXY",
			"HTTPS_PROXY",
			"NO_PROXY",
			"ALL_PROXY",
			"FTP_PROXY",
		].flatMap((key) => ["--env", `${key}=`, "--env", `${key.toLowerCase()}=`]),
		"--entrypoint",
		"/usr/local/bin/node",
		image,
		"/opt/workspace-edit-observer.mjs",
	];
}

async function cleanObservation(
	name: string,
	owner: string,
	run: typeof command,
) {
	const query = [
		"ps",
		"-a",
		"--no-trunc",
		"--filter",
		`name=^/${name}$`,
		"--filter",
		`label=${ownerLabel}=${owner}`,
		"--filter",
		`label=org.cybergarage.orbit-app.role=${role}`,
		"--format",
		"{{.ID}}",
	];
	const id = (await run(dockerPath, query, controlTimeout)).trim();
	if (!id) return;
	if (!idPattern.test(id))
		throw new Error("Observation child identity is invalid");
	await run(dockerPath, ["rm", "-f", id], controlTimeout).catch(() => {});
	if ((await run(dockerPath, query, controlTimeout)).trim())
		throw new Error("Observation cleanup not confirmed");
}

/**
 * Fixed read-only transport. The caller must match and scope the saved App
 * receipt first. The result describes the bytes at the current path, not the
 * original workspace instance, who edited it, or whether recovery is safe.
 */
export async function observeWorkspaceEdit(
	owner: string,
	workspace: string,
	image: string,
	evidence: EditEvidence,
	signal: AbortSignal,
	run = command,
	start = startAttached,
): Promise<EditContentObservation> {
	if (
		signal.aborted ||
		!/^orbit-app-[a-f0-9-]{36}$/.test(owner) ||
		!imageId.test(image)
	)
		return "unverified";

	let frame: string;
	try {
		assertWorkspaceMountPath(workspace);
		const home = await fs.realpath(os.homedir());
		if (home === workspace || home.startsWith(`${workspace}${path.sep}`))
			return "unverified";
		frame = observationFrame(workspace, evidence);
		if (
			(await fs.realpath(workspace)) !== workspace ||
			(await admitDockerImage(image, label, role, run)) !== image
		)
			return "unverified";
		signal.throwIfAborted();
	} catch {
		return "unverified";
	}

	const name = `${owner}-observe-${randomUUID()}`;
	let result: EditContentObservation = "unverified";
	try {
		const id = (
			await run(
				dockerPath,
				observationArgs(name, owner, workspace, image),
				controlTimeout,
			)
		).trim();
		if (!idPattern.test(id)) return "unverified";
		signal.throwIfAborted();
		const raw = await start(dockerPath, id, frame, signal, 5000, 128);
		const matched = observations.find((entry) => entry === raw);
		if (matched) {
			const metadata = await run(
				dockerPath,
				[
					"inspect",
					"--format",
					`{{.Id}} {{.Image}} {{.State.Status}} {{.State.ExitCode}} {{index .Config.Labels "${ownerLabel}"}}`,
					id,
				],
				controlTimeout,
			).then((output) => output.trim());
			if (metadata === `${id} ${image} exited 0 ${owner}`) result = matched;
		}
	} catch {
		result = "unverified";
	} finally {
		try {
			await cleanObservation(name, owner, run);
		} catch {
			result = "unverified";
		}
	}
	return signal.aborted ? "unverified" : result;
}
