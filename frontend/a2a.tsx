/** A2A page. It shows the local Agent Card and sends a JSON-RPC message. */

import { useEffect, useState } from "react";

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


type AgentCard = {
  name?: string;
  description?: string;
  version?: string;
  skills?: Array<{ id: string; name: string; description: string }>;
  supportedInterfaces?: Array<{ url: string; protocolBinding: string; protocolVersion: string }>;
};

type TaskResult = {
  task?: {
    id?: string;
    status?: { state?: string };
    artifacts?: Array<{ parts?: Array<{ text?: string }> }>;
  };
  error?: { message?: string };
};

export function A2a() {
  const [card, setCard] = useState<AgentCard | null>(null);
  const [message, setMessage] = useState("Reply with the word pong.");
  const [status, setStatus] = useState("");
  const [reply, setReply] = useState("");
  const [taskId, setTaskId] = useState("");

  useEffect(() => {
    void loadCard();
  }, []);

  async function loadCard() {
    try {
      const response = await fetch("/.well-known/agent-card.json");
      const text = await response.text();
      if (!response.ok) throw new Error(text.trim() || `card request failed (${response.status})`);
      setCard(JSON.parse(text) as AgentCard);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "could not load the agent card");
    }
  }

  async function send() {
    const text = message.trim();
    if (!text) {
      setStatus("Write a message first.");
      return;
    }
    setStatus("Waiting for the local agent…");
    setReply("");
    try {
      const response = await fetch("/a2a", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "A2A-Version": "1.0",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "SendMessage",
          params: {
            message: {
              messageId: newId(),
              role: "ROLE_USER",
              parts: [{ text }],
            },
          },
        }),
      });
      const body = await response.json() as { result?: TaskResult; error?: { message?: string } };
      if (!response.ok || body.error) {
        throw new Error(body.error?.message || `A2A request failed (${response.status})`);
      }
      const task = body.result?.task;
      const answer = task?.artifacts?.[0]?.parts?.[0]?.text ?? "";
      setTaskId(task?.id ?? "");
      setReply(answer || "No reply");
      setStatus(task?.status?.state ? `Task ${task.status.state}` : "Done");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "A2A request failed");
    }
  }

  return (
    <section className="page">
      <p className="kicker">Agent to agent</p>
      <h2>A2A</h2>
      <p className="lede">Other agents discover this desk at the well-known Agent Card, then send JSON-RPC to the A2A endpoint. The local chat model answers.</p>
      {card ? (
        <div className="a2a-card">
          <p><strong>{card.name}</strong> {card.version}</p>
          <p>{card.description}</p>
          <p>{card.supportedInterfaces?.[0]?.url} · {card.supportedInterfaces?.[0]?.protocolBinding} {card.supportedInterfaces?.[0]?.protocolVersion}</p>
          <ul>
            {(card.skills ?? []).map((skill) => (
              <li key={skill.id}><strong>{skill.name}</strong> {skill.description}</li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="status">Loading the agent card…</p>
      )}
      <form
        className="chat-form"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <label htmlFor="a2a-message">Message</label>
        <div className="row">
          <input id="a2a-message" name="message" value={message} autoComplete="off" onChange={(event) => setMessage(event.target.value)} />
          <button type="submit">Send</button>
        </div>
      </form>
      {reply ? <pre className="schema">{reply}</pre> : null}
      {taskId ? <p className="status">Task {taskId}</p> : null}
      <p className="status" role="status">{status}</p>
    </section>
  );
}
