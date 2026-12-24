/** Frontend. TypeScript, run with Bun. It talks only to the middleware. */

export type TaskSummary = {
  id: string;
  name: string;
  binary?: string;
  schema?: unknown;
};

export class Frontend {
  private readonly middlewareUrl: string;

  constructor(middlewareUrl: string) {
    this.middlewareUrl = middlewareUrl.replace(/\/$/, "");
  }

  async listTasks(): Promise<TaskSummary[]> {
    const response = await fetch(`${this.middlewareUrl}/tasks`);
    const text = await response.text();
    if (!response.ok) {
      throw new Error(text || `middleware returned ${response.status}`);
    }
    return JSON.parse(text) as TaskSummary[];
  }

  async agentCard(): Promise<unknown> {
    const response = await fetch(`${this.middlewareUrl}/.well-known/agent-card.json`);
    const text = await response.text();
    if (!response.ok) {
      throw new Error(text.trim() || `middleware returned ${response.status}`);
    }
    return JSON.parse(text) as unknown;
  }

  async sendA2a(body: string, version: string): Promise<unknown> {
    const response = await fetch(`${this.middlewareUrl}/a2a`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "A2A-Version": version || "1.0",
      },
      body,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(text.trim() || `middleware returned ${response.status}`);
    }
    return JSON.parse(text) as unknown;
  }

  async streamA2a(body: string, version: string): Promise<Response> {
    const response = await fetch(`${this.middlewareUrl}/a2a`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "A2A-Version": version || "1.0",
      },
      body,
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(text.trim() || `middleware returned ${response.status}`);
    }
    return response;
  }

  async streamTask(taskId: string, body: string): Promise<Response> {
    const response = await fetch(`${this.middlewareUrl}/tasks/${taskId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(text.trim() || `middleware returned ${response.status}`);
    }
    return response;
  }

  async runTask(taskId: string, body: unknown): Promise<unknown> {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const response = await fetch(`${this.middlewareUrl}/tasks/${taskId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(text.trim() || `middleware returned ${response.status}`);
    }
    return JSON.parse(text) as unknown;
  }
}
