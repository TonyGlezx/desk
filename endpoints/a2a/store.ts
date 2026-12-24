/** File-backed A2A task store. Each request is a new process, so tasks live on disk. */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ListTasksRequest, ListTasksResponse, Task } from "@a2a-js/sdk";
import type { ServerCallContext, TaskStore } from "@a2a-js/sdk/server";

const dataRoot = process.env.DESK_DATA ?? "data";
const taskDir = join(dataRoot, "a2a", "tasks");

function taskPath(taskId: string): string {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(taskId)) {
    throw new Error("invalid task id");
  }
  return join(taskDir, `${taskId}.json`);
}

async function ensureDir(): Promise<void> {
  await mkdir(taskDir, { recursive: true });
}

export class FileTaskStore implements TaskStore {
  async save(task: Task, _context: ServerCallContext): Promise<void> {
    await ensureDir();
    await writeFile(taskPath(task.id), `${JSON.stringify(task)}\n`);
  }

  async load(taskId: string, _context: ServerCallContext): Promise<Task | undefined> {
    try {
      const text = await readFile(taskPath(taskId), "utf8");
      return JSON.parse(text) as Task;
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async list(params: ListTasksRequest, context: ServerCallContext): Promise<ListTasksResponse> {
    await ensureDir();
    const names = (await readdir(taskDir)).filter((name) => name.endsWith(".json")).sort();
    const tasks: Task[] = [];
    for (const name of names) {
      const task = await this.load(name.slice(0, -5), context);
      if (!task) continue;
      if (params.contextId && task.contextId !== params.contextId) continue;
      if (params.status && task.status?.state !== params.status) continue;
      if (params.statusTimestampAfter) {
        const stamp = task.status?.timestamp ?? "";
        if (!stamp || stamp < params.statusTimestampAfter) continue;
      }
      tasks.push(task);
    }
    tasks.sort((left, right) => (right.status?.timestamp ?? "").localeCompare(left.status?.timestamp ?? ""));
    const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 50));
    const start = params.pageToken ? Number(params.pageToken) || 0 : 0;
    const page = tasks.slice(start, start + pageSize).map((task) => {
      if (params.includeArtifacts) return task;
      const { artifacts: _artifacts, ...rest } = task;
      return rest as Task;
    });
    const next = start + pageSize < tasks.length ? String(start + pageSize) : "";
    return {
      tasks: page,
      nextPageToken: next,
      pageSize,
      totalSize: tasks.length,
    };
  }
}
