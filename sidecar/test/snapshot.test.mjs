/**
 * A watch snapshot carries the conversation's whole transcript, tool results and
 * screenshot images included. Go ignores the entries (it keeps its own
 * transcript) but had to buffer them: a long conversation's reattach became a
 * multi-megabyte frame and tore the bridge down, restarting the sidecar under
 * every other running turn. The entries are dropped before they cross.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { snapshotForBridge } from "../src/host.js";

test("a snapshot loses its entries but keeps its state", () => {
	const big = "x".repeat(1024);
	const event = {
		type: "snapshot",
		conversationId: "c1",
		entries: [{ type: "entry", content: big }, { type: "entry", content: big }],
		run: { id: "r1", status: "running" },
		usage: { input: 10 },
	};
	const out = snapshotForBridge(event);

	assert.equal(out.entries, undefined, "the entries must not cross the bridge");
	assert.equal(out.entryCount, 2, "the count stays, for a log line to explain the gap");
	assert.deepEqual(out.run, event.run, "the run and its steering state are kept");
	assert.deepEqual(out.usage, event.usage);
	assert.equal(JSON.stringify(out).length < 200, true, "the frame stays small");
});

test("every other event crosses untouched", () => {
	const delta = { type: "text_delta", text: "hi" };
	assert.equal(snapshotForBridge(delta), delta);
	assert.equal(snapshotForBridge(undefined), undefined);
});
