/** Chatbot component. It talks to the Zig chat binary through the frontend server.
 *  A tool is another endpoint binary. Registration goes through the chat shim.
 */

type ChatReply = {
  reply?: string;
  model?: string;
  tools_used?: Array<{ name: string; result: string }>;
  error?: string;
};

type ToolList = {
  tools?: Array<{ name: string; endpoint: string; description: string }>;
  error?: string;
};

export class Chatbot {
  private readonly root: HTMLElement;
  private readonly endpoint: string;
  private readonly messages: Array<{ role: string; content: string }> = [];

  constructor(root: HTMLElement, endpoint = "/tasks/chat") {
    this.root = root;
    this.endpoint = endpoint;
  }

  mount(): void {
    this.root.innerHTML = `
      <p class="kicker">Local model</p>
      <h2>Chat</h2>
      <p class="lede">This talks to the Zig chat binary. Register a tool by naming an endpoint binary. The shim keeps that registration.</p>
      <form class="tool-form">
        <label for="tool-name">Tool name</label>
        <div class="row">
          <input id="tool-name" name="name" value="hero" autocomplete="off" spellcheck="false" />
          <input id="tool-endpoint" name="endpoint" value="hero" autocomplete="off" spellcheck="false" aria-label="Endpoint binary" />
          <button type="submit">Register tool</button>
        </div>
      </form>
      <p class="tools" role="status">No tools registered.</p>
      <div class="transcript" aria-live="polite"></div>
      <form class="chat-form">
        <label for="chat-message">Message</label>
        <div class="row">
          <input id="chat-message" name="message" value="Use the hero tool for hero_id signal and tell me the schema title." autocomplete="off" />
          <button type="submit">Send</button>
        </div>
      </form>
      <p class="status" role="status"></p>
    `;

    this.root.querySelector(".tool-form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const name = this.root.querySelector<HTMLInputElement>("#tool-name")?.value ?? "";
      const endpoint = this.root.querySelector<HTMLInputElement>("#tool-endpoint")?.value ?? "";
      void this.registerTool(name, endpoint);
    });
    this.root.querySelector(".chat-form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const input = this.root.querySelector<HTMLInputElement>("#chat-message");
      const message = input?.value ?? "";
      if (input) input.value = "";
      void this.send(message);
    });
    void this.refreshTools();
  }

  async registerTool(name: string, endpoint: string): Promise<unknown> {
    const status = this.root.querySelector(".status");
    if (status) status.textContent = "Registering tool…";
    const body = await this.post({
      action: "register",
      name,
      endpoint,
      description: `Run the ${endpoint} endpoint binary`,
      parameters: endpoint === "hero"
        ? {
            type: "object",
            required: ["hero_id"],
            properties: { hero_id: { type: "string", description: "Hero id, such as signal, desk, or order" } },
          }
        : { type: "object", properties: {} },
    });
    if (status) status.textContent = `Registered ${name} as endpoint ${endpoint}`;
    await this.refreshTools();
    return body;
  }

  async send(message: string): Promise<unknown> {
    const status = this.root.querySelector(".status");
    if (!message.trim()) {
      if (status) status.textContent = "Write a message first.";
      return null;
    }
    this.messages.push({ role: "user", content: message });
    this.renderTranscript();
    if (status) status.textContent = "Waiting for the local model…";
    const body = await this.post({ action: "chat", messages: this.messages }) as ChatReply;
    const reply = body.reply ?? body.error ?? "No reply";
    this.messages.push({ role: "assistant", content: reply });
    this.renderTranscript(body.tools_used);
    if (status) status.textContent = body.model ? `Model ${body.model}` : "";
    return body;
  }

  private async refreshTools(): Promise<void> {
    const tools = this.root.querySelector(".tools");
    try {
      const body = await this.post({ action: "tools" }) as ToolList;
      const names = (body.tools ?? []).map((tool) => `${tool.name} → ${tool.endpoint}`);
      if (tools) tools.textContent = names.length ? `Tools: ${names.join(", ")}` : "No tools registered.";
    } catch (error) {
      if (tools) tools.textContent = error instanceof Error ? error.message : "Could not list tools";
    }
  }

  private renderTranscript(toolsUsed?: Array<{ name: string; result: string }>): void {
    const transcript = this.root.querySelector(".transcript");
    if (!transcript) return;
    const lines = this.messages.map((message) => `<p><strong>${message.role}</strong> ${escapeHtml(message.content)}</p>`);
    if (toolsUsed?.length) {
      for (const tool of toolsUsed) {
        lines.push(`<pre class="schema">${escapeHtml(tool.name)}: ${escapeHtml(tool.result)}</pre>`);
      }
    }
    transcript.innerHTML = lines.join("");
  }

  private async post(body: unknown): Promise<unknown> {
    const response = await fetch(this.endpoint, {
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
      const message = typeof parsed === "object" && parsed && "error" in parsed
        ? String((parsed as { error: unknown }).error)
        : text.trim() || `request failed (${response.status})`;
      throw new Error(message);
    }
    return parsed;
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
