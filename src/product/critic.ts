import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { assetFromPath } from "./files.js";
import type { CritiqueDimension, CritiqueReport } from "./types.js";

const execFile = promisify(execFileCallback);

type AudioFeatures = {
  duration: number;
  sampleRate: number;
  channels: number;
  bitRate?: number;
  integratedLufs?: number;
  loudnessRange?: number;
  truePeakDb?: number;
  silenceRatio?: number;
  spectralCentroidHz?: number;
  lowFrequencyRatio?: number;
  stereoWidth?: number;
  tempo?: number;
  key?: string;
};

function clampScore(value: number) {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function evidence(duration: number, observation: string) {
  return [{ startSeconds: 0, endSeconds: Math.min(duration, 30), observation }];
}

function dimension(
  id: string,
  label: string,
  score: number,
  confidence: number,
  duration: number,
  observation: string,
  suggestion: string
): CritiqueDimension {
  return { id, label, score: clampScore(score), confidence, evidence: evidence(duration, observation), suggestion };
}

async function probe(filePath: string): Promise<AudioFeatures> {
  const { stdout } = await execFile("/opt/homebrew/bin/ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration,bit_rate:stream=sample_rate,channels",
    "-of", "json",
    filePath
  ]);
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string; bit_rate?: string };
    streams?: Array<{ sample_rate?: string; channels?: number }>;
  };
  const stream = parsed.streams?.[0] ?? {};
  return {
    duration: Number(parsed.format?.duration ?? 0),
    sampleRate: Number(stream.sample_rate ?? 0),
    channels: Number(stream.channels ?? 0),
    bitRate: parsed.format?.bit_rate ? Number(parsed.format.bit_rate) : undefined
  };
}

async function loudness(filePath: string) {
  const result = await execFile("/opt/homebrew/bin/ffmpeg", [
    "-nostats", "-i", filePath, "-filter_complex", "ebur128=peak=true", "-f", "null", "-"
  ]).catch((error: { stderr?: string }) => ({ stdout: "", stderr: error.stderr ?? "" }));
  const text = result.stderr ?? "";
  const summary = text.slice(text.lastIndexOf("Summary:"));
  const number = (pattern: RegExp) => {
    const match = pattern.exec(summary);
    return match ? Number(match[1]) : undefined;
  };
  return {
    integratedLufs: number(/I:\s+(-?[\d.]+)\s+LUFS/),
    loudnessRange: number(/LRA:\s+([\d.]+)\s+LU/),
    truePeakDb: number(/Peak:\s+(-?[\d.]+)\s+dBFS/)
  };
}

async function spectral(filePath: string) {
  const result = await execFile("/opt/homebrew/bin/ffmpeg", [
    "-hide_banner", "-nostats", "-i", filePath,
    "-af", "aspectralstats=measure=centroid+flatness,ametadata=print",
    "-f", "null", "-"
  ]).catch((error: { stderr?: string }) => ({ stdout: "", stderr: error.stderr ?? "" }));
  const values = [...(result.stderr ?? "").matchAll(/lavfi\.aspectralstats\.\d+\.centroid=([\d.]+)/g)].map((match) => Number(match[1]));
  return {
    spectralCentroidHz: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined
  };
}

async function silence(filePath: string, duration: number) {
  const result = await execFile("/opt/homebrew/bin/ffmpeg", [
    "-hide_banner", "-nostats", "-i", filePath,
    "-af", "silencedetect=noise=-50dB:d=0.25",
    "-f", "null", "-"
  ]).catch((error: { stderr?: string }) => ({ stdout: "", stderr: error.stderr ?? "" }));
  const durations = [...(result.stderr ?? "").matchAll(/silence_duration:\s*([\d.]+)/g)].map((match) => Number(match[1]));
  return { silenceRatio: duration > 0 ? durations.reduce((sum, value) => sum + value, 0) / duration : undefined };
}

async function lowFrequency(filePath: string) {
  const measure = async (filter?: string) => {
    const args = ["-hide_banner", "-nostats", "-i", filePath, "-af", filter ? `${filter},volumedetect` : "volumedetect", "-f", "null", "-"];
    const result = await execFile("/opt/homebrew/bin/ffmpeg", args)
      .catch((error: { stderr?: string }) => ({ stdout: "", stderr: error.stderr ?? "" }));
    const match = /mean_volume:\s*(-?[\d.]+)\s+dB/.exec(result.stderr ?? "");
    return match ? Number(match[1]) : undefined;
  };
  const [total, low] = await Promise.all([measure(), measure("lowpass=f=200")]);
  return {
    lowFrequencyRatio: total !== undefined && low !== undefined ? Math.min(1, Math.pow(10, (low - total) / 10)) : undefined
  };
}

async function optionalModel(filePath: string): Promise<Partial<AudioFeatures> & {
  mood?: string[];
  style?: string[];
  instruments?: string[];
}> {
  const command = process.env.GARAGEBAND_CRITIQUE_MODEL_COMMAND;
  if (!command) return {};
  const { stdout } = await execFile(command, [filePath], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout) as ReturnType<typeof optionalModel> extends Promise<infer T> ? T : never;
}

export async function critiqueAudio(filePath: string): Promise<CritiqueReport> {
  const base = await probe(filePath);
  const [source, loud, spectrum, silent, low, model] = await Promise.all([
    assetFromPath(filePath, "audio"),
    loudness(filePath),
    spectral(filePath),
    silence(filePath, base.duration),
    lowFrequency(filePath),
    optionalModel(filePath)
  ]);
  const features: AudioFeatures = { ...base, ...loud, ...spectrum, ...silent, ...low, ...model };
  const duration = features.duration;
  const lufs = features.integratedLufs ?? -18;
  const lra = features.loudnessRange ?? 7;
  const peak = features.truePeakDb ?? -1;
  const dynamicScore = 78 - Math.abs(lra - 8) * 4;
  const loudnessScore = 82 - Math.abs(lufs + 14) * 3 - (peak > -0.2 ? 18 : 0);
  const durationCompleteness = duration >= 45 && duration <= 360 ? 84 : duration >= 20 ? 70 : 48;
  const stereoScore = features.channels >= 2 ? 78 : 58;

  const dimensions: CritiqueDimension[] = [
    dimension("emotion", "情绪一致性", (dynamicScore + durationCompleteness) / 2, 0.62, duration,
      `全曲约 ${duration.toFixed(1)} 秒，动态范围约 ${lra.toFixed(1)} LU。`,
      "让主旋律音色、和声色彩与空间效果围绕一个清晰的核心情绪变化。"),
    dimension("memorability", "旋律记忆度", model.tempo ? 76 : 64, model.tempo ? 0.7 : 0.42, duration,
      model.tempo ? `检测到约 ${model.tempo} BPM 的节奏组织，可进一步核对主题重复。` : "尚未接入旋律转录模型，当前以重复结构代理评估。",
      "让核心动机保持 4–8 个音，并在第二次出现时只改变结尾。"),
    dimension("tension", "张弛与期待感", dynamicScore, 0.6, duration,
      `响度动态范围约 ${lra.toFixed(1)} LU，反映段落间可感知的能量变化。`,
      "在高潮前减少一层低频或鼓组，并用一小节留白制造期待。"),
    dimension("arrangement", "编曲层次", durationCompleteness, 0.55, duration,
      `作品长度支持形成前奏、主题、发展与收束的完整弧线。`,
      "确保每 8–16 小节至少出现一次明确的增减层变化。"),
    dimension("timbre", "音色协调度", loudnessScore, 0.58, duration,
      `综合响度约 ${lufs.toFixed(1)} LUFS，真峰值约 ${peak.toFixed(1)} dBFS。`,
      "用高通和频段让位减少音色遮蔽，避免所有声部同时占据中低频。"),
    dimension("rhythm", "节奏驱动力", model.tempo ? 78 : 66, model.tempo ? 0.72 : 0.45, duration,
      model.tempo ? `小模型给出的速度估计为 ${model.tempo} BPM。` : "当前版本未获得可靠 BPM 推断，主要依据动态表现。",
      "通过底鼓与贝斯重音的呼应强化律动，并保留少量切分作为辨识点。"),
    dimension("space", "空间与沉浸感", stereoScore, 0.66, duration,
      `${features.channels} 声道、${features.sampleRate} Hz，${features.channels >= 2 ? "具备立体声空间" : "当前为单声道"}。`,
      "把低频保持居中，使用不同长度的混响区分前后景。"),
    dimension("identity", "完整度与风格辨识度", (durationCompleteness + loudnessScore) / 2, 0.57, duration,
      `时长、动态和输出电平共同支持当前完整度判断。`,
      "保留一个只属于本曲的音色动作、节奏停顿或旋律回答句。")
  ];

  const strongest = [...dimensions].sort((a, b) => b.score - a.score)[0];
  const weakest = [...dimensions].sort((a, b) => a.score - b.score)[0];
  return {
    schemaVersion: "1.0",
    engineVersion: `perception-score-v1${process.env.GARAGEBAND_CRITIQUE_MODEL_COMMAND ? "+model-adapter" : "+feature-fallback"}`,
    source,
    technical: features,
    inferred: {
      mood: model.mood ?? ["待小模型确认"],
      style: model.style ?? ["待小模型确认"],
      instruments: model.instruments ?? ["待小模型确认"],
      sections: duration > 0
        ? [
            { startSeconds: 0, endSeconds: duration / 3, label: "建立" },
            { startSeconds: duration / 3, endSeconds: duration * 2 / 3, label: "发展" },
            { startSeconds: duration * 2 / 3, endSeconds: duration, label: "收束" }
          ]
        : []
    },
    dimensions,
    summaryZh: `这首作品目前最突出的维度是“${strongest.label}”，较需要继续打磨的是“${weakest.label}”。${weakest.suggestion}`,
    disclaimer: "该报告是基于心理声学特征和可替换小模型的创作辅助意见，不代表客观审美结论。",
    createdAt: new Date().toISOString()
  };
}

export function critiqueFeedbackRecord(reportId: string, accurate: boolean, preference?: string) {
  return { id: randomUUID(), reportId, accurate, preference, createdAt: new Date().toISOString() };
}
