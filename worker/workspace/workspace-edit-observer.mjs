import { observeExistingEdit } from "./workspace-mutation.mjs";

// This entrypoint only accepts digest evidence; it never invokes the writer.
const chunks = [];
let size = 0;
try {
	for await (const chunk of process.stdin) {
		size += chunk.length;
		if (size > 8192) throw new Error("Observation frame exceeds limit");
		chunks.push(chunk);
	}
	const frame = new TextDecoder("utf-8", { fatal: true }).decode(
		Buffer.concat(chunks, size),
	);
	const observation = await observeExistingEdit(JSON.parse(frame));
	process.stdout.write(JSON.stringify(observation));
} catch {
	process.stdout.write(JSON.stringify("unverified"));
}
