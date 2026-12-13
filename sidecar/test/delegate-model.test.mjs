/**
 * A delegate inherits the asking turn's model ref, and pi-durable resolves that
 * ref from the runtime model store when the child conversation runs. The store
 * keeps every model registered for a provider key, so the ref normally resolves;
 * these pin the two things that made a sub-agent die with
 * `Model <provider>/<modelId> is not available` (reason `no_model`) anyway: an
 * ensure that replaced the provider's catalog, and a ref the registry no longer
 * holds when the delegate starts.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { Sidecar } from "../src/host.js";
import { providerKey, registerProvider } from "../src/provider.js";

const provider = {
	id: "opencode.ai",
	baseUrl: "https://opencode.ai/api",
	apiKey: "delegate-test-key",
	models: [{ id: "glm-5.3" }, { id: "deepseek-v4.1-flash" }],
};

function newSidecar() {
	return new Sidecar({ socket: "/tmp/v1-delegate-test.sock", database: "/tmp/v1-delegate-test.sqlite", signal: new AbortController().signal });
}

test("the model a running turn registered survives another turn's ensure", () => {
	const sidecar = newSidecar();
	const key = providerKey(provider);
	// The parent turn: its own model plus the client's list.
	registerProvider(sidecar.models, { ...provider, modelId: "deepseek-v4.1-flash" });
	// Another chat ensuring the same upstream for a different model.
	registerProvider(sidecar.models, { ...provider, modelId: "glm-5.3" });
	assert.ok(sidecar.models.getModel(key, "deepseek-v4.1-flash"), "the parent's model is still resolvable for the child");
});

test("a delegate re-registers an inherited model the registry no longer holds", () => {
	const sidecar = newSidecar();
	const key = providerKey(provider);
	const ref = { provider: key, modelId: "deepseek-v4.1-flash" };
	sidecar.providerSpecs.set(key, provider);

	assert.equal(sidecar.models.getModel(ref.provider, ref.modelId), undefined, "precondition: the store lost the model");

	sidecar.ensureInheritedModelRegistered(ref);

	assert.ok(sidecar.models.getModel(ref.provider, ref.modelId), "the child can resolve the model it inherited");
});

test("a model the provider does not publish is left to fail loudly, not registered", () => {
	const sidecar = newSidecar();
	const key = providerKey(provider);
	sidecar.providerSpecs.set(key, provider);
	assert.doesNotThrow(() => sidecar.ensureInheritedModelRegistered({ provider: key, modelId: "not-in-catalog" }));
	assert.equal(sidecar.models.getModel(key, "not-in-catalog"), undefined);
});

test("an unknown provider or a missing ref is a no-op", () => {
	const sidecar = newSidecar();
	assert.doesNotThrow(() => sidecar.ensureInheritedModelRegistered(undefined));
	assert.doesNotThrow(() => sidecar.ensureInheritedModelRegistered({ provider: "nobody#0000", modelId: "glm-5.3" }));
});
