import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { GarageBandJob, ProjectRecord } from "./types.js";

type StoreData = {
  projects: Record<string, ProjectRecord>;
  jobs: Record<string, GarageBandJob>;
};

export class ProductStore {
  readonly root: string;
  readonly jobsRoot: string;
  readonly projectsRoot: string;
  private readonly statePath: string;
  private state: StoreData = { projects: {}, jobs: {} };
  private writeChain: Promise<void> = Promise.resolve();

  constructor(root: string) {
    this.root = path.resolve(root);
    this.jobsRoot = path.join(this.root, "jobs");
    this.projectsRoot = path.join(this.root, "projects");
    this.statePath = path.join(this.root, "state.json");
  }

  async initialize() {
    await Promise.all([mkdir(this.jobsRoot, { recursive: true }), mkdir(this.projectsRoot, { recursive: true })]);
    try {
      this.state = JSON.parse(await readFile(this.statePath, "utf8")) as StoreData;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.flush();
    }
  }

  listProjects() {
    return Object.values(this.state.projects);
  }

  getProject(id: string) {
    return this.state.projects[id];
  }

  async putProject(project: ProjectRecord) {
    this.state.projects[project.id] = project;
    await this.flush();
    return project;
  }

  listJobs() {
    return Object.values(this.state.jobs).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  getJob(id: string) {
    return this.state.jobs[id];
  }

  async putJob(job: GarageBandJob) {
    this.state.jobs[job.id] = job;
    await mkdir(this.jobDirectory(job.id), { recursive: true });
    await this.flush();
    return job;
  }

  jobDirectory(id: string) {
    return path.join(this.jobsRoot, id);
  }

  async flush() {
    const snapshot = JSON.stringify(this.state, null, 2);
    this.writeChain = this.writeChain.then(async () => {
      const temporary = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, snapshot);
      await rename(temporary, this.statePath);
    });
    await this.writeChain;
  }
}
