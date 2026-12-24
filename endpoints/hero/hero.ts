/** TypeScript endpoint. Compiled to the task binary. Reads a hero_id from
 *  stdin and writes the JSON schema for that id to stdout.
 */

type JsonSchema = {
  $schema: string;
  $id: string;
  title: string;
  type: "object";
  required: string[];
  properties: Record<string, Record<string, unknown>>;
};

const schemas: Record<string, JsonSchema> = {
  signal: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "hero/signal",
    title: "Signal",
    type: "object",
    required: ["symbol", "side", "confidence"],
    properties: {
      symbol: { type: "string", minLength: 1 },
      side: { type: "string", enum: ["long", "short"] },
      confidence: { type: "number", minimum: 0, maximum: 1 },
    },
  },
  desk: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "hero/desk",
    title: "Desk",
    type: "object",
    required: ["desk_id", "owner"],
    properties: {
      desk_id: { type: "string", minLength: 1 },
      owner: { type: "string", minLength: 1 },
      open_tasks: { type: "integer", minimum: 0 },
    },
  },
  order: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "hero/order",
    title: "Order",
    type: "object",
    required: ["symbol", "quantity", "limit_price"],
    properties: {
      symbol: { type: "string", minLength: 1 },
      quantity: { type: "number", exclusiveMinimum: 0 },
      limit_price: { type: "number", exclusiveMinimum: 0 },
      time_in_force: { type: "string", enum: ["day", "gtc"] },
    },
  },
};

function reply(body: unknown, code = 0): never {
  process.stdout.write(`${JSON.stringify(body)}\n`);
  process.exit(code);
}

const raw = (await Bun.stdin.text()).trim();
if (raw.length === 0) {
  reply({ error: "hero_id is required" }, 1);
}

let heroId = "";
try {
  const parsed = JSON.parse(raw) as { hero_id?: unknown };
  if (typeof parsed.hero_id !== "string") {
    reply({ error: "hero_id must be a string" }, 1);
  }
  heroId = parsed.hero_id;
} catch {
  reply({ error: "request body must be JSON" }, 1);
}

if (!/^[A-Za-z0-9_-]{1,80}$/.test(heroId)) {
  reply({ error: "invalid hero_id", hero_id: heroId }, 1);
}

const schema = schemas[heroId];
if (!schema) {
  reply({ error: "unknown hero_id", hero_id: heroId, known: Object.keys(schemas) }, 1);
}

reply(schema);
