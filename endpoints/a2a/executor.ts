/** Desk A2A executor. It turns an A2A message into a local chat turn. */

import {
  AgentEvent,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
  type ServerCallContext,
} from "@a2a-js/sdk/server";
import {
  Role,
  TaskState,
  type Artifact,
  type ListTasksRequest,
  type Message,
  type Part,
  type Task,
} from "@a2a-js/sdk";
import { skillActive } from "./skills";
import { FileTaskStore } from "./store";

const backendPort = process.env.DESK_BACKEND_PORT ?? "8787";

type ChatContent = string | Array<Record<string, string>>;
type ChatResult = { reply: string; model: string; tools: string };

export class DeskAgentExecutor implements AgentExecutor {
  private readonly cancelled = new Set<string>();

  cancelTask = async (taskId: string, _eventBus: ExecutionEventBus): Promise<void> => {
    this.cancelled.add(taskId);
  };

  execute = async (requestContext: RequestContext, eventBus: ExecutionEventBus): Promise<void> => {
    const taskId = requestContext.taskId;
    const contextId = requestContext.contextId;
    const userMessage = requestContext.userMessage;
    const existing = requestContext.task;
    const submitted: Task = existing ?? {
      id: taskId,
      contextId,
      status: {
        state: TaskState.TASK_STATE_SUBMITTED,
        timestamp: new Date().toISOString(),
      },
      artifacts: [],
      history: [userMessage],
    };
    eventBus.publish(AgentEvent.task(submitted));
    eventBus.publish(AgentEvent.statusUpdate({
      taskId,
      contextId,
      status: {
        state: TaskState.TASK_STATE_WORKING,
        timestamp: new Date().toISOString(),
      },
    }));

    try {
      if (this.cancelled.has(taskId)) {
        eventBus.publish(AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_CANCELED,
            timestamp: new Date().toISOString(),
          },
        }));
        return;
      }

      const artifactId = crypto.randomUUID();
      let streamed = false;
      const result = await askChat(requestContext.context, contextId, taskId, userMessage, (delta) => {
        eventBus.publish(AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact: {
            artifactId,
            name: "reply",
            description: "Local chat reply",
            parts: [textPart(delta)],
          },
          append: streamed,
          lastChunk: false,
        }));
        streamed = true;
      }, () => {
        eventBus.publish(AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact: {
            artifactId,
            name: "reply",
            description: "Local chat reply",
            parts: [textPart("")],
          },
          append: false,
          lastChunk: false,
        }));
        streamed = false;
      });
      if (this.cancelled.has(taskId)) {
        eventBus.publish(AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_CANCELED,
            timestamp: new Date().toISOString(),
          },
        }));
        return;
      }

      const agentMessage: Message = {
        role: Role.ROLE_AGENT,
        messageId: crypto.randomUUID(),
        parts: [textPart(result.reply)],
        taskId,
        contextId,
        metadata: {
          model: result.model,
          ...(result.tools ? { tools: result.tools } : {}),
        },
      };
      const artifact: Artifact = {
        artifactId,
        name: "reply",
        description: "Local chat reply",
        parts: agentMessage.parts,
      };
      eventBus.publish(AgentEvent.artifactUpdate({
        taskId,
        contextId,
        artifact,
        lastChunk: true,
        append: false,
      }));
      eventBus.publish(AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: {
          state: TaskState.TASK_STATE_COMPLETED,
          timestamp: new Date().toISOString(),
          message: agentMessage,
        },
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : "chat failed";
      eventBus.publish(AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: {
          state: TaskState.TASK_STATE_FAILED,
          timestamp: new Date().toISOString(),
          message: {
            role: Role.ROLE_AGENT,
            messageId: crypto.randomUUID(),
            parts: [textPart(message)],
            taskId,
            contextId,
          },
        },
      }));
    } finally {
      this.cancelled.delete(taskId);
      eventBus.finished();
    }
  };
}

async function askChat(
  context: ServerCallContext,
  contextId: string,
  currentTaskId: string,
  userMessage: Message,
  onDelta: (delta: string) => void,
  onReset: () => void,
): Promise<ChatResult> {
  const messages: Array<{ role: string; content: ChatContent }> = [];
  for (const item of await contextHistory(context, contextId, currentTaskId)) {
    const content = await contentFromMessage(item);
    if (content === "") continue;
    messages.push({
      role: isAgent(item.role) ? "assistant" : "user",
      content,
    });
  }
  const current = await contentFromMessage(userMessage);
  const mediaTurn = Array.isArray(current) && current.some((part) => part.type === "image" || part.type === "audio");
  if (mediaTurn) {
    if (!(await skillActive("media"))) throw new Error("Image and audio skill is off.");
  } else if (!(await skillActive("chat"))) {
    throw new Error("Chat skill is off.");
  }
  messages.push({ role: "user", content: current });
  const response = await fetch(`http://127.0.0.1:${backendPort}/tasks/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "chat", messages, stream: true }),
  });
  if (!response.body) {
    throw new Error(`chat returned ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let done: { reply?: string; error?: string; model?: string; tools_used?: Array<{ name?: string }> } | null = null;
  const takeLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let body: { delta?: string; reset?: boolean; done?: boolean; reply?: string; error?: string; model?: string; tools_used?: Array<{ name?: string }> };
    try {
      body = JSON.parse(trimmed) as typeof body;
    } catch {
      throw new Error(trimmed);
    }
    if (body.error && !body.done) throw new Error(body.error);
    if (typeof body.delta === "string") onDelta(body.delta);
    if (body.reset) onReset();
    if (body.done) done = body;
  };
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    pending += decoder.decode(chunk.value, { stream: true });
    let at = pending.indexOf("\n");
    while (at !== -1) {
      takeLine(pending.slice(0, at));
      pending = pending.slice(at + 1);
      at = pending.indexOf("\n");
    }
  }
  pending += decoder.decode();
  if (pending.trim()) takeLine(pending);
  if (!response.ok && !done) {
    throw new Error(`chat returned ${response.status}`);
  }
  if (!done) throw new Error("chat stream ended before the reply finished");
  const finished = done as { reply?: string; error?: string; model?: string; tools_used?: Array<{ name?: string }> };
  const tools = Array.isArray(finished.tools_used)
    ? finished.tools_used.map((tool) => tool?.name ?? "").filter(Boolean).join(", ")
    : "";
  return {
    reply: finished.reply ?? finished.error ?? "No reply",
    model: finished.model ?? "gemma4",
    tools,
  };
}

async function contextHistory(
  context: ServerCallContext,
  contextId: string,
  currentTaskId: string,
): Promise<Message[]> {
  const store = new FileTaskStore();
  const tasks: Task[] = [];
  let pageToken = "";
  for (let page = 0; page < 20; page += 1) {
    const listed = await store.list({
      contextId,
      pageSize: 100,
      pageToken,
      includeArtifacts: true,
    } as ListTasksRequest, context);
    tasks.push(...listed.tasks);
    if (!listed.nextPageToken) break;
    pageToken = listed.nextPageToken;
  }
  tasks.sort((left, right) => (left.status?.timestamp ?? "").localeCompare(right.status?.timestamp ?? ""));
  const messages: Message[] = [];
  for (const task of tasks) {
    if (task.id === currentTaskId) continue;
    for (const item of task.history ?? []) messages.push(item);
  }
  return messages;
}

function isAgent(role: Role | string | number): boolean {
  return role === Role.ROLE_AGENT || role === "ROLE_AGENT" || role === 2;
}

async function contentFromMessage(message: Message): Promise<ChatContent> {
  const parts: Array<Record<string, string>> = [];
  for (const part of message.parts ?? []) {
    const converted = await contentFromPart(part);
    if (!converted) continue;
    if (typeof converted === "string") {
      parts.push({ type: "text", text: converted });
    } else {
      parts.push(converted);
    }
  }
  if (parts.length === 0) return "";
  if (parts.length === 1 && parts[0].type === "text") return parts[0].text;
  return parts;
}

async function contentFromPart(part: Part): Promise<string | Record<string, string> | null> {
  const content = part.content;
  if (!content) return null;
  if (content.$case === "text") return content.value;
  if (content.$case === "data") return JSON.stringify(content.value);
  const mediaType = part.mediaType || "";
  const kind = mediaType.startsWith("audio/") ? "audio" : mediaType.startsWith("image/") ? "image" : null;
  if (!kind) {
    throw new Error(`unsupported media type ${mediaType || "unknown"}`);
  }
  if (content.$case === "url") {
    return kind === "image"
      ? { type: "image", image: content.value, mime: mediaType, filename: part.filename || "image" }
      : { type: "audio", audio: content.value, mime: mediaType, filename: part.filename || "audio" };
  }
  if (content.$case === "raw") {
    const stored = await storeMedia(kind, mediaType, part.filename || `${kind}.bin`, content.value);
    return kind === "image"
      ? { type: "image", image: stored.path, id: stored.id, mime: stored.mime, filename: stored.filename }
      : { type: "audio", audio: stored.path, id: stored.id, mime: stored.mime, filename: stored.filename };
  }
  return null;
}

async function storeMedia(
  kind: "image" | "audio",
  mime: string,
  filename: string,
  bytes: Buffer | Uint8Array | string,
): Promise<{ id: string; path: string; mime: string; filename: string }> {
  const data = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("base64");
  const response = await fetch(`http://127.0.0.1:${backendPort}/tasks/media`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "upload", kind, mime, filename, data }),
  });
  const text = await response.text();
  const body = JSON.parse(text) as { id?: string; path?: string; mime?: string; filename?: string; error?: string };
  if (!response.ok || !body.id || !body.path) {
    throw new Error(body.error || text.trim() || "media upload failed");
  }
  return { id: body.id, path: body.path, mime: body.mime || mime, filename: body.filename || filename };
}

function textPart(text: string): Part {
  return {
    content: { $case: "text", value: text },
    mediaType: "text/plain",
    filename: "",
  };
}
