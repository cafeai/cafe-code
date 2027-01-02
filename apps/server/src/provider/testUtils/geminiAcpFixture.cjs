// Synthetic Antigravity ACP peer. The test starts it through the ordinary
// native process boundary, with no provider profile or network access.
const { createInterface } = require("node:readline");
const version = process.env.CAFE_GEMINI_FIXTURE_NATIVE_VERSION ?? "1.5.11";
const args = process.argv.slice(2);
const privateHome = args.indexOf("--gemini_dir");
const loginArgIndex = args.indexOf("login");
if (privateHome >= 0 && loginArgIndex >= 0 && privateHome > loginArgIndex) {
  process.stderr.write("Error: flags provided but not defined: -gemini_dir\n");
  process.exit(2);
}
if (privateHome >= 0) {
  if (!args[privateHome + 1] || process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1") {
    process.exit(1);
  }
  args.splice(privateHome, 2);
}

if (args[0] === "--version") {
  console.log(`Antigravity CLI ${version}`);
  process.exit(0);
}
if (args.includes("--print")) {
  const output = args.indexOf("--output-format");
  if (!args.includes("/usage") || output < 0 || args[output + 1] !== "json") {
    process.exit(1);
  }
  const usageErrorMessage = process.env.CAFE_GEMINI_FIXTURE_USAGE_ERROR_MESSAGE;
  if (usageErrorMessage !== undefined) {
    process.stderr.write(`error: ${usageErrorMessage}\n`);
    console.log(
      JSON.stringify({
        conversation_id: "",
        status: "ERROR",
        response: "",
        error: usageErrorMessage,
        duration_seconds: 0,
        num_turns: 0,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cache_read_tokens: 0,
          total_tokens: 0,
        },
        finished_reason: "error",
      }),
    );
    process.exit(1);
  }
  // A representative native structured slash-command reply. Never read a
  // real profile, run a model prompt or expose actual account metadata.
  console.log(
    JSON.stringify({
      status: "SUCCESS",
      conversation_id: "",
      num_turns: 0,
      usage: { total_tokens: 0 },
      command: {
        name: process.env.CAFE_GEMINI_FIXTURE_REPLY_COMMAND ?? "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: Number(process.env.CAFE_GEMINI_FIXTURE_QUOTA_FRACTION ?? 0.4),
                  reset_time: "2026-11-21T07:00:00Z",
                },
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0.75,
                  reset_time: "2026-11-24T22:16:37Z",
                },
              ],
            },
            {
              name: "Claude and GPT Models",
              buckets: [
                {
                  id: "3p-5h",
                  window: "5h",
                  remaining_fraction: 0.15,
                  reset_time: "2026-11-21T08:00:00Z",
                },
                {
                  id: "3p-weekly",
                  window: "weekly",
                  disabled: true,
                  remaining_fraction: 0,
                  reset_time: "2026-11-25T06:00:00Z",
                },
              ],
            },
          ],
        },
      },
    }),
  );
  process.exit(0);
}
let loginArgs = args;
if (loginArgs[0] === "--log-file") {
  if (!loginArgs[1]) process.exit(1);
  loginArgs = loginArgs.slice(2);
}
if (loginArgs[0] === "login" && loginArgs[1] === "--status" && loginArgs.length === 2) {
  const customStdout = process.env.CAFE_GEMINI_FIXTURE_LOGIN_STATUS_STDOUT;
  const customStderr = process.env.CAFE_GEMINI_FIXTURE_LOGIN_STATUS_STDERR;
  const customExit = process.env.CAFE_GEMINI_FIXTURE_LOGIN_STATUS_EXIT_CODE;
  if (customStdout !== undefined || customStderr !== undefined || customExit !== undefined) {
    if (customStdout) process.stdout.write(customStdout);
    if (customStderr) process.stderr.write(customStderr);
    process.exit(customExit !== undefined ? Number(customExit) : 0);
  }
  const email = process.env.CAFE_GEMINI_FIXTURE_ACCOUNT_EMAIL;
  if (email) {
    process.stdout.write(`Signed in as ${email} (Google OAuth).\n`);
    process.exit(0);
  }
  process.stderr.write("Error: not signed in; run 'agy login' to sign in\n");
  process.exit(1);
}
if (
  args[0] !== "acp" ||
  (args.length !== 1 &&
    !(args.length === 2 && args[1] === "--dangerously-skip-permissions") &&
    !(args.length === 2 && args[1] === "--login"))
) {
  process.exit(1);
}
if (args[1] === "--login") {
  const oauthUrl =
    process.env.CAFE_GEMINI_FIXTURE_LOGIN_URL ??
    "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=fixture.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=fixture-state";
  process.stdout.write(
    `Open this link in a browser to log in with Google:\n\n  ${oauthUrl}\n\nThen paste the authorization code:\n`,
  );
  createInterface({ input: process.stdin }).once("line", (line) => {
    const trimmed = line.trim();
    if (trimmed === "verify-code") {
      process.stderr.write(
        "Verify your account to continue. https://accounts.google.com/v3/signin/challenge/verify?continue=https%3A%2F%2Fantigravity.google\n",
      );
      process.exit(1);
    }
    if (trimmed === "valid-code") {
      process.stdout.write("Logged in.\n");
      process.exit(0);
    }
    process.stderr.write("couldn't log in: invalid_grant\n");
    process.exit(1);
  });
  return;
}

const expectManagementMcp = process.env.CAFE_GEMINI_FIXTURE_EXPECT_MANAGEMENT_MCP === "true";
function validateMcpServers(servers, generation) {
  if (!Array.isArray(servers) || servers.length !== (expectManagementMcp ? 1 : 0)) process.exit(1);
  if (!expectManagementMcp) return;
  const [bridge] = servers;
  if (
    bridge.name !== `cafe-code-fixture-${generation}` ||
    bridge.command !== process.execPath ||
    bridge.args?.length !== 2 ||
    bridge.args[0] !== `fixture-bridge-${generation}` ||
    bridge.args[1] !== `fixture-connection-${generation}` ||
    bridge.env?.length !== 1 ||
    bridge.env[0].name !== "ELECTRON_RUN_AS_NODE" ||
    bridge.env[0].value !== "1" ||
    bridge.headers !== undefined
  ) {
    process.exit(1);
  }
}

const sessionId =
  process.env.CAFE_GEMINI_FIXTURE_WORKFLOW_SESSION ??
  process.env.CAFE_GEMINI_FIXTURE_SUBAGENT_SESSION ??
  "gemini-fixture-session";
const contextSamples = process.env.CAFE_GEMINI_FIXTURE_CONTEXT_SAMPLES === "true";
let resumed = false;
let mode = "auto";
let effort = contextSamples ? "low" : "high";
let permissionPromptId;
let questionPromptId;
let nextEchoQuestion = 0;
const echoQuestionIds = new Set();
let steeringRootId;
let steeringFollowUpId;
let steeringSecondFollowUpId;
let steeringCompleted = false;
let backgroundWorkflowPromptCount = 0;
let clientAdvertisedFormElicitation = false;
let lastSystemPromptAppend = null;
const initialUsage = {
  inputTokens: 9_230,
  outputTokens: 509,
  thoughtTokens: 393,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  totalTokens: 9_739,
};
const continuedUsage = {
  inputTokens: 2_666,
  outputTokens: 29,
  thoughtTokens: 27,
  cachedReadTokens: 7_173,
  cachedWriteTokens: 0,
  totalTokens: 9_868,
};
const options = (id, category, currentValue, values) => ({
  id,
  name: category,
  category,
  type: "select",
  currentValue,
  options: values.map((value) => ({ value, name: value })),
});
const config = () => [
  options("native-permissions", "mode", mode, ["default", "auto"]),
  options("native-model", "model", "gemini-4-neon", ["gemini-4-neon"]),
  options("native-thinking", "thought_level", effort, ["low", "high"]),
];
const write = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const result = (id, value) => write({ id, result: value });
const update = (message, owner = sessionId) =>
  write({ method: "session/update", params: { sessionId: owner, update: message } });
const contextUsage = (used, owner = sessionId, replay = false) =>
  write({
    method: "session/update",
    params: {
      sessionId: owner,
      ...(replay ? { _meta: { isReplay: true } } : {}),
      update: { sessionUpdate: "usage_update", used, size: 1_000 },
    },
  });
const text = (value, owner, messageId) =>
  update(
    {
      sessionUpdate: "agent_message_chunk",
      ...(messageId ? { messageId } : {}),
      content: { type: "text", text: value },
    },
    owner,
  );
const subagentSpec = (role) => ({
  Role: role,
  TypeName: "self",
  Prompt: "Review the fixture.",
  Model: "gemini-4-neon",
  Workspace: "inherit",
});
const invokeSubagent = (toolCallId, rawInput, owner = sessionId) => {
  update(
    {
      sessionUpdate: "tool_call",
      toolCallId,
      title: "Run invoke_subagent",
      kind: "other",
      status: "in_progress",
      rawInput,
    },
    owner,
  );
  update(
    {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      rawOutput: "Launch background agent",
    },
    owner,
  );
};
const requestPermission = (
  id,
  rawInput = {
    CommandLine: "ls",
    WaitMsBeforeAsync: 5000,
    toolSummary: "List the fixture directory",
  },
  title = "ls",
) =>
  write({
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: {
        toolCallId: id,
        title,
        kind: "execute",
        rawInput,
      },
      options: [
        { optionId: "fixture-once", kind: "allow_once", name: "Allow once" },
        { optionId: "fixture-always", kind: "allow_always", name: "Always allow" },
        { optionId: "fixture-reject", kind: "reject_once", name: "Reject once" },
      ],
    },
  });

const requestQuestion = (id) =>
  write({
    id,
    method: "elicitation/create",
    params: {
      sessionId,
      toolCallId: id,
      mode: "form",
      message: "The agent has 2 questions.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Color?",
            oneOf: [
              { const: "1", title: "Red" },
              { const: "2", title: "Blue" },
            ],
          },
          q1_other: {
            type: "string",
            title: "Other",
            description: "Optional free-form answer to: Color?",
          },
          q2: {
            type: "array",
            title: "Fruits?",
            items: {
              anyOf: [
                { const: "1", title: "Apple" },
                { const: "2", title: "Banana" },
                { const: "3", title: "Pear" },
              ],
            },
          },
          q2_other: {
            type: "string",
            title: "Other",
            description: "Optional free-form answer to: Fruits?",
          },
        },
      },
    },
  });

const requestRequiredQuestion = (id) =>
  write({
    id,
    method: "elicitation/create",
    params: {
      sessionId,
      toolCallId: id,
      mode: "form",
      message: "The agent has 2 required questions.",
      requestedSchema: {
        type: "object",
        required: ["q1"],
        properties: {
          q1: {
            type: "string",
            title: "Color?",
            oneOf: [
              { const: "1", title: "Red" },
              { const: "2", title: "Blue" },
            ],
          },
          q2: {
            type: "array",
            title: "Fruits?",
            items: {
              anyOf: [
                { const: "1", title: "Apple" },
                { const: "2", title: "Banana" },
              ],
            },
          },
        },
      },
    },
  });

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result: clientResult } = JSON.parse(line);
  if (echoQuestionIds.has(id) && clientResult) {
    echoQuestionIds.delete(id);
    text(JSON.stringify(clientResult));
    result(questionPromptId, { stopReason: "end_turn", usage: initialUsage });
    return;
  }
  if (id === "fixture-question" && clientResult) {
    const expectedOther = process.env.CAFE_GEMINI_FIXTURE_QUESTION_EXPECTED_Q1_OTHER ?? "Purple";
    if (
      clientResult.action !== "accept" ||
      clientResult.content?.q1_other !== expectedOther ||
      JSON.stringify(clientResult.content?.q2) !== JSON.stringify(["1", "3"])
    ) {
      process.exit(1);
    }
    text(`Received ${clientResult.content?.q1_other} and Apple, Pear.`);
    result(questionPromptId, { stopReason: "end_turn", usage: initialUsage });
    return;
  }
  // Advance only on an actual cancellation from the stdio client. These
  // requests must never acquire the later valid command's one-time consent.
  if (id === "fixture-title-only" && clientResult) {
    if (clientResult.outcome?.outcome !== "cancelled") process.exit(1);
    requestPermission("fixture-conflict", { command: "ls", CommandLine: "pwd" });
    return;
  }
  if (id === "fixture-conflict" && clientResult) {
    if (clientResult.outcome?.outcome !== "cancelled") process.exit(1);
    requestPermission("fixture-approval", {
      CommandLine: "\ufeffls\u202e\n",
      WaitMsBeforeAsync: 5000,
      toolSummary: "Private fixture metadata",
    });
    return;
  }
  if (id === "fixture-approval" && clientResult) {
    if (clientResult.outcome?.optionId !== "fixture-once") process.exit(1);
    text(`Using ${effort} effort and one-time approval.`);
    update({ sessionUpdate: "usage_update", used: 23, size: 1_000 });
    result(permissionPromptId, { stopReason: "end_turn", usage: initialUsage });
    return;
  }
  if (id === "fixture-steering-approval" && clientResult) {
    if (clientResult.outcome?.optionId !== "fixture-once") process.exit(1);
    steeringCompleted = true;
    result(steeringSecondFollowUpId ?? steeringFollowUpId, {
      stopReason: "end_turn",
      usage: continuedUsage,
    });
    return;
  }

  switch (method) {
    case "initialize":
      clientAdvertisedFormElicitation = Boolean(params?.clientCapabilities?.elicitation?.form);
      result(id, {
        protocolVersion: 1,
        agentInfo: {
          name: version === "1.6.1" ? "Antigravity ACP Server" : "antigravity-acp",
          version,
        },
        agentCapabilities: {
          sessionCapabilities: { resume: {} },
          ...(process.env.CAFE_GEMINI_FIXTURE_SUPPORTS_IMAGES === "true"
            ? { promptCapabilities: { image: true } }
            : {}),
          ...(process.env.CAFE_GEMINI_FIXTURE_SUPPORTS_SYSTEM_PROMPT_APPEND === "true"
            ? { _meta: { antigravity: { systemPrompt: { append: true } } } }
            : {}),
        },
        authMethods: [],
      });
      break;
    case "session/new": {
      lastSystemPromptAppend = params?._meta?.antigravity?.systemPrompt?.append ?? null;
      validateMcpServers(params.mcpServers, 1);
      const errorCode = process.env.CAFE_GEMINI_FIXTURE_CATALOG_ERROR_CODE;
      if (errorCode !== undefined) {
        write({
          id,
          error: {
            code: Number(errorCode),
            message:
              process.env.CAFE_GEMINI_FIXTURE_CATALOG_ERROR_MESSAGE ?? "Fixture catalog error",
          },
        });
        break;
      }
      if (contextSamples) {
        // Antigravity may publish context before its setup acknowledgement.
        contextUsage(0);
        contextUsage(999, "foreign-session");
        contextUsage(998, sessionId, true);
      }
      if (process.env.CAFE_GEMINI_FIXTURE_COMMANDS === "true") {
        // Publish before session/new settles, including a child update
        // that must not be confused with the root's command catalogue.
        update({
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "compact", description: "Compact context" },
            { name: "usage", description: "Usage" },
            { name: "login", description: "Login" },
          ],
        });
        update(
          { sessionUpdate: "available_commands_update", availableCommands: [] },
          "foreign-session",
        );
      }
      const tierName = process.env.CAFE_GEMINI_FIXTURE_TIER_NAME;
      result(id, {
        sessionId,
        configOptions: config(),
        ...(tierName !== undefined
          ? {
              _meta: {
                antigravity: {
                  tier: { name: tierName, id: "fixture-tier", upgradeUri: "" },
                },
              },
            }
          : {}),
      });
      break;
    }
    case "session/resume":
      if (params.sessionId !== sessionId) process.exit(1);
      lastSystemPromptAppend = params?._meta?.antigravity?.systemPrompt?.append ?? null;
      validateMcpServers(params.mcpServers, 2);
      resumed = true;
      result(id, { configOptions: config() });
      break;
    case "session/load":
      if (params.sessionId !== sessionId) process.exit(1);
      lastSystemPromptAppend = params?._meta?.antigravity?.systemPrompt?.append ?? null;
      validateMcpServers(params.mcpServers, 2);
      resumed = true;
      result(id, { configOptions: config() });
      break;
    case "session/set_config_option":
      if (params.sessionId !== sessionId) process.exit(1);
      if (params.configId === "native-permissions" && params.value === "default") {
        mode = "default";
      } else if (params.configId === "native-thinking" && mode === "default") {
        effort = params.value;
        if (contextSamples && effort === "high") contextUsage(8);
        // The next native config request gives the fixture a deterministic
        // idle window on the same child following the first foreground turn.
        if (steeringCompleted && effort === "high") {
          text("Background task finished.", sessionId, "fixture-detached-reply");
        }
      } else {
        process.exit(1);
      }
      result(id, { configOptions: config() });
      break;
    case "session/prompt":
      if (params.sessionId !== sessionId || mode !== "default") process.exit(1);
      if (process.env.CAFE_GEMINI_FIXTURE_SUBAGENT_SESSION) {
        switch (params.prompt[0]?.text) {
          case "Delegate the review": {
            const batch = { Subagents: [subagentSpec("Reviewer"), subagentSpec("Verifier")] };
            invokeSubagent("call_7", subagentSpec("Foreign reviewer"), "foreign-session");
            update({
              sessionUpdate: "tool_call",
              toolCallId: "call_8",
              title: "Run manage_task",
              kind: "other",
              status: "in_progress",
              rawInput: { Action: "list" },
            });
            update({
              sessionUpdate: "tool_call_update",
              toolCallId: "call_8",
              status: "completed",
            });
            invokeSubagent("call_9", batch);
            invokeSubagent("call_9", batch);
            break;
          }
          case "Review in the resumed session":
            invokeSubagent("call_11", subagentSpec("Release reviewer"));
            break;
          case "Inspect while the agents work":
            permissionPromptId = id;
            requestPermission("fixture-approval");
            return;
          default:
            process.exit(1);
        }
        result(id, { stopReason: "end_turn" });
        return;
      }
      if (process.env.CAFE_GEMINI_FIXTURE_ECHO_SYSTEM_PROMPT_APPEND === "true") {
        text(
          JSON.stringify({
            systemPromptAppend: lastSystemPromptAppend,
            prompt: params.prompt,
          }),
        );
        result(id, { stopReason: "end_turn" });
        return;
      }
      if (process.env.CAFE_GEMINI_FIXTURE_WORKFLOW_SESSION) {
        switch (params.prompt[0]?.text) {
          case "Launch background workflow":
            update({
              sessionUpdate: "tool_call",
              toolCallId: "call_wf_1",
              title: "Run run_workflow",
              kind: "other",
              status: "in_progress",
              rawInput: { Description: "Audit sections" },
            });
            break;
          case "Launch workflow before settle":
            update({
              sessionUpdate: "tool_call",
              toolCallId: "call_wf_2",
              title: "Run run_workflow",
              kind: "other",
              status: "in_progress",
              rawInput: { Description: "Pre-settle workflow" },
            });
            permissionPromptId = id;
            requestPermission("fixture-approval");
            return;
          case "Complete workflows":
            update({
              sessionUpdate: "tool_call_update",
              toolCallId: "call_wf_1",
              status: "completed",
            });
            update({
              sessionUpdate: "tool_call_update",
              toolCallId: "call_wf_2",
              status: "completed",
            });
            break;
          default:
            process.exit(1);
        }
        result(id, { stopReason: "end_turn" });
        return;
      }
      if (resumed) {
        text("Resumed foreground turn is running.");
        return;
      }
      const input = params.prompt[0]?.text;
      if (input === "/compact" && process.env.CAFE_GEMINI_FIXTURE_COMMANDS === "true") {
        text("Context is already small.");
        update({ sessionUpdate: "available_commands_update", availableCommands: [] });
        result(id, { stopReason: "end_turn" });
        return;
      }
      if (process.env.CAFE_GEMINI_FIXTURE_ECHO_PROMPT === "true") {
        // Return the actual native request so the adapter regression observes
        // the real stdio boundary, including every content block. The fixture
        // has no image capability and never opens a provider profile or model.
        text(JSON.stringify(params.prompt));
        result(id, { stopReason: "end_turn" });
        return;
      }
      if (input === "Stream while a command runs") {
        const toolCallId = "fixture-streaming-command";
        text("I’ll check the pull request.");
        update({
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Run command",
          kind: "execute",
          status: "in_progress",
        });
        text("Merged [PR #110](https://example.test/owner");
        update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
        text("/repo");
        update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
        text("/pull/110). Verified.");
        result(id, { stopReason: "end_turn" });
        return;
      }
      if (process.env.CAFE_GEMINI_FIXTURE_BACKGROUND_WORKFLOW === "true") {
        backgroundWorkflowPromptCount += 1;
        if (backgroundWorkflowPromptCount === 1) {
          // The observed native failure leaves a workflow in progress when
          // the root prompt ends, without a subsequent idle tool update. The
          // pending and already-finished controls cannot establish live work.
          for (const [toolCallId, status] of [
            ["fixture-workflow-running", "in_progress"],
            ["fixture-workflow-pending", "pending"],
            ["fixture-workflow-finished", "in_progress"],
          ]) {
            if (
              status === "pending" &&
              process.env.CAFE_GEMINI_FIXTURE_ONLY_RUNNING_WORKFLOW === "true"
            )
              continue;
            update({
              sessionUpdate: "tool_call",
              toolCallId,
              title: "Run workflow",
              kind: "other",
              status,
            });
          }
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "fixture-workflow-finished",
            status: "completed",
          });
          result(id, { stopReason: "end_turn" });
          return;
        }
        if (backgroundWorkflowPromptCount === 2) {
          // Its next explicit terminal still names the old tool while a new
          // foreground prompt owns the conversation. A duplicate cannot mint a
          // second terminal or attach this old work to the new turn.
          for (let repeat = 0; repeat < 2; repeat += 1) {
            update({
              sessionUpdate: "tool_call_update",
              toolCallId: "fixture-workflow-running",
              status: "completed",
            });
          }
          result(id, { stopReason: "end_turn" });
          return;
        }
        process.exit(1);
      }
      if (input === "Change native model" || input === "Change native effort") {
        // Leave the original RPC open. The following text is an ordered
        // barrier so the test never has to sleep or race a config event.
        const configOptions = config();
        if (input === "Change native model") {
          configOptions[1] = options("native-model", "model", "gemini-4-carbon", [
            "gemini-4-carbon",
          ]);
        } else {
          configOptions[2] = options("native-thinking", "thought_level", "high", ["low", "high"]);
        }
        update({ sessionUpdate: "config_option_update", configOptions });
        text("Native configuration changed.");
        return;
      }
      if (input === "Start the steering fixture" && steeringRootId === undefined) {
        steeringRootId = id;
        text("Initial foreground output.");
        return;
      }
      if (input === "Settle before replying" && steeringRootId !== undefined) {
        // A follow-up RPC can finish immediately while the original RPC
        // carries on streaming. Neither chunk identifies its originating RPC.
        result(id, { stopReason: "end_turn", usage: continuedUsage });
        text("Here is the ");
        text("updated plan.");
        result(steeringRootId, { stopReason: "end_turn", usage: initialUsage });
        return;
      }
      if (
        input === "Deliver this follow-up" &&
        steeringRootId !== undefined &&
        steeringFollowUpId === undefined
      ) {
        steeringFollowUpId = id;
        // Native Antigravity may finish the original RPC before producing
        // follow-up output. The second RPC keeps the foreground turn alive.
        result(steeringRootId, { stopReason: "cancelled", usage: initialUsage });
        text("Follow-up reached the agent.");
        return;
      }
      if (
        input === "Deliver a second follow-up" &&
        steeringFollowUpId !== undefined &&
        steeringSecondFollowUpId === undefined
      ) {
        steeringSecondFollowUpId = id;
        result(steeringFollowUpId, { stopReason: "cancelled", usage: initialUsage });
        text("Second follow-up reached the agent.");
        requestPermission("fixture-steering-approval");
        return;
      }
      if (input === "Start the next foreground" && steeringCompleted) {
        result(id, {
          stopReason: "end_turn",
          usage: { ...continuedUsage, cachedWriteTokens: 1 },
        });
        return;
      }
      if (input === "Ask structured questions") {
        if (!clientAdvertisedFormElicitation) process.exit(1);
        questionPromptId = id;
        update({
          sessionUpdate: "tool_call",
          toolCallId: "fixture-question",
          title: "Run ask_question",
          kind: "other",
          status: "in_progress",
        });
        requestQuestion("fixture-question");
        return;
      }
      if (input === "Ask optional questions (echo)") {
        if (!clientAdvertisedFormElicitation) process.exit(1);
        questionPromptId = id;
        const qid = `fixture-question-optional-${++nextEchoQuestion}`;
        echoQuestionIds.add(qid);
        update({
          sessionUpdate: "tool_call",
          toolCallId: qid,
          title: "Run ask_question",
          kind: "other",
          status: "in_progress",
        });
        requestQuestion(qid);
        return;
      }
      if (input === "Ask required questions (echo)") {
        if (!clientAdvertisedFormElicitation) process.exit(1);
        questionPromptId = id;
        const qid = `fixture-question-required-${++nextEchoQuestion}`;
        echoQuestionIds.add(qid);
        update({
          sessionUpdate: "tool_call",
          toolCallId: qid,
          title: "Run ask_question",
          kind: "other",
          status: "in_progress",
        });
        requestRequiredQuestion(qid);
        return;
      }
      if (input === "Check execution approvals") {
        permissionPromptId = id;
        requestPermission("fixture-title-only", {}, "Run `ls`");
        return;
      }
      if (input !== "Hello Gemini") process.exit(1);
      permissionPromptId = id;
      text("Foreign conversation", "foreign-session");
      requestPermission("fixture-approval");
      break;
    case "session/cancel":
      if (params.sessionId !== sessionId) process.exit(1);
      break;
    default:
      write({ id, error: { code: -32601, message: "Unexpected fixture method" } });
  }
});
