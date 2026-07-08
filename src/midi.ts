import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export type MidiNoteEvent = {
  beat: number;
  note: number | string;
  durationBeats?: number;
  velocity?: number;
  channel?: number;
};

export type MidiControlEvent = {
  beat: number;
  type: "cc";
  controller: number;
  value: number;
  channel?: number;
};

export type MidiTrackSpec = {
  name?: string;
  channel?: number;
  program?: number;
  notes?: MidiNoteEvent[];
  events?: MidiControlEvent[];
};

export type MidiFileSpec = {
  tempo?: number;
  ticksPerBeat?: number;
  tracks: MidiTrackSpec[];
};

const noteBase: Record<string, number> = {
  C: 0,
  "C#": 1,
  DB: 1,
  D: 2,
  "D#": 3,
  EB: 3,
  E: 4,
  F: 5,
  "F#": 6,
  GB: 6,
  G: 7,
  "G#": 8,
  AB: 8,
  A: 9,
  "A#": 10,
  BB: 10,
  B: 11
};

function clampByte(value: number): number {
  return Math.max(0, Math.min(127, Math.round(value)));
}

export function parseNote(note: number | string): number {
  if (typeof note === "number") return clampByte(note);
  const match = /^([A-Ga-g])([#bB]?)(-?\d+)$/.exec(note.trim());
  if (!match) {
    throw new Error(`Invalid MIDI note "${note}". Use a number or names like C3, F#4, Bb2.`);
  }
  const pitch = `${match[1].toUpperCase()}${match[2] === "b" ? "B" : match[2].toUpperCase()}`;
  const octave = Number.parseInt(match[3], 10);
  const base = noteBase[pitch];
  if (base === undefined) throw new Error(`Invalid MIDI note "${note}"`);
  return clampByte((octave + 1) * 12 + base);
}

function u16(value: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(value);
  return buf;
}

function u32(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(value);
  return buf;
}

function chunk(type: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(type, "ascii"), u32(body.length), body]);
}

function vlq(value: number): Buffer {
  let buffer = value & 0x7f;
  const bytes = [];
  while ((value >>= 7)) {
    buffer <<= 8;
    buffer |= (value & 0x7f) | 0x80;
  }
  while (true) {
    bytes.push(buffer & 0xff);
    if (buffer & 0x80) buffer >>= 8;
    else break;
  }
  return Buffer.from(bytes);
}

type RawEvent = {
  tick: number;
  order: number;
  bytes: number[];
};

function metaText(kind: number, text: string): number[] {
  const data = Buffer.from(text, "utf8");
  return [0xff, kind, ...vlq(data.length), ...data];
}

function createTrack(spec: MidiTrackSpec, ticksPerBeat: number, index: number): Buffer {
  const defaultChannel = spec.channel ?? index;
  const channel = Math.max(0, Math.min(15, defaultChannel));
  const events: RawEvent[] = [];

  if (spec.name) {
    events.push({ tick: 0, order: 0, bytes: metaText(0x03, spec.name) });
  }
  if (spec.program !== undefined) {
    events.push({ tick: 0, order: 1, bytes: [0xc0 | channel, clampByte(spec.program)] });
  }

  for (const note of spec.notes ?? []) {
    const tick = Math.max(0, Math.round(note.beat * ticksPerBeat));
    const duration = Math.max(1, Math.round((note.durationBeats ?? 1) * ticksPerBeat));
    const noteChannel = Math.max(0, Math.min(15, note.channel ?? channel));
    const pitch = parseNote(note.note);
    const velocity = clampByte(note.velocity ?? 90);
    events.push({ tick, order: 10, bytes: [0x90 | noteChannel, pitch, velocity] });
    events.push({ tick: tick + duration, order: 0, bytes: [0x80 | noteChannel, pitch, 0] });
  }

  for (const event of spec.events ?? []) {
    const tick = Math.max(0, Math.round(event.beat * ticksPerBeat));
    const eventChannel = Math.max(0, Math.min(15, event.channel ?? channel));
    events.push({
      tick,
      order: 5,
      bytes: [0xb0 | eventChannel, clampByte(event.controller), clampByte(event.value)]
    });
  }

  events.sort((a, b) => a.tick - b.tick || a.order - b.order);

  let cursor = 0;
  const body: Buffer[] = [];
  for (const event of events) {
    body.push(vlq(event.tick - cursor), Buffer.from(event.bytes));
    cursor = event.tick;
  }
  body.push(vlq(0), Buffer.from([0xff, 0x2f, 0x00]));
  return chunk("MTrk", Buffer.concat(body));
}

export async function writeMidiFile(spec: MidiFileSpec, outPath: string): Promise<{ path: string; tracks: number }> {
  const ticksPerBeat = spec.ticksPerBeat ?? 480;
  const tempo = spec.tempo ?? 120;
  if (!Array.isArray(spec.tracks) || spec.tracks.length === 0) {
    throw new Error("MIDI spec must contain at least one track");
  }

  const microsecondsPerQuarter = Math.round(60_000_000 / tempo);
  const tempoBytes = [
    (microsecondsPerQuarter >> 16) & 0xff,
    (microsecondsPerQuarter >> 8) & 0xff,
    microsecondsPerQuarter & 0xff
  ];
  const metaTrack = chunk(
    "MTrk",
    Buffer.from([
      0x00,
      0xff,
      0x51,
      0x03,
      ...tempoBytes,
      0x00,
      0xff,
      0x58,
      0x04,
      0x04,
      0x02,
      0x18,
      0x08,
      0x00,
      0xff,
      0x2f,
      0x00
    ])
  );

  const tracks = spec.tracks.map((track, index) => createTrack(track, ticksPerBeat, index));
  const header = chunk("MThd", Buffer.concat([u16(1), u16(tracks.length + 1), u16(ticksPerBeat)]));
  const target = path.resolve(outPath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, Buffer.concat([header, metaTrack, ...tracks]));
  return { path: target, tracks: tracks.length };
}
