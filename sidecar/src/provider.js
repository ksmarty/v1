/**
 * Per-conversation provider registration (plan F5).
 *
 * Go owns v1's model catalog and the user's credentials; it sends a fully
 * resolved provider + model descriptor with every `conversation.ensure`. We
 * register that as a pi-ai provider at runtime and select it per conversation.
 *
 * The provider id is suffixed with a hash of (baseUrl, apiKey) so two users
 * with different keys — or one user with two keys for the same upstream — get
 * distinct registry entries instead of overwriting each other.
 */
import { createHash } from "node:crypto";

import { createModels, createProvider } from "@earendil-works/pi-ai";
import { stream as openaiStream, streamSimple as openaiStreamSimple } from "@earendil-works/pi-ai/api/openai-completions";

import { log } from "./log.js";
import { builtinModel } from "./modeldata.js";

/**
 * Providers registered so far, per model store: store → (key → the signature it
 * was built from plus every model registered on it). The model set is
 * cumulative, not per-ensure — see `registerProvider`. Keyed by store because the
 * cache describes what that store holds: a second store (a test's, or a rebuilt
 * runtime's) starts empty and must be registered into.
 */
const registrations = new WeakMap();

function registrationsOf(models) {
	let byKey = registrations.get(models);
	if (!byKey) {
		byKey = new Map();
		registrations.set(models, byKey);
	}
	return byKey;
}

/** A stable, collision-resistant provider id for this upstream + credential. */
export function providerKey(config) {
	const digest = createHash("sha256")
		.update(`${config.baseUrl ?? ""}\u0000${config.apiKey ?? ""}`)
		.digest("hex")
		.slice(0, 12);
	return `${config.id}#${digest}`;
}

function signatureOf(config, modelIds) {
	return JSON.stringify({
		baseUrl: config.baseUrl,
		api: config.api,
		sessionHeader: config.sessionHeader,
		// Included so a provider whose static headers changed is re-registered
		// rather than reused with the headers it was first built with.
		headers: Object.entries(config.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)),
		models: modelIds,
	});
}

/**
 * Fill in every field pi-ai requires on a chat model. v1's catalog is thinner
 * than pi-ai's `Model` (it has no pricing, for one), and pi-ai dereferences
 * several of these unconditionally — `model.cost.tiers` in the usage
 * accounting, `model.input.includes(...)` in the message transforms,
 * `model.maxTokens` when building a request — so a missing field is a crash,
 * not a default. Cost stays zero: v1's catalog publishes no prices, so the
 * turn reports tokens but no spend.
 */
export function modelDescriptor(model, key, config) {
	// A model v1's catalog does not know arrives with no contextWindow at all
	// (`omitempty` drops the field), so fall back to pi's catalog: telling pi-ai
	// the window is zero skews its compaction threshold and its max_tokens
	// default.
	const known = builtinModel(model.id);
	const contextWindow =
		Number.isFinite(model.contextWindow) && model.contextWindow > 0
			? model.contextWindow
			: (known?.contextWindow ?? 0);
	// Go omits maxTokens and reasoning for a model v1's catalog does not know
	// (`omitempty` drops both), and pi-ai's flat 8192 fallback is a budget a
	// reasoning model can spend entirely on thinking before it calls a tool or
	// answers. pi's catalog knows the ceiling and whether the model thinks, so
	// fall back to it rather than to 8192.
	const maxTokens =
		Number.isFinite(model.maxTokens) && model.maxTokens > 0
			? model.maxTokens
			: Number.isFinite(known?.maxTokens) && known.maxTokens > 0
				? known.maxTokens
				: contextWindow > 0
					? Math.min(8192, contextWindow)
					: 8192;
	return {
		...model,
		id: model.id,
		name: model.name ?? model.id,
		api: model.api ?? config.api ?? "openai-completions",
		// The registry looks models up by this key; createProvider does not stamp it.
		provider: key,
		// detectCompat dereferences baseUrl unconditionally.
		baseUrl: model.baseUrl ?? config.baseUrl,
		// `input.includes("image")` is called on every request, so text-only
		// models must still carry an explicit list.
		input: Array.isArray(model.input) && model.input.length > 0 ? model.input : ["text"],
		reasoning: model.reasoning === true || known?.reasoning === true,
		cost: {
			input: model.cost?.input ?? 0,
			output: model.cost?.output ?? 0,
			cacheRead: model.cost?.cacheRead ?? 0,
			cacheWrite: model.cost?.cacheWrite ?? 0,
			...(model.cost?.tiers ? { tiers: model.cost.tiers } : {}),
		},
		contextWindow,
		maxTokens,
	};
}

/**
 * The headers a request to this provider must carry: its static ones on every
 * request, plus its per-session routing header when the endpoint needs one.
 * Caller headers win over the static defaults; the routing header wins over
 * both, since an endpoint that rejects unroutable requests cannot be
 * overridden.
 */
export function endpointHeaders(config, options) {
	return {
		...(config?.headers ?? {}),
		...(options?.headers ?? {}),
		...(config?.sessionHeader ? { [config.sessionHeader]: options?.sessionId ?? config?.id } : {}),
	};
}

/**
 * Register (or refresh) the provider and return the model reference to store on
 * the conversation.
 *
 * @returns {{ providerId: string, modelId: string }}
 */
export function registerProvider(models, config) {
	if (!config || !config.id) throw new Error("provider config requires an id");
	if (!config.baseUrl) throw new Error(`provider ${config.id}: baseUrl is required`);

	const key = providerKey(config);
	const supplied = (config.models ?? []).map((model) => modelDescriptor(model, key, config));
	if (supplied.length === 0) throw new Error(`provider ${config.id}: no models supplied`);

	// An ensure carries only the models THIS turn needs (the turn's own model plus
	// the ones the client lists), so registering that subset as the provider's whole
	// catalog drops every other model on the same upstream. pi-durable resolves a
	// conversation's model from this store on every round (`runtime.models`), and a
	// delegate child inherits its parent's model ref, so the drop surfaced as
	// `Model <provider>/<modelId> is not available` (reason `no_model`) in a
	// conversation that had been working — the very next round of it, or its
	// delegate, failed once any other chat registered the same provider for a
	// different model. Keep the union of every model registered for this key.
	const previous = registrationsOf(models).get(key);
	const merged = new Map(previous?.descriptors ?? []);
	for (const descriptor of supplied) merged.set(descriptor.id, descriptor);
	const descriptors = [...merged.values()];
	const signature = signatureOf(
		config,
		descriptors.map((model) => model.id),
	);
	if (previous?.signature === signature) {
		return { providerId: key, modelId: pickModelId(config) };
	}

	const sessionHeader = config.sessionHeader;
	const staticHeaders = config.headers ?? {};
	const wrap = (fn) => (model, context, options) => {
		const headers = endpointHeaders(config, options);
		return Object.keys(headers).length > 0
			? fn(model, context, { ...options, headers })
			: fn(model, context, options);
	};

	const apiName = config.api ?? "openai-completions";
	if (apiName !== "openai-completions") {
		throw new Error(`provider ${config.id}: unsupported api ${apiName}`);
	}
	const api = { stream: wrap(openaiStream), streamSimple: wrap(openaiStreamSimple) };

	models.setProvider(
		createProvider({
			id: key,
			name: config.name ?? config.id,
			baseUrl: config.baseUrl,
			models: descriptors,
			auth: config.apiKey
				? {
						apiKey: {
							name: `${config.id} API key`,
							resolve: async () => ({ auth: { apiKey: config.apiKey }, source: "v1" }),
						},
					}
				: undefined,
			...(api ? { api } : {}),
		}),
	);
	registrationsOf(models).set(key, { signature, descriptors: merged });
	log.info("provider registered", {
		provider: config.id,
		key,
		models: descriptors.map((model) => model.id).join(","),
		sessionHeader: sessionHeader ?? "(none)",
		headers: Object.keys(staticHeaders).sort().join(",") || "(none)",
	});
	return { providerId: key, modelId: pickModelId(config) };
}

function pickModelId(config) {
	const wanted = config.modelId;
	const descriptors = config.models ?? [];
	const found = wanted ? descriptors.find((model) => model.id === wanted) : descriptors[0];
	if (!found) {
		throw new Error(
			`provider ${config.id}: model ${wanted ?? "(unspecified)"} is not in the supplied catalog [${descriptors
				.map((model) => model.id)
				.join(", ")}]`,
		);
	}
	return found.id;
}

/** A fresh pi-ai model store, owned by the sidecar process. */
export function createModelStore() {
	return createModels();
}
