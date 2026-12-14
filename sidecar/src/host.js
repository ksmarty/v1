#!/usr/bin/env node
/**
 * v1 pi-durable sidecar.
 *
 * Owns the model call, the turn loop and the durable transcript; calls back
 * into Go for every tool and every approval. Go spawns this process, waits for
 * the socket, and speaks newline-delimited JSON-RPC 2.0 over it.
 *
 * Environment (all set by Go, see internal/harness + internal/config):
 *   V1_SIDECAR_SOCKET  Unix socket to listen on (required)
 *   V1_HARNESS_DB      pi-durable sqlite store path (required)
 *   V1_EXTENSIONS_DIR  directory of user extensions to load (optional)
 *   V1_SIDECAR_LOG     debug | info | warn | error (default info)
 */
import net from "node:net";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { Harness, createRegistry, defineExtension, defineTool, hook, section, wrapSection, wrapTool, watchEvents } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";

import { log } from "./log.js";
import { countToolCalls, firstAssistantText } from "./entries.js";
import { readDelegateAnswer } from "./delegate_answer.js";
import { writeModelCatalog } from "./modeldata.js";
import { installProviderFetchLog } from "./providerlog.js";
import { RpcError, createPeer } from "./rpc.js";
import { createModelStore, registerProvider } from "./provider.js";
import { bindToolToConversation, extensionConflicts, hookNames, loadExtensions, sectionKeys, toolDetails, toolDisplay, toolNames } from "./extensions.js";
import { buildApprovalHook, buildContinuationHook, buildHostTools, buildSearchTool } from "./tools.js";

/** Bridge protocol revision; must equal `harness.ProtocolVersion` in Go. */
const PROTOCOL_VERSION = 1;
/** pi-durable storage schema the sidecar was built against. */
const SCHEMA_VERSION = 1;
/** node:sqlite (used by pi-durable's storage) needs a recent Node. */
const MIN_NODE = [22, 19, 0];

/** Prompt guidance shown only in "search" tool-exposure mode. */
const TOOL_SEARCH_GUIDANCE =
	"Some tools are not loaded up front. When a task needs a capability you do not see among " +
	"your current tools (an extension's tool or an MCP tool), call search_tools with a short " +
	"query; the matching tools become available for your next action. File, command, plan and " +
	"question tools are always available, so search only when you need something beyond them.";
/** Extension tools that stay eager in search mode: delegation is a core capability the prompt tells the model to reach for. */
const EAGER_EXTENSION_TOOLS = new Set(["delegate"]);

const require = createRequire(import.meta.url);

function readPackageVersion(name) {
	try {
		let dir = dirname(require.resolve(name));
		for (let depth = 0; depth < 5; depth += 1) {
			const candidate = join(dir, "package.json");
			if (existsSync(candidate)) return JSON.parse(readFileSync(candidate, "utf8")).version ?? "unknown";
			dir = dirname(dir);
		}
	} catch {
		// Fall through: the version is informational only.
	}
	return "unknown";
}

function assertNodeVersion() {
	const current = process.versions.node.split(".").map(Number);
	for (let index = 0; index < MIN_NODE.length; index += 1) {
		if ((current[index] ?? 0) > MIN_NODE[index]) return;
		if ((current[index] ?? 0) < MIN_NODE[index]) {
			throw new Error(
				`sidecar: Node >= ${MIN_NODE.join(".")} is required (node:sqlite), running ${process.versions.node}`,
			);
		}
	}
}

/**
 * The Go connection. Tools and hooks are built before Go connects, so they
 * capture this holder rather than a live peer.
 */
class Bridge {
	#peer = null;

	attach(peer) {
		this.#peer = peer;
	}

	detach() {
		this.#peer = null;
	}

	get connected() {
		return this.#peer !== null;
	}

	call(method, params, options) {
		const peer = this.#peer;
		if (!peer) return Promise.reject(new Error(`bridge: ${method} called before the host connected`));
		return peer.call(method, params, options);
	}

	notify(method, params) {
		const peer = this.#peer;
		if (!peer) return Promise.reject(new Error(`bridge: ${method} called before the host connected`));
		return peer.notify(method, params);
	}
}

/**
 * pi-ai rejects an unknown thinking level, so a value outside its documented
 * union is dropped rather than allowed to fail the turn. v1 has no thinking
 * setting of its own; the provider's default applies when this is undefined.
 */
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function thinkingLevelOf(value) {
	return typeof value === "string" && THINKING_LEVELS.has(value) ? value : undefined;
}

export class Sidecar {
	constructor({ socket, database, signal }) {
		this.socket = socket;
		this.database = database;
		this.signal = signal;
		this.bridge = new Bridge();
		this.models = createModelStore();
		this.registry = createRegistry();
		this.harness = null;
		this.ctx = null;
		/** subscriptionId → AgentEventStream */
		this.watches = new Map();
		/** v1SessionId → { conversation, providerId, modelId } */
		this.sessions = new Map();
		/** String(conversationId) → conversation */
		this.conversations = new Map();
		/** Last agent change applied per conversation, reused when forking a rewind. */
		this.changes = new Map();
		// The binding box each conversation's extension-tool wrappers close over,
		// by conversation id, so a fork can repoint the wrappers that follow it.
		// One global box would leave a rewound conversation's tools (delegate
		// above all) resolving an id whose entry a fork just deleted.
		this.toolBindings = new Map();
		/**
		 * String(childConversationId) → String(parentConversationId) for a running
		 * delegate. A child runs in its own conversation but must reach the parent
		 * turn's Go tool runner, so host-tool and approval calls resolve through
		 * this map. Cleared when the delegate finishes.
		 */
		this.delegateParents = new Map();
		/**
		 * String(childConversationId) → conversation, for a finished delegate. The
		 * child is not registered in `conversations` (a later turn must not resolve
		 * to it), but the UI fetches its transcript by id after it finishes, so the
		 * handle is kept here. Bounded: only the most recent few are retained.
		 */
		this.delegateConversations = new Map();
		this.closed = false;
		this.closing = null;
		/** Extensions the user wrote, keyed by id, and their load errors. */
		this.extensionsDir = process.env.V1_EXTENSIONS_DIR || null;
		this.loadedExtensions = [];
		this.extensionErrors = [];
		/** Names claimed by more than one extension, or by a host tool. */
		this.extensionConflicts = [];
		// The ids the user enabled, pushed by the host. null means "everything",
		// which only holds before the host has told us.
		this.enabledExtensionIds = null;
		/** Tool names Go owns, so an extension cannot shadow one. */
		this.hostToolNames = new Set();
		/** The exposure mode the last ensure selected: "all" or "search". */
		this.toolExposure = "all";
		/** Host tool defs hidden in search mode (MCP tools), refreshed per ensure. */
		this.deferredHostDefs = [];
		/** conversationId → Set(toolName) revealed by search_tools, so a later turn keeps them. */
		this.discoveredTools = new Map();
		/** The conversation the most recent turn belongs to; a delegate inherits from it. */
		this.activeConversationId = null;
		/**
		 * provider key → the provider spec the last ensure registered, so a model ref
		 * a delegate inherits can be registered again if the registry lost it.
		 */
		this.providerSpecs = new Map();
		// Carries the invoking conversation into a tool call, which pi-durable does
		// not tell the tool about.
		this.conversationContext = new AsyncLocalStorage();
		/** Set once Go has asked us to stop; makes the later disconnect graceful. */
		this.shutdownRequested = false;
	}

	async open() {
		this.ctx = withAbortSignal(this.signal, BACKGROUND_CONTEXT);
		// Tools arrive per turn from Go; the extension is installed up front for
		// its approval hook and cwd section.
		this.installHostTools([]);
		// Extensions load into the registry before the harness opens, so a
		// conversation created later already sees their tools and sections.
		await this.reloadExtensions();
		await mkdir(dirname(this.database), { recursive: true });
		const storage = await openNodeSqliteStorage(this.database);
		this.harness = await Harness.open(
			storage,
			{
				models: this.models,
				registry: this.registry,
				settings: {
					// Tools run one at a time so a turn's transcript stays in call order.
					toolExecution: "sequential",
					// pi-durable retries 408/409/429/5xx and transport failures with
					// exponential backoff (2s, 4s, 8s, capped at 60s) and announces each
					// attempt, which v1 surfaces as an info line. Its default of three
					// attempts assumes a wired connection; v1 is used from phones on bad
					// links, where five is worth the wait. Quota and billing errors stay
					// non-retryable, so a spent account still fails fast.
					retry: { maxRetries: 5 },
				},
			},
			this.ctx,
		);
		log.info("harness opened", {
			database: this.database,
			extensions: this.loadedExtensions.map((entry) => entry.id).join(","),
			tools: this.registry
				.snapshot()
				.tools()
				.map((entry) => entry.tool.name)
				.join(","),
		});
	}

	/* ---------------------------------------------------------------- *
	 * Methods
	 * ---------------------------------------------------------------- */

	async ready(params) {
		if (params?.protocolVersion !== undefined && params.protocolVersion !== PROTOCOL_VERSION) {
			throw new RpcError(
				-32600,
				`sidecar: protocol mismatch (host ${params.protocolVersion}, sidecar ${PROTOCOL_VERSION})`,
			);
		}
		this.harness?.resume();
		log.info("handshake", { client: params?.client ?? "(unversioned)" });
		return {
			protocolVersion: PROTOCOL_VERSION,
			schemaVersion: SCHEMA_VERSION,
			nodeVersion: process.versions.node,
			piDurableVersion: readPackageVersion("@earendil-works/pi-durable"),
			database: this.database,
			pid: process.pid,
		};
	}

	/** `conversation.ensure` and `conversation.configure` share this path. */
	async ensure(params) {
		const { v1SessionId, conversationId, cwd, instructions, provider, model, thinkingLevel, toolDefs, toolExposure, deferredTools } = params ?? {};
		if (!v1SessionId && !conversationId) {
			throw new RpcError(-32602, "conversation.ensure: v1SessionId or conversationId is required");
		}
		if (!provider) throw new RpcError(-32602, "conversation.ensure: provider is required");

		const { providerId, modelId } = registerProvider(this.models, {
			...provider,
			modelId: model?.modelId ?? provider.modelId,
		});
		this.providerSpecs.set(providerId, provider);
		// Go owns the tool definitions, and it has already applied vision, the
		// user's disabled tools, plan mode and the project's MCP tools, so the
		// set installed here is exactly what the built-in loop would advertise.
		this.toolExposure = toolExposure === "search" ? "search" : "all";
		if (Array.isArray(toolDefs)) {
			const deferred = new Set(Array.isArray(deferredTools) ? deferredTools : []);
			this.deferredHostDefs = toolDefs.filter((def) => deferred.has(def.name));
		}
		this.installHostTools(toolDefs, this.toolExposure);
		// An extension tool has to know which conversation called it, and the
		// conversation is only resolved below — a new session is created with this
		// very change. The box is filled in as soon as the id is known, which is
		// always before a turn can run.
		const binding = { conversationId: conversationId ? String(conversationId) : null };
		const change = compact({
			model: { provider: providerId, modelId },
			cwd,
			instructions,
			thinkingLevel: thinkingLevelOf(thinkingLevel),
			// Only an explicit tool list rebinds the conversation's tools: a partial
			// ensure (a rejoin that rebinds the model) must not empty them.
			...(Array.isArray(toolDefs)
				? {
						// "all": Go's tools plus the extensions' tools. "search": a removal
						// list that hides the deferred catalog until search_tools reveals it.
						// AgentState.tools is set to exactly this value.
						tools: this.exposedTools(toolDefs, binding, conversationId),
					}
				: {}),
		});

		let conversation =
			(conversationId ? this.conversations.get(String(conversationId)) : undefined) ??
			(v1SessionId ? this.sessions.get(v1SessionId)?.conversation : undefined);
		if (!conversation && conversationId) {
			// Go remembers the conversation id across restarts, so this normally
			// hits. A miss means the durable store no longer has it (wiped, or a
			// different database): mint a fresh conversation and let the returned
			// id overwrite the stale one, rather than failing every turn.
			conversation = await this.harness.conversation(conversationId, this.ctx);
			if (!conversation) {
				log.warn("unknown conversation; creating a new one", { conversationId });
			}
		}

		if (conversation) {
			await conversation.configure(change, this.ctx);
		} else {
			conversation = await this.harness.createConversation({ ownership: { kind: "ownerless" }, agent: change }, this.ctx);
			log.info("conversation created", { v1SessionId, conversationId: String(conversation.id) });
		}
		// Now the tools bound above can resolve the conversation they belong to.
		binding.conversationId = String(conversation.id);
		this.toolBindings.set(String(conversation.id), binding);

		if (v1SessionId) this.sessions.set(v1SessionId, { conversation, providerId, modelId, change });
		this.conversations.set(String(conversation.id), conversation);
		this.changes.set(String(conversation.id), change);
		// The conversation a delegate spawned during this turn inherits from.
		this.activeConversationId = String(conversation.id);
		return { conversationId: String(conversation.id), providerId, modelId };
	}

	/**
	 * Install the host tools Go sent for a turn.
	 *
	 * The extension is replaced in place, so a conversation resumed later still
	 * resolves the same names, and Go re-sends the definitions on every ensure,
	 * so the schemas cannot drift from v1's Go definitions.
	 */
	installHostTools(defs, exposure = "all") {
		// A partial ensure (a rejoin that only rebinds the model, or a configure)
		// carries no toolDefs. Treating that as "no tools" would silently strip
		// every tool the conversation had, so only an explicit list installs.
		if (!Array.isArray(defs)) return;
		const tools = buildHostTools(this.bridge, defs, (id) => this.resolveConversation(id));
		const sections = [
			// The cwd section is a placeholder: v1's real prompt blocks
			// (base prompt, memories, plan, tool guidance) arrive as the
			// conversation's `instructions` from Go.
			section("v1-cwd", (input) => input.env?.cwd, { tag: false }),
		];
		if (exposure === "search") {
			// The catalog search is a sidecar tool: the hidden catalog lives here, and
			// its result asks pi-durable to add the matches to the conversation.
			tools.push(buildSearchTool(() => this.toolSearchCatalog(), (id, names) => this.recordDiscovered(id, names)));
			sections.push(section("v1-tool-search", () => TOOL_SEARCH_GUIDANCE, { tag: false }));
		}
		this.hostToolNames = new Set(tools.map((tool) => tool.name));
		this.registry.install(
			defineExtension({
				name: "v1-host-tools",
				tools,
				hooks: [buildApprovalHook(this.bridge, (id) => this.resolveConversation(id)), buildContinuationHook()],
				sections,
			}),
		);
		log.debug("host tools installed", { count: tools.length, exposure });
	}

	/**
	 * Map the tool names Go sends onto registry registrations. pi-durable stores
	 * names but an agent change carries registrations, and a name it does not know
	 * is a configuration error worth failing loudly rather than silently dropping.
	 */
	resolveTools(names) {
		if (!Array.isArray(names) || names.length === 0) return undefined;
		const available = new Map(this.registry.snapshot().tools().map((entry) => [entry.tool.name, entry.tool]));
		const missing = names.filter((name) => !available.has(name));
		if (missing.length) throw new RpcError(-32602, `conversation.ensure: unknown tools: ${missing.join(", ")}`);
		return names.map((name) => available.get(name));
	}

	/* ---------------------------------------------------------------- *
	 * Extensions
	 * ---------------------------------------------------------------- */

	/**
	 * Load the user's extensions into the registry.
	 *
	 * Safe to call repeatedly and it never throws: Go calls it after every
	 * change, and one broken extension must not stop the sidecar or the others.
	 * Installing by name replaces in place, so a reload cannot accumulate
	 * duplicate tools.
	 */
	async reloadExtensions(enabledIds, settings) {
		if (Array.isArray(enabledIds)) this.enabledExtensionIds = new Set(enabledIds);
		// v1 owns the values, so they arrive with the reload and are handed to each
		// factory. They are kept when a reload does not carry any, so a plain
		// "reload after an edit" does not wipe what the user configured.
		if (settings && typeof settings === "object") this.extensionSettings = settings;
		const settingsFor = (id) => this.extensionSettings?.[id] ?? {};
		const result = await loadExtensions(
			this.extensionsDir,
			this.extensionApi(),
			this.enabledExtensionIds,
			settingsFor,
		);
		const present = new Set();
		const installed = [];
		const installErrors = [];
		for (const entry of result.extensions) {
			present.add(entry.id);
			try {
				// validateExtension() inside install throws on a duplicate tool or
				// section within one extension. One bad extension must not fail the
				// whole reload, so it is reported against its id and dropped.
				this.registry.install(entry.extension);
				installed.push(entry);
			} catch (error) {
				const message = error?.message ?? String(error);
				installErrors.push({ id: entry.id, message });
				log.warn("extensions: install failed", { id: entry.id, error: message });
				try {
					this.registry.uninstall(entry.extension);
				} catch {
					// Nothing was installed for this id; nothing to remove.
				}
			}
		}
		// An extension deleted from disk (or disabled in v1) must stop
		// contributing, so uninstall whatever is no longer there.
		for (const entry of this.loadedExtensions) {
			if (present.has(entry.id)) continue;
			try {
				this.registry.uninstall(entry.extension);
			} catch (error) {
				log.debug("extensions: uninstall skipped", { id: entry.id, error: error?.message ?? String(error) });
			}
		}
		this.loadedExtensions = installed;
		this.extensionErrors = [...result.errors, ...installErrors];
		this.extensionConflicts = extensionConflicts(installed, this.hostToolNames);
		if (this.extensionConflicts.length > 0) {
			log.warn("extensions: name conflicts", { count: this.extensionConflicts.length });
		}
		const listed = this.extensionsList();
		log.info("extensions loaded", { count: listed.loaded.length, errors: listed.errors.length });
		return listed;
	}

	/**
	 * The API object handed to an extension factory.
	 *
	 * `delegate` is injected rather than left to the module because only the host
	 * can run a child conversation (see `delegate`).
	 */
	extensionApi() {
		return {
			defineExtension,
			defineTool,
			// pi-durable's hook() reads `task.definition.name`, so it needs a task
			// object the extension cannot import (its file sits outside node_modules).
			// Accept the task name as a string too, so `pi.hook("pi.generation", …)`
			// works as the v1-extensions skill documents it.
			hook: (task, handlers) =>
				typeof task === "string" ? { task, handlers } : hook(task, handlers),
			section,
			wrapSection,
			wrapTool,
			log,
			delegate: (input, context) => this.delegate(input, context),
			session: { rename: (name) => this.renameSession(name) },
		};
	}

	/**
	 * Renames the chat session an extension is running in.
	 *
	 * v1 owns the session name, so this goes through the same host tool the agent
	 * uses rather than writing anything directly: the rename then lands in v1's
	 * store and reaches the UI exactly as if the agent had made it.
	 */
	async renameSession(name) {
		const trimmed = String(name ?? "").trim();
		if (!trimmed) throw new Error("session.rename: a name is required");
		const conversationId = this.conversationContext.getStore() ?? this.activeConversationId;
		if (!conversationId) throw new Error("session.rename: no active turn to rename from");
		const reply = await this.bridge.call("tool.call", {
			tool: "set_session_name",
			arguments: { name: trimmed },
			callId: "extension-rename-" + Date.now(),
			conversationId: String(conversationId),
		});
		if (reply?.isError) {
			throw new Error(reply.text || "session.rename: the rename was rejected");
		}
		return trimmed;
	}

	/** What is loaded right now, for Go and the UI. */
	extensionsList() {
		return {
			loaded: this.loadedExtensions.map((entry) => ({
				id: entry.id,
				name: entry.name,
				tools: toolNames(entry.extension),
				// Name, description and display metadata per tool, for the extension's
				// tool list in v1.
				toolDetails: toolDetails(entry.extension),
				sections: sectionKeys(entry.extension),
				hooks: hookNames(entry.extension),
				// How the extension wants its tool calls presented. Carried with the
				// list rather than with each call, so v1 needs no new field on the
				// tool event wire format to label a chip.
				display: toolDisplay(entry.extension),
				// The form v1 renders in the extension's settings popup. The values are
				// v1's to store, so only the declaration travels here.
				settings: entry.settings ?? [],
			})),
			enabled: this.enabledExtensionIds ? [...this.enabledExtensionIds] : null,
			errors: this.extensionErrors,
			// Cross-extension (and host-tool) name conflicts, so v1 and the agent can
			// report a duplicate instead of silently letting the last install win.
			conflicts: this.extensionConflicts,
		};
	}

	/**
	 * The tools the user's extensions contribute.
	 *
	 * A name that collides with a host tool is dropped: Go's definitions must win,
	 * and the same name twice in one request is a provider error.
	 */
	extensionTools(binding) {
		const tools = [];
		for (const entry of this.loadedExtensions) {
			for (const tool of entry.extension.tools ?? []) {
				if (this.hostToolNames.has(tool.name)) {
					log.warn("extensions: tool name collides with a host tool; skipping", {
						id: entry.id,
						tool: tool.name,
					});
					continue;
				}
				tools.push(bindToolToConversation(tool, binding, this.conversationContext));
			}
		}
		return tools;
	}

	/**
	 * The conversation's tool set for one ensure. In "all" mode it is the explicit
	 * list of host and extension tools. In "search" mode it is a removal list:
	 * every deferred tool is hidden except the ones this conversation has already
	 * discovered, so the model starts with the core set and grows it on demand.
	 */
	exposedTools(toolDefs, binding, conversationId) {
		if (this.toolExposure !== "search") {
			// Go's tools plus whatever the user's extensions contribute. Without the
			// union an extension tool is silently dropped: AgentState.tools is set to
			// exactly this list.
			return [...(this.resolveTools(toolDefs.map((def) => def.name)) ?? []), ...this.extensionTools(binding)];
		}
		const deferred = new Set(this.deferredHostDefs.map((def) => def.name));
		for (const tool of this.deferredExtensionTools()) deferred.add(tool.name);
		const discovered = this.discoveredTools.get(String(conversationId ?? "")) ?? new Set();
		return { remove: [...deferred].filter((name) => !discovered.has(name)) };
	}

	/**
	 * Extension tools that search mode defers. A host-shadowed name is dropped
	 * (Go's definition wins), and a tool in EAGER_EXTENSION_TOOLS stays loaded.
	 */
	deferredExtensionTools() {
		const out = [];
		for (const entry of this.loadedExtensions) {
			for (const tool of entry.extension.tools ?? []) {
				if (this.hostToolNames.has(tool.name) || EAGER_EXTENSION_TOOLS.has(tool.name)) continue;
				out.push({ name: tool.name, description: tool.description ?? "" });
			}
		}
		return out;
	}

	/** The hidden catalog `search_tools` ranks: MCP tools plus extension tools. */
	toolSearchCatalog() {
		const catalog = this.deferredHostDefs.map((def) => ({ name: def.name, description: def.description ?? "" }));
		for (const tool of this.deferredExtensionTools()) catalog.push(tool);
		return catalog;
	}

	/** Remember the tools search_tools revealed, so a later ensure keeps them. */
	recordDiscovered(conversationId, names) {
		const key = String(conversationId);
		let set = this.discoveredTools.get(key);
		if (!set) {
			set = new Set();
			this.discoveredTools.set(key, set);
		}
		for (const name of names) set.add(name);
	}

	/**
	 * The conversation Go should run a tool for. A delegated child conversation
	 * resolves to the parent turn that spawned it, whose runner Go has registered;
	 * every other conversation is its own runner.
	 */
	resolveConversation(conversationId) {
		return this.delegateParents.get(String(conversationId)) ?? conversationId;
	}

	/**
	 * Run a task in a child conversation and return its answer.
	 *
	 * This lives on the host because only the host can do it: a `Context` carries
	 * no conversation, `tx.createConversation()` takes no agent, and a child with
	 * no model cannot run. The child inherits the asking turn's agent (model,
	 * provider, cwd, instructions), so a delegate runs on the same model as the
	 * agent that asked for it.
	 *
	 * The child is scratch space: it is deliberately NOT registered in
	 * `this.conversations`, so no later turn can resolve to it.
	 */
	async delegate(input, context) {
		const task = typeof input === "string" ? input : input?.task;
		if (typeof task !== "string" || !task.trim()) throw new Error("delegate: a task is required");
		if (!this.harness) throw new Error("delegate: the harness is not open");
		// An explicit override wins; then the conversation this call came from,
		// carried by the tool binding; the most recent turn is the last resort, for
		// a call that arrived outside a bound tool.
		const parentId =
			input?.parentConversationId ?? this.conversationContext.getStore() ?? this.activeConversationId;
		const inherited = parentId ? this.changes.get(String(parentId)) : undefined;
		if (!inherited) {
			throw new Error("delegate: no conversation to inherit a model from (run a turn first)");
		}
		this.ensureInheritedModelRegistered(inherited.model);
		// The child inherits the parent's agent but not the delegate tool itself: a
		// sub-agent that can delegate again spawns an unbounded chain, and every
		// level costs a full model call. In "all" mode the tool list is an array to
		// filter; in "search" mode it is a removal list, so the name is added there.
		const tools = Array.isArray(inherited.tools)
			? inherited.tools.filter((tool) => tool.name !== "delegate")
			: inherited.tools && typeof inherited.tools === "object"
				? { remove: [...new Set([...(inherited.tools.remove ?? []), "delegate"])] }
				: undefined;
		const child = await this.harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: tools ? { ...inherited, tools } : { ...inherited } },
			this.ctx,
		);
		// Route the child's host-tool and approval calls to this turn's Go runner.
		this.delegateParents.set(String(child.id), String(parentId));
		// Make the child resolvable by id right away, so the UI can open a running
		// sub-agent's session. Registering it only on completion meant the
		// transcript dialog had nothing to resolve until the delegate returned.
		this.rememberDelegate(child);
		// Tell Go as well. pi hands a tool the conversation it is running in, so the
		// child's calls arrive carrying the child's id; Go resolves that through
		// this alias to the runner of the turn that spawned it. Without it every
		// call the sub-agent makes is answered "no active turn".
		try {
			await this.bridge.call("delegate.attach", {
				conversationId: String(child.id),
				parentId: String(parentId),
			});
		} catch (error) {
			log.warn("delegate: attaching the sub-agent to this turn failed", {
				conversationId: String(child.id),
				error: String(error),
			});
		}
		try {
			await child.submit(
				{
					type: "input",
					requestId: `delegate-${String(child.id)}-${Date.now()}`,
					content: task,
					whenBusy: "reject",
				},
				this.ctx,
			);
			await child.waitForIdle(this.ctx);
			return await this.readAnswer(child, input?.maxChars);
		} finally {
			this.delegateParents.delete(String(child.id));
			// Keep the child resolvable by id so the UI can open its transcript after
			// the delegate finishes. It stays out of `conversations`, so a later turn
			// still cannot resolve to it. Bounded to the most recent handful.
			this.rememberDelegate(child);
			this.conversations.delete(String(child.id));
			this.changes.delete(String(child.id));
		}
	}

	/**
	 * Keeps a child conversation resolvable by id, bounded to the most recent.
	 * Called when the child is created and again when it finishes, so a running
	 * delegate's transcript is readable too.
	 */
	rememberDelegate(child) {
		this.delegateConversations.set(String(child.id), child);
		while (this.delegateConversations.size > 50) {
			this.delegateConversations.delete(this.delegateConversations.keys().next().value);
		}
	}

	/** The child's final assistant text and tool usage, read across its transcript. */
	async readAnswer(conversation, maxChars) {
		return readDelegateAnswer(conversation, maxChars, this.ctx);
	}

	/**
	 * A delegate inherits the asking turn's model ref, and pi-durable resolves it
	 * from the runtime model store when the child runs. The registry keeps every
	 * model registered for a key, so it normally resolves; this covers the ref
	 * outliving what the registry holds (a picker switch, a rejoin that re-ensured
	 * another model, a store rebuilt under a running conversation), which surfaced
	 * as `Model <key>/<modelId> is not available` inside the sub-agent.
	 */
	ensureInheritedModelRegistered(model) {
		if (!model?.provider || !model.modelId) return;
		if (this.models.getModel(model.provider, model.modelId)) return;
		const spec = this.providerSpecs.get(model.provider);
		if (!spec) return;
		try {
			registerProvider(this.models, { ...spec, modelId: model.modelId });
			log.info("delegate: re-registered the inherited model", {
				provider: model.provider,
				modelId: model.modelId,
			});
		} catch (error) {
			log.warn("delegate: the inherited model is not in the provider's catalog", {
				provider: model.provider,
				modelId: model.modelId,
				error: String(error),
			});
		}
	}

	async conversationFor(params) {
		const { conversationId, v1SessionId } = params ?? {};
		if (conversationId) {
			const cached = this.conversations.get(String(conversationId));
			if (cached) return cached;
			const delegated = this.delegateConversations.get(String(conversationId));
			if (delegated) return delegated;
			const conversation = await this.harness.conversation(conversationId, this.ctx);
			if (conversation) {
				this.conversations.set(String(conversation.id), conversation);
				return conversation;
			}
		}
		// Fall back to the v1 session the turn registered: Go only learns the id
		// pi-durable minted after an ensure, so a session-scoped call that arrives
		// without one still resolves.
		const session = v1SessionId ? this.sessions.get(v1SessionId) : undefined;
		if (session) return session.conversation;
		throw new RpcError(-32602, conversationId ? `unknown conversation ${conversationId}` : `unknown session ${v1SessionId}`);
	}

	async submit(params, whenBusy) {
		const { requestId } = params ?? {};
		// A string is a plain message; an array is content parts (text plus the
		// images and files the user attached). `text` is accepted as an alias, so
		// a steer is still delivered whichever of the two shapes Go sends.
		const content = params?.content ?? params?.text;
		if (!requestId) throw new RpcError(-32602, "turn.submit: requestId is required");
		if (typeof content !== "string" && !Array.isArray(content)) {
			throw new RpcError(-32602, "turn.submit: content must be text or content parts");
		}
		if (typeof content === "string" && !content.length) {
			throw new RpcError(-32602, "turn.submit: text is required");
		}
		const conversation = await this.conversationFor(params);
		// A delegate spawned by a tool call during this turn inherits its agent.
		this.activeConversationId = String(conversation.id);
		const submission = await conversation.submit(
			{ type: "input", requestId, content, whenBusy: params.whenBusy ?? whenBusy ?? "reject" },
			this.ctx,
		);
		return { conversationId: String(conversation.id), submissionId: String(submission.id) };
	}

	/**
	 * Drop durable user turns that v1 no longer has.
	 *
	 * v1 keeps its own transcript and owns retry, edit and delete: each one trims
	 * v1's store and re-runs the turn, and the durable transcript never hears
	 * about it. Without this the model keeps seeing history the user rewound — a
	 * retried question reaches it twice.
	 *
	 * pi-durable has no "remove the last turn"; its rewind is a fork, which
	 * inherits history through a fork entry and leaves the parent orphaned. Go
	 * sends the number of user turns it still has, and the fork point is the
	 * entry just older than the oldest turn being dropped.
	 *
	 * The fork point is taken from the active range (`ContextView.entries`), so a
	 * rewind can never inherit entries a compaction cut: a turn the summary
	 * replaced is simply not a candidate, and v1's retry is answered from the
	 * summary.
	 */
	async rewindIfNeeded(conversation, keepUserTurns) {
		if (!Number.isInteger(keepUserTurns) || keepUserTurns < 0) return conversation;
		const view = await conversation.context(this.ctx);
		// `entries` runs oldest-first ("from its head through the tail"), and
		// contributions[i] is the model messages entry i still contributes, so
		// this counts the user turns the model sees rather than relying on an
		// entry kind. `conversation.entries()` is newest-first; do not confuse
		// the two orderings.
		const entries = view.entries ?? [];
		const userTurns = [];
		entries.forEach((entry, index) => {
			if ((view.contributions?.[index] ?? []).some((message) => message.role === "user")) userTurns.push(index);
		});
		if (userTurns.length <= keepUserTurns) return conversation;

		// Fork just older than the oldest turn being kept, so the child inherits
		// everything up to and including the answer to the last kept turn and
		// nothing from the dropped ones. With no turn kept that is the entry just
		// older than the oldest turn, and when nothing is older the conversation
		// starts over.
		const oldestKept = keepUserTurns > 0 ? userTurns[userTurns.length - keepUserTurns] : userTurns[0];
		const forkEntry = entries[oldestKept - 1];
		const change = this.changes.get(String(conversation.id));
		const options = { ownership: { kind: "ownerless" }, agent: change };
		const forked = forkEntry
			? await conversation.fork(forkEntry.id, options, this.ctx)
			: await this.harness.createConversation(options, this.ctx);

		log.info("conversation rewound to v1's transcript", {
			from: String(conversation.id),
			to: String(forked.id),
			keptUserTurns: keepUserTurns,
			droppedUserTurns: userTurns.length - keepUserTurns,
			forkedAt: forkEntry ? String(forkEntry.id) : "start",
		});
		this.conversations.delete(String(conversation.id));
		this.conversations.set(String(forked.id), forked);
		this.changes.delete(String(conversation.id));
		if (change) this.changes.set(String(forked.id), change);
		// A session that registered the old conversation follows the fork, so the
		// next turn does not resolve back to the orphaned parent.
		for (const [v1SessionId, session] of this.sessions) {
			if (String(session.conversation.id) === String(conversation.id)) {
				this.sessions.set(v1SessionId, { ...session, conversation: forked });
			}
		}
		// The fork inherited tool wrappers that are still bound to the orphaned
		// parent's id. Repoint their binding box (and the active-conversation
		// fallback) at the fork, or every extension tool this turn — delegate
		// above all — resolves an id whose changes entry was deleted above and
		// fails with "no conversation to inherit a model from".
		const binding = this.toolBindings.get(String(conversation.id));
		if (binding) {
			binding.conversationId = String(forked.id);
			this.toolBindings.delete(String(conversation.id));
			this.toolBindings.set(String(forked.id), binding);
		}
		this.activeConversationId = String(forked.id);
		return forked;
	}

	async rewind(params) {
		const conversation = await this.conversationFor(params);
		const rewound = await this.rewindIfNeeded(conversation, params?.keepUserTurns);
		return { conversationId: String(rewound.id) };
	}

	/**
	 * Copy a conversation's active history into a new one.
	 *
	 * This backs v1's "fork session" command: the new chat session starts from
	 * the same transcript but must not share the parent's future, so it needs a
	 * conversation of its own. Forking at the newest active entry inherits the
	 * whole visible history — compaction summaries included, because the active
	 * range is what `context()` reports. The parent stays alive and usable.
	 */
	async forkConversation(params) {
		const conversation = await this.conversationFor(params);
		const view = await conversation.context(this.ctx);
		const entries = view.entries ?? [];
		const at = entries[entries.length - 1];
		const change = this.changes.get(String(conversation.id));
		const options = { ownership: { kind: "ownerless" }, agent: change };
		const forked = at
			? await conversation.fork(at.id, options, this.ctx)
			: await this.harness.createConversation(options, this.ctx);
		this.conversations.set(String(forked.id), forked);
		if (change) this.changes.set(String(forked.id), change);
		log.info("conversation forked", {
			from: String(conversation.id),
			to: String(forked.id),
			forkedAt: at ? String(at.id) : "start",
		});
		return { conversationId: String(forked.id) };
	}

	async abort(params) {
		const conversation = await this.conversationFor(params);
		// Stop the sub-agents this turn started FIRST. A delegate child is an
		// ownerless conversation, so the parent's abort does not reach it, and the
		// delegate's tool call is a live task of the parent — aborting the parent
		// alone cannot settle while that call is still waiting on the child. A
		// stopped turn therefore hung with the card on "Preparing session…" until
		// Go's abort timed out ("abort failed: context deadline exceeded"), leaving
		// the child generating into a turn nobody was reading.
		const children = [...this.delegateParents].filter(
			([, parentId]) => String(parentId) === String(conversation.id),
		);
		await Promise.all(
			children.map(async ([childId]) => {
				const child = this.delegateConversations.get(String(childId));
				if (!child) return;
				try {
					await child.abort(this.ctx);
					log.info("delegate: stopped a sub-agent with its turn", { conversationId: String(childId) });
				} catch (error) {
					log.warn("delegate: stopping a sub-agent failed", {
						conversationId: String(childId),
						error: String(error),
					});
				}
			}),
		);
		await conversation.abort(this.ctx);
		return { ok: true };
	}

	async compact(params) {
		const conversation = await this.conversationFor(params);
		const taskId = await conversation.compact(params?.instructions, this.ctx);
		const settled = await this.harness.waitForTask(taskId, this.ctx);
		const outcome = settled?.state?.outcome;
		if (outcome && outcome.status !== "completed") {
			const message = outcome.error?.message || outcome.reason || `compaction ${outcome.status}`;
			throw new RpcError(-32000, `compaction failed: ${message}`);
		}
		return { taskId: String(taskId), ...(outcome?.result ?? {}) };
	}

	async reset(params) {
		const conversation = await this.conversationFor(params);
		await conversation.reset(params?.handoff, this.ctx);
		return { ok: true };
	}

	async entries(params) {
		const conversation = await this.conversationFor(params);
		const page = await conversation.entries({}, params?.limit ?? 200, params?.cursor, this.ctx);
		return { conversationId: String(conversation.id), items: page.items, cursor: page.cursor ?? null };
	}

	async usage() {
		return await this.harness.usage(this.ctx);
	}

	async inspect() {
		const inspection = await this.harness.inspect(this.ctx);
		return {
			scheduling: inspection.scheduling,
			conversations: [...this.conversations.keys()],
			watches: [...this.watches.keys()],
		};
	}

	async watchStart(params) {
		const subscriptionId = params?.subscriptionId;
		if (!subscriptionId) throw new RpcError(-32602, "watch.start: subscriptionId is required");
		if (this.watches.has(subscriptionId)) return { ok: true };
		const conversation = await this.conversationFor(params);
		const stream = await watchEvents(this.harness, conversation.id, this.ctx);
		const conversationKey = String(conversation.id);
		const send = (events) =>
			this.bridge.notify("event", { subscriptionId, conversationId: conversationKey, events: events.map(snapshotForBridge) });
		// The snapshot first, so Go can initialise state before deltas arrive.
		await send([stream.snapshot]);
		stream.start(async (events) => {
			await send(events);
		});
		this.watches.set(subscriptionId, stream);
		log.debug("watch started", { subscriptionId, conversationId: conversationKey });
		return { ok: true };
	}

	async watchStop(params) {
		const subscriptionId = params?.subscriptionId;
		const stream = this.watches.get(subscriptionId);
		if (stream) {
			this.watches.delete(subscriptionId);
			await stream.stop();
		}
		return { ok: true };
	}

	async shutdown() {
		if (this.closing) return await this.closing;
		this.closing = this.#close();
		return await this.closing;
	}

	async #close() {
		if (this.closed) return { ok: true };
		this.closed = true;
		for (const [subscriptionId, stream] of this.watches) {
			this.watches.delete(subscriptionId);
			try {
				await stream.stop();
			} catch (error) {
				log.warn("watch stop failed during shutdown", { subscriptionId, error: String(error) });
			}
		}
		if (this.harness) {
			try {
				await this.harness.close(this.ctx);
				log.info("harness closed");
			} catch (error) {
				log.warn("harness close failed", { error: String(error) });
			}
		}
		return { ok: true };
	}

	/** Route a request from Go. Unknown methods are a protocol error, not a crash. */
	async dispatch(method, params) {
		switch (method) {
			case "harness.ready":
				return await this.ready(params);
			case "harness.shutdown":
				// Go sends this, then closes the socket and our stdin. Answer
				// first (the reply is queued before we tear the socket down) and
				// let the caller trigger the actual process exit.
				this.shutdownRequested = true;
				return await this.shutdown();
			case "harness.inspect":
				return await this.inspect();
			case "ping":
				// Liveness only. Go's turn watchdog asks while a turn is quiet: a
				// model request that has not produced a token yet looks exactly like
				// a wedged runtime from the outside, and only this answers which it
				// is. Nothing here touches the harness, so it replies even while a
				// provider call is in flight.
				return { ok: true, uptimeMs: Math.round(process.uptime() * 1000) };
			case "conversation.ensure":
			case "conversation.configure":
				return await this.ensure(params);
			case "turn.submit":
				return await this.submit(params, "reject");
			case "turn.steer":
				return await this.submit(params, "steer");
			case "turn.followUp":
				return await this.submit(params, "followUp");
			case "turn.abort":
				return await this.abort(params);
			case "turn.compact":
				return await this.compact(params);
			case "turn.reset":
				return await this.reset(params);
			case "conversation.entries":
				return await this.entries(params);
			case "conversation.rewind":
				return await this.rewind(params);
			case "conversation.fork":
				return await this.forkConversation(params);
			case "conversation.usage":
				return await this.usage(params);
			case "watch.start":
				return await this.watchStart(params);
			case "watch.stop":
				return await this.watchStop(params);
			case "extensions.reload":
				return await this.reloadExtensions(params?.enabled, params?.settings);
			case "extensions.list":
				return this.extensionsList();
			default:
				throw new RpcError(-32601, `sidecar: unknown method ${method}`);
		}
	}
}

/* -------------------------------------------------------------------- *
 * Socket + process lifecycle
 * -------------------------------------------------------------------- */

/** True when something is already answering on the socket. */
function socketIsLive(path) {
	return new Promise((resolve) => {
		const probe = net.connect(path);
		const done = (live) => {
			probe.removeAllListeners();
			probe.destroy();
			resolve(live);
		};
		probe.once("connect", () => done(true));
		probe.once("error", () => done(false));
		probe.setTimeout(500, () => done(false));
	});
}

async function listen(path) {
	await mkdir(dirname(path), { recursive: true });
	if (existsSync(path)) {
		// Only one process may own the durable store; a live socket means a
		// running sidecar, not a leftover file.
		if (await socketIsLive(path)) {
			throw new Error(`sidecar: another sidecar is already listening on ${path}`);
		}
		await unlink(path);
	}
	const server = net.createServer();
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, () => {
			server.removeListener("error", reject);
			resolve(undefined);
		});
	});
	return server;
}

function fail(message) {
	log.error(message);
	process.exit(1);
}

/**
 * Drop `undefined` fields. pi-durable validates every value it stores as strict
 * JSON, so an explicitly-undefined agent field is an error, not "unchanged".
 */
function compact(value) {
	return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

/**
 * Shrink a watch snapshot for the bridge.
 *
 * pi-durable puts the conversation's WHOLE transcript in the snapshot, tool
 * results and screenshot images included, and Go ships it as one JSON line. A
 * long conversation therefore made every reattach a multi-megabyte frame — past
 * the bridge's line cap, and past a buffered read, which tore the connection
 * down and restarted the sidecar under every other running turn. Go never reads
 * the entries (it keeps its own transcript and consumes only the live events),
 * so the count is all it gets.
 */
export function snapshotForBridge(event) {
	if (!event || event.type !== "snapshot" || !Array.isArray(event.entries)) return event;
	const { entries, ...rest } = event;
	return { ...rest, entryCount: entries.length };
}

async function main() {
	const socketPath = process.env.V1_SIDECAR_SOCKET;
	const database = process.env.V1_HARNESS_DB;
	if (!socketPath) fail("V1_SIDECAR_SOCKET is required");
	if (!database) fail("V1_HARNESS_DB is required");
	try {
		assertNodeVersion();
	} catch (error) {
		fail(error.message);
	}

	const controller = new AbortController();
	const sidecar = new Sidecar({ socket: socketPath, database, signal: controller.signal });

	let server = null;
	let peer = null;
	let finish;
	const finished = new Promise((resolve) => {
		finish = resolve;
	});
	let exiting = false;
	let exitCode = 0;

	/** Stop accepting work, close the store, and let main() return. */
	async function shutdown(reason, code = 0) {
		if (exiting) return;
		exiting = true;
		exitCode = code;
		log.info("shutting down", { reason });
		controller.abort();
		try {
			await sidecar.shutdown();
		} catch (error) {
			log.warn("shutdown failed", { error: String(error) });
		}
		if (server) await new Promise((resolve) => server.close(resolve));
		if (peer) await peer.close();
		try {
			if (existsSync(socketPath)) await unlink(socketPath);
		} catch {
			// The socket is unlinked by the OS at worst.
		}
		finish(undefined);
	}

	// Capture the provider exchange before any model call can be made: in this
	// process Go never sees the endpoint's answer, only the message pi-durable
	// keeps on the entry.
	installProviderFetchLog();

	// Hand Go pi's model catalog: it cannot read pi's data itself, and its own
	// catalog does not know every model the user can select — for those the
	// context ring was left showing a fixed fallback budget.
	writeModelCatalog(process.env.V1_HARNESS_DB ? dirname(process.env.V1_HARNESS_DB) : null);

	await sidecar.open();
	server = await listen(socketPath);
	log.info("listening", { socket: socketPath, node: process.versions.node, pid: process.pid });
	server.on("connection", (socket) => {
		if (peer && !peer.closed) {
			log.warn("rejecting a second host connection");
			socket.destroy();
			return;
		}
		peer = createPeer(socket, {
			handle: async (method, params) => {
				try {
					return await sidecar.dispatch(method, params);
				} catch (error) {
					// Only our own RpcErrors carry an intentional message; anything else
					// is a bug in the bridge, so keep the stack in the sidecar log where
					// Go can surface it (the JSON-RPC reply only carries the message).
					if (!(error instanceof RpcError)) log.error("dispatch failed", { method, error: error?.stack ?? String(error) });
					throw error;
				}
			},
			onNotify: async (method, params) => {
				log.debug("notification from host", { method, params });
			},
			onClose: (error) => {
				sidecar.bridge.detach();
				if (exiting) return;
				if (sidecar.shutdownRequested || !error) {
					void shutdown("host disconnected after shutdown request", 0);
					return;
				}
				// Go is gone without asking: exit so the supervisor can restart us.
				log.error("host connection lost", { error: error.message });
				void shutdown("host connection lost", 1);
			},
		});
		sidecar.bridge.attach(peer);
		log.info("host connected");
	});

	// Go closes our stdin as part of its graceful shutdown sequence.
	process.stdin.on("end", () => void shutdown("stdin closed"));
	process.stdin.on("close", () => void shutdown("stdin closed"));
	process.stdin.resume();

	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("unhandledRejection", (error) => {
		log.error("unhandled rejection", { error: error?.stack ?? String(error) });
		void shutdown("unhandled rejection", 1);
	});
	process.on("uncaughtException", (error) => {
		log.error("uncaught exception", { error: error?.stack ?? String(error) });
		void shutdown("uncaught exception", 1);
	});

	await finished;
	return exitCode;
}

// Run as a process only when invoked directly (node src/host.js). The tests
// import the Sidecar class, so the import must not bind the socket.
if (import.meta.filename === process.argv[1]) {
	main().then(
		(code) => {
			// By now the store is closed, the socket is unlinked and every pending
			// reply is flushed. Exit explicitly: stdin is resumed, so the event loop
			// would otherwise keep the process alive forever and Go's supervisor
			// would have to escalate to SIGTERM on every shutdown.
			process.exit(code);
		},
		(error) => {
			log.error("sidecar failed to start", { error: error?.stack ?? String(error) });
			process.exit(1);
		},
	);
}
