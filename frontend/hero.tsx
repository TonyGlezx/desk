/** Hero component. It asks the frontend server for the schema of one hero_id. */

import { useState } from "react";

const knownIds = ["signal", "desk", "order"] as const;

export function Hero() {
  const [heroId, setHeroId] = useState("signal");
  const [status, setStatus] = useState("");
  const [schema, setSchema] = useState<string | null>(null);

  async function load(nextId: string) {
    setHeroId(nextId);
    setStatus("Loading schema…");
    setSchema(null);
    try {
      const response = await fetch("/tasks/hero", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hero_id: nextId }),
      });
      const text = await response.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = text;
      }
      if (!response.ok) {
        const message = typeof body === "object" && body && "error" in body
          ? String((body as { error: unknown }).error)
          : text.trim() || `request failed (${response.status})`;
        setStatus(message);
        setSchema(typeof body === "string" ? body : JSON.stringify(body, null, 2));
        return;
      }
      setStatus(`Schema for ${nextId}`);
      setSchema(JSON.stringify(body, null, 2));
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "schema request failed");
    }
  }

  return (
    <section className="page hero">
      <p className="kicker">Registered task</p>
      <h1>Hero schema</h1>
      <p className="lede">Enter a hero_id. The TypeScript endpoint returns the JSON schema for that id.</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void load(heroId);
        }}
      >
        <label htmlFor="hero-id">hero_id</label>
        <div className="row">
          <input
            id="hero-id"
            name="hero_id"
            value={heroId}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setHeroId(event.target.value)}
          />
          <button type="submit">Load schema</button>
        </div>
      </form>
      <p className="known">
        Known ids:{" "}
        {knownIds.map((id) => (
          <button key={id} type="button" onClick={() => void load(id)}>
            {id}
          </button>
        ))}
      </p>
      <p className="status" role="status">{status}</p>
      {schema !== null ? <pre className="schema">{schema}</pre> : null}
    </section>
  );
}
