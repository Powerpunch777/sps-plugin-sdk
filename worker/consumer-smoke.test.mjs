import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const sdkRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function bounded(promise, milliseconds) {
  let timer;
  try { return await Promise.race([promise, new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Owned smoke process did not close within its bound")), milliseconds);
  })]); } finally { clearTimeout(timer); }
}

for (const mode of ["default", "custom-success", "custom-failure", "eof", "unrelated-resource"]) {
  test(`Worker graceful stdio smoke: ${mode}`, { timeout: 10_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "sps-worker-close-"));
    let child, closed = false;
    let closure;
    try {
      const moduleUrl = pathToFileURL(path.join(sdkRoot, "worker/index.mjs")).href;
      await fs.writeFile(path.join(root, "worker.mjs"), [
        `import { defineSpsPlugin, runSpsWorker } from ${JSON.stringify(moduleUrl)};`,
        mode === "unrelated-resource" ? "setInterval(() => {}, 1000);" : "",
        "const worker = runSpsWorker(defineSpsPlugin({",
        mode === "custom-success" ? "shutdown() { return { stopped: true }; }," : "",
        mode === "custom-failure" ? "shutdown() { throw new Error('fixture failure'); }," : "",
        "}));",
        "worker.closed.then(() => process.stderr.write('WORKER_CLOSED\\n'));",
      ].join("\n"));
      child = spawn(process.execPath, ["worker.mjs"], { cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      closure = new Promise(resolve => child.once("close", (code, signal) => { closed = true; resolve({ code, signal }); }));
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
      const until = async predicate => {
        for (let index = 0; index < 200; index++) {
          if (predicate()) return;
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        throw new Error("Owned smoke lifecycle observation timed out");
      };
      const messages = () => stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
      await until(() => messages().length === 1);
      if (mode === "eof") child.stdin.end();
      else child.stdin.write('{"jsonrpc":"2.0","id":2,"method":"shutdown"}\n');
      await until(() => stderr.includes("WORKER_CLOSED"));
      if (mode !== "eof") {
        const final = messages().find(message => message.id === 2);
        assert.ok(final);
        if (mode === "custom-failure") assert.equal(final.error.code, -32000);
        else assert.deepEqual(final.result, mode === "custom-success" ? { stopped: true } : null);
      }
      if (mode === "unrelated-resource") {
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(closed, false, "The Worker must not retire unrelated plugin timers");
      } else assert.deepEqual(await bounded(closure, 2000), { code: 0, signal: null });
    } finally {
      if (child && !closed) { child.kill("SIGTERM"); await bounded(closure, 2000); }
      if (!child || closed) await fs.rm(root, { recursive: true, force: false });
    }
  });
}

async function run(command, args, cwd) {
  const npmCli = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const child = execFile(command === "npm" ? process.execPath : command, command === "npm" ? [npmCli, ...args] : args, { cwd, windowsHide: true });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (value) => { stdout += value; });
  child.stderr.on("data", (value) => { stderr += value; });
  const [code] = await once(child, "exit");
  if (code !== 0) throw new Error(`${command} ${args.join(" ")} failed:\n${stdout}\n${stderr}`);
  return stdout;
}

test("packed SDK starts an external Worker and cleanly completes the Host lifecycle on Windows", { timeout: 60_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sps-worker-consumer-"));
  try {
    const packed = JSON.parse(await run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", root], sdkRoot));
    const tarball = path.join(root, packed[0].filename);
    assert.ok(packed[0].files.some((file) => file.path === "worker/index.mjs"));
    assert.ok(packed[0].files.some((file) => file.path === "worker/index.d.ts"));
    assert.ok(packed[0].files.some((file) => file.path === "worker/testing.mjs"));
    assert.ok(packed[0].files.some((file) => file.path === "manifest/index.mjs"));
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "worker-consumer", private: true, type: "module" }));
    await run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball], root);
    await fs.writeFile(path.join(root, "worker.ts"), [
      'import { defineSpsPlugin, runSpsWorker, type SpsInboxItemInput, type SpsWorkerLifecycleContext } from "@sonparkserver/plugin-sdk/worker";',
      'import { createSpsWorkerTestHarness, type SpsInboxTestEvidence } from "@sonparkserver/plugin-sdk/worker/testing";',
      'import { defineSpsPluginManifest, type SpsDashboardWidgetDeclaration } from "@sonparkserver/plugin-sdk/manifest";',
      'import { defineSpsPlatformContract, type PluginJobContext, type SpsAgentSessionClient, type SpsAgentSessionExecutionPolicy, type SpsAgentSessionPolicySupport, type SpsAgentSessionRunResult, type SpsPlatformCapability, type ToolRunContext } from "@sonparkserver/plugin-sdk/platform";',
      'const projectlessTool: ToolRunContext = { agentId: "agent", runId: "run", companyId: "workspace", sessionId: "host-verified-session" };',
      'const retainedTool: ToolRunContext = { agentId: "agent", runId: "run", companyId: "workspace", projectId: "project" };',
      'const verifiedSession: string | undefined = projectlessTool.sessionId;',
      'void retainedTool; void verifiedSession;',
      'declare const sessions: SpsAgentSessionClient["sessions"];',
      'const readCapability: SpsPlatformCapability = "agent.sessions.read";',
      'const cancelCapability: SpsPlatformCapability = "agent.sessions.cancel";',
      'const modelReadCapability: SpsPlatformCapability = "sps.models.read";',
      'const modelSubmitCapability: SpsPlatformCapability = "sps.models.submit";',
      'const modelCancelCapability: SpsPlatformCapability = "sps.models.cancel";',
      'const getRun: (sessionId: string, companyId: string, runId: string) => Promise<SpsAgentSessionRunResult> = sessions.getRun;',
      'const cancel: (sessionId: string, companyId: string, runId: string) => Promise<SpsAgentSessionRunResult> = sessions.cancel;',
      'const policy: SpsAgentSessionExecutionPolicy = { mode: "plugin-tools-only-v1", toolNames: ["search"] };',
      'const policySupport: Promise<SpsAgentSessionPolicySupport> | undefined = sessions.describePolicySupport?.("session", "company");',
      'const policySend: Promise<{ runId: string }> = sessions.sendMessage("session", "company", { prompt: "hello", executionPolicy: policy });',
      'const runResult: SpsAgentSessionRunResult = { runId: "run-1", status: "running", cancellationRequested: false, termination: "not_applicable", errorCode: null, error: null };',
      'const platformContract = defineSpsPlatformContract({ jobs: [{ jobKey: "workspace-job", handler: (job) => { const companyId: string | undefined = job.companyId; void companyId; } }] });',
      'const modelPlatformContract = defineSpsPlatformContract({ capabilities: [modelReadCapability, modelSubmitCapability, modelCancelCapability] });',
      'const legacyHostJob: PluginJobContext = { jobKey: "host-job", runId: "run-2", trigger: "manual", scheduledAt: "2026-10-25T00:00:00.000Z" };',
      'const widget: SpsDashboardWidgetDeclaration = { id: "status", displayName: "Status", exportName: "StatusWidget", sizes: ["small"], defaultSize: "small", defaultOrder: 0, dataAction: "status.read" };',
      'const item: SpsInboxItemInput = { companyId: "company-1", externalId: "build-1", category: "build", title: "Build", summary: "Queued" };',
      'const initialize = async ({ spsTransport, inbox }: SpsWorkerLifecycleContext) => { await spsTransport.request("sps.models.list", { companyId: "11111111-1111-4111-8111-111111111111" }); await spsTransport.request("sps.runtimes.list", { companyId: "company-1" }); await inbox.publish(item); return { ok: true }; };',
      'const manifest = defineSpsPluginManifest({ id: "com.example.consumer", apiVersion: 1, version: "1.0.0", displayName: "Consumer", capabilities: ["ui.dashboard.contribute"], entrypoints: { ui: "./dist/ui.js" }, ui: { dashboardWidgets: [widget] } });',
      'const definition = defineSpsPlugin({ initialize, health: () => ({ status: "ok" }), shutdown: () => ({ stopped: true }) });',
      'const harness = createSpsWorkerTestHarness(definition);',
      'const evidence: readonly SpsInboxTestEvidence[] = harness.inboxItems;',
      'void manifest;',
      'void evidence;',
      'void readCapability;',
      'void cancelCapability;',
      'void modelReadCapability;',
      'void modelSubmitCapability;',
      'void modelCancelCapability;',
      'void getRun;',
      'void cancel;',
      'void runResult;',
      'void platformContract;',
      'void modelPlatformContract;',
      'void legacyHostJob;',
      'void runSpsWorker(definition);',
    ].join("\n"));
    await run(process.execPath, [path.join(sdkRoot, "node_modules", "typescript", "bin", "tsc"), "--noEmit", "--strict", "--target", "ES2022", "--module", "NodeNext", "--moduleResolution", "NodeNext", "worker.ts"], root);
    await fs.writeFile(path.join(root, "worker.mjs"), [
      'import { defineSpsPlugin, runSpsWorker } from "@sonparkserver/plugin-sdk/worker";',
      'import { defineSpsPluginManifest } from "@sonparkserver/plugin-sdk/manifest";',
      'defineSpsPluginManifest({ id: "com.example.consumer", apiVersion: 1, version: "1.0.0", displayName: "Consumer", capabilities: ["ui.dashboard.contribute"], entrypoints: { ui: "./dist/ui.js" }, ui: { dashboardWidgets: [{ id: "status", displayName: "Status", exportName: "StatusWidget", sizes: ["small"], defaultSize: "small", defaultOrder: 0, dataAction: "status.read" }] } });',
      'runSpsWorker(defineSpsPlugin({',
      '  async initialize({ spsTransport, inbox }) { await spsTransport.request("sps.runtimes.list", { companyId: "company-1" }); await inbox.publish({ companyId: "company-1", externalId: "build-1", category: "build", title: "Build queued", summary: "Waiting" }); return { pluginPrivate: true }; },',
      '  health() { return { status: "ok" }; },',
      '  shutdown() { return { stopped: true }; },',
      '}));',
    ].join("\n"));
    const child = spawn(process.execPath, ["worker.mjs"], { cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const exited = once(child, "exit");
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const waitFor = async (count) => {
      for (let index = 0; index < 100; index += 1) {
        const lines = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
        if (lines.length >= count) return lines;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.fail(`Timed out. stdout=${stdout} stderr=${stderr}`);
    };
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    let messages = await waitFor(1);
    assert.deepEqual(messages[0], { jsonrpc: "2.0", id: "sps-1", method: "sps.runtimes.list", params: { companyId: "company-1" } });
    send({ jsonrpc: "2.0", id: "sps-1", result: [] });
    messages = await waitFor(2);
    assert.deepEqual(messages[1], { jsonrpc: "2.0", id: "sps-2", method: "inbox.publish", params: { companyId: "company-1", externalId: "build-1", category: "build", title: "Build queued", summary: "Waiting" } });
    send({ jsonrpc: "2.0", id: "sps-2", result: { id: "inbox-1", externalId: "build-1" } });
    messages = await waitFor(3);
    assert.deepEqual(messages[2], { jsonrpc: "2.0", id: 1, result: { ok: true, supportedMethods: ["health", "shutdown"] } });
    send({ jsonrpc: "2.0", id: 2, method: "health" });
    messages = await waitFor(4);
    assert.deepEqual(messages[3], { jsonrpc: "2.0", id: 2, result: { status: "ok" } });
    send({ jsonrpc: "2.0", id: 3, method: "shutdown" });
    messages = await waitFor(5);
    assert.deepEqual(messages[4], { jsonrpc: "2.0", id: 3, result: { stopped: true } });
    const [code] = await exited;
    assert.equal(code, 0, stderr);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
