/** Chat page. It talks to the local A2A agent. The agent uses the local model. */

import { useEffect, useRef, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

function newId(): string {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}


type MediaKind = "image" | "audio" | "video" | "file";
type ConsumeMode = "native" | "markitdown";

type MediaItem = {
  id: string;
  kind: MediaKind;
  mime: string;
  filename: string;
  path: string;
  preview: string;
  mode?: ConsumeMode;
  markdown?: string;
  error?: string;
  converting?: boolean;
};

type ChatMessage = {
  role: "user" | "assistant";
  text: string;
  media: MediaItem[];
  model?: string;
  tools?: string;
};

type Conversation = {
  contextId: string;
  title: string;
  updated: string;
  messages: ChatMessage[];
};

type WirePart = {
  text?: string;
  raw?: string;
  url?: string;
  mediaType?: string;
  filename?: string;
  metadata?: { id?: string; kind?: string; consume?: string; filename?: string };
};

type WireMessage = {
  role?: string | number;
  parts?: WirePart[];
  metadata?: { model?: string; tools?: string };
};

type WireTask = {
  id?: string;
  contextId?: string;
  status?: { timestamp?: string; message?: WireMessage };
  history?: WireMessage[];
  artifacts?: Array<{ parts?: WirePart[] }>;
};

type RpcBody = {
  result?: {
    task?: WireTask;
    tasks?: WireTask[];
    nextPageToken?: string;
  };
  error?: { message?: string };
};

type RegisteredTool = {
  name: string;
  endpoint: string;
  description?: string;
  parameters?: unknown;
  archived?: boolean;
};

type ToolList = {
  tools?: RegisteredTool[];
};

type EndpointSummary = {
  id: string;
  name: string;
  schema?: unknown;
};

type SkillRecord = {
  id: string;
  name: string;
  description: string;
  active: boolean;
  bytes?: number;
  markdown?: string;
};

function skillSlug(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/g, "");
}

function skillNameFromMarkdown(markdown: string): string {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\n---/);
  if (!match) return "";
  const line = match[1].split(/\r?\n/).find((item) => item.startsWith("name:"));
  if (!line) return "";
  return line.slice(5).trim().replace(/^["']|["']$/g, "");
}

const skillTemplate = `---
name: 
description: When to use this skill.
---

# Steps

1. 
`;

type SkillList = {
  skills?: SkillRecord[];
  error?: string;
};

type SettingsTab = "tools" | "skills" | "model" | "rag";

type InferSettings = {
  model?: string;
  name?: string;
  context?: number;
  saved?: number;
  max?: number;
  min?: number;
  max_tokens?: number;
  temperature?: number;
  top_k?: number;
  top_p?: number;
  seed?: number;
  batch?: number;
  threads?: number;
  thinking?: boolean;
  vision?: boolean;
  audio?: boolean;
  error?: string;
};

type ModelInfo = {
  id: string;
  name?: string;
  description?: string;
  architecture?: string;
  parameters?: number;
  quantization?: string;
  context_max?: number;
  vision?: boolean;
  audio?: boolean;
  tools?: boolean;
  thinking?: boolean;
  active?: boolean;
  error?: string;
};

type ModelList = {
  models?: ModelInfo[];
  active?: string;
  error?: string;
};

const ragToolParameters = {
  type: "object",
  required: ["query"],
  properties: {
    query: { type: "string", description: "Words or a question to match against indexed documents" },
  },
};

const ragToolDescription = "Search indexed local documents and return the closest passages. Call this when the user asks about a file or note that is not already in the conversation.";

type RagError = { path?: string; error?: string };

type RagSettings = {
  folder?: string;
  include_uploads?: boolean;
  passage_words?: number;
  overlap_words?: number;
  join_words?: number;
  limit?: number;
  stemming?: boolean;
  files?: number;
  passages?: number;
  indexed_at?: string;
  stale?: boolean;
  errors?: RagError[];
  error?: string;
};

type MediaRecord = {
  id?: string;
  kind?: MediaKind;
  mime?: string;
  filename?: string;
  path?: string;
  size?: number;
  data?: string;
  error?: string;
};

type MarkitdownRecord = {
  markdown?: string;
  filename?: string;
  error?: string;
};

const maxUploadBytes = 75 * 1024 * 1024;

export function Chatbot() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [contextId, setContextId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<MediaItem[]>([]);
  const [tools, setTools] = useState<RegisteredTool[]>([]);
  const [toolsError, setToolsError] = useState("");
  const [toolName, setToolName] = useState("");
  const [toolEndpoint, setToolEndpoint] = useState("");
  const [toolDescription, setToolDescription] = useState("");
  const [toolSchema, setToolSchema] = useState("");
  const [editingTool, setEditingTool] = useState<string | null>(null);
  const [endpoints, setEndpoints] = useState<EndpointSummary[]>([]);
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [skillId, setSkillId] = useState("");
  const [skillMarkdown, setSkillMarkdown] = useState(skillTemplate);
  const [editingSkill, setEditingSkill] = useState<string | null>(null);
  const [toolQuery, setToolQuery] = useState("");
  const [archivedQuery, setArchivedQuery] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("tools");
  const [settingsStatus, setSettingsStatus] = useState("");
  const [contextDraft, setContextDraft] = useState("");
  const [contextRunning, setContextRunning] = useState<number | null>(null);
  const [contextMax, setContextMax] = useState<number | null>(null);
  const [contextMin, setContextMin] = useState<number | null>(null);
  const [contextBusy, setContextBusy] = useState(false);
  const [modelName, setModelName] = useState("gemma4");
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [maxTokensDraft, setMaxTokensDraft] = useState("4096");
  const [temperatureDraft, setTemperatureDraft] = useState("1");
  const [topKDraft, setTopKDraft] = useState("64");
  const [topPDraft, setTopPDraft] = useState("0.95");
  const [seedDraft, setSeedDraft] = useState("4294967295");
  const [batchDraft, setBatchDraft] = useState("512");
  const [threadsDraft, setThreadsDraft] = useState("0");
  const [thinkingDraft, setThinkingDraft] = useState(false);
  const [visionDraft, setVisionDraft] = useState(true);
  const [audioDraft, setAudioDraft] = useState(true);
  const [ragFolder, setRagFolder] = useState("");
  const [ragUploads, setRagUploads] = useState(false);
  const [ragPassage, setRagPassage] = useState("400");
  const [ragOverlap, setRagOverlap] = useState("40");
  const [ragJoin, setRagJoin] = useState("40");
  const [ragLimit, setRagLimit] = useState("4");
  const [ragStemming, setRagStemming] = useState(false);
  const [ragInfo, setRagInfo] = useState<RagSettings | null>(null);
  const [ragBusy, setRagBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const threadEnd = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    void loadConversations();
    void refreshTools();
    void refreshSkills();
    void refreshEndpoints();
    void refreshRag();
    void refreshContext();
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setSettingsOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen]);

  useEffect(() => {
    threadEnd.current?.scrollIntoView({ block: "end" });
  }, [messages, busy]);

  function openConversation(next: Conversation | null) {
    revokePreviews(attachments);
    setContextId(next?.contextId ?? null);
    setMessages(next?.messages ?? []);
    setAttachments([]);
    setDraft("");
    setStatus("");
    setNavOpen(false);
    if (next) void hydrateMedia(next.messages);
  }

  async function loadConversations(selectId?: string) {
    try {
      const tasks = await listAllTasks();
      const next = groupConversations(tasks);
      setConversations(next);
      if (selectId) {
        const match = next.find((item) => item.contextId === selectId);
        if (match) {
          setContextId(match.contextId);
          setMessages(match.messages);
          void hydrateMedia(match.messages);
        }
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not load conversations");
    }
  }

  async function hydrateMedia(next: ChatMessage[]) {
    const missing = next.flatMap((message) => message.media.filter((item) => item.id && !item.preview));
    if (missing.length === 0) return;
    const loaded = new Map<string, string>();
    for (const item of missing) {
      if (loaded.has(item.id)) continue;
      try {
        const media = await postTask("media", { action: "get", id: item.id }) as MediaRecord;
        if (media.data && media.mime) loaded.set(item.id, `data:${media.mime};base64,${media.data}`);
      } catch {
        loaded.set(item.id, "");
      }
    }
    setMessages((current) => current.map((message) => ({
      ...message,
      media: message.media.map((item) => item.preview || !loaded.has(item.id)
        ? item
        : { ...item, preview: loaded.get(item.id) ?? "" }),
    })));
  }

  async function refreshTools() {
    try {
      const body = await postTask("chat", { action: "tools" }) as ToolList;
      setTools(body.tools ?? []);
      setToolsError("");
    } catch (error) {
      setTools([]);
      setToolsError(error instanceof Error ? error.message : "Could not list tools");
    }
  }

  async function refreshEndpoints() {
    try {
      const response = await fetch("/tasks");
      const text = await response.text();
      const body = JSON.parse(text) as EndpointSummary[] | { error?: string };
      if (!response.ok || !Array.isArray(body)) {
        throw new Error(!Array.isArray(body) && body.error ? body.error : "Could not list endpoints");
      }
      setEndpoints(body);
    } catch (error) {
      setEndpoints([]);
      setSettingsStatus(error instanceof Error ? error.message : "Could not list endpoints");
    }
  }

  async function refreshSkills() {
    try {
      const body = await postTask("skills", { action: "list" }) as SkillList;
      setSkills(body.skills ?? []);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not list skills");
    }
  }

  function applyModelSettings(body: InferSettings) {
    if (typeof body.name === "string" && body.name) setModelName(body.name);
    else if (typeof body.model === "string" && body.model) setModelName(body.model);
    if (typeof body.context === "number") {
      setContextRunning(body.context);
      setContextDraft(String(body.saved ?? body.context));
    }
    if (typeof body.max === "number") setContextMax(body.max);
    if (typeof body.min === "number") setContextMin(body.min);
    if (typeof body.max_tokens === "number") setMaxTokensDraft(String(body.max_tokens));
    if (typeof body.temperature === "number") setTemperatureDraft(String(body.temperature));
    if (typeof body.top_k === "number") setTopKDraft(String(body.top_k));
    if (typeof body.top_p === "number") setTopPDraft(String(body.top_p));
    if (typeof body.seed === "number") setSeedDraft(String(body.seed));
    if (typeof body.batch === "number") setBatchDraft(String(body.batch));
    if (typeof body.threads === "number") setThreadsDraft(String(body.threads));
    if (typeof body.thinking === "boolean") setThinkingDraft(body.thinking);
    if (typeof body.vision === "boolean") setVisionDraft(body.vision);
    if (typeof body.audio === "boolean") setAudioDraft(body.audio);
  }

  async function refreshModels() {
    try {
      const body = await postTask("infer", { action: "models" }) as ModelList;
      setModels(body.models ?? []);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not list models");
    }
  }

  async function refreshContext() {
    try {
      applyModelSettings(await postTask("infer", { action: "settings" }) as InferSettings);
      await refreshModels();
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not read the context window");
    }
  }

  async function saveContext() {
    const value = Number(contextDraft);
    if (!Number.isInteger(value)) {
      setSettingsStatus("Context window must be a whole number of tokens.");
      return;
    }
    setContextBusy(true);
    setSettingsStatus("Reloading the local model with that context window…");
    try {
      const body = await postTask("infer", { action: "set_context", context: value }) as InferSettings;
      applyModelSettings(body);
      setSettingsStatus(`Context window is ${body.context ?? value} tokens.`);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not set the context window");
      void refreshContext();
    } finally {
      setContextBusy(false);
    }
  }

  function applyRag(body: RagSettings) {
    setRagInfo(body);
    if (typeof body.folder === "string") setRagFolder(body.folder);
    if (typeof body.include_uploads === "boolean") setRagUploads(body.include_uploads);
    if (typeof body.passage_words === "number") setRagPassage(String(body.passage_words));
    if (typeof body.overlap_words === "number") setRagOverlap(String(body.overlap_words));
    if (typeof body.join_words === "number") setRagJoin(String(body.join_words));
    if (typeof body.limit === "number") setRagLimit(String(body.limit));
    if (typeof body.stemming === "boolean") setRagStemming(body.stemming);
  }

  async function refreshRag() {
    try {
      applyRag(await postTask("rag", { action: "settings" }) as RagSettings);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not read RAG settings");
    }
  }

  function ragNumbers() {
    const fields = [
      ["Passage size", ragPassage],
      ["Overlap", ragOverlap],
      ["Join size", ragJoin],
      ["Passages returned", ragLimit],
    ] as const;
    const numbers: Record<string, number> = {};
    const keys = ["passage_words", "overlap_words", "join_words", "limit"];
    for (let index = 0; index < fields.length; index += 1) {
      const value = Number(fields[index][1]);
      if (!Number.isInteger(value)) return `${fields[index][0]} must be a whole number.`;
      numbers[keys[index]] = value;
    }
    return numbers;
  }

  async function saveRag() {
    const numbers = ragNumbers();
    if (typeof numbers === "string") {
      setSettingsStatus(numbers);
      return;
    }
    setRagBusy(true);
    try {
      const body = await postTask("rag", {
        action: "set_settings",
        folder: ragFolder.trim(),
        include_uploads: ragUploads,
        stemming: ragStemming,
        ...numbers,
      }) as RagSettings;
      applyRag(body);
      setSettingsStatus(body.stale ? "Saved. Refresh the index to use these settings." : "Saved RAG settings.");
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not save RAG settings");
    } finally {
      setRagBusy(false);
    }
  }

  async function refreshRagIndex() {
    setRagBusy(true);
    setSettingsStatus("Refreshing the document index…");
    try {
      const body = await postTask("rag", { action: "reindex" }) as RagSettings;
      applyRag(body);
      const errors = body.errors?.length ?? 0;
      setSettingsStatus(`Indexed ${body.passages ?? 0} passages from ${body.files ?? 0} files.${errors ? ` ${errors} files were skipped.` : ""}`);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not refresh the index");
    } finally {
      setRagBusy(false);
    }
  }

  async function setRagActive(active: boolean) {
    const existing = tools.find((tool) => tool.endpoint === "rag" || tool.name === "rag");
    setRagBusy(true);
    try {
      if (!existing) {
        const body = await postTask("chat", {
          action: "register",
          name: "rag",
          endpoint: "rag",
          description: ragToolDescription,
          parameters: ragToolParameters,
          archived: !active,
        }) as ToolList;
        setTools(body.tools ?? []);
      } else if ((existing.archived === true) === active) {
        const body = await postTask("chat", { action: active ? "restore" : "archive", name: existing.name }) as ToolList;
        setTools(body.tools ?? []);
      }
      setSettingsStatus(active ? "RAG is active. The model can call it." : "RAG is off.");
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not update RAG");
    } finally {
      setRagBusy(false);
    }
  }

  function openSettings() {
    setSettingsOpen(true);
    setSettingsStatus("");
    setNavOpen(false);
    void refreshTools();
    void refreshSkills();
    void refreshEndpoints();
    void refreshContext();
    void refreshModels();
    void refreshRag();
  }

  function modelNumbers() {
    const fields = [
      ["Context window", contextDraft, true],
      ["Reply length", maxTokensDraft, true],
      ["Temperature", temperatureDraft, false],
      ["Top-k", topKDraft, true],
      ["Top-p", topPDraft, false],
      ["Seed", seedDraft, true],
      ["Batch size", batchDraft, true],
      ["Threads", threadsDraft, true],
    ] as const;
    const numbers: Record<string, number> = {};
    const keys = ["context", "max_tokens", "temperature", "top_k", "top_p", "seed", "batch", "threads"];
    for (let index = 0; index < fields.length; index += 1) {
      const value = Number(fields[index][1]);
      if (!Number.isFinite(value) || (fields[index][2] && !Number.isInteger(value))) {
        return `${fields[index][0]} must be a ${fields[index][2] ? "whole number" : "number"}.`;
      }
      numbers[keys[index]] = value;
    }
    return numbers;
  }

  async function saveModelSettings() {
    const numbers = modelNumbers();
    if (typeof numbers === "string") {
      setSettingsStatus(numbers);
      return;
    }
    setContextBusy(true);
    setSettingsStatus("Saving model settings…");
    try {
      const body = await postTask("infer", {
        action: "set_settings",
        thinking: thinkingDraft,
        vision: visionDraft,
        audio: audioDraft,
        ...numbers,
      }) as InferSettings;
      applyModelSettings(body);
      await refreshModels();
      setSettingsStatus(`Saved settings for ${body.name ?? body.model ?? modelName}.`);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not save model settings");
      void refreshContext();
    } finally {
      setContextBusy(false);
    }
  }

  async function selectModel(id: string) {
    setContextBusy(true);
    setSettingsStatus(`Loading ${id}…`);
    try {
      const body = await postTask("infer", { action: "select", model: id }) as InferSettings;
      applyModelSettings(body);
      await refreshModels();
      setSettingsStatus(`Using ${body.name ?? id}.`);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not load that model");
      void refreshContext();
    } finally {
      setContextBusy(false);
    }
  }

  function clearToolForm() {
    setToolName("");
    setToolEndpoint("");
    setToolDescription("");
    setToolSchema("");
    setEditingTool(null);
  }

  function chooseEndpoint(id: string) {
    setToolEndpoint(id);
    const endpoint = endpoints.find((item) => item.id === id);
    if (!endpoint) return;
    if (!toolName.trim()) setToolName(endpoint.id);
    if (!toolDescription.trim()) setToolDescription(endpoint.name);
    if (endpoint.schema) setToolSchema(formatSchema(endpoint.schema));
  }

  function loadEndpointSchema() {
    const endpoint = endpoints.find((item) => item.id === toolEndpoint);
    if (!endpoint?.schema) {
      setSettingsStatus("That endpoint has no schema to load.");
      return;
    }
    setToolSchema(formatSchema(endpoint.schema));
    setSettingsStatus(`Loaded the ${endpoint.id} schema`);
  }

  function editTool(tool: RegisteredTool) {
    setEditingTool(tool.name);
    setToolName(tool.name);
    setToolEndpoint(tool.endpoint);
    setToolDescription(tool.description ?? "");
    setToolSchema(formatSchema(tool.parameters));
    setSettingsStatus("");
  }

  async function removeTool(name: string) {
    setSettingsStatus("Removing tool…");
    try {
      const body = await postTask("chat", { action: "remove", name }) as ToolList;
      setTools(body.tools ?? []);
      if (editingTool === name) clearToolForm();
      setSettingsStatus(`Removed ${name}`);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "tool removal failed");
    }
  }

  async function setToolArchived(name: string, archived: boolean) {
    setSettingsStatus(archived ? "Archiving tool…" : "Restoring tool…");
    try {
      const body = await postTask("chat", { action: archived ? "archive" : "restore", name }) as ToolList;
      setTools(body.tools ?? []);
      setSettingsStatus(archived ? `Archived ${name}` : `Restored ${name}`);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "tool update failed");
    }
  }

  async function registerTool() {
    const editing = editingTool;
    const current = tools.find((tool) => tool.name === editing);
    let parameters: unknown;
    try {
      parameters = parseToolSchema(toolSchema);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Schema must declare method, parameters, or payload.");
      return;
    }
    setSettingsStatus(editing ? "Saving tool…" : "Registering tool…");
    try {
      const body = await postTask("chat", {
        action: "register",
        name: toolName,
        endpoint: toolEndpoint,
        description: toolDescription.trim() || `Run the ${toolEndpoint} endpoint binary`,
        parameters,
        ...(editing ? { previous: editing, archived: current?.archived ?? false } : {}),
      }) as ToolList;
      setTools(body.tools ?? []);
      clearToolForm();
      setSettingsStatus(editing ? `Saved ${toolName}` : `Registered ${toolName}`);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "tool registration failed");
    }
  }

  function clearSkillForm() {
    setEditingSkill(null);
    setSkillId("");
    setSkillMarkdown(skillTemplate);
  }

  async function editSkill(id: string) {
    setSettingsStatus("Reading SKILL.md…");
    try {
      const body = await postTask("skills", { action: "get", id }) as SkillRecord;
      setEditingSkill(id);
      setSkillId(id);
      setSkillMarkdown(body.markdown ?? "");
      setSettingsStatus("");
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not read SKILL.md");
    }
  }

  async function saveSkill() {
    const id = editingSkill ?? (skillSlug(skillId) || skillSlug(skillNameFromMarkdown(skillMarkdown)));
    if (!id) {
      setSettingsStatus("Give the skill a name in SKILL.md, or type a skill id.");
      return;
    }
    setSettingsStatus(editingSkill ? "Saving SKILL.md…" : "Adding skill…");
    try {
      const body = await postTask("skills", {
        action: editingSkill ? "save" : "add",
        id: editingSkill ? skillId : id,
        markdown: skillMarkdown,
      }) as SkillList;
      setSkills(body.skills ?? []);
      clearSkillForm();
      setSettingsStatus(editingSkill ? `Saved ${id}` : `Added ${id}`);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not save SKILL.md");
    }
  }

  async function setSkill(id: string, active: boolean) {
    setSettingsStatus(active ? "Activating skill…" : "Deactivating skill…");
    try {
      const body = await postTask("skills", { action: "set_active", id, active }) as SkillList;
      setSkills(body.skills ?? []);
      setSettingsStatus(active ? `Activated ${id}` : `Deactivated ${id}`);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "skill update failed");
    }
  }

  async function deleteSkill(id: string) {
    setSettingsStatus("Deleting skill…");
    try {
      const body = await postTask("skills", { action: "delete", id }) as SkillList;
      setSkills(body.skills ?? []);
      if (editingSkill === id) clearSkillForm();
      setSettingsStatus(`Deleted ${id}`);
    } catch (error) {
      setSettingsStatus(error instanceof Error ? error.message : "Could not delete the skill");
    }
  }

  async function attachFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setBusy(true);
    setStatus("");
    try {
      const next = [...attachments];
      const uploaded: MediaItem[] = [];
      for (const file of Array.from(files)) {
        const item = await uploadFile(file);
        uploaded.push(item);
        next.push(item);
      }
      setAttachments(next);
      setBusy(false);
      for (const item of uploaded) {
        if (item.kind === "file") await convertFile(item);
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "upload failed");
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  async function uploadFile(file: File): Promise<MediaItem> {
    if (file.size > maxUploadBytes) throw new Error(`${file.name} is larger than 75 MiB.`);
    if (file.size === 0) throw new Error(`${file.name} is empty.`);
    const kind = kindFor(file);
    const data = await fileToBase64(file);
    const mime = file.type || defaultMime(kind);
    const media = await postTask("media", {
      action: "upload",
      filename: file.name,
      mime,
      data,
    }) as MediaRecord;
    if (!media.id || !media.path) throw new Error(media.error || "upload did not return a media id");
    const storedKind = media.kind || kind;
    const native = storedKind === "image" || storedKind === "audio";
    return {
      id: media.id,
      kind: storedKind,
      mime: media.mime || mime,
      filename: media.filename || file.name,
      path: media.path,
      preview: native ? URL.createObjectURL(file) : "",
      mode: native ? "native" : undefined,
      converting: storedKind === "file",
      error: storedKind === "video" ? "Video is not supported yet." : undefined,
    };
  }

  async function convertFile(item: MediaItem) {
    try {
      const converted = await postTask("markitdown", { path: item.path }) as MarkitdownRecord;
      if (!converted.markdown?.trim()) throw new Error(converted.error || "MarkItDown returned empty markdown.");
      setAttachments((current) => current.map((entry) => (
        entry.id === item.id
          ? { ...entry, mode: "markitdown", markdown: converted.markdown, error: undefined, converting: false }
          : entry
      )));
    } catch (error) {
      const message = error instanceof Error ? error.message : "MarkItDown conversion failed.";
      setAttachments((current) => current.map((entry) => (
        entry.id === item.id
          ? { ...entry, mode: undefined, markdown: undefined, error: message, converting: false }
          : entry
      )));
    }
  }

  async function send() {
    const text = draft.trim();
    if ((!text && attachments.length === 0) || busy) return;
    const blocked = attachments.find((item) => item.converting || item.error || !item.mode || (item.mode === "markitdown" && !item.markdown?.trim()));
    if (blocked) {
      if (blocked.converting) setStatus(`Still reading ${blocked.filename}.`);
      else if (blocked.error) setStatus(blocked.error);
      else setStatus(`${blocked.filename} is not ready to send.`);
      return;
    }
    const outgoing = attachments;
    const userMessage: ChatMessage = { role: "user", text, media: outgoing };
    const prior = contextId;
    setMessages((current) => [...current, userMessage]);
    setDraft("");
    setAttachments([]);
    setBusy(true);
    setStatus("");
    try {
      const parts: Array<Record<string, unknown>> = [];
      if (text) parts.push({ text, mediaType: "text/plain" });
      for (const item of outgoing) {
        if (item.mode === "markitdown") {
          parts.push({
            text: item.markdown,
            mediaType: "text/markdown",
            filename: item.filename,
            metadata: { id: item.id, kind: item.kind, consume: "markitdown", filename: item.filename },
          });
          continue;
        }
        parts.push({
          url: item.path,
          mediaType: item.mime,
          filename: item.filename,
          metadata: { id: item.id, kind: item.kind },
        });
      }
      const answer = await streamReply({
        messageId: newId(),
        role: "ROLE_USER",
        ...(prior ? { contextId: prior } : {}),
        parts,
      }, (text) => {
        setMessages((current) => {
          const last = current.at(-1);
          if (last?.role === "assistant" && last.media.length === 0) {
            return [...current.slice(0, -1), { ...last, text }];
          }
          return [...current, { role: "assistant", text, media: [] }];
        });
      });
      const nextContext = answer.contextId || prior;
      setMessages((current) => {
        const last = current.at(-1);
        const message: ChatMessage = { role: "assistant", text: answer.text || "No reply", media: [], model: answer.model, tools: answer.tools };
        if (last?.role === "assistant" && last.media.length === 0) return [...current.slice(0, -1), message];
        return [...current, message];
      });
      if (nextContext) setContextId(nextContext);
      await loadConversations(nextContext);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "A2A request failed");
    } finally {
      setBusy(false);
      composer.current?.focus();
    }
  }

  const activeTitle = conversations.find((item) => item.contextId === contextId)?.title;
  const ragTool = tools.find((tool) => tool.endpoint === "rag" || tool.name === "rag");
  const ragActive = Boolean(ragTool && !ragTool.archived);
  const ragSummary = !ragInfo
    ? "Reading the document index…"
    : ragInfo.stale
      ? `Index has ${ragInfo.passages ?? 0} passages from ${ragInfo.files ?? 0} files. Settings changed since the last refresh.`
      : `Index has ${ragInfo.passages ?? 0} passages from ${ragInfo.files ?? 0} files.`;

  const tabClass = (tab: SettingsTab) =>
    settingsTab === tab
      ? "border-b-2 border-[#0d0d0d] bg-transparent px-3 py-2.5 text-[#0d0d0d]"
      : "border-b-2 border-transparent bg-transparent px-3 py-2.5 text-[#6e6e6e]";
  const fieldClass = "w-full rounded-lg border border-[#e5e5e5] px-2.5 py-2";
  const solidButton = "rounded-lg bg-[#0d0d0d] px-2.5 py-2 text-white disabled:cursor-default disabled:opacity-45";
  const quietButton = "rounded-lg border border-[#e5e5e5] bg-transparent px-2.5 py-1.5 text-[#0d0d0d]";

  return (
    <div className="flex h-dvh min-h-full">
      <aside className={`flex h-dvh w-[260px] shrink-0 flex-col gap-3 bg-[#171717] p-3 text-[#ececec] transition-transform duration-150 drawer:fixed drawer:inset-y-0 drawer:left-0 drawer:z-20 ${navOpen ? "drawer:translate-x-0" : "drawer:-translate-x-full"}`}>
        <div className="flex flex-col gap-2">
          <button type="button" className="block w-full rounded-[10px] bg-transparent px-3 py-2.5 text-left text-inherit hover:bg-[#2f2f2f]" onClick={() => openConversation(null)}>New chat</button>
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-0.5 overflow-auto" role="list">
          {conversations.map((item) => (
            <button
              key={item.contextId}
              type="button"
              role="listitem"
              className={`block w-full min-w-0 rounded-[10px] bg-transparent px-3 py-2 text-left text-sm leading-5 text-[#ececec] hover:bg-[#2f2f2f] ${item.contextId === contextId ? "bg-[#2f2f2f]" : ""}`}
              onClick={() => openConversation(item)}
            >
              <span className="line-clamp-2 break-words">{item.title}</span>
            </button>
          ))}
        </div>
        <button type="button" className={`mt-auto flex w-full items-center gap-2.5 rounded-[10px] bg-transparent px-3 py-2.5 text-left text-[#ececec] hover:bg-[#2f2f2f] ${settingsOpen ? "bg-[#2f2f2f]" : ""}`} aria-label="Settings" aria-haspopup="dialog" aria-expanded={settingsOpen} onClick={openSettings}>
          <SettingsIcon />
          <span>Settings</span>
        </button>
      </aside>
      {settingsOpen ? (
        <div className="fixed inset-0 z-40 grid place-items-center p-4">
          <button type="button" className="absolute inset-0 border-0 bg-black/45" aria-label="Close settings" onClick={() => setSettingsOpen(false)} />
          <div className="relative z-10 max-h-[min(640px,calc(100dvh-32px))] w-[min(520px,100%)] overflow-auto rounded-2xl bg-white text-[#0d0d0d] shadow-[0_18px_48px_rgba(0,0,0,0.22)]" role="dialog" aria-modal="true" aria-labelledby="settings-title">
            <header className="flex items-center justify-between px-4 pt-4 pb-2">
              <h2 id="settings-title" className="m-0 text-[1.05rem] font-semibold">Settings</h2>
              <button type="button" className="h-8 w-8 rounded-lg bg-transparent text-[1.2rem]" aria-label="Close settings" onClick={() => setSettingsOpen(false)}>×</button>
            </header>
            <div className="flex flex-wrap gap-1 border-b border-[#e5e5e5] px-4" role="tablist" aria-label="Settings">
              <button type="button" role="tab" id="tab-tools" aria-controls="panel-tools" aria-selected={settingsTab === "tools"} className={tabClass("tools")} onClick={() => setSettingsTab("tools")}>Tools</button>
              <button type="button" role="tab" id="tab-skills" aria-controls="panel-skills" aria-selected={settingsTab === "skills"} className={tabClass("skills")} onClick={() => setSettingsTab("skills")}>Skills</button>
              <button type="button" role="tab" id="tab-model" aria-controls="panel-model" aria-selected={settingsTab === "model"} className={tabClass("model")} onClick={() => setSettingsTab("model")}>Model</button>
              <button type="button" role="tab" id="tab-rag" aria-controls="panel-rag" aria-selected={settingsTab === "rag"} className={tabClass("rag")} onClick={() => setSettingsTab("rag")}>RAG</button>
            </div>
            {settingsTab === "tools" ? (
              <div className="px-4 pt-3.5 pb-2" role="tabpanel" id="panel-tools" aria-labelledby="tab-tools">
                {toolsError ? <p className="m-0 text-[0.85rem] leading-snug text-[#6e6e6e]">{toolsError}</p> : null}
                <ToolGroup
                  title="Tools list"
                  query={toolQuery}
                  onQuery={setToolQuery}
                  tools={tools.filter((tool) => !tool.archived)}
                  empty="No tools registered."
                  onEdit={editTool}
                  onArchive={setToolArchived}
                  onDelete={removeTool}
                />
                <ToolGroup
                  title="Archived tools"
                  query={archivedQuery}
                  onQuery={setArchivedQuery}
                  tools={tools.filter((tool) => tool.archived)}
                  empty="No archived tools."
                  onEdit={editTool}
                  onArchive={setToolArchived}
                  onDelete={removeTool}
                />
                <form
                  className="flex flex-col gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void registerTool();
                  }}
                >
                  <input className={fieldClass} aria-label="Tool name" placeholder="Tool name" value={toolName} onChange={(event) => setToolName(event.target.value)} />
                  <select className={fieldClass} aria-label="Endpoint" value={toolEndpoint} onChange={(event) => chooseEndpoint(event.target.value)}>
                    <option value="">Endpoint</option>
                    {endpoints.map((endpoint) => (
                      <option key={endpoint.id} value={endpoint.id}>{endpoint.name}</option>
                    ))}
                  </select>
                  <input className={fieldClass} aria-label="Description" placeholder="Description" value={toolDescription} onChange={(event) => setToolDescription(event.target.value)} />
                  <textarea
                    className={`${fieldClass} min-h-40 resize-y font-mono text-[0.82rem]`}
                    aria-label="Schema"
                    placeholder={'Schema. JSON that declares method, parameters, and payload when they apply.\n{\n  "type": "object",\n  "required": ["method"],\n  "properties": {\n    "method": { "type": "string", "description": "Call method" },\n    "parameters": { "type": "object", "description": "Named arguments" },\n    "payload": { "type": "object", "description": "Request body" }\n  }\n}'}
                    value={toolSchema}
                    onChange={(event) => setToolSchema(event.target.value)}
                    rows={10}
                  />
                  <span className="flex flex-none gap-1.5">
                    <button type="submit" className={solidButton}>{editingTool ? "Save" : "Register"}</button>
                    <button type="button" className={quietButton} onClick={loadEndpointSchema}>Load endpoint schema</button>
                    {editingTool ? <button type="button" className={quietButton} onClick={clearToolForm}>Cancel</button> : null}
                  </span>
                </form>
              </div>
            ) : null}
            {settingsTab === "skills" ? (
              <div className="px-4 pt-3.5 pb-2" role="tabpanel" id="panel-skills" aria-labelledby="tab-skills">
                <p className="m-0 mb-3 text-[0.85rem] leading-snug text-[#6e6e6e]">
                  Each skill is a SKILL.md file. A name with spaces is saved as a hyphenated id. An active skill is included with each message, and the model follows its steps. A long skill is cut so the conversation still fits.
                </p>
                {skills.length === 0 ? <p className="m-0 mb-3 text-[0.85rem] leading-snug text-[#6e6e6e]">No skills yet.</p> : (
                  <ul className="m-0 mb-3 flex list-none flex-col gap-2 p-0">
                    {skills.map((skill) => (
                      <li key={skill.id} className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[#e5e5e5] px-3 py-2.5">
                        <div className="min-w-0">
                          <strong className="block">{skill.name}</strong>
                          <span className="text-[0.78rem] text-[#6e6e6e]">{skill.id} · {skill.active ? "Active" : "Off"}</span>
                          {skill.description ? <p className="m-0 text-[0.85rem] leading-snug text-[#6e6e6e]">{skill.description}</p> : null}
                        </div>
                        <span className="ml-auto flex flex-none flex-wrap gap-1.5">
                          <button type="button" className={quietButton} onClick={() => void editSkill(skill.id)}>Edit</button>
                          <button type="button" className={quietButton} onClick={() => void setSkill(skill.id, !skill.active)}>{skill.active ? "Deactivate" : "Activate"}</button>
                          <button type="button" className={solidButton} onClick={() => void deleteSkill(skill.id)}>Delete</button>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                <form
                  className="flex flex-col gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveSkill();
                  }}
                >
                  <input className={fieldClass} aria-label="Skill id" placeholder="Skill id or name" value={skillId} readOnly={editingSkill !== null} onChange={(event) => setSkillId(event.target.value)} />
                  <textarea
                    className={`${fieldClass} min-h-40 resize-y font-mono text-[0.82rem]`}
                    aria-label="SKILL.md"
                    placeholder="SKILL.md"
                    value={skillMarkdown}
                    onChange={(event) => setSkillMarkdown(event.target.value)}
                    rows={12}
                  />
                  <span className="flex flex-none gap-1.5">
                    <button type="submit" className={solidButton}>{editingSkill ? "Save SKILL.md" : "Add skill"}</button>
                    {editingSkill ? <button type="button" className={quietButton} onClick={clearSkillForm}>Cancel</button> : null}
                  </span>
                </form>
              </div>
            ) : null}
            {settingsTab === "model" ? (
              <div className="px-4 pt-3.5 pb-2" role="tabpanel" id="panel-model" aria-labelledby="tab-model">
                <p className="m-0 mb-3 text-[0.85rem] leading-snug text-[#6e6e6e]">
                  {contextRunning == null
                    ? "Reading the context window…"
                    : `Running ${modelName}. Context window: ${contextRunning} tokens.`}
                  {contextMax != null ? ` This model was trained for up to ${contextMax} tokens.` : ""}
                  {contextMin != null ? ` Minimum ${contextMin}.` : ""}
                  {" "}Reply length, temperature, top-k, top-p, seed, and thinking apply on the next message and do not reload the model. Context, batch, threads, vision, and audio reload it. This conversation stays either way.
                </p>
                <ul className="mb-3 flex list-none flex-col gap-2 p-0">
                  {models.length === 0 ? <li className="text-[0.85rem] text-[#6e6e6e]">No model folders found.</li> : null}
                  {models.map((item) => (
                    <li key={item.id} className="flex items-start justify-between gap-3 rounded-xl border border-[#e5e5e5] px-3 py-2.5">
                      <div className="min-w-0">
                        <strong className="block">{item.name || item.id}</strong>
                        <span className="block text-[0.78rem] text-[#6e6e6e]">
                          {[item.architecture, item.quantization, item.context_max ? `${item.context_max} tokens` : "", item.vision ? "vision" : "", item.audio ? "audio" : ""].filter(Boolean).join(" · ")}
                        </span>
                        {item.error ? <span className="block text-[0.78rem] text-[#6e6e6e]">{item.error}</span> : null}
                        {item.active ? <span className="block text-[0.78rem] text-[#6e6e6e]">In use</span> : null}
                      </div>
                      {item.active ? null : (
                        <button type="button" className={quietButton} disabled={contextBusy || Boolean(item.error)} onClick={() => void selectModel(item.id)}>Use</button>
                      )}
                    </li>
                  ))}
                </ul>
                <form
                  className="flex flex-col gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveModelSettings();
                  }}
                >
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Context window
                    <input className={fieldClass} aria-label="Context window" inputMode="numeric" placeholder="Context window in tokens" value={contextDraft} onChange={(event) => setContextDraft(event.target.value)} />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Reply length
                    <input className={fieldClass} aria-label="Reply length" inputMode="numeric" value={maxTokensDraft} onChange={(event) => setMaxTokensDraft(event.target.value)} />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Temperature
                    <input className={fieldClass} aria-label="Temperature" inputMode="decimal" value={temperatureDraft} onChange={(event) => setTemperatureDraft(event.target.value)} />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Top-k
                    <input className={fieldClass} aria-label="Top-k" inputMode="numeric" value={topKDraft} onChange={(event) => setTopKDraft(event.target.value)} />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Top-p
                    <input className={fieldClass} aria-label="Top-p" inputMode="decimal" value={topPDraft} onChange={(event) => setTopPDraft(event.target.value)} />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Seed
                    <input className={fieldClass} aria-label="Seed" inputMode="numeric" value={seedDraft} onChange={(event) => setSeedDraft(event.target.value)} />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Batch size
                    <input className={fieldClass} aria-label="Batch size" inputMode="numeric" value={batchDraft} onChange={(event) => setBatchDraft(event.target.value)} />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Threads
                    <input className={fieldClass} aria-label="Threads" inputMode="numeric" value={threadsDraft} onChange={(event) => setThreadsDraft(event.target.value)} />
                  </label>
                  <label className="flex items-center gap-2 text-[0.85rem]">
                    <input type="checkbox" checked={thinkingDraft} onChange={(event) => setThinkingDraft(event.target.checked)} />
                    Thinking
                  </label>
                  <label className="flex items-center gap-2 text-[0.85rem]">
                    <input type="checkbox" checked={visionDraft} onChange={(event) => setVisionDraft(event.target.checked)} />
                    Vision
                  </label>
                  <label className="flex items-center gap-2 text-[0.85rem]">
                    <input type="checkbox" checked={audioDraft} onChange={(event) => setAudioDraft(event.target.checked)} />
                    Audio
                  </label>
                  <button type="submit" className={solidButton} disabled={contextBusy}>{contextBusy ? "Saving…" : "Save settings"}</button>
                </form>
              </div>
            ) : null}
            {settingsTab === "rag" ? (
              <div className="px-4 pt-3.5 pb-2" role="tabpanel" id="panel-rag" aria-labelledby="tab-rag">
                <div className="mb-3 flex items-start justify-between gap-3 rounded-xl border border-[#e5e5e5] px-3 py-2.5">
                  <div>
                    <strong className="block">Document search</strong>
                    <span className="text-[0.78rem] text-[#6e6e6e]">{ragActive ? "Active" : "Off"}</span>
                    <p className="m-0 text-[0.85rem] leading-snug text-[#6e6e6e]">The model can call this when it is active. A message does not search on its own.</p>
                  </div>
                  <button type="button" className={solidButton} disabled={ragBusy} onClick={() => void setRagActive(!ragActive)}>
                    {ragActive ? "Deactivate" : "Activate"}
                  </button>
                </div>
                <form
                  className="flex flex-col gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveRag();
                  }}
                >
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Folder
                    <input className={fieldClass} aria-label="Document folder" value={ragFolder} onChange={(event) => setRagFolder(event.target.value)} />
                  </label>
                  <label className="flex items-center gap-2 text-[0.85rem]">
                    <input type="checkbox" checked={ragUploads} onChange={(event) => setRagUploads(event.target.checked)} />
                    Include chat uploads
                  </label>
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Passage size, in words
                    <input className={fieldClass} aria-label="Passage size" inputMode="numeric" value={ragPassage} onChange={(event) => setRagPassage(event.target.value)} />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Overlap, in words
                    <input className={fieldClass} aria-label="Overlap" inputMode="numeric" value={ragOverlap} onChange={(event) => setRagOverlap(event.target.value)} />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Join short paragraphs until
                    <input className={fieldClass} aria-label="Join short paragraphs until" inputMode="numeric" value={ragJoin} onChange={(event) => setRagJoin(event.target.value)} />
                  </label>
                  <label className="flex flex-col gap-1 text-[0.85rem]">
                    Passages returned
                    <input className={fieldClass} aria-label="Passages returned" inputMode="numeric" value={ragLimit} onChange={(event) => setRagLimit(event.target.value)} />
                  </label>
                  <label className="flex items-center gap-2 text-[0.85rem]">
                    <input type="checkbox" checked={ragStemming} onChange={(event) => setRagStemming(event.target.checked)} />
                    Stemming
                  </label>
                  <p className="m-0 text-[0.85rem] leading-snug text-[#6e6e6e]">{ragSummary}</p>
                  <span className="flex flex-wrap gap-1.5">
                    <button type="submit" className={solidButton} disabled={ragBusy}>Save settings</button>
                    <button type="button" className={quietButton} disabled={ragBusy} onClick={() => void refreshRagIndex()}>Refresh index</button>
                  </span>
                </form>
              </div>
            ) : null}
            <p className="m-0 min-h-[1.2em] px-4 pb-3.5 text-[0.85rem] leading-snug text-[#6e6e6e]" role="status">{settingsStatus}</p>
          </div>
        </div>
      ) : null}
      {navOpen ? <button type="button" className="fixed inset-0 z-10 hidden border-0 bg-black/35 drawer:block" aria-label="Close menu" onClick={() => setNavOpen(false)} /> : null}
      <section className="flex h-dvh min-w-0 flex-1 flex-col bg-white">
        <header className="flex min-h-14 items-center gap-3 px-4 py-2">
          <button type="button" className="hidden rounded-lg border border-[#e5e5e5] bg-transparent px-2.5 py-1.5 drawer:inline-flex" aria-label="Open menu" onClick={() => setNavOpen(true)}>Menu</button>
          <div className="min-w-0 flex-1">
            <strong className="block truncate">{activeTitle || modelName}</strong>
            {activeTitle ? <span className="block truncate text-[0.82rem] text-[#6e6e6e]">{modelName}</span> : null}
          </div>
        </header>
        <div className="flex-1 overflow-auto pt-3 pb-6" aria-live="polite">
          {messages.length === 0 ? (
            <div className="flex h-full items-center justify-center p-6">
              <h1 className="m-0 text-[clamp(1.8rem,4vw,2.4rem)] font-medium tracking-[-0.03em]">How can I help?</h1>
            </div>
          ) : (
            messages.map((item, index) => (
              <article className={`mx-auto mb-[18px] flex w-[min(760px,calc(100%-32px))] gap-3.5 ${item.role === "user" ? "justify-end" : ""}`} key={`${item.role}-${index}`}>
                {item.role === "assistant" ? <span className="grid h-7 w-7 flex-none place-items-center rounded-full bg-[#0d0d0d]" aria-hidden="true" /> : null}
                <div className={item.role === "user" ? "max-w-[min(520px,100%)] rounded-[22px] bg-[#f4f4f4] px-4 py-2.5" : "min-w-0"}>
                  {item.text ? <MessageText role={item.role} text={item.text} /> : null}
                  {item.media.map((media) => (
                    <MediaView key={media.id || media.filename} item={media} />
                  ))}
                  {item.tools ? <p className="m-0 text-[0.82rem] text-[#6e6e6e]">Used {item.tools}</p> : null}
                </div>
              </article>
            ))
          )}
          {busy && messages.at(-1)?.role !== "assistant" ? (
            <article className="mx-auto mb-[18px] flex w-[min(760px,calc(100%-32px))] gap-3.5">
              <span className="grid h-7 w-7 flex-none place-items-center rounded-full bg-[#0d0d0d]" aria-hidden="true" />
              <p className="typing m-0 text-[#6e6e6e]">Thinking</p>
            </article>
          ) : null}
          <div ref={threadEnd} />
        </div>
        <form
          className="mx-auto mb-[18px] w-[min(760px,calc(100%-24px))]"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          {attachments.length > 0 ? (
            <ul className="m-0 mb-2 flex list-none flex-wrap gap-2 p-0">
              {attachments.map((item) => (
                <li key={item.id} className="flex max-w-[min(100%,560px)] flex-wrap items-center gap-2 rounded-xl bg-[#f4f4f4] p-1.5 text-[0.82rem]">
                  {item.kind === "image" && item.preview ? <img className="h-9 w-9 rounded-lg object-cover" src={item.preview} alt="" /> : <span className="grid h-9 w-9 place-items-center rounded-lg bg-white text-[0.68rem]">{chipLabel(item.kind)}</span>}
                  <span className="overflow-hidden text-ellipsis whitespace-nowrap">{item.filename}</span>
                  <span className="flex-none whitespace-nowrap text-[0.75rem] text-[#6e6e6e]">{processLabel(item)}</span>
                  <button type="button" className="bg-transparent" aria-label={`Remove ${item.filename}`} onClick={() => {
                    revokePreviews([item]);
                    setAttachments((current) => current.filter((entry) => entry.id !== item.id));
                  }} disabled={busy}>×</button>
                  {item.converting ? <p className="m-0 basis-full whitespace-normal text-[#8a1c1c]">Converting with MarkItDown…</p> : null}
                  {item.error ? <p className="m-0 basis-full whitespace-normal text-[#8a1c1c]">{item.error}</p> : null}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex items-end gap-2 rounded-[28px] border border-[#e5e5e5] bg-white p-2 shadow-[0_8px_24px_rgba(0,0,0,0.04)]">
            <button type="button" className="h-9 w-9 rounded-full bg-transparent text-[1.3rem] leading-none disabled:cursor-default disabled:opacity-45" aria-label="Attach file" disabled={busy} onClick={() => fileInput.current?.click()}>+</button>
            <textarea
              ref={composer}
              id="chat-message"
              className="max-h-40 min-h-6 flex-1 resize-none border-0 bg-transparent px-1 py-2 outline-none"
              rows={1}
              placeholder="Ask anything"
              value={draft}
              disabled={busy}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
            <button type="submit" className="grid h-9 w-9 place-items-center rounded-full bg-[#0d0d0d] text-white disabled:cursor-default disabled:opacity-45" aria-label="Send" disabled={busy || attachments.some((item) => item.converting) || (!draft.trim() && attachments.length === 0)}>
              <span aria-hidden="true">↑</span>
              <span className="sr-only">Send</span>
            </button>
          </div>
          <input
            ref={fileInput}
            id="chat-attach"
            className="sr-only"
            type="file"
            accept="*/*"
            multiple
            onChange={(event) => {
              void attachFiles(event.target.files);
            }}
          />
          <p className="mt-2 mb-0 text-center text-[0.82rem] text-[#6e6e6e]" role="status">{status || `Local ${modelName} through A2A. Enter to send.`}</p>
        </form>
      </section>
    </div>
  );
}

function formatSchema(parameters: unknown): string {
  if (parameters == null) return "";
  try {
    return JSON.stringify(parameters, null, 2);
  } catch {
    return "";
  }
}

function parseToolSchema(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Schema is required. Declare the method, parameters, and payload that apply.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    throw new Error("Schema must be JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Schema must be a JSON object.");
  }
  const schema = parsed as Record<string, unknown>;
  const properties = schema.properties;
  const hasProperties = Boolean(properties && typeof properties === "object" && !Array.isArray(properties) && Object.keys(properties as object).length > 0);
  const hasCall = "method" in schema || "parameters" in schema || "payload" in schema;
  if (!hasProperties && !hasCall) {
    throw new Error("Schema must declare method, parameters, or payload.");
  }
  return parsed;
}

function toolMatches(tool: RegisteredTool, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [tool.name, tool.endpoint, tool.description ?? "", formatSchema(tool.parameters)].some((value) => value.toLowerCase().includes(needle));
}

function ToolGroup({
  title,
  query,
  onQuery,
  tools,
  empty,
  onEdit,
  onArchive,
  onDelete,
}: {
  title: string;
  query: string;
  onQuery: (value: string) => void;
  tools: RegisteredTool[];
  empty: string;
  onEdit: (tool: RegisteredTool) => void;
  onArchive: (name: string, archived: boolean) => Promise<void>;
  onDelete: (name: string) => Promise<void>;
}) {
  const visible = tools.filter((tool) => toolMatches(tool, query));
  return (
    <details className="mb-3">
      <summary className="cursor-pointer py-2 font-semibold">{title}</summary>
      <input className="mb-2 w-full rounded-lg border border-[#e5e5e5] px-2.5 py-2" aria-label={`Search ${title}`} placeholder="Search" value={query} onChange={(event) => onQuery(event.target.value)} />
      {visible.length === 0 ? <p className="m-0 text-[0.85rem] leading-snug text-[#6e6e6e]">{query.trim() ? "No tools match." : empty}</p> : (
        <ul className="m-0 list-none p-0">
          {visible.map((tool) => (
            <ToolRow key={tool.name} tool={tool} onEdit={onEdit} onArchive={onArchive} onDelete={onDelete} />
          ))}
        </ul>
      )}
    </details>
  );
}

function ToolRow({
  tool,
  onEdit,
  onArchive,
  onDelete,
}: {
  tool: RegisteredTool;
  onEdit: (tool: RegisteredTool) => void;
  onArchive: (name: string, archived: boolean) => Promise<void>;
  onDelete: (name: string) => Promise<void>;
}) {
  return (
    <li className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 py-1.5">
      <span className="font-normal">{tool.name}</span>
      {tool.endpoint !== tool.name ? <span className="text-[0.85rem] text-[#6e6e6e]">{tool.endpoint}</span> : null}
      {tool.archived ? <span className="text-[0.85rem] text-[#6e6e6e]">Archived</span> : null}
      {tool.description ? <span className="basis-full text-[0.85rem] text-[#6e6e6e]">{tool.description}</span> : null}
      {tool.parameters ? <pre className="m-0 basis-full whitespace-pre-wrap rounded-lg border border-[#e5e5e5] bg-[#f4f4f4] px-2.5 py-2 font-mono text-[0.82rem] text-[#0d0d0d]">{formatSchema(tool.parameters)}</pre> : null}
      <span className="ml-auto flex flex-none gap-1.5">
        <button type="button" className="rounded-lg border border-[#e5e5e5] bg-transparent px-2.5 py-1.5 text-[#0d0d0d]" onClick={() => onEdit(tool)}>Edit</button>
        <button type="button" className="rounded-lg border border-[#e5e5e5] bg-transparent px-2.5 py-1.5 text-[#0d0d0d]" onClick={() => void onArchive(tool.name, !tool.archived)}>{tool.archived ? "Restore" : "Archive"}</button>
        <button type="button" className="rounded-lg bg-[#0d0d0d] px-2.5 py-1.5 text-white" onClick={() => void onDelete(tool.name)}>Delete</button>
      </span>
    </li>
  );
}

function SettingsIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path
        fill="currentColor"
        d="M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 2h-3.8a.5.5 0 0 0-.5.42l-.36 2.54c-.59.24-1.13.55-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.7 8.48a.5.5 0 0 0 .12.64l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94L2.82 14.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.39.31.6.22l2.39-.96c.5.39 1.04.7 1.63.94l.36 2.54c.05.24.26.42.5.42h3.8c.24 0 .45-.18.5-.42l.36-2.54c.59-.24 1.13-.55 1.63-.94l2.39.96c.22.09.47 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z"
      />
    </svg>
  );
}

const markdownComponents = {
  h1: ({ children }: { children?: ReactNode }) => <h1 className="mt-[0.85em] mb-[0.35em] text-[1.05rem] font-semibold leading-snug">{children}</h1>,
  h2: ({ children }: { children?: ReactNode }) => <h2 className="mt-[0.85em] mb-[0.35em] text-[1.05rem] font-semibold leading-snug">{children}</h2>,
  h3: ({ children }: { children?: ReactNode }) => <h3 className="mt-[0.85em] mb-[0.35em] text-[1.05rem] font-semibold leading-snug">{children}</h3>,
  h4: ({ children }: { children?: ReactNode }) => <h4 className="mt-[0.85em] mb-[0.35em] text-[1.05rem] font-semibold leading-snug">{children}</h4>,
  p: ({ children }: { children?: ReactNode }) => <p className="mt-0 mb-[0.7em] whitespace-normal">{children}</p>,
  ul: ({ children }: { children?: ReactNode }) => <ul className="mt-0 mb-[0.7em] list-disc pl-[1.3em]">{children}</ul>,
  ol: ({ children }: { children?: ReactNode }) => <ol className="mt-0 mb-[0.7em] list-decimal pl-[1.3em]">{children}</ol>,
  li: ({ children }: { children?: ReactNode }) => <li className="whitespace-normal">{children}</li>,
  blockquote: ({ children }: { children?: ReactNode }) => <blockquote className="mt-0 mb-[0.7em] border-l-[3px] border-[#e5e5e5] pl-[0.8em] text-[#6e6e6e] whitespace-normal">{children}</blockquote>,
  pre: ({ children }: { children?: ReactNode }) => <pre className="mt-0 mb-[0.7em] overflow-auto rounded-[10px] bg-[#f4f4f4] px-3 py-2.5 whitespace-pre">{children}</pre>,
  code: ({ className, children }: { className?: string; children?: ReactNode }) => (
    <code className={className ? "font-mono text-[0.9em]" : "rounded bg-[#f4f4f4] px-1 font-mono text-[0.9em]"}>{children}</code>
  ),
  table: ({ children }: { children?: ReactNode }) => <table className="mt-0 mb-[0.7em] block max-w-full overflow-x-auto border-collapse">{children}</table>,
  th: ({ children }: { children?: ReactNode }) => <th className="border border-[#e5e5e5] px-2 py-1 text-left">{children}</th>,
  td: ({ children }: { children?: ReactNode }) => <td className="border border-[#e5e5e5] px-2 py-1 text-left">{children}</td>,
  a: ({ href, children }: { href?: string; children?: ReactNode }) => (
    <a className="text-inherit" href={href} target="_blank" rel="noreferrer">{children}</a>
  ),
};

function preservedThinking(text: string): string {
  return splitAssistantText(text)
    .filter((part) => part.kind === "thinking" && part.text.trim())
    .map((part) => `<|channel>thought\n${part.text}\n<channel|>`)
    .join("");
}

function thinkingText(raw: string): string {
  const body = raw.replace(/^\s+/, "");
  const line = body.indexOf("\n");
  if (line !== -1 && /^[A-Za-z0-9_-]+$/.test(body.slice(0, line).trim())) return body.slice(line + 1).trim();
  return body.trim();
}

function splitAssistantText(text: string): Array<{ kind: "thinking" | "reply"; text: string }> {
  const parts: Array<{ kind: "thinking" | "reply"; text: string }> = [];
  let rest = text;
  while (rest.length > 0) {
    const start = rest.indexOf("<|channel>");
    if (start === -1) {
      if (rest.trim()) parts.push({ kind: "reply", text: rest });
      break;
    }
    if (start > 0 && rest.slice(0, start).trim()) parts.push({ kind: "reply", text: rest.slice(0, start) });
    const after = rest.slice(start + "<|channel>".length);
    const end = after.indexOf("<channel|>");
    const thought = thinkingText(end === -1 ? after : after.slice(0, end));
    if (thought) parts.push({ kind: "thinking", text: thought });
    if (end === -1) break;
    rest = after.slice(end + "<channel|>".length);
  }
  return parts;
}

function AssistantMarkdown({ text, thinking }: { text: string; thinking?: boolean }) {
  return (
    <div className={thinking ? "markdown thinking leading-[1.55] break-words text-[#6e6e6e]" : "markdown leading-[1.55] break-words"}>
      <Markdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {text}
      </Markdown>
    </div>
  );
}

function MessageText({ role, text }: { role: "user" | "assistant"; text: string }) {
  if (role === "user") return <p className="m-0 leading-[1.55] whitespace-pre-wrap">{text}</p>;
  const parts = splitAssistantText(text);
  if (parts.length === 0) return null;
  return (
    <>
      {parts.map((part, index) => (
        <AssistantMarkdown key={`${part.kind}-${index}`} text={part.text} thinking={part.kind === "thinking"} />
      ))}
    </>
  );
}

function MediaView({ item }: { item: MediaItem }) {
  if (item.kind === "image" && item.preview) return <img className="mt-2 block max-w-[min(280px,100%)] rounded-xl" src={item.preview} alt={item.filename} />;
  if (item.kind === "audio" && item.preview) {
    return (
      <div className="mt-2">
        <p className="m-0">{item.filename}</p>
        <audio controls src={item.preview} />
      </div>
    );
  }
  return <p className="m-0 text-[0.82rem] text-[#6e6e6e]">{item.filename}</p>;
}

async function listAllTasks(): Promise<WireTask[]> {
  const tasks: WireTask[] = [];
  let pageToken = "";
  for (let page = 0; page < 20; page += 1) {
    const body = await rpc("ListTasks", { pageSize: 100, pageToken, includeArtifacts: true });
    tasks.push(...(body.result?.tasks ?? []));
    pageToken = body.result?.nextPageToken ?? "";
    if (!pageToken) break;
  }
  return tasks;
}

function groupConversations(tasks: WireTask[]): Conversation[] {
  const groups = new Map<string, WireTask[]>();
  for (const task of tasks) {
    if (!task.contextId) continue;
    const bucket = groups.get(task.contextId) ?? [];
    bucket.push(task);
    groups.set(task.contextId, bucket);
  }
  const conversations: Conversation[] = [];
  for (const [id, bucket] of groups) {
    bucket.sort((left, right) => (left.status?.timestamp ?? "").localeCompare(right.status?.timestamp ?? ""));
    const messages = bucket.flatMap((task) => messagesFromTask(task));
    const raw = messages.find((item) => item.role === "user" && item.text)?.text ?? "New chat";
    const title = raw.replace(/\s+/g, " ").trim() || "New chat";
    conversations.push({
      contextId: id,
      title,
      updated: bucket.at(-1)?.status?.timestamp ?? "",
      messages,
    });
  }
  conversations.sort((left, right) => right.updated.localeCompare(left.updated));
  return conversations;
}

function messagesFromTask(task: WireTask): ChatMessage[] {
  const history = task.history ?? [];
  if (history.length > 0) return history.map(messageFromWire).filter((item) => item.text || item.media.length > 0);
  const reply = replyFromTask(task);
  return reply.text ? [reply] : [];
}

function messageFromWire(message: WireMessage): ChatMessage {
  const text = (message.parts ?? [])
    .filter((part) => part.metadata?.consume !== "markitdown")
    .map((part) => part.text ?? "")
    .filter(Boolean)
    .join("\n");
  const media = (message.parts ?? []).flatMap((part) => {
    if (part.metadata?.consume === "markitdown") {
      return [{
        id: part.metadata.id || part.filename || "file",
        kind: "file" as const,
        mime: part.mediaType || "text/markdown",
        filename: part.filename || part.metadata.filename || "file",
        path: "",
        preview: "",
      }];
    }
    const item = mediaFromPart(part);
    return item ? [item] : [];
  });
  return {
    role: isAgentRole(message.role) ? "assistant" : "user",
    text,
    media,
    model: message.metadata?.model,
    tools: message.metadata?.tools,
  };
}

function replyFromTask(task: WireTask | undefined): ChatMessage {
  const fromStatus = task?.status?.message ? messageFromWire(task.status.message) : null;
  if (fromStatus && (fromStatus.text || fromStatus.media.length > 0)) return { ...fromStatus, role: "assistant" };
  const text = task?.artifacts?.[0]?.parts?.map((part) => part.text ?? "").filter(Boolean).join("\n") ?? "";
  return { role: "assistant", text: text || "No reply", media: [] };
}

function mediaFromPart(part: WirePart): MediaItem | null {
  if (!part.url && !part.raw) return null;
  const mime = part.mediaType || "";
  const kind: MediaKind = part.metadata?.kind === "audio" || mime.startsWith("audio/")
    ? "audio"
    : part.metadata?.kind === "video" || mime.startsWith("video/")
      ? "video"
      : part.metadata?.kind === "file"
        ? "file"
        : "image";
  return {
    id: part.metadata?.id || part.filename || part.url || "media",
    kind,
    mime,
    filename: part.filename || (kind === "audio" ? "audio" : kind === "image" ? "image" : "file"),
    path: part.url || "",
    preview: part.raw ? `data:${mime};base64,${part.raw}` : "",
  };
}

function isAgentRole(role: string | number | undefined): boolean {
  return role === "ROLE_AGENT" || role === 2;
}

async function streamReply(
  message: Record<string, unknown>,
  onText: (text: string) => void,
): Promise<{ text: string; model?: string; tools?: string; contextId?: string }> {
  const response = await fetch("/a2a", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "A2A-Version": "1.0",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: newId(),
      method: "SendStreamingMessage",
      params: { message },
    }),
  });
  if (!response.body) throw new Error(`A2A request failed (${response.status})`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let text = "";
  let finished: { text: string; model?: string; tools?: string; contextId?: string } | null = null;
  const takeLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let body: {
      delta?: string;
      reset?: boolean;
      done?: boolean;
      reply?: string;
      error?: string | { message?: string };
      model?: string;
      tools_used?: Array<{ name?: string }>;
      contextId?: string;
    };
    try {
      body = JSON.parse(trimmed) as typeof body;
    } catch {
      throw new Error(trimmed);
    }
    const error = typeof body.error === "string" ? body.error : body.error?.message;
    if (error && !body.done) throw new Error(error);
    if (body.reset) {
      text = preservedThinking(text);
      onText(text);
    }
    if (typeof body.delta === "string") {
      text += body.delta;
      onText(text);
    }
    if (body.done) {
      const tools = Array.isArray(body.tools_used)
        ? body.tools_used.map((tool) => tool?.name ?? "").filter(Boolean).join(", ")
        : "";
      const reply = body.reply || text || "No reply";
      finished = {
        text: reply.includes("<|channel>") ? reply : `${preservedThinking(text)}${reply}`,
        model: body.model,
        tools: tools || undefined,
        contextId: body.contextId,
      };
    }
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
  if (!response.ok && !finished) throw new Error(`A2A request failed (${response.status})`);
  if (!finished) throw new Error("The reply stream ended before the model finished.");
  return finished;
}

async function rpc(method: string, params: unknown): Promise<RpcBody> {
  const response = await fetch("/a2a", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "A2A-Version": "1.0",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: newId(),
      method,
      params,
    }),
  });
  const text = await response.text();
  let body: RpcBody = {};
  try {
    body = JSON.parse(text) as RpcBody;
  } catch {
    throw new Error(text.trim() || `A2A request failed (${response.status})`);
  }
  if (!response.ok || body.error) {
    throw new Error(body.error?.message || text.trim() || `A2A request failed (${response.status})`);
  }
  return body;
}

async function postTask(taskId: string, body: unknown): Promise<unknown> {
  const response = await fetch(`/tasks/${taskId}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parsed = { error: text };
  }
  if (!response.ok) {
    const error = typeof parsed === "object" && parsed && "error" in parsed
      ? String((parsed as { error: unknown }).error)
      : text.trim() || `request failed (${response.status})`;
    throw new Error(readableError(error));
  }
  return parsed;
}

function readableError(message: string): string {
  const start = message.indexOf("{");
  if (start >= 0) {
    try {
      const body = JSON.parse(message.slice(start)) as { error?: string };
      if (body.error) return body.error;
    } catch {
      // The middleware wraps task errors in plain text.
    }
  }
  return message;
}

function kindFor(file: File): MediaKind {
  if (file.type.startsWith("video/") || /\.(mp4|mov|mkv|avi)$/i.test(file.name)) return "video";
  if (file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(file.name)) return "image";
  if (file.type.startsWith("audio/") || /\.(wav|mp3|ogg|flac|aac|m4a|webm)$/i.test(file.name)) return "audio";
  return "file";
}

function defaultMime(kind: MediaKind): string {
  if (kind === "audio") return "audio/wav";
  if (kind === "image") return "image/png";
  if (kind === "video") return "video/mp4";
  return "application/octet-stream";
}

function processLabel(item: MediaItem): string {
  if (item.kind === "image" || item.kind === "audio") return "Image/audio";
  if (item.kind === "video") return "Not supported";
  return "MarkItDown";
}

function chipLabel(kind: MediaKind): string {
  if (kind === "audio") return "Audio";
  if (kind === "video") return "Video";
  if (kind === "image") return "Image";
  return "File";
}

function revokePreviews(items: MediaItem[]) {
  for (const item of items) {
    if (item.preview.startsWith("blob:")) URL.revokeObjectURL(item.preview);
  }
}

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}
