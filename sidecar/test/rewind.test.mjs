/**
 * Rewind-fork regressions for the Sidecar host.
 *
 * A rewind forks the durable conversation and moves the host's bookkeeping
 * (conversations, changes, sessions) to the fork. The tool wrappers the fork
 * inherited are still bound to the orphaned parent's id, so their binding box
 * has to be repointed too: a stale box made every delegate launched after a
 * rewind fail with "no conversation to inherit a model from", which read to
 * the model as subagents that never start.
 *
 * Usage: node --test test/rewind.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

import { Sidecar } from "../src/host.js";

function fakeConversation(id) {
	return {
		id,
		async context() {
			return {
				entries: [
					{ id: `${id}-e0` },
					{ id: `${id}-e1` },
					{ id: `${id}-e2` },
				],
				contributions: [
					[{ role: "user" }],
					[{ role: "assistant" }],
					[{ role: "user" }],
				],
			};
		},
		async fork(entryId) {
			return { id: `${id}-forked-at-${entryId}` };
		},
	};
}

function hostWith(conversation) {
	const sidecar = new Sidecar({ socket: "/tmp/v1-test.sock", database: "/tmp/v1-test.db", signal: undefined });
	sidecar.harness = {};
	const binding = { conversationId: String(conversation.id) };
	sidecar.conversations.set(String(conversation.id), conversation);
	sidecar.changes.set(String(conversation.id), { model: { provider: "p", modelId: "m" } });
	sidecar.toolBindings.set(String(conversation.id), binding);
	sidecar.activeConversationId = String(conversation.id);
	sidecar.sessions.set("sess-1", { conversation, providerId: "p", modelId: "m" });
	return { sidecar, binding };
}

test("a rewind fork repoints the tool binding and the active conversation", async () => {
	const parent = fakeConversation("conv-a");
	const { sidecar, binding } = hostWith(parent);
	// Two user turns in the durable transcript, one kept: the rewind must fork.
	const forked = await sidecar.rewindIfNeeded(parent, 1);

	assert.equal(String(forked.id), "conv-a-forked-at-conv-a-e1");
	// The binding box the fork inherited must resolve the fork, not the orphan.
	assert.equal(binding.conversationId, String(forked.id));
	assert.ok(sidecar.toolBindings.has(String(forked.id)));
	assert.ok(!sidecar.toolBindings.has("conv-a"));
	assert.equal(sidecar.activeConversationId, String(forked.id));
	assert.ok(sidecar.changes.has(String(forked.id)));
	assert.ok(!sidecar.changes.has("conv-a"));
	assert.ok(sidecar.conversations.has(String(forked.id)));
	assert.equal(String(sidecar.sessions.get("sess-1").conversation.id), String(forked.id));
});

test("a conversation already in sync with the store is not forked", async () => {
	const parent = fakeConversation("conv-b");
	const { sidecar, binding } = hostWith(parent);

	const same = await sidecar.rewindIfNeeded(parent, 2);
	assert.equal(String(same.id), "conv-b");
	assert.equal(binding.conversationId, "conv-b");
	assert.equal(sidecar.activeConversationId, "conv-b");
});

test("the delegate inherit lookup resolves the forked conversation after a rewind", async () => {
	const parent = fakeConversation("conv-c");
	const { sidecar } = hostWith(parent);
	const forked = await sidecar.rewindIfNeeded(parent, 1);
	// delegate() resolves its parent through the AsyncLocalStorage the tool
	// wrappers run in, which the binding box feeds. Simulate a wrapped call.
	await sidecar.conversationContext.run(bindingOf(sidecar, forked), async () => {
		const parentId = sidecar.conversationContext.getStore() ?? sidecar.activeConversationId;
		assert.equal(String(parentId), String(forked.id));
		assert.ok(sidecar.changes.get(String(parentId)), "the forked conversation must have a model to inherit");
	});
});

/** The box the fork's wrappers close over, as bindToolToConversation would have captured it. */
function bindingOf(sidecar, conversation) {
	const box = sidecar.toolBindings.get(String(conversation.id));
	assert.ok(box, "the forked conversation must have a binding box");
	return box.conversationId;
}
