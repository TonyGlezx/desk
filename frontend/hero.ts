/** Hero component. It asks the frontend server for the schema of one hero_id. */

export class Hero {
  private readonly root: HTMLElement;
  private readonly endpoint: string;

  constructor(root: HTMLElement, endpoint = "/tasks/hero") {
    this.root = root;
    this.endpoint = endpoint;
  }

  mount(): void {
    this.root.innerHTML = `
      <p class="kicker">Registered task</p>
      <h1>Hero schema</h1>
      <p class="lede">Enter a hero_id. The TypeScript endpoint returns the JSON schema for that id.</p>
      <form>
        <label for="hero-id">hero_id</label>
        <div class="row">
          <input id="hero-id" name="hero_id" value="signal" autocomplete="off" spellcheck="false" />
          <button type="submit">Load schema</button>
        </div>
      </form>
      <p class="known">Known ids: <button type="button" data-hero="signal">signal</button> <button type="button" data-hero="desk">desk</button> <button type="button" data-hero="order">order</button></p>
      <p class="status" role="status"></p>
      <pre class="schema" hidden></pre>
    `;

    const form = this.root.querySelector("form");
    const input = this.root.querySelector<HTMLInputElement>("#hero-id");
    form?.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.load(input?.value ?? "");
    });
    this.root.querySelectorAll<HTMLButtonElement>("[data-hero]").forEach((button) => {
      button.addEventListener("click", () => {
        const heroId = button.dataset.hero ?? "";
        if (input) input.value = heroId;
        void this.load(heroId);
      });
    });
  }

  async load(heroId: string): Promise<unknown> {
    const status = this.root.querySelector(".status");
    const schema = this.root.querySelector<HTMLElement>(".schema");
    if (status) status.textContent = "Loading schema…";
    if (schema) {
      schema.hidden = true;
      schema.textContent = "";
    }

    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hero_id: heroId }),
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
        if (status) status.textContent = message;
        if (schema) {
          schema.hidden = false;
          schema.textContent = typeof body === "string" ? body : JSON.stringify(body, null, 2);
        }
        throw new Error(message);
      }
      if (status) status.textContent = `Schema for ${heroId}`;
      if (schema) {
        schema.hidden = false;
        schema.textContent = JSON.stringify(body, null, 2);
      }
      return body;
    } catch (error) {
      if (status && status.textContent === "Loading schema…") {
        status.textContent = error instanceof Error ? error.message : "schema request failed";
      }
      throw error;
    }
  }
}
