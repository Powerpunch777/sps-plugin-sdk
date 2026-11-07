import type { SpsExecution } from "@sonparkserver/plugin-sdk/runtime";

export const SPS_PLATFORM_CONTRACT_VERSION: "1.0";
export const SPS_PLATFORM_CAPABILITIES: readonly [
  "agent.tools.register", "events.subscribe", "events.emit", "jobs.schedule", "plugin.state.read", "plugin.state.write",
  "agents.read", "agent.sessions.create", "agent.sessions.list", "agent.sessions.send", "agent.sessions.read", "agent.sessions.cancel",
  "sps.executions.read", "sps.connectivity.read", "sps.models.read", "sps.models.submit", "sps.models.cancel"
];

export type SpsPlatformCapability = (typeof SPS_PLATFORM_CAPABILITIES)[number];
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };
/**
 * A bounded, redacted, normalized answer owned by the session run. This is
 * not raw logs or credential fields; common-pattern redaction is not a DLP
 * guarantee.
 */
export type SpsAgentSessionOutput =
  | { readonly state: "available"; readonly text: string }
  | { readonly state: "not_ready"; readonly text: null }
  | { readonly state: "withheld"; readonly text: null; readonly reason: "missing" | "invalid" | "too_large" | "not_successful" };
export interface SpsStateKey {
  scopeKind: "instance" | "company" | "project" | "project_workspace" | "agent" | "issue" | "thread" | "goal" | "run";
  scopeId?: string;
  namespace?: string;
  stateKey: string;
}
export interface SpsPlatformStateClient {
  get(input: SpsStateKey): Promise<JsonValue | null>;
  set(input: SpsStateKey, value: JsonValue): Promise<void>;
  /**
   * Optional for older Hosts. Atomically compares and replaces company-scoped state;
   * `{ exists: false }` matches absence, while `{ exists: true, value: null }` matches JSON null.
   * Requires both state capabilities, a lowercase company UUID, keys/namespaces up to 256
   * characters, JSON depth up to 64, 50,000 nodes, and a 262,144-byte serialized request.
   * Host rejection is propagated; this method is never emulated with get/set.
   */
  compareAndSet?(input: SpsStateKey, expected: { exists: false } | { exists: true; value: JsonValue }, value: JsonValue): Promise<{ swapped: boolean }>;
  /** Holds a current authorized Workspace Git ref while the guarded state CAS runs in Core. */
  guardedGitRefCompareAndSetV1?(input: {
    scopeKind: "company"; scopeId: string; namespace?: string; stateKey: string;
    sourceId: string; folderKey: string; branch: string; expectedCommit: string; expectedTree: string;
    expected: { exists: false } | { exists: true; value: JsonValue }; value: JsonValue;
    guards: Array<{ namespace?: string; stateKey: string; expectedValue: JsonValue }>;
  }): Promise<
    | { status: "committed"; proof: { sourceId: string; folderKey: string; branch: string; commitSha: string; treeSha: string } }
    | { status: "conflict"; reason: "git-pin-changed" | "source-or-grant-changed" | "database-guard" | "authorization-changed" }
    | { status: "unsupported"; reason: "git-ref-lock-unavailable" | "database-guard-unavailable" }
    | { status: "unknown"; reason: "invocation-not-current" | "source-unavailable" | "git-state-unavailable" | "cancelled" | "timeout" | "cleanup-unconfirmed" | "database-commit-uncertain" }
  >;
  delete(input: SpsStateKey): Promise<void>;
}
export interface SpsAgentSessionRunResult {
  runId: string;
  status: string;
  cancellationRequested: boolean;
  termination: "not_applicable" | "pending" | "confirmed";
  errorCode: string | null;
  error: string | null;
  execution?: SpsExecution;
  /**
   * Optional for older Hosts. Absence means the Host did not provide this
   * field; callers must not treat it as an empty answer.
   */
  output?: SpsAgentSessionOutput;
}
export interface SpsAgentSessionExecutionPolicy {
  readonly mode: "plugin-tools-only-v1";
  readonly toolNames: readonly string[];
}
/** Host-validated references, not authority supplied by the caller. Omitted references stay omitted. */
export interface SpsAgentSessionContext {
  projectId?: string;
  projectWorkspaceId?: string;
  issueId?: string;
}
/**
 * Versioned Host list observations, not execution authorization. A valid context
 * observes related references at Host read time, not access or dispatch readiness.
 */
export type SpsAgentSessionListObservationV1 = {
  observationVersion: 1;
  sessionId: string;
  agentId: string;
  companyId: string;
  /** Exact Host value when present; no active default or closedAt inference. */
  status: string;
  taskKey: string;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastRunId: string | null;
  lastError: string | null;
  contextState: "valid" | "unknown";
  /** Ignore project scope unless observationVersion is 1 and contextState is valid. */
  context?: { projectId: string; projectWorkspaceId?: string; issueId?: string };
  /** Current managed binding observation, never Agent execution permission. */
  managedAgentOwnership: "owned" | "not_owned" | "unknown";
};
/**
 * Older Hosts may omit fields; absence is UNKNOWN, never active, owned or a
 * current project. Unversioned status/context is not current lifecycle/scope
 * proof. lastRunId and a Plugin-namespaced taskKey do not establish authority.
 */
export type SpsAgentSessionListItem = SpsAgentSessionListObservationV1
  | (Partial<Omit<SpsAgentSessionListObservationV1, "observationVersion" | "sessionId" | "context">> & {
    sessionId: string;
    observationVersion?: never;
    context?: { projectId?: string; projectWorkspaceId?: string; issueId?: string };
  } & Record<string, JsonValue>);
export interface SpsAgentSessionPolicySupport {
  readonly schemaVersion: 1;
  readonly modes: readonly "plugin-tools-only-v1"[];
  readonly enforcement: "dispatch-and-run";
  readonly readiness: "unknown";
  readonly osIsolation: "not-certified";
}
/** Cached agent adapter configuration and optional Node observation only; this is not permission, login, live/backend readiness, or cancellation support. */
export interface SpsAgentExecutionDescriptor {
  agentId: string;
  adapterType: string;
  state: "configured" | "disabled" | "unknown";
  adapterRegistration: "registered" | "unavailable";
  executionOwner: "adapter" | "node";
  authorization: "recheck_on_dispatch";
  readiness: "unknown";
  node: null | {
    id: string | null;
    state: "inactive" | "unverified" | "recently_seen" | "offline" | "unknown";
    observedAt: string | null;
  };
}
/** The narrow Worker-to-Host API available while a declared handler runs. */
export interface SpsPlatformInvocationContext {
  readonly events: {
    emit(name: string, companyId: string, payload: JsonValue): Promise<void>;
  };
  readonly state: SpsPlatformStateClient;
  readonly agents: SpsAgentSessionClient;
}
export interface SpsAgentSessionClient {
  list(input: { companyId: string; limit?: number }): Promise<Array<Record<string, JsonValue>>>;
  describeExecution(agentId: string, companyId: string): Promise<SpsAgentExecutionDescriptor>;
  sessions: {
    create(agentId: string, companyId: string, options?: { taskKey?: string; reason?: string }): Promise<{ sessionId: string }>;
    ensure(agentId: string, companyId: string, options: { taskKey: string; expectedSessionId?: string; context?: SpsAgentSessionContext }): Promise<{ sessionId: string; created: boolean }>;
    /** Host values pass through unchanged; missing observations remain UNKNOWN. */
    list(agentId: string, companyId: string): Promise<SpsAgentSessionListItem[]>;
    describePolicySupport?(sessionId: string, companyId: string): Promise<SpsAgentSessionPolicySupport>;
    sendMessage(sessionId: string, companyId: string, options: { prompt: string; reason?: string; requestId?: string; executionPolicy?: SpsAgentSessionExecutionPolicy; onEvent?: (event: Record<string, JsonValue>) => void }): Promise<{ runId: string }>;
    getRequest(sessionId: string, companyId: string, requestId: string): Promise<null | {
      requestId: string;
      state: "pending" | "submitted" | "uncertain";
      runId: string | null;
    }>;
    getRun(sessionId: string, companyId: string, runId: string): Promise<SpsAgentSessionRunResult>;
    cancel(sessionId: string, companyId: string, runId: string): Promise<SpsAgentSessionRunResult>;
  };
}
export interface SpsActionContext extends SpsPlatformInvocationContext {
  readonly companyId: string;
  readonly actor: Readonly<{ type: "user" | "agent" | "system"; companyId: string; userId?: string | null; agentId?: string | null }>;
}
export interface DataRegistration { key: string; handler(params: JsonObject, platform: SpsPlatformInvocationContext): JsonValue | Promise<JsonValue>; }
export interface ActionRegistration { key: string; handler(params: JsonObject, context: SpsActionContext): JsonValue | Promise<JsonValue>; }
export interface ToolRunContext {
  agentId: string;
  runId: string;
  companyId: string;
  projectId?: string;
  /** Supplied by a supporting Host after verifying the active Plugin Agent
   * session. A value in tool parameters is not a trusted session claim. */
  sessionId?: string;
}
export interface ToolResult { content?: string; data?: JsonValue; error?: string; }
export interface PluginJobContext {
  jobKey: string;
  runId: string;
  trigger: "schedule" | "manual" | "retry" | "event";
  scheduledAt: string;
  /** Absent for Host-scoped jobs. */
  companyId?: string;
  /** Persisted Host event identifier; absent on legacy event jobs. */
  eventId?: string;
  /** Present only for a persisted Workspace event job; payload is Host-sanitized. */
  event?: { eventType: string; payload: JsonValue };
}
export interface SpsPlatformEvent { eventId: string; eventType: string; occurredAt: string; actorId?: string; actorType?: "user" | "agent" | "system" | "plugin"; entityId?: string; entityType?: string; companyId: string; payload: JsonValue; }
export interface EventFilter { projectId?: string; companyId?: string; agentId?: string; [key: string]: JsonValue | undefined; }
export type ToolHandler = (params: JsonValue, runContext: ToolRunContext, platform: SpsPlatformInvocationContext) => ToolResult | Promise<ToolResult>;
export type EventHandler = (event: SpsPlatformEvent, platform: SpsPlatformInvocationContext) => void | Promise<void>;
export type JobHandler = (job: PluginJobContext, platform: SpsPlatformInvocationContext) => void | Promise<void>;
export interface ToolDeclaration {
  displayName: string;
  description: string;
  parametersSchema: JsonObject;
}
export interface ToolRegistration { name: string; declaration: ToolDeclaration; handler: ToolHandler; }
export interface EventRegistration { name: string; filter?: EventFilter; handler: EventHandler; }
export interface JobRegistration { jobKey: string; handler: JobHandler; }
export interface SpsPlatformContractInput {
  contractVersion?: "1.0";
  capabilities?: readonly SpsPlatformCapability[];
  tools?: readonly ToolRegistration[];
  events?: readonly EventRegistration[];
  jobs?: readonly JobRegistration[];
  data?: readonly DataRegistration[];
  actions?: readonly ActionRegistration[];
}
export interface SpsPlatformContract {
  readonly contractVersion: "1.0";
  readonly capabilities: readonly SpsPlatformCapability[];
  readonly tools: readonly Readonly<ToolRegistration>[];
  readonly events: readonly Readonly<EventRegistration>[];
  readonly jobs: readonly Readonly<JobRegistration>[];
  readonly data: readonly Readonly<DataRegistration>[];
  readonly actions: readonly Readonly<ActionRegistration>[];
}

export function isJsonValue(value: unknown): value is JsonValue;
export function assertJsonValue<T>(value: T, label?: string): T & JsonValue;
export function defineSpsStateKey(key: SpsStateKey): Readonly<SpsStateKey>;
export function defineTool(name: string, declaration: ToolDeclaration, handler: ToolHandler): Readonly<ToolRegistration>;
export function defineEvent(name: string, handler: EventHandler): Readonly<EventRegistration>;
export function defineEvent(name: string, filter: EventFilter, handler: EventHandler): Readonly<EventRegistration>;
export function defineJob(jobKey: string, handler: JobHandler): Readonly<JobRegistration>;
export function defineSpsPlatformContract(contract?: SpsPlatformContractInput): SpsPlatformContract;
