import { createInterface } from "node:readline";

// A finite, local ACP peer. No native provider executable, account, file,
// credentials or network. The driver owns the process and its stdio pipes.
const sessionId = String(process.pid);
let active;
let model = "first";
const configOptions = () => [
  {
    id: "model",
    type: "select",
    name: "Model",
    category: "model",
    currentValue: model,
    options: ["first", "next"].map((value) => ({ name: value, value })),
  },
];
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case "initialize":
      send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
      break;
    case "session/new":
      if (params.mcpServers.length !== 0) throw new Error("Unexpected MCP");
      send({ id, result: { sessionId, configOptions: configOptions() } });
      break;
    case "session/set_config_option":
      model = params.value;
      send({ id, result: { configOptions: configOptions() } });
      break;
    case "session/prompt":
      if (model !== "next" || params.sessionId !== sessionId) throw new Error("Wrong assignment");
      active = id;
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "confirmed" },
          },
        },
      });
      if (params.prompt[0]?.text === "finish") {
        send({ id, result: { stopReason: "end_turn" } });
        send({ id, result: { stopReason: "end_turn" } });
      }
      break;
    case "session/cancel":
      send({ id: active, result: { stopReason: "cancelled" } });
      break;
    default:
      throw new Error("Unexpected operation");
  }
}
