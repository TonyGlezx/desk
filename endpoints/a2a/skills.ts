/** Runtime skill list for the Agent Card. Activate and deactivate without rebuilding the binary. */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentSkill } from "@a2a-js/sdk";

const dataRoot = process.env.DESK_DATA ?? "data";
const skillDir = join(dataRoot, "a2a");
const skillPath = join(skillDir, "skills.json");

export type SkillRecord = {
  id: string;
  name: string;
  description: string;
  active: boolean;
  tags: string[];
  examples: string[];
  inputModes: string[];
  outputModes: string[];
};

const defaults: SkillRecord[] = [
  {
    id: "chat",
    name: "Local chat",
    description: "Answer a text message with the local model.",
    active: true,
    tags: ["chat", "local"],
    examples: ["Reply with the word pong."],
    inputModes: ["text/plain"],
    outputModes: ["text/plain"],
  },
  {
    id: "media",
    name: "Image and audio",
    description: "Read an attached image or audio clip and answer from it.",
    active: true,
    tags: ["vision", "audio"],
    examples: ["What color is this image?", "Describe this audio."],
    inputModes: ["image/png", "image/jpeg", "audio/wav"],
    outputModes: ["text/plain"],
  },
];

function validId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,80}$/.test(id);
}

function cleanText(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const text = value.trim();
  return text || fallback;
}

function asRecord(value: unknown): SkillRecord | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || !validId(item.id)) return null;
  return {
    id: item.id,
    name: cleanText(item.name, item.id),
    description: cleanText(item.description, ""),
    active: item.active !== false,
    tags: Array.isArray(item.tags) ? item.tags.filter((tag): tag is string => typeof tag === "string") : [],
    examples: Array.isArray(item.examples) ? item.examples.filter((example): example is string => typeof example === "string") : [],
    inputModes: Array.isArray(item.inputModes) ? item.inputModes.filter((mode): mode is string => typeof mode === "string") : ["text/plain"],
    outputModes: Array.isArray(item.outputModes) ? item.outputModes.filter((mode): mode is string => typeof mode === "string") : ["text/plain"],
  };
}

async function writeSkills(skills: SkillRecord[]): Promise<void> {
  await mkdir(skillDir, { recursive: true });
  const temp = `${skillPath}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify({ skills }, null, 2)}\n`);
  await rename(temp, skillPath);
}

export async function listSkills(): Promise<SkillRecord[]> {
  try {
    const parsed = JSON.parse(await readFile(skillPath, "utf8")) as { skills?: unknown };
    const skills = Array.isArray(parsed.skills) ? parsed.skills.map(asRecord).filter((item): item is SkillRecord => item !== null) : [];
    if (skills.length === 0) {
      await writeSkills(defaults);
      return defaults.map((skill) => ({ ...skill }));
    }
    return skills;
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
    await writeSkills(defaults);
    return defaults.map((skill) => ({ ...skill }));
  }
}

export async function cardSkills(): Promise<AgentSkill[]> {
  const skills = await listSkills();
  return skills.filter((skill) => skill.active).map((skill) => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    tags: skill.tags,
    examples: skill.examples,
    inputModes: skill.inputModes,
    outputModes: skill.outputModes,
    securityRequirements: [],
  }));
}

export async function skillActive(id: string): Promise<boolean> {
  const skills = await listSkills();
  return skills.some((skill) => skill.id === id && skill.active);
}

export async function addSkill(input: { id?: unknown; name?: unknown; description?: unknown }): Promise<SkillRecord[]> {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!validId(id)) throw new Error("skill id must be letters, digits, hyphen, or underscore");
  const name = cleanText(input.name, id);
  const description = cleanText(input.description, "");
  const skills = await listSkills();
  const existing = skills.find((skill) => skill.id === id);
  if (existing) {
    existing.name = name;
    existing.description = description;
    existing.active = true;
  } else {
    skills.push({
      id,
      name,
      description,
      active: true,
      tags: [],
      examples: [],
      inputModes: ["text/plain"],
      outputModes: ["text/plain"],
    });
  }
  await writeSkills(skills);
  return skills;
}

export async function setSkillActive(id: unknown, active: boolean): Promise<SkillRecord[]> {
  if (typeof id !== "string" || !validId(id)) throw new Error("skill id is required");
  const skills = await listSkills();
  const skill = skills.find((item) => item.id === id);
  if (!skill) throw new Error("skill is not registered");
  skill.active = active;
  await writeSkills(skills);
  return skills;
}
