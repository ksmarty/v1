/**
 * Sub-agent integration test.
 *
 * A delegate runs in a child conversation that inherits the asking turn's model
 * ref, and pi-durable resolves that ref from the runtime model store when the
 * child runs. So a sub-agent is only as healthy as the store: an ensure for a
 * *different* model on the same upstream used to replace the provider's whole
 * catalog, and both the parent's next round and its child then failed with
 * `Model <provider>/<modelId> is not available`. This drives the real sidecar
 * against a scripted endpoint and asserts a delegate answers after exactly that
 * second ensure — the production shape, where two chats share one upstream.
 *
 * Usage: node --test test/delegate.test.mjs
 */
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createPeer } from "../src/rpc.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PROVIDER_ID = "delegate-test-upstream";
const MODEL_A = "model-a";
const MODEL_B = "model-b";
const CHILD_TASK = "sub-agent task";

let checks = 0;
let failures = 0;

function check(name, ok, detail) {
	checks += 1;
	if (ok) {
		console.log(`  ok   ${name}`);
		return;
	}
	failures += 1;
	console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
}

function sseChunk(delta, finishReason) {
	return {
		id: "chatcmpl-delegate-test",
		object: "chat.completion.chunk",
		created: 1_700_000_000,
		model: MODEL_A,
		choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
	};
}

function textDelta(content) {
	return sseChunk({ role: "assistant", content });
}

function toolCallDelta(name, args) {
	return sseChunk({
		tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }],
	});
}

/**
 * Who is asking, decided from the transcript the endpoint receives:
 * the child carries the task as its only user message, the parent's second
 * round carries the delegate's tool result.
 */
function scriptedReply(payload) {
	const messages = Array.isArray(payload.messages) ? payload.messages : [];
	// Order matters: the parent's second round carries the delegate's tool result,
	// whose text contains the task as well.
	if (messages.some((message) => message.role === "tool")) return [textDelta("parent finished"), sseChunk({}, "stop")];
	if (JSON.stringify(messages).includes(CHILD_TASK)) return [textDelta("child "), textDelta("answered ok"), sseChunk({}, "stop")];
	return [toolCallDelta("delegate", { task: CHILD_TASK }), sseChunk({}, "tool_calls")];
}

async function startFakeProvider() {
	const requests = [];
	// Set by the abort scenario: the child's reply starts and then never finishes,
	// which is what a stalled provider looks like to the parent's tool call.
	const state = { hangChild: false };
	const server = http.createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", async () => {
			const payload = JSON.parse(body || "{}");
			requests.push(payload);
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			const messages = Array.isArray(payload.messages) ? payload.messages : [];
			const isChild = !messages.some((message) => message.role === "tool") && JSON.stringify(messages).includes(CHILD_TASK);
			if (state.hangChild && isChild) {
				response.write(`data: ${JSON.stringify(textDelta("child is thinking"))}\n\n`);
				return;
			}
			try {
				for (const chunk of scriptedReply(payload)) {
					response.write(`data: ${JSON.stringify(chunk)}\n\n`);
					await new Promise((resolve) => setTimeout(resolve, 40));
				}
				response.write("data: [DONE]\n\n");
			} finally {
				response.end();
			}
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${server.address().port}/v1`,
		requests,
		state,
		close: () =>
			new Promise((resolve) => {
				server.closeAllConnections();
				server.close(resolve);
			}),
	};
}

async function connect(socketPath, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (existsSync(socketPath)) {
			const socket = net.connect(socketPath);
			try {
				await new Promise((resolve, reject) => {
					socket.once("connect", resolve);
					socket.once("error", reject);
				});
				return socket;
			} catch {
				socket.destroy();
			}
		}
		if (Date.now() > deadline) throw new Error(`socket ${socketPath} never appeared`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function waitFor(predicate, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return false;
}

async function main() {
	const workspace = await mkdtemp(join(tmpdir(), "v1-delegate-work-"));
	const stateDir = await mkdtemp(join(tmpdir(), "v1-delegate-state-"));
	const extensionsDir = join(stateDir, "extensions");
	// The delegate tool is a bundled extension, so the sidecar needs the real
	// source next to it: a stubbed tool would not prove the host's own path.
	await cp(join(ROOT, "..", "data", "extensions", "delegate"), join(extensionsDir, "delegate"), { recursive: true });
	await rm(join(extensionsDir, "delegate", "index.js.bak"), { force: true });

	const fake = await startFakeProvider();
	const socketPath = join(stateDir, "harness.sock");
	const database = join(stateDir, "harness.sqlite");

	const child = spawn(process.execPath, [join(ROOT, "src", "host.js")], {
		env: {
			...process.env,
			V1_SIDECAR_SOCKET: socketPath,
			V1_HARNESS_DB: database,
			V1_EXTENSIONS_DIR: extensionsDir,
			V1_SIDECAR_LOG: process.env.V1_SIDECAR_LOG ?? "warn",
		},
		stdio: ["pipe", "inherit", "inherit"],
	});
	let exitCode = null;
	child.on("exit", (code) => {
		exitCode = code;
	});

	const events = [];
	const attachCalls = [];
	const socket = await connect(socketPath);
	const peer = createPeer(socket, {
		handle: async (method, params) => {
			if (method === "delegate.attach") {
				attachCalls.push(params);
				return { ok: true };
			}
			if (method === "tool.authorize") return { block: null };
			throw new Error(`test host: unknown method ${method}`);
		},
		onNotify: async (method, params) => {
			if (method !== "event") return;
			for (const event of params.events ?? []) events.push(event);
		},
	});

	const provider = {
		id: PROVIDER_ID,
		name: "delegate-test upstream",
		baseUrl: fake.url,
		apiKey: "test-key",
		api: "openai-completions",
		models: [
			{ id: MODEL_A, name: "Model A", contextWindow: 128_000, maxTokens: 8192 },
			{ id: MODEL_B, name: "Model B", contextWindow: 128_000, maxTokens: 8192 },
		],
	};

	// Each ensure carries the provider as that turn's client configured it, so the
	// second conversation's list holds only its own model — the shape that erased
	// the first conversation's model from the store.
	const ensure = (v1SessionId, modelId, conversationId) => ({
		v1SessionId,
		...(conversationId ? { conversationId } : {}),
		cwd: workspace,
		instructions: "You are a terse test agent.",
		provider: { ...provider, models: provider.models.filter((model) => model.id === modelId) },
		model: { provider: PROVIDER_ID, modelId },
		thinkingLevel: "off",
		toolDefs: [],
	});

	try {
		console.log("\ndelegate");
		await peer.call("harness.ready", { protocolVersion: 1, client: "delegate.test.mjs" }, { timeoutMs: 20_000 });

		const first = await peer.call("conversation.ensure", ensure("session-a", MODEL_A), { timeoutMs: 30_000 });
		const conversationId = first?.conversationId;
		check("the parent conversation was created", typeof conversationId === "string" && conversationId.length > 0, JSON.stringify(first));

		// The production shape: another chat on the same upstream, a different
		// model. This is what erased the parent's model from the store.
		const second = await peer.call("conversation.ensure", ensure("session-b", MODEL_B), { timeoutMs: 30_000 });
		check("a second conversation on the same upstream was created", typeof second?.conversationId === "string", JSON.stringify(second));

		await peer.call("watch.start", { subscriptionId: "sub-delegate", conversationId }, { timeoutMs: 30_000 });

		const submitted = await peer.call(
			"turn.submit",
			{ conversationId, requestId: "delegate-turn-1", whenBusy: "reject", content: "Spawn a sub-agent to do the thing." },
			{ timeoutMs: 60_000 },
		);
		check("the turn was submitted", typeof submitted?.submissionId === "string", JSON.stringify(submitted));

		const settled = await waitFor(
			() => events.some((event) => event.type === "submission" && ["done", "unanswered"].includes(event.record?.status)),
			120_000,
		);
		check("the turn settled", settled, "no settled submission within 120s");
		const settledRecord = events.find((event) => event.type === "submission" && ["done", "unanswered"].includes(event.record?.status));
		check("the turn settled as done, not unanswered", settledRecord?.record?.status === "done", JSON.stringify(settledRecord?.record));

		const childRequest = fake.requests.find((payload) => JSON.stringify(payload.messages ?? []).includes(CHILD_TASK));
		check("the sub-agent's own model round reached the provider", Boolean(childRequest), `${fake.requests.length} provider request(s)`);

		const delegateResult = events.find((event) => event.type === "tool_execution_end" && event.toolName === "delegate");
		const delegateText = JSON.stringify(delegateResult?.entry ?? "");
		check("the sub-agent's answer came back to the parent", delegateText.includes("child answered ok"), delegateText.slice(0, 300));
		check("the sub-agent id is reported for the transcript card", /\[v1-subagent:[^\]\s]+\]/.test(delegateText), delegateText.slice(-160));
		check("the host was asked to link the child to the turn", attachCalls.length === 1, JSON.stringify(attachCalls));

		const assistantMessages = events
			.filter((event) => event.type === "message_end" && event.entry?.model?.[0]?.role === "assistant")
			.map((event) => JSON.stringify(event.entry.model[0]));
		const finalText = assistantMessages.find((message) => message.includes("parent finished")) ?? "";
		check("the parent finished its own turn afterwards", finalText.includes("parent finished"), finalText.slice(0, 200));

		// Stopping a turn must stop the sub-agent it started. The child is an
		// ownerless conversation, so its parent's abort does not reach it: a
		// stalled child used to leave the delegate's tool call pending forever,
		// and the card sat on "Preparing session…" with nothing to show.
		console.log("\nstopping a turn stops its sub-agent");
		fake.state.hangChild = true;
		const third = await peer.call("conversation.ensure", ensure("session-c", MODEL_A), { timeoutMs: 30_000 });
		const hungId = third?.conversationId;
		check("the third conversation was created", typeof hungId === "string", JSON.stringify(third));
		await peer.call("watch.start", { subscriptionId: "sub-abort", conversationId: hungId }, { timeoutMs: 30_000 });

		const before = events.length;
		await peer.call(
			"turn.submit",
			{ conversationId: hungId, requestId: "delegate-turn-2", whenBusy: "reject", content: "Spawn a sub-agent again." },
			{ timeoutMs: 60_000 },
		);
		const reachedChild = await waitFor(
			() => attachCalls.length === 2 && fake.requests.some((payload) => JSON.stringify(payload.messages ?? []).includes(CHILD_TASK)),
			60_000,
		);
		check("the sub-agent started and then stalled", reachedChild, JSON.stringify(attachCalls));
		const stalledTurnStarted = Date.now();
		await peer.call("turn.abort", { conversationId: hungId }, { timeoutMs: 30_000 });
		const settledAfterAbort = await waitFor(
			() => events.slice(before).some((event) => event.type === "submission" && ["done", "unanswered"].includes(event.record?.status)),
			20_000,
		);
		check(
			"the stopped turn settles instead of waiting on its sub-agent",
			settledAfterAbort,
			`still running ${Math.round((Date.now() - stalledTurnStarted) / 1000)}s after the abort`,
		);
	} finally {
		try {
			peer.close();
		} catch {
			/* already closed */
		}
		socket.destroy();
		child.kill("SIGTERM");
		await waitFor(() => exitCode !== null, 10_000);
		await fake.close();
		await rm(workspace, { recursive: true, force: true });
		await rm(stateDir, { recursive: true, force: true });
	}

	console.log(`\n${checks - failures}/${checks} checks passed`);
	if (failures > 0) process.exit(1);
}

await main();
