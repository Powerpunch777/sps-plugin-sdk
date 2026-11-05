import type { ActionRegistration, JsonValue, SpsAgentSessionClient, SpsAgentSessionContext, SpsAgentSessionListItem } from "@sonparkserver/plugin-sdk/platform";

declare const sessions: SpsAgentSessionClient["sessions"];
const context: SpsAgentSessionContext = {
  projectId: "11111111-1111-4111-8111-111111111111",
  projectWorkspaceId: "22222222-2222-4222-8222-222222222222",
  issueId: "33333333-3333-4333-8333-333333333333",
};
const withContext: Promise<{ sessionId: string; created: boolean }> = sessions.ensure("agent", "workspace", { taskKey: "stable", context });
const legacy = sessions.ensure("agent", "workspace", { taskKey: "stable" });
const expected = sessions.ensure("agent", "workspace", { taskKey: "stable", expectedSessionId: "session" });
void withContext; void legacy; void expected;
// @ts-expect-error Context does not carry tenant or role authority.
sessions.ensure("agent", "workspace", { taskKey: "stable", context: { companyId: "forged" } });
// @ts-expect-error Context references are strings, not caller permission flags.
sessions.ensure("agent", "workspace", { taskKey: "stable", context: { projectId: true } });
// @ts-expect-error The stable task key is still required by the Host contract.
sessions.ensure("agent", "workspace");

const listed: Promise<SpsAgentSessionListItem[]> = sessions.list("agent", "workspace");
const jsonResult: Promise<JsonValue> = listed;
const legacyRecordResult: Promise<Array<Record<string, JsonValue>>> = listed;
const legacyObservation: SpsAgentSessionListItem = { sessionId: "legacy" };
const currentObservation: SpsAgentSessionListItem = {
  observationVersion: 1, sessionId: "session", agentId: "agent", companyId: "workspace",
  status: "paused", taskKey: "plugin:demo:session:stable", closedAt: null,
  createdAt: "2026-11-05T00:00:00.000Z", updatedAt: "2026-11-05T00:00:00.000Z",
  lastRunId: null, lastError: null, contextState: "valid", context: { ...context, projectId: "11111111-1111-4111-8111-111111111111" },
  managedAgentOwnership: "owned",
};
const typedHandler: ActionRegistration["handler"] = (_params, invocation) => invocation.agents.sessions.list("agent", invocation.companyId);
const observedProject: string | undefined = currentObservation.observationVersion === 1 && currentObservation.contextState === "valid"
  ? currentObservation.context?.projectId : undefined;
void jsonResult; void legacyRecordResult; void legacyObservation; void typedHandler; void observedProject;
// @ts-expect-error Host status is not a constant active value.
const activeOnly: "active" = currentObservation.status;
// @ts-expect-error Context state is an observation, not a caller authority flag.
const forgedContext: SpsAgentSessionListItem = { sessionId: "s", contextState: "approved" };
// @ts-expect-error Managed Agent ownership is not a permission boolean.
const forgedOwnership: SpsAgentSessionListItem = { sessionId: "s", managedAgentOwnership: true };
// @ts-expect-error A partial legacy observation is not an exact version-1 DTO.
const incompleteVersion1: SpsAgentSessionListItem = { sessionId: "s", observationVersion: 1 };
// @ts-expect-error The current version-1 context always includes the resolved project ID.
const incompleteContext: SpsAgentSessionListItem = { ...currentObservation, context: { issueId: "33333333-3333-4333-8333-333333333333" } };
// @ts-expect-error The list does not provide execution approval.
currentObservation.executionSupported;
void activeOnly; void forgedContext; void forgedOwnership; void incompleteVersion1; void incompleteContext;
