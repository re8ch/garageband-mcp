export type ExecutionLevel = "background_safe" | "foreground_required" | "destructive";
export type JobOperation = "create" | "edit" | "import" | "export" | "critique";
export type JobStatus = "queued" | "running" | "waiting_user" | "succeeded" | "failed";

export type AssetRef = {
  id: string;
  name: string;
  path: string;
  kind: "project" | "audio" | "midi" | "loop" | "manifest" | "critique" | "diagnostic" | "other";
  sha256?: string;
  bytes?: number;
};

export type ArtifactRef = AssetRef & {
  createdAt: string;
};

export type JobCheckpoint = {
  at: string;
  phase: string;
  message: string;
  evidence?: unknown;
};

export type GarageBandJob = {
  id: string;
  projectId: string;
  operation: JobOperation;
  inputs: AssetRef[];
  instructions?: string;
  payload: Record<string, unknown>;
  status: JobStatus;
  executionLevel: ExecutionLevel;
  expectedImpact: string;
  recoverable: boolean;
  workerId?: string;
  artifacts: ArtifactRef[];
  checkpoints: JobCheckpoint[];
  error?: string;
  createdAt: string;
  updatedAt: string;
};

export type ProjectRecord = {
  id: string;
  name: string;
  projectPath?: string;
  createdAt: string;
  updatedAt: string;
};

export type WorkerRecord = {
  id: string;
  hostname: string;
  status: "online" | "busy" | "offline";
  activeJobId?: string;
  queueLength: number;
  capabilities: string[];
  garageBand?: unknown;
  updatedAt: string;
};

export type ProductEvent = {
  type: "job.updated" | "worker.updated" | "session.evidence";
  projectId?: string;
  jobId?: string;
  at: string;
  data: unknown;
};

export type CritiqueDimension = {
  id: string;
  label: string;
  score: number;
  confidence: number;
  evidence: Array<{ startSeconds: number; endSeconds: number; observation: string }>;
  suggestion: string;
};

export type CritiqueReport = {
  schemaVersion: "1.0";
  engineVersion: string;
  source: AssetRef;
  technical: Record<string, unknown>;
  inferred: {
    mood: string[];
    style: string[];
    instruments: string[];
    sections: Array<{ startSeconds: number; endSeconds: number; label: string }>;
  };
  dimensions: CritiqueDimension[];
  summaryZh: string;
  disclaimer: string;
  createdAt: string;
};
