import { writeMidiFile } from "../dist/midi.js";

const outPath =
  process.argv[2] ??
  new URL("../out/dreamy-electronic-a-minor-110.mid", import.meta.url).pathname;

const bars = 40;
const progression = [
  { chord: ["A2", "E3", "G3", "C4"], bass: ["A1", "E2"] }, // Am7
  { chord: ["F2", "C3", "E3", "A3"], bass: ["F1", "C2"] }, // Fmaj7
  { chord: ["C3", "G3", "B3", "E4"], bass: ["C2", "G2"] }, // Cmaj7
  { chord: ["G2", "D3", "E3", "B3"], bass: ["G1", "D2"] }  // G6
];

const piano = [];
const bass = [];
const drums = [];
const lead = [];

for (let bar = 0; bar < bars; bar += 1) {
  const beat = bar * 4;
  const harmony = progression[bar % progression.length];
  const introOrOutro = bar < 4 || bar >= 36;

  for (const note of harmony.chord) {
    piano.push({
      beat,
      note,
      durationBeats: introOrOutro ? 3.8 : 3.55,
      velocity: introOrOutro ? 55 : bar >= 24 && bar < 36 ? 78 : 66
    });
  }

  if (bar >= 4 && bar < 36) {
    bass.push(
      { beat, note: harmony.bass[0], durationBeats: 1.75, velocity: 82 },
      { beat: beat + 2, note: harmony.bass[1], durationBeats: 1.75, velocity: 72 }
    );
  }

  if (bar >= 4 && bar < 36) {
    const chorus = bar >= 24;
    drums.push(
      { beat, note: 36, durationBeats: 0.18, velocity: chorus ? 112 : 96 },
      { beat: beat + 1, note: 38, durationBeats: 0.18, velocity: 100 },
      { beat: beat + 2, note: 36, durationBeats: 0.18, velocity: chorus ? 106 : 90 },
      { beat: beat + 3, note: 38, durationBeats: 0.18, velocity: 104 }
    );
    for (let step = 0; step < 8; step += 1) {
      drums.push({
        beat: beat + step * 0.5,
        note: step === 7 && chorus ? 46 : 42,
        durationBeats: 0.1,
        velocity: step % 2 === 0 ? 68 : 52
      });
    }
    if (chorus) {
      drums.push({ beat, note: 49, durationBeats: 0.3, velocity: 88 });
    }
  }
}

const hook = [
  [0, "E4", 0.75],
  [1, "A4", 0.75],
  [2, "C5", 0.5],
  [2.5, "B4", 0.5],
  [3, "A4", 1],
  [4, "E4", 0.75],
  [5, "G4", 0.75],
  [6, "A4", 0.5],
  [6.5, "G4", 0.5],
  [7, "E4", 1]
];

for (const startBar of [8, 16, 24, 28, 32]) {
  const start = startBar * 4;
  for (const [offset, note, durationBeats] of hook) {
    lead.push({
      beat: start + offset,
      note,
      durationBeats,
      velocity: startBar >= 24 ? 92 : 76
    });
  }
}

// A short answer phrase makes the final chorus feel resolved.
for (const [offset, note, durationBeats] of [
  [0, "C5", 0.75],
  [1, "B4", 0.75],
  [2, "A4", 1.5],
  [4, "G4", 0.75],
  [5, "E4", 0.75],
  [6, "A4", 2]
]) {
  lead.push({ beat: 34 * 4 + offset, note, durationBeats, velocity: 84 });
}

const result = await writeMidiFile(
  {
    tempo: 110,
    ticksPerBeat: 480,
    tracks: [
      { name: "Dreamy Electric Piano", channel: 0, program: 4, notes: piano },
      { name: "Warm Synth Bass", channel: 1, program: 38, notes: bass },
      { name: "Dream Pop Drums", channel: 9, notes: drums },
      { name: "Starlight Hook", channel: 2, program: 81, notes: lead }
    ]
  },
  outPath
);

console.log(JSON.stringify({ ...result, bars, seconds: (bars * 4 * 60) / 110 }, null, 2));
