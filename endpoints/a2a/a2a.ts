/** A2A endpoint. Compiled TypeScript binary. It serves the Agent Card and
 *  JSON-RPC methods through the official A2A SDK, then answers with the local chat.
 */

import { writeSync } from "node:fs";
import {
  A2A_PROTOCOL_VERSION,
  type AgentCard,
} from "@a2a-js/sdk";
import {
  DefaultRequestHandler,
  JsonRpcTransportHandler,
  ServerCallContext,
  UnauthenticatedUser,
} from "@a2a-js/sdk/server";
import { DeskAgentExecutor } from "./executor";
import { addSkill, cardSkills, listSkills, setSkillActive } from "./skills";
import { FileTaskStore } from "./store";

const rpcUrl = process.env.DESK_A2A_URL ?? "http://127.0.0.1:8788/a2a";

async function currentCard(): Promise<AgentCard> {
  return {
    name: "gemma4",
    description: "Local everything-app agent. It answers through the local chat model and can use registered chat tools.",
    version: "0.1.0",
    supportedInterfaces: [
      {
        url: rpcUrl,
        protocolBinding: "JSONRPC",
        protocolVersion: A2A_PROTOCOL_VERSION,
      },
    ],
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extendedAgentCard: false,
    },
    defaultInputModes: ["text/plain", "image/png", "image/jpeg", "audio/wav", "audio/mpeg"],
    defaultOutputModes: ["text/plain"],
    skills: await cardSkills(),
  };
}

type Envelope = {
  action?: string;
  version?: string;
  rpc?: unknown;
  jsonrpc?: string;
  method?: string;
  id?: string;
  name?: string;
  description?: string;
};

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of Bun.stdin.stream()) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function writeLine(value: unknown): void {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(1, bytes, offset, bytes.length - offset);
  }
}

function partText(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  return parts.map((part) => {
    if (!part || typeof part !== "object") return "";
    const record = part as { text?: string };
    return typeof record.text === "string" ? record.text : "";
  }).join("");
}

const input = await readStdin();
let parsed: Envelope;
try {
  parsed = JSON.parse(input) as Envelope;
} catch {
  writeJson({ error: "request body must be JSON" });
  process.exit(1);
}

if (parsed.action === "skills") {
  writeJson({ skills: await listSkills() });
  process.exit(0);
}

if (parsed.action === "add_skill" || parsed.action === "activate_skill" || parsed.action === "deactivate_skill") {
  try {
    const skills = parsed.action === "add_skill"
      ? await addSkill(parsed)
      : await setSkillActive(parsed.id, parsed.action === "activate_skill");
    writeJson({ skills });
  } catch (error) {
    writeJson({ error: error instanceof Error ? error.message : "skill update failed" });
    process.exit(1);
  }
  process.exit(0);
}

if (parsed.action === "card") {
  writeJson(await currentCard());
  process.exit(0);
}

const rpcBody = parsed.action === "rpc" ? parsed.rpc : parsed;
const version = parsed.version || A2A_PROTOCOL_VERSION;
const handler = new DefaultRequestHandler(await currentCard(), new FileTaskStore(), new DeskAgentExecutor());
const transport = new JsonRpcTransportHandler(handler);
const context = new ServerCallContext({
  user: new UnauthenticatedUser(),
  requestedVersion: version,
});

const result = await transport.handle(rpcBody as Record<string, unknown>, context);
if (result && typeof result === "object" && Symbol.asyncIterator in result) {
  let contextId = "";
  let model = "gemma4";
  let tools = "";
  let reply = "";
  let failed = "";
  for await (const event of result as AsyncIterable<Record<string, unknown>>) {
    if (event.error) {
      const error = event.error as { message?: string };
      writeLine({ error: error.message || "Streaming failed." });
      process.exit(1);
    }
    const payload = event.result as {
      task?: { contextId?: string };
      artifactUpdate?: {
        contextId?: string;
        append?: boolean;
        lastChunk?: boolean;
        artifact?: { parts?: unknown };
      };
      statusUpdate?: {
        contextId?: string;
        status?: {
          state?: string;
          message?: { parts?: unknown; metadata?: { model?: string; tools?: string } };
        };
      };
    } | undefined;
    if (payload?.task?.contextId) contextId = payload.task.contextId;
    const update = payload?.artifactUpdate;
    if (update) {
      if (update.contextId) contextId = update.contextId;
      const text = partText(update.artifact?.parts);
      if (!update.lastChunk) {
        if (!update.append && text === "") writeLine({ reset: true });
        else if (text) writeLine({ delta: text });
      }
    }
    const status = payload?.statusUpdate;
    if (status?.contextId) contextId = status.contextId;
    const state = status?.status?.state;
    if (state === "TASK_STATE_COMPLETED") {
      reply = partText(status?.status?.message?.parts) || reply;
      model = status?.status?.message?.metadata?.model || model;
      tools = status?.status?.message?.metadata?.tools || tools;
    }
    if (state === "TASK_STATE_FAILED") {
      failed = partText(status?.status?.message?.parts) || "chat failed";
    }
  }
  if (failed) {
    writeLine({ error: failed });
    process.exit(1);
  }
  writeLine({
    done: true,
    reply: reply || "No reply",
    model,
    tools_used: tools ? tools.split(", ").filter(Boolean).map((name) => ({ name })) : [],
    contextId,
  });
  process.exit(0);
}
writeJson(result);
