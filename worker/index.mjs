import { createInterface } from "node:readline";
import { AsyncLocalStorage } from "node:async_hooks";
import { SPS_RUNTIME_OPERATIONS } from "../runtime/index.mjs";

const RUNTIME_OPERATION_SET = new Set(SPS_RUNTIME_OPERATIONS);
const LIFECYCLE_METHODS = new Set(["initialize", "health", "shutdown"]);
const PLATFORM_METHODS = new Set(["executeTool", "onEvent", "runJob", "getData", "performAction"]);
const PLATFORM_AGENT_OPERATIONS = Object.freeze({
  "agents.list": "agents.read",
  "agents.describeExecution": "agents.read",
  "agents.sessions.create": "agent.sessions.create",
  "agents.sessions.ensure": "agent.sessions.create",
  "agents.sessions.list": "agent.sessions.list",
  "agents.sessions.sendMessage": "agent.sessions.send",
  "agents.sessions.getRequest": "agent.sessions.read",
  "agents.sessions.getRun": "agent.sessions.read",
  "agents.sessions.describePolicySupport": "agent.sessions.read",
  "agents.sessions.cancel": "agent.sessions.cancel",
});
const MODEL_OPERATION_CAPABILITIES = Object.freeze({
  "sps.models.list": "sps.models.read",
  "sps.models.submit": "sps.models.submit",
  "sps.models.get": "sps.models.read",
  "sps.models.cancel": "sps.models.cancel",
});
const CONNECTIVITY_OPERATION_CAPABILITIES = Object.freeze({
  "sps.connectivity.current": "sps.connectivity.read",
});
const PLATFORM_HOST_OPERATIONS = new Set([
  "state.get", "state.set", "state.compareAndSet", "state.guardedGitRefCompareAndSetV1", "state.delete", "events.emit", "events.subscribe",
  "inbox.publish", "inbox.update", "inbox.withdraw",
  ...Object.keys(PLATFORM_AGENT_OPERATIONS),
]);
const EXECUTION_READ_OPERATIONS = new Set(["sps.executions.list", "sps.executions.get", "sps.executions.summarize"]);
const JSON_RPC_VERSION = "2.0";
const SURFACE_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
const MODEL_UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const SESSION_REQUEST_ID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const MODEL_REQUEST_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PLUGIN_TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MODEL_INPUT_MAX_BYTES = 65_536;
const STATE_COMPARE_AND_SET_MAX_BYTES = 262_144;
const STATE_COMPARE_AND_SET_MAX_DEPTH = 64;
const STATE_COMPARE_AND_SET_MAX_NODES = 50_000;
const WORKSPACE_JOB_EVENT_MAX_BYTES = 64 * 1024;

function snapshotJsonValue(value, label, budget, depth = 0, ancestors = new Set()) {
  if (depth > STATE_COMPARE_AND_SET_MAX_DEPTH) throw new TypeError(`${label} exceeds the JSON depth limit of ${STATE_COMPARE_AND_SET_MAX_DEPTH}.`);
  budget.nodes += 1;
  if (budget.nodes > STATE_COMPARE_AND_SET_MAX_NODES) throw new TypeError(`${label} exceeds the JSON node limit of ${STATE_COMPARE_AND_SET_MAX_NODES}.`);
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!value || typeof value !== "object" || ancestors.has(value)) throw new TypeError(`${label} must be a finite, acyclic plain JSON value.`);
  ancestors.add(value);
  let snapshot;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw new TypeError(`${label} must be a finite, acyclic plain JSON value.`);
    snapshot = [];
    const keys = Reflect.ownKeys(value);
    if (keys.length !== value.length + 1 || keys.some((key) => key !== "length" && (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length))) {
      throw new TypeError(`${label} must be a finite, acyclic plain JSON value.`);
    }
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor?.enumerable || !("value" in descriptor)) throw new TypeError(`${label} must be a finite, acyclic plain JSON value.`);
      snapshot.push(snapshotJsonValue(descriptor.value, label, budget, depth + 1, ancestors));
    }
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError(`${label} must be a finite, acyclic plain JSON value.`);
    snapshot = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") throw new TypeError(`${label} must be a finite, acyclic plain JSON value.`);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !("value" in descriptor)) throw new TypeError(`${label}.${key} must be an enumerable own data property.`);
      snapshot[key] = snapshotJsonValue(descriptor.value, label, budget, depth + 1, ancestors);
    }
  }
  ancestors.delete(value);
  return snapshot;
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function exactPlainDataRecord(value, label, allowedKeys) {
  if (!isRecord(value)) throw new TypeError(`${label} must be a plain object.`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError(`${label} must be a plain object.`);
  const keys = Reflect.ownKeys(value);
  const allowed = new Set(allowedKeys);
  if (keys.length !== allowed.size || keys.some((key) => typeof key !== "string" || !allowed.has(key))) {
    throw new TypeError(`${label} must contain only ${allowedKeys.join(", ")}.`);
  }
  const result = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw new TypeError(`${label}.${key} must be an enumerable own data property.`);
    }
    result[key] = descriptor.value;
  }
  return result;
}

function optionalPlainDataRecord(value, label, allowedKeys) {
  if (!isRecord(value)) throw new TypeError(`${label} must be a plain object.`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError(`${label} must be a plain object.`);
  const allowed = new Set(allowedKeys);
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) throw new TypeError(`${label} must contain only ${allowedKeys.join(", ")}.`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) throw new TypeError(`${label}.${key} must be an enumerable own data property.`);
    result[key] = descriptor.value;
  }
  return result;
}

function normalizeModelUuid(value, label) {
  if (typeof value !== "string" || value.length !== 36 || !MODEL_UUID_RE.test(value)) throw new TypeError(`${label} must be a UUID.`);
  return value.toLowerCase();
}

function normalizeModelRequest(operation, value) {
  if (operation === "sps.models.list") {
    const input = exactPlainDataRecord(value, "model list input", ["companyId"]);
    return { companyId: normalizeModelUuid(input.companyId, "companyId") };
  }
  if (operation === "sps.models.submit") {
    const input = exactPlainDataRecord(value, "model request input", ["companyId", "connectionId", "requestKey", "input"]);
    const requestText = input.input;
    if (typeof requestText !== "string" || requestText.trim().length === 0 || requestText.length > MODEL_INPUT_MAX_BYTES ||
      new TextEncoder().encode(requestText).byteLength > MODEL_INPUT_MAX_BYTES) {
      throw new TypeError("input must be a non-empty string of at most 65536 UTF-8 bytes.");
    }
    if (typeof input.requestKey !== "string" || input.requestKey.length > 128 || /[\r\n\u2028\u2029]/.test(input.requestKey) || !MODEL_REQUEST_KEY_RE.test(input.requestKey)) {
      throw new TypeError("requestKey must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.");
    }
    return {
      companyId: normalizeModelUuid(input.companyId, "companyId"),
      connectionId: normalizeModelUuid(input.connectionId, "connectionId"),
      requestKey: input.requestKey,
      input: requestText,
    };
  }
  const input = exactPlainDataRecord(value, "model run input", ["companyId", "runId"]);
  return {
    companyId: normalizeModelUuid(input.companyId, "companyId"),
    runId: normalizeModelUuid(input.runId, "runId"),
  };
}

function isJsonValue(value, ancestors = new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return false;
    ancestors.add(value);
    const valid = value.every((entry) => isJsonValue(entry, ancestors));
    ancestors.delete(value);
    return valid;
  }
  if (!isRecord(value) || ancestors.has(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  ancestors.add(value);
  const valid = Object.values(value).every((entry) => isJsonValue(entry, ancestors));
  ancestors.delete(value);
  return valid;
}

function error(code, message, data) {
  const value = { code, message };
  if (data !== undefined) value.data = data;
  return value;
}

function toError(value, fallback = "Worker request failed.") {
  if (value instanceof Error) return value;
  if (isRecord(value) && typeof value.message === "string") return Object.assign(new Error(value.message), { code: value.code, data: value.data });
  return new Error(fallback);
}

function validateHandlers(handlers) {
  if (!isRecord(handlers)) throw new TypeError("SPS Worker definition must be an object.");
  const result = {};
  for (const method of LIFECYCLE_METHODS) {
    if (handlers[method] !== undefined && typeof handlers[method] !== "function") {
      throw new TypeError(`SPS Worker ${method} handler must be a function.`);
    }
    if (typeof handlers[method] === "function") result[method] = handlers[method];
  }
  const platform = handlers.platform;
  if (platform !== undefined && (!isRecord(platform) || platform.contractVersion !== "1.0" || !Array.isArray(platform.tools) || !Array.isArray(platform.events) || !Array.isArray(platform.jobs) || !Array.isArray(platform.data))) {
    throw new TypeError("SPS Worker platform must be a defineSpsPlatformContract result.");
  }
  return Object.freeze({ ...result, ...(platform === undefined ? {} : { platform }) });
}

/**
 * Declares the small portable Worker lifecycle. The workflow itself belongs to
 * the plugin; this contract only covers Host initialization, health, shutdown,
 * finite SPS Runtime requests, and an optional declared platform surface.
 */
export function defineSpsPlugin(handlers) {
  return Object.freeze({ handlers: validateHandlers(handlers) });
}

function normalizePlugin(plugin) {
  if (isRecord(plugin) && isRecord(plugin.handlers)) return plugin;
  return defineSpsPlugin(plugin);
}

/**
 * Runs a newline-delimited JSON-RPC 2.0 Worker over stdin/stdout.
 * stdout is reserved exclusively for protocol messages; diagnostics use stderr.
 */
export function runSpsWorker(plugin, options = {}) {
  const definition = normalizePlugin(plugin);
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const ownsDefaultInput = options.input == null;
  const logger = options.logger ?? ((message) => process.stderr.write(`${message}\n`));
  if (!input || typeof input.on !== "function") throw new TypeError("SPS Worker input must be a readable stream.");
  if (!output || typeof output.write !== "function") throw new TypeError("SPS Worker output must be a writable stream.");
  if (typeof logger !== "function") throw new TypeError("SPS Worker logger must be a function.");

  let nextRequestId = 1;
  let closed = false;
  let lifecycleState = "new";
  const pending = new Map();
  const sessionCallbacks = new Map();
  const invocationStorage = new AsyncLocalStorage();
  const agentTenantStorage = new AsyncLocalStorage();
  const controller = new AbortController();
  let resolveClosed;
  const closedPromise = new Promise((resolve) => { resolveClosed = resolve; });
  let pendingWrites = 0;
  let closeFinalized = false;
  let writeFailed = false;

  function finishClose() {
    if (!closed || closeFinalized || pendingWrites !== 0) return;
    closeFinalized = true;
    input.removeListener?.("error", onInputError);
    if (!writeFailed) output.removeListener?.("error", onOutputError);
    // Closing readline only pauses a default pipe; it does not release its OS handle.
    // The final response has drained before releasing our input, never a supplied stream.
    if (ownsDefaultInput) input.destroy();
    resolveClosed();
  }

  function write(message) {
    if (closed) throw new Error("SPS Worker transport is closed.");
    if (!isJsonValue(message)) throw new TypeError("SPS Worker protocol messages must be JSON values.");
    pendingWrites += 1;
    let completed = false;
    const complete = (cause) => {
      if (completed) return;
      completed = true;
      pendingWrites -= 1;
      if (cause) { writeFailed = true; close(toError(cause, "SPS Worker output stream failed.")); }
      finishClose();
    };
    try { output.write(`${JSON.stringify(message)}\n`, complete); }
    catch (cause) { complete(cause); throw cause; }
  }

  function close(reason = new Error("SPS Worker transport closed.")) {
    if (closed) return;
    closed = true;
    controller.abort(reason);
    for (const { reject } of pending.values()) reject(reason);
    pending.clear();
    sessionCallbacks.clear();
    reader.close();
    reader.removeListener("line", handleLine);
    input.pause?.();
    finishClose();
  }

  function callHost(operation, inputValue) {
    if (!RUNTIME_OPERATION_SET.has(operation) && !PLATFORM_HOST_OPERATIONS.has(operation)) {
      return Promise.reject(new TypeError(`Unsupported SPS Worker-to-Host operation: ${String(operation)}.`));
    }
    if (!isJsonValue(inputValue)) {
      return Promise.reject(new TypeError("SPS Worker request input must be JSON-serializable."));
    }
    if (closed) return Promise.reject(new Error("SPS Worker transport is closed."));
    const id = `sps-${nextRequestId++}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        const invocation = invocationStorage.getStore();
        write({ jsonrpc: JSON_RPC_VERSION, id, method: operation, params: inputValue, ...(invocation ? { paperclipInvocationId: invocation.id } : {}) });
      } catch (cause) {
        pending.delete(id);
        reject(toError(cause));
      }
    });
  }

  const spsTransport = Object.freeze({
    request(operation, inputValue) {
      if (!RUNTIME_OPERATION_SET.has(operation)) {
        return Promise.reject(new TypeError(`Unsupported SPS Runtime operation: ${String(operation)}.`));
      }
      const modelCapability = MODEL_OPERATION_CAPABILITIES[operation];
      if (modelCapability) {
        if (!definition.handlers.platform?.capabilities.includes(modelCapability)) {
          return Promise.reject(new Error(`Undeclared SPS Platform capability: ${modelCapability}.`));
        }
        if (lifecycleState !== "ready") {
          return Promise.reject(new Error("SPS model access requires an authenticated invocation company."));
        }
        const invocation = invocationStorage.getStore();
        if (!invocation || typeof invocation.scope?.companyId !== "string") {
          return Promise.reject(new Error("SPS model access must match the authenticated invocation company."));
        }
        let normalizedInput;
        let invocationCompanyId;
        try {
          normalizedInput = normalizeModelRequest(operation, inputValue);
          invocationCompanyId = normalizeModelUuid(invocation.scope.companyId, "authenticated invocation company");
        } catch (cause) {
          return Promise.reject(cause);
        }
        const tenant = agentTenantStorage.getStore();
        let tenantCompanyId = invocationCompanyId;
        try {
          if (typeof tenant?.companyId === "string") tenantCompanyId = normalizeModelUuid(tenant.companyId, "invocation tenant company");
          if (typeof tenant?.invocationCompanyId === "string" &&
            normalizeModelUuid(tenant.invocationCompanyId, "authenticated invocation company") !== invocationCompanyId) {
            return Promise.reject(new Error("SPS model access must match the authenticated invocation company."));
          }
        } catch (cause) {
          return Promise.reject(cause);
        }
        if (normalizedInput.companyId !== invocationCompanyId || tenantCompanyId !== invocationCompanyId) {
          return Promise.reject(new Error("SPS model access must match the authenticated invocation company."));
        }
        return callHost(operation, normalizedInput);
      }
      const connectivityCapability = CONNECTIVITY_OPERATION_CAPABILITIES[operation];
      if (connectivityCapability) {
        if (!definition.handlers.platform?.capabilities.includes(connectivityCapability)) {
          return Promise.reject(new Error(`Undeclared SPS Platform capability: ${connectivityCapability}.`));
        }
        if (lifecycleState !== "ready") {
          return Promise.reject(new Error("SPS connectivity access requires an authenticated invocation company."));
        }
        const invocation = invocationStorage.getStore();
        if (!invocation || typeof invocation.scope?.companyId !== "string") {
          return Promise.reject(new Error("SPS connectivity access requires an authenticated invocation company."));
        }
        try {
          exactPlainDataRecord(inputValue, "connectivity current input", []);
          normalizeModelUuid(invocation.scope.companyId, "authenticated invocation company");
        } catch (cause) {
          return Promise.reject(cause);
        }
        return callHost(operation, {});
      }
      if (EXECUTION_READ_OPERATIONS.has(operation)) {
        const requestedCompanyId = isRecord(inputValue) ? inputValue.companyId : undefined;
        const invocationCompanyId = invocationStorage.getStore()?.scope?.companyId;
        if (typeof requestedCompanyId !== "string" || requestedCompanyId.length === 0 ||
          typeof invocationCompanyId !== "string" || invocationCompanyId.length === 0 ||
          requestedCompanyId !== invocationCompanyId) {
          return Promise.reject(new Error("SPS execution access must match the authenticated invocation company."));
        }
      }
      return callHost(operation, inputValue);
    },
  });

  function agentRequest(operation, params, requireTenant = false) {
    const capability = Object.hasOwn(PLATFORM_AGENT_OPERATIONS, operation) ? PLATFORM_AGENT_OPERATIONS[operation] : undefined;
    if (!capability) {
      return Promise.reject(new TypeError(`Unsupported SPS Agent operation: ${String(operation)}.`));
    }
    if (!definition.handlers.platform?.capabilities.includes(capability)) {
      return Promise.reject(new Error(`Undeclared SPS Platform capability: ${capability}.`));
    }
    if (requireTenant) {
      const tenant = agentTenantStorage.getStore();
      const companyId = typeof tenant?.companyId === "string" ? tenant.companyId : tenant?.invocationCompanyId;
      if (typeof companyId !== "string" || companyId.length === 0 || params.companyId !== companyId ||
        (typeof tenant?.companyId === "string" && typeof tenant?.invocationCompanyId === "string" && tenant.companyId !== tenant.invocationCompanyId)) {
        return Promise.reject(new Error("SPS Agent access must match the authenticated invocation company."));
      }
    }
    return callHost(operation, params);
  }
  function boundedAgentString(value, label) {
    if (typeof value !== "string" || value.trim().length === 0 || value.length > 160) {
      throw new TypeError(`${label} must be a non-empty string of at most 160 characters.`);
    }
    return value;
  }
  function assertSessionRequestId(value, label = "requestId") {
    if (typeof value !== "string" || value.length !== 36 || !SESSION_REQUEST_ID_RE.test(value)) {
      throw new TypeError(`${label} must be a canonical UUID.`);
    }
    return value.toLowerCase();
  }
  function withAgentTenant(companyId, handler) {
    const invocationCompanyId = invocationStorage.getStore()?.scope?.companyId;
    return agentTenantStorage.run({ companyId, invocationCompanyId }, handler);
  }
  const platform = Object.freeze({
    agents: Object.freeze({
      list(input) { return agentRequest("agents.list", input); },
      describeExecution(agentId, companyId) {
        try {
          return agentRequest("agents.describeExecution", {
            agentId: boundedAgentString(agentId, "agentId"),
            companyId: boundedAgentString(companyId, "companyId"),
          }, true);
        } catch (cause) {
          return Promise.reject(cause);
        }
      },
      sessions: Object.freeze({
        create(agentId, companyId, options = {}) { return agentRequest("agents.sessions.create", { ...options, agentId, companyId }); },
        ensure(agentId, companyId, options) {
          try {
            const input = optionalPlainDataRecord(options ?? {}, "agent session ensure options", ["taskKey", "expectedSessionId", "context"]);
            let context;
            if (input.context !== undefined) {
              const references = optionalPlainDataRecord(input.context, "agent session context", ["projectId", "projectWorkspaceId", "issueId"]);
              if (Object.values(references).some(value => typeof value !== "string" || !SESSION_REQUEST_ID_RE.test(value))) {
                throw new TypeError("Agent session context must contain only supported UUID references.");
              }
              context = snapshotJsonValue(references, "agent session context", { nodes: 0 });
            }
            return agentRequest("agents.sessions.ensure", {
              taskKey: input.taskKey,
              ...(input.expectedSessionId === undefined ? {} : { expectedSessionId: input.expectedSessionId }),
              ...(context === undefined ? {} : { context }),
              agentId,
              companyId,
            }, true);
          } catch (cause) { return Promise.reject(cause); }
        },
        list(agentId, companyId) { return agentRequest("agents.sessions.list", { agentId, companyId }, true); },
        describePolicySupport(sessionId, companyId) {
          let params;
          try {
            params = {
              sessionId: boundedAgentString(sessionId, "sessionId"),
              companyId: boundedAgentString(companyId, "companyId"),
            };
          } catch (cause) {
            return Promise.reject(cause);
          }
          return agentRequest("agents.sessions.describePolicySupport", params, true).then((result) => {
            const value = exactPlainDataRecord(result, "agent session policy support", [
              "schemaVersion", "modes", "enforcement", "readiness", "osIsolation",
            ]);
            const modes = snapshotJsonValue(value.modes, "agent session policy support modes", { nodes: 0 });
            if (value.schemaVersion !== 1 || !Array.isArray(modes) || modes.length > 1
              || modes.some((mode) => mode !== "plugin-tools-only-v1") || value.enforcement !== "dispatch-and-run"
              || value.readiness !== "unknown" || value.osIsolation !== "not-certified") {
              throw new TypeError("Invalid agent session policy support result.");
            }
            return Object.freeze({
              schemaVersion: 1,
              modes: Object.freeze(modes),
              enforcement: "dispatch-and-run",
              readiness: "unknown",
              osIsolation: "not-certified",
            });
          });
        },
        async sendMessage(sessionId, companyId, options) {
          let input;
          try {
            input = optionalPlainDataRecord(options, "agent session sendMessage options", ["prompt", "reason", "requestId", "executionPolicy", "onEvent"]);
            if (input.executionPolicy !== undefined) {
              const policy = snapshotJsonValue(input.executionPolicy, "agent session executionPolicy", { nodes: 0 });
              const value = exactPlainDataRecord(policy, "agent session executionPolicy", ["mode", "toolNames"]);
              if (value.mode !== "plugin-tools-only-v1" || !Array.isArray(value.toolNames)
                || value.toolNames.length < 1 || value.toolNames.length > 32) {
                throw new TypeError("Invalid agent session executionPolicy.");
              }
              const seenToolNames = new Set();
              for (const toolName of value.toolNames) {
                if (typeof toolName !== "string" || !PLUGIN_TOOL_NAME_RE.test(toolName)) {
                  throw new TypeError("executionPolicy toolNames must contain raw plugin tool names.");
                }
                if (seenToolNames.has(toolName)) throw new TypeError("executionPolicy toolNames must not contain duplicates.");
                seenToolNames.add(toolName);
              }
              const toolNames = [...value.toolNames].sort();
              input.executionPolicy = Object.freeze({ mode: value.mode, toolNames: Object.freeze(toolNames) });
            }
            if (input.executionPolicy !== undefined && input.requestId === undefined) {
              throw new TypeError("executionPolicy requires a durable requestId.");
            }
            if (input.requestId !== undefined && (typeof input.prompt !== "string" || !input.prompt.trim()
                || Buffer.byteLength(input.prompt, "utf8") > 48 * 1024 || /[\u0000\ufffd]/u.test(input.prompt)
                || input.reason !== undefined && (typeof input.reason !== "string" || Buffer.byteLength(input.reason, "utf8") > 1_024
                  || /[\u0000-\u001f\u007f\ufffd]/u.test(input.reason))
                || typeof input.requestId !== "string" || !SESSION_REQUEST_ID_RE.test(input.requestId))
              || (input.onEvent !== undefined && typeof input.onEvent !== "function")) {
              throw new TypeError("Invalid agent session sendMessage options.");
            }
          } catch (cause) {
            return Promise.reject(cause);
          }
          if (input.onEvent) sessionCallbacks.set(sessionId, input.onEvent);
          try {
            return await agentRequest("agents.sessions.sendMessage", {
              sessionId,
              companyId,
              prompt: input.prompt,
              ...(input.reason ? { reason: input.reason } : {}),
              ...(input.requestId === undefined ? {} : { requestId: assertSessionRequestId(input.requestId) }),
              ...(input.executionPolicy === undefined ? {} : { executionPolicy: input.executionPolicy }),
            });
          } catch (error) { sessionCallbacks.delete(sessionId); throw error; }
        },
        getRequest(sessionId, companyId, requestId) {
          try {
            const params = {
              sessionId: boundedAgentString(sessionId, "sessionId"),
              companyId: boundedAgentString(companyId, "companyId"),
              requestId: assertSessionRequestId(requestId),
            };
            return agentRequest("agents.sessions.getRequest", params, true).then((result) => {
              if (result === null) return null;
              const value = exactPlainDataRecord(result, "agent session request result", ["requestId", "state", "runId"]);
              const returnedId = assertSessionRequestId(value.requestId, "result.requestId");
              if (returnedId !== params.requestId || !["pending", "submitted", "uncertain"].includes(value.state)
                || value.state === "submitted" && (typeof value.runId !== "string" || !SESSION_REQUEST_ID_RE.test(value.runId))
                || value.state !== "submitted" && value.runId !== null) {
                throw new TypeError("Invalid agent session request result.");
              }
              return { requestId: returnedId, state: value.state, runId: value.runId };
            });
          } catch (cause) {
            return Promise.reject(cause);
          }
        },
        getRun(sessionId, companyId, runId) { return agentRequest("agents.sessions.getRun", { sessionId, companyId, runId }, true); },
        cancel(sessionId, companyId, runId) { return agentRequest("agents.sessions.cancel", { sessionId, companyId, runId }, true); },
      }),
    }),
    events: Object.freeze({
      emit(name, companyId, payload) {
        if (typeof name !== "string" || name.length === 0 || typeof companyId !== "string" || companyId.length === 0 || !isJsonValue(payload)) {
          return Promise.reject(new TypeError("SPS Platform event emission must use non-empty names and JSON payloads."));
        }
        return callHost("events.emit", { name, companyId, payload });
      },
    }),
    state: Object.freeze({
      get(key) { return callHost("state.get", validateStateKey(key)); },
      set(key, value) {
        if (!isJsonValue(value)) return Promise.reject(new TypeError("SPS Platform state values must be JSON-serializable."));
        return callHost("state.set", { ...validateStateKey(key), value });
      },
      async compareAndSet(key, expected, value) {
        const capabilities = definition.handlers.platform?.capabilities ?? [];
        for (const capability of ["plugin.state.read", "plugin.state.write"]) {
          if (!capabilities.includes(capability)) throw new Error(`Undeclared SPS Platform capability: ${capability}.`);
        }
        if (lifecycleState !== "ready") throw new Error("SPS Platform state access requires an authenticated invocation company.");

        const invocation = invocationStorage.getStore();
        if (typeof invocation?.scope?.companyId !== "string") throw new Error("SPS Platform state access requires an authenticated invocation company.");
        const invocationCompanyId = normalizeModelUuid(invocation.scope.companyId, "authenticated invocation company");
        const tenant = agentTenantStorage.getStore();
        const tenantCompanyId = typeof tenant?.companyId === "string"
          ? normalizeModelUuid(tenant.companyId, "invocation tenant company")
          : invocationCompanyId;
        const tenantInvocationCompanyId = typeof tenant?.invocationCompanyId === "string"
          ? normalizeModelUuid(tenant.invocationCompanyId, "authenticated invocation company")
          : invocationCompanyId;

        const keyInput = optionalPlainDataRecord(key, "state key", ["scopeKind", "scopeId", "namespace", "stateKey"]);
        const normalizedKey = validateStateKey(keyInput);
        if (normalizedKey.scopeKind !== "company" || typeof normalizedKey.scopeId !== "string") {
          throw new TypeError("SPS Platform state compareAndSet supports only company-scoped keys with a canonical UUID scopeId.");
        }
        const canonicalScopeId = normalizeModelUuid(normalizedKey.scopeId, "state key scopeId");
        if (canonicalScopeId !== normalizedKey.scopeId) throw new TypeError("state key scopeId must be a lowercase canonical UUID.");
        if (normalizedKey.stateKey.trim().length === 0 || normalizedKey.namespace !== undefined && normalizedKey.namespace.trim().length === 0) {
          throw new TypeError("SPS Platform state key and namespace must not be empty or whitespace.");
        }
        if (normalizedKey.stateKey.length > 256 || normalizedKey.namespace !== undefined && normalizedKey.namespace.length > 256) {
          throw new TypeError("SPS Platform state key and namespace must be at most 256 characters.");
        }
        if (normalizedKey.scopeId !== invocationCompanyId || tenantCompanyId !== invocationCompanyId || tenantInvocationCompanyId !== invocationCompanyId) {
          throw new Error("SPS Platform state access must match the authenticated invocation company.");
        }

        const expectedInput = optionalPlainDataRecord(expected, "state expected value", ["exists", "value"]);
        let normalizedExpected;
        const jsonBudget = { nodes: 0 };
        if (expectedInput.exists === false && Object.keys(expectedInput).length === 1) {
          normalizedExpected = { exists: false };
        } else if (expectedInput.exists === true && Object.hasOwn(expectedInput, "value")) {
          normalizedExpected = { exists: true, value: snapshotJsonValue(expectedInput.value, "state expected value", jsonBudget) };
        } else {
          throw new TypeError("state expected value must be { exists: false } or { exists: true, value }.");
        }
        const normalizedValue = snapshotJsonValue(value, "SPS Platform state value", jsonBudget);
        const params = { ...normalizedKey, expected: normalizedExpected, value: normalizedValue };
        if (new TextEncoder().encode(JSON.stringify(params)).byteLength > STATE_COMPARE_AND_SET_MAX_BYTES) {
          throw new TypeError("SPS Platform state compareAndSet payload must be at most 262144 UTF-8 bytes.");
        }
        const result = exactPlainDataRecord(await callHost("state.compareAndSet", params), "state compareAndSet result", ["swapped"]);
        if (typeof result.swapped !== "boolean") throw new TypeError("SPS Host returned an invalid state compareAndSet result.");
        return { swapped: result.swapped };
      },
      async guardedGitRefCompareAndSetV1(inputValue) {
        for (const capability of ["plugin.state.read", "plugin.state.write"]) {
          if (!definition.handlers.platform?.capabilities.includes(capability)) {
            throw new Error(`Undeclared SPS Platform capability: ${capability}.`);
          }
        }
        if (lifecycleState !== "ready") throw new Error("SPS Platform state access requires an authenticated invocation company.");
        const invocation = invocationStorage.getStore();
        if (typeof invocation?.scope?.companyId !== "string") throw new Error("SPS Platform state access requires an authenticated invocation company.");
        const invocationCompanyId = normalizeModelUuid(invocation.scope.companyId, "authenticated invocation company");
        const tenant = agentTenantStorage.getStore();
        const tenantCompanyId = typeof tenant?.companyId === "string" ? normalizeModelUuid(tenant.companyId, "invocation tenant company") : invocationCompanyId;
        const tenantInvocationCompanyId = typeof tenant?.invocationCompanyId === "string"
          ? normalizeModelUuid(tenant.invocationCompanyId, "authenticated invocation company") : invocationCompanyId;
        const input = optionalPlainDataRecord(inputValue, "guarded Git ref CAS input", ["scopeKind", "scopeId", "namespace", "stateKey",
          "sourceId", "folderKey", "branch", "expectedCommit", "expectedTree", "expected", "value", "guards"]);
        if (input.scopeKind !== "company" || typeof input.scopeId !== "string"
          || typeof input.stateKey !== "string" || input.stateKey.length < 1 || input.stateKey.length > 200
          || input.namespace !== undefined && (typeof input.namespace !== "string" || input.namespace.length < 1 || input.namespace.length > 200)
          || typeof input.sourceId !== "string" || typeof input.folderKey !== "string" || !/^[a-z0-9][a-z0-9._:-]{0,127}$/.test(input.folderKey)
          || typeof input.branch !== "string" || input.branch.length < 1 || input.branch.length > 240
          || typeof input.expectedCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.expectedCommit)
          || typeof input.expectedTree !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.expectedTree)
          || !Array.isArray(input.guards) || input.guards.length < 1 || input.guards.length > 64) {
          throw new TypeError("Invalid guarded Git ref CAS input.");
        }
        const scopeId = normalizeModelUuid(input.scopeId, "state key scopeId");
        const sourceId = normalizeModelUuid(input.sourceId, "Workspace Source id");
        if (scopeId !== invocationCompanyId || tenantCompanyId !== invocationCompanyId || tenantInvocationCompanyId !== invocationCompanyId) {
          throw new Error("SPS Platform state access must match the authenticated invocation company.");
        }
        const budget = { nodes: 0 };
        const expected = optionalPlainDataRecord(input.expected, "state expected value", ["exists", "value"]);
        let normalizedExpected;
        if (expected.exists === false && Object.keys(expected).length === 1) normalizedExpected = { exists: false };
        else if (expected.exists === true && Object.hasOwn(expected, "value")) {
          normalizedExpected = { exists: true, value: snapshotJsonValue(expected.value, "state expected value", budget) };
        } else throw new TypeError("state expected value must be { exists: false } or { exists: true, value }.");
        const guards = input.guards.map((guard) => {
          const selected = optionalPlainDataRecord(guard, "state guard", ["namespace", "stateKey", "expectedValue"]);
          if (typeof selected.stateKey !== "string" || selected.stateKey.length < 1 || selected.stateKey.length > 200
            || selected.namespace !== undefined && (typeof selected.namespace !== "string" || selected.namespace.length < 1 || selected.namespace.length > 200)
            || !Object.hasOwn(selected, "expectedValue")) throw new TypeError("Invalid state guard.");
          return { ...(selected.namespace === undefined ? {} : { namespace: selected.namespace }), stateKey: selected.stateKey,
            expectedValue: snapshotJsonValue(selected.expectedValue, "state guard value", budget) };
        });
        const params = {
          companyId: invocationCompanyId, sourceId, folderKey: input.folderKey, branch: input.branch,
          expectedCommit: input.expectedCommit, expectedTree: input.expectedTree,
          ...(input.namespace === undefined ? {} : { namespace: input.namespace }), stateKey: input.stateKey,
          expected: normalizedExpected, value: snapshotJsonValue(input.value, "state value", budget), guards,
        };
        if (new TextEncoder().encode(JSON.stringify(params)).byteLength > STATE_COMPARE_AND_SET_MAX_BYTES) {
          throw new TypeError("SPS Platform guarded Git ref CAS payload must be at most 262144 UTF-8 bytes.");
        }
        const result = optionalPlainDataRecord(await callHost("state.guardedGitRefCompareAndSetV1", params), "guarded Git ref CAS result",
          ["status", "proof", "reason"]);
        if (result.status === "committed") {
          const proof = exactPlainDataRecord(result.proof, "guarded Git ref CAS proof", ["sourceId", "folderKey", "branch", "commitSha", "treeSha"]);
          if (proof.sourceId !== sourceId || proof.folderKey !== input.folderKey || proof.branch !== input.branch
            || proof.commitSha !== input.expectedCommit || proof.treeSha !== input.expectedTree) throw new TypeError("SPS Host returned mismatched Git ref pins.");
          return { status: "committed", proof: { sourceId, folderKey: input.folderKey, branch: input.branch,
            commitSha: input.expectedCommit, treeSha: input.expectedTree } };
        }
        const reasons = {
          conflict: ["git-pin-changed", "source-or-grant-changed", "database-guard", "authorization-changed"],
          unsupported: ["git-ref-lock-unavailable", "database-guard-unavailable"],
          unknown: ["invocation-not-current", "source-unavailable", "git-state-unavailable", "cancelled", "timeout", "cleanup-unconfirmed", "database-commit-uncertain"],
        };
        if (!Object.hasOwn(reasons, result.status) || !reasons[result.status].includes(result.reason)) {
          throw new TypeError("SPS Host returned an invalid guarded Git ref CAS result.");
        }
        return { status: result.status, reason: result.reason };
      },
      delete(key) { return callHost("state.delete", validateStateKey(key)); },
    }),
  });

  function inboxString(value, label, maxLength) {
    if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) {
      throw new TypeError(`${label} must be between 1 and ${maxLength} characters.`);
    }
    return value.trim();
  }

  function assertSafeNavigationTarget(value) {
    const target = inboxString(value, "SPS Inbox navigationTarget", 500);
    if (!target.startsWith("/") || target.startsWith("//") || target.includes("..")) {
      throw new TypeError("SPS Inbox navigationTarget must be a safe absolute SPS route.");
    }
    return target;
  }

  function validateInboxActionId(value) {
    const id = inboxString(value, "SPS Inbox action id", 100);
    if (!SURFACE_ID_RE.test(id)) throw new TypeError("SPS Inbox action ids must use lowercase letters, numbers, dots, underscores, or hyphens.");
    return id;
  }

  function validateInboxItem(input) {
    if (!isRecord(input) || typeof input.companyId !== "string" || input.companyId.trim().length === 0 ||
      (input.targetUserId !== undefined && input.targetUserId !== null && (typeof input.targetUserId !== "string" || input.targetUserId.trim().length === 0)) ||
      (input.severity !== undefined && !["info", "success", "warning", "error"].includes(input.severity)) ||
      (input.actionIds !== undefined && !Array.isArray(input.actionIds)) ||
      (input.opaqueReference !== undefined && (!isRecord(input.opaqueReference) || !isJsonValue(input.opaqueReference)))) {
      throw new TypeError("SPS Inbox entries require a company, JSON-safe optional fields, and a supported severity.");
    }
    if (
      input.opaqueReference !== undefined
      && new TextEncoder().encode(JSON.stringify(input.opaqueReference)).byteLength > 32_768
    ) {
      throw new TypeError("SPS Inbox opaqueReference must not exceed 32 KiB.");
    }
    const externalId = inboxString(input.externalId, "SPS Inbox externalId", 200);
    const category = inboxString(input.category, "SPS Inbox category", 100);
    const title = inboxString(input.title, "SPS Inbox title", 200);
    const summary = inboxString(input.summary, "SPS Inbox summary", 2000);
    const actionIds = input.actionIds === undefined
      ? undefined
      : [...new Set(input.actionIds.map(validateInboxActionId))];
    const navigationTarget = input.navigationTarget === undefined || input.navigationTarget === null
      ? input.navigationTarget
      : assertSafeNavigationTarget(input.navigationTarget);
    return {
      companyId: input.companyId.trim(),
      externalId,
      ...(input.targetUserId === undefined
        ? {}
        : { targetUserId: input.targetUserId === null ? null : input.targetUserId.trim() }),
      category,
      ...(input.severity === undefined ? {} : { severity: input.severity }),
      title,
      summary,
      ...(input.navigationTarget === undefined ? {} : { navigationTarget }),
      ...(actionIds === undefined ? {} : { actionIds }),
      ...(input.opaqueReference === undefined ? {} : { opaqueReference: input.opaqueReference }),
    };
  }

  function validateInboxKey(input) {
    if (!isRecord(input) || typeof input.companyId !== "string" || input.companyId.trim().length === 0) {
      throw new TypeError("SPS Inbox keys require non-empty companyId and externalId.");
    }
    return {
      companyId: input.companyId.trim(),
      externalId: inboxString(input.externalId, "SPS Inbox externalId", 200),
    };
  }

  const inbox = Object.freeze({
    async publish(input) {
      const result = await callHost("inbox.publish", validateInboxItem(input));
      if (!isRecord(result) || typeof result.id !== "string" || typeof result.externalId !== "string") {
        throw new TypeError("SPS Host returned an invalid Inbox publish result.");
      }
      return { id: result.id, externalId: result.externalId };
    },
    async update(input) {
      const result = await callHost("inbox.update", validateInboxItem(input));
      if (!isRecord(result) || typeof result.id !== "string" || typeof result.externalId !== "string") {
        throw new TypeError("SPS Host returned an invalid Inbox update result.");
      }
      return { id: result.id, externalId: result.externalId };
    },
    async withdraw(input) {
      await callHost("inbox.withdraw", validateInboxKey(input));
    },
  });

  function validateStateKey(key) {
    if (!isRecord(key) || typeof key.scopeKind !== "string" || typeof key.stateKey !== "string" || key.stateKey.length === 0 ||
      (key.scopeId !== undefined && (typeof key.scopeId !== "string" || key.scopeId.length === 0)) ||
      (key.namespace !== undefined && (typeof key.namespace !== "string" || key.namespace.length === 0))) {
      throw new TypeError("SPS Platform state keys must be valid JSON state keys.");
    }
    return { scopeKind: key.scopeKind, ...(key.scopeId === undefined ? {} : { scopeId: key.scopeId }), ...(key.namespace === undefined ? {} : { namespace: key.namespace }), stateKey: key.stateKey };
  }

  function sendResponse(id, result) {
    write({ jsonrpc: JSON_RPC_VERSION, id, result: result === undefined ? null : result });
  }

  function sendError(id, value) {
    write({ jsonrpc: JSON_RPC_VERSION, id: id ?? null, error: value });
  }

  async function dispatchPlatformMethod(method, params) {
    if (method === "performAction") {
      if (!isRecord(params) || typeof params.key !== "string" || !isRecord(params.params ?? {}) || !isJsonValue(params.params ?? {})
        || !isRecord(params.actorContext) || typeof params.actorContext.companyId !== "string"
        || !["user", "agent", "system"].includes(params.actorContext.type)
        || (params.companyId !== undefined && params.actorContext.companyId !== params.companyId)) throw new TypeError("Invalid authenticated performAction context.");
      const registration = definition.handlers.platform?.actions?.find(action => action.key === params.key);
      if (!registration) throw Object.assign(new Error(`Unknown SPS Platform action: ${params.key}.`), { code: -32601 });
      return withAgentTenant(params.actorContext.companyId, () => registration.handler(params.params ?? {}, { ...platform, companyId: params.actorContext.companyId, actor: Object.freeze({ ...params.actorContext }) }));
    }
    if (method === "getData") {
      if (!isRecord(params) || typeof params.key !== "string" || !isRecord(params.params ?? {}) || !isJsonValue(params.params ?? {}) ||
        (params.companyId !== undefined && typeof params.companyId !== "string") ||
        (params.renderEnvironment !== undefined && !isJsonValue(params.renderEnvironment))) {
        throw new TypeError("Invalid getData params.");
      }
      const registration = definition.handlers.platform?.data.find((provider) => provider.key === params.key);
      if (!registration) throw Object.assign(new Error(`Unknown SPS Platform data provider: ${params.key}`), { code: -32601 });
      return withAgentTenant(params.companyId, () => registration.handler({
        ...(params.params ?? {}),
        ...(params.companyId === undefined ? {} : { companyId: params.companyId }),
        ...(params.renderEnvironment === undefined ? {} : { renderEnvironment: params.renderEnvironment }),
      }, platform));
    }
    if (method === "executeTool") {
      if (!isRecord(params) || typeof params.toolName !== "string" || !isJsonValue(params.parameters) || !isJsonValue(params.runContext)) throw new TypeError("Invalid executeTool params.");
      const registration = definition.handlers.platform?.tools.find((tool) => tool.name === params.toolName);
      if (!registration) throw Object.assign(new Error(`Unknown SPS Platform tool: ${params.toolName}.`), { code: -32601 });
      return withAgentTenant(params.runContext.companyId, () => registration.handler(params.parameters, params.runContext, platform));
    }
    if (method === "onEvent") {
      if (!isRecord(params) || !isRecord(params.event) || typeof params.event.eventType !== "string" || !isJsonValue(params.event)) throw new TypeError("Invalid onEvent params.");
      const registrations = definition.handlers.platform?.events.filter((event) => event.name === params.event.eventType) ?? [];
      if (registrations.length === 0) throw Object.assign(new Error(`Unknown SPS Platform event: ${params.event.eventType}.`), { code: -32601 });
      for (const registration of registrations) {
        await withAgentTenant(params.event.companyId, () => registration.handler(params.event, platform));
      }
      return null;
    }
    if (!isRecord(params) || !isRecord(params.job) || typeof params.job.jobKey !== "string" || !isJsonValue(params.job)) throw new TypeError("Invalid runJob params.");
    const rawJob = optionalPlainDataRecord(params.job, "job context", ["jobKey", "runId", "trigger", "scheduledAt", "companyId", "eventId", "event"]);
    const event = rawJob.event === undefined ? undefined : exactPlainDataRecord(rawJob.event, "job event", ["eventType", "payload"]);
    if (event !== undefined && (rawJob.trigger !== "event" || typeof rawJob.eventId !== "string"
      || !rawJob.eventId.trim() || rawJob.eventId.length > 256 || /[\u0000-\u001f\u007f]/u.test(rawJob.eventId)
      || typeof event.eventType !== "string" || !event.eventType.trim() || event.eventType.length > 256
      || /[\u0000-\u001f\u007f]/u.test(event.eventType) || !isJsonValue(event.payload)
      || new TextEncoder().encode(JSON.stringify(event.payload)).byteLength > WORKSPACE_JOB_EVENT_MAX_BYTES)) {
      throw new TypeError("Invalid runJob event context.");
    }
    if (rawJob.eventId !== undefined && (typeof rawJob.eventId !== "string" || !rawJob.eventId.trim()
      || rawJob.eventId.length > 256 || /[\u0000-\u001f\u007f]/u.test(rawJob.eventId))) {
      throw new TypeError("Invalid runJob event identifier.");
    }
    const job = snapshotJsonValue({
      jobKey: rawJob.jobKey,
      ...(rawJob.runId === undefined ? {} : { runId: rawJob.runId }),
      ...(rawJob.trigger === undefined ? {} : { trigger: rawJob.trigger }),
      ...(rawJob.scheduledAt === undefined ? {} : { scheduledAt: rawJob.scheduledAt }),
      ...(rawJob.companyId === undefined ? {} : { companyId: rawJob.companyId }),
      ...(rawJob.eventId === undefined ? {} : { eventId: rawJob.eventId }),
      ...(rawJob.event === undefined ? {} : { event: { eventType: event.eventType, payload: event.payload } }),
    }, "job context", { nodes: 0 });
    if (typeof job.runId !== "string" || job.trigger !== undefined && !["schedule", "manual", "retry", "event"].includes(job.trigger)
      || job.scheduledAt !== undefined && typeof job.scheduledAt !== "string"
      || job.companyId !== undefined && typeof job.companyId !== "string") {
      throw new TypeError("Invalid runJob context fields.");
    }
    const registration = definition.handlers.platform?.jobs.find((job) => job.jobKey === params.job.jobKey);
    if (!registration) throw Object.assign(new Error(`Unknown SPS Platform job: ${params.job.jobKey}.`), { code: -32601 });
    return withAgentTenant(job.companyId, () => registration.handler(job, platform));
  }

  async function handleHostRequest(message) {
    const { id, method } = message;
    if (!LIFECYCLE_METHODS.has(method) && !PLATFORM_METHODS.has(method)) {
      sendError(id, error(-32601, `Unsupported SPS Worker method: ${String(method)}.`));
      return;
    }
    if (method === "initialize") {
      if (lifecycleState !== "new") {
        sendError(id, error(-32001, "SPS Worker has already been initialized."));
        return;
      }
      lifecycleState = "initializing";
      try {
        // Setup output is plugin-private. The Host always receives the Core
        // InitializeResult shape rather than plugin workflow data.
        await definition.handlers.initialize?.({ params: message.params, spsTransport, platform, inbox, signal: controller.signal });
        for (const registration of definition.handlers.platform?.events ?? []) {
          await callHost("events.subscribe", { eventPattern: registration.name, filter: registration.filter ?? null });
        }
        lifecycleState = "ready";
        const supportedMethods = ["health", "shutdown"].filter((name) => typeof definition.handlers[name] === "function");
        if (definition.handlers.platform) {
          supportedMethods.push("executeTool", "onEvent", "runJob");
          if (definition.handlers.platform.data.length > 0) supportedMethods.push("getData");
          if (definition.handlers.platform.actions?.length > 0) supportedMethods.push("performAction");
        }
        sendResponse(id, { ok: true, supportedMethods });
      } catch (cause) {
        lifecycleState = "new";
        const value = toError(cause, "SPS Worker initialize failed.");
        sendError(id, error(-32000, value.message, value.data));
      }
      return;
    }
    if (PLATFORM_METHODS.has(method)) {
      if (lifecycleState !== "ready") {
        sendError(id, error(-32002, "SPS Worker is not initialized."));
        return;
      }
      const params = message.params;
      try {
        const result = await dispatchPlatformMethod(method, params);
        sendResponse(id, result);
      } catch (cause) {
        const value = toError(cause, `SPS Worker ${method} failed.`);
        sendError(id, error(value.code === -32601 ? -32601 : -32602, value.message, value.data));
      }
      return;
    }
    if (method === "health" && lifecycleState !== "ready") {
      sendError(id, error(-32002, "SPS Worker is not initialized."));
      return;
    }
    if (method === "health" && typeof definition.handlers.health !== "function") {
      sendError(id, error(-32601, "SPS Worker does not implement health."));
      return;
    }
    if (method === "shutdown") lifecycleState = "shutting_down";
    const handler = definition.handlers[method];
    try {
      const result = handler ? await handler({ params: message.params, spsTransport, platform, inbox, signal: controller.signal }) : null;
      sendResponse(id, result);
      if (method === "shutdown") close(new Error("SPS Host requested shutdown."));
    } catch (cause) {
      const value = toError(cause, `SPS Worker ${method} failed.`);
      sendError(id, error(-32000, value.message, value.data));
      if (method === "shutdown") close(value);
    }
  }

  async function handleHostNotification(message) {
    if (message.method === "agents.sessions.event") {
      const event = message.params;
      if (lifecycleState !== "ready" || !isRecord(event) || typeof event.sessionId !== "string" || !isJsonValue(event)) return;
      const callback = sessionCallbacks.get(event.sessionId);
      if (["done", "error"].includes(event.eventType)) sessionCallbacks.delete(event.sessionId);
      try { await callback?.(event); } catch (cause) { logger(`SPS session callback failed: ${toError(cause).message}`); }
      return;
    }
    if (message.method !== "onEvent") {
      logger(`SPS Worker ignored unsupported Host notification: ${String(message.method)}.`);
      return;
    }
    if (lifecycleState !== "ready") {
      logger("SPS Worker ignored an event notification before initialization.");
      return;
    }
    try {
      await dispatchPlatformMethod(message.method, message.params);
    } catch (cause) {
      logger(`SPS Worker event notification failed: ${toError(cause).message}`);
    }
  }

  function handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      sendError(null, error(-32700, "Parse error."));
      return;
    }
    if (!isRecord(message) || message.jsonrpc !== JSON_RPC_VERSION) {
      sendError(null, error(-32600, "Invalid JSON-RPC request."));
      return;
    }
    if (Object.prototype.hasOwnProperty.call(message, "method")) {
      const hasId = Object.prototype.hasOwnProperty.call(message, "id");
      const isNotification = !hasId;
      if (typeof message.method !== "string" || (hasId && typeof message.id !== "string" && typeof message.id !== "number")) {
        if (isNotification) logger("SPS Worker ignored an invalid JSON-RPC notification.");
        else sendError(null, error(-32600, "Invalid JSON-RPC request."));
        return;
      }
      const invocation = message.paperclipInvocation;
      const invoke = () => isNotification ? handleHostNotification(message) : handleHostRequest(message);
      if (invocation !== undefined && (!isRecord(invocation) || typeof invocation.id !== "string" || invocation.id.length === 0 || !isJsonValue(invocation.scope))) {
        if (isNotification) logger("SPS Worker ignored a notification with invalid Host invocation metadata.");
        else sendError(message.id, error(-32600, "Invalid SPS Host invocation."));
        return;
      }
      void (invocation ? invocationStorage.run(invocation, invoke) : invoke()).catch((cause) => logger(`SPS Worker request handling failed: ${toError(cause).message}`));
      return;
    }
    if ((typeof message.id === "string" || typeof message.id === "number") && (Object.prototype.hasOwnProperty.call(message, "result") || Object.prototype.hasOwnProperty.call(message, "error"))) {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (Object.prototype.hasOwnProperty.call(message, "error")) request.reject(toError(message.error, "SPS Host RPC failed."));
      else request.resolve(message.result);
      return;
    }
    logger("SPS Worker ignored invalid JSON-RPC response.");
  }

  const reader = createInterface({ input, crlfDelay: Infinity });
  reader.on("line", handleLine);
  reader.on("close", () => close(new Error("SPS Host input stream closed.")));
  function onInputError(cause) { close(toError(cause, "SPS Host input stream failed.")); }
  function onOutputError(cause) { close(toError(cause, "SPS Worker output stream failed.")); }
  input.once?.("error", onInputError);
  output.once?.("error", onOutputError);

  return Object.freeze({
    spsTransport,
    signal: controller.signal,
    closed: closedPromise,
    shutdown(reason) { close(toError(reason, "SPS Worker shutdown requested.")); },
  });
}
