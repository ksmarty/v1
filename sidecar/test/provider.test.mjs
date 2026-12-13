/**
 * The provider registry keeps every model ever registered for an upstream.
 *
 * An ensure only carries the models that turn needs, and pi-durable resolves a
 * conversation's model from the runtime store on EVERY round (`runtime.models`),
 * including a delegate child that inherited its parent's model ref. Registering
 * each ensure's subset as the provider's whole catalog therefore erased models a
 * live conversation was still configured with, and the next round failed with
 * `Model <provider>/<modelId> is not available` (reason `no_model`).
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createModelStore, providerKey, registerProvider } from "../src/provider.js";

const provider = {
	id: "opencode.ai",
	baseUrl: "https://opencode.ai/api",
	apiKey: "test-key-1234",
};

test("a later ensure for another model does not drop an already registered one", () => {
	const models = createModelStore();
	const key = providerKey(provider);

	const first = registerProvider(models, { ...provider, modelId: "deepseek-v4.1-flash", models: [{ id: "deepseek-v4.1-flash" }] });
	assert.equal(first.providerId, key);
	assert.equal(first.modelId, "deepseek-v4.1-flash");
	assert.ok(models.getModel(key, "deepseek-v4.1-flash"));

	// A different chat on the same upstream, ensuring only its own model.
	const second = registerProvider(models, { ...provider, modelId: "glm-5.3", models: [{ id: "glm-5.3" }, { id: "glm-5.3-flash" }] });
	assert.equal(second.modelId, "glm-5.3");

	assert.ok(models.getModel(key, "glm-5.3"), "newly registered model resolves");
	assert.ok(models.getModel(key, "glm-5.3-flash"), "every model of the ensure resolves");
	assert.ok(
		models.getModel(key, "deepseek-v4.1-flash"),
		"a model registered by an earlier ensure still resolves — its conversation (or delegate child) is still running",
	);
});

test("re-registering the same model set is a no-op that keeps the union", () => {
	const models = createModelStore();
	const key = providerKey(provider);
	registerProvider(models, { ...provider, modelId: "glm-5.3", models: [{ id: "glm-5.3" }] });
	registerProvider(models, { ...provider, modelId: "glm-5.3", models: [{ id: "glm-5.3" }] });
	registerProvider(models, { ...provider, modelId: "deepseek-v4.1-flash", models: [{ id: "deepseek-v4.1-flash" }] });
	assert.ok(models.getModel(key, "glm-5.3"));
	assert.ok(models.getModel(key, "deepseek-v4.1-flash"));
});

test("a different credential keeps its own registry entry", () => {
	const models = createModelStore();
	const other = { ...provider, apiKey: "another-key" };
	const first = registerProvider(models, { ...provider, modelId: "glm-5.3", models: [{ id: "glm-5.3" }] });
	const second = registerProvider(models, { ...other, modelId: "deepseek-v4.1-flash", models: [{ id: "deepseek-v4.1-flash" }] });
	assert.notEqual(first.providerId, second.providerId);
	assert.ok(models.getModel(first.providerId, "glm-5.3"));
	assert.equal(models.getModel(first.providerId, "deepseek-v4.1-flash"), undefined);
	assert.ok(models.getModel(second.providerId, "deepseek-v4.1-flash"));
});

test("a requested model that is not supplied is still refused", () => {
	const models = createModelStore();
	assert.throws(
		() => registerProvider(models, { ...provider, modelId: "not-there", models: [{ id: "glm-5.3" }] }),
		/not in the supplied catalog/,
	);
});
