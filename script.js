const {
  Renderer,
  Stave,
  StaveNote,
  Voice,
  Formatter,
  TickContext,
  Accidental,
  ModifierContext,
} = Vex.Flow;

// --- Piano audio synthesis ---
// Frequencies are derived from the note key (e.g. "c/4") in equal temperament
// rather than stored in a table, so any note added to any clef gets audio for
// free. A4 ("a/4") = 440 Hz is the reference; each semitone multiplies by
// 2^(1/12). MIDI note 69 is A4, which anchors the formula.
const SEMITONE_FROM_C = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };

function noteFrequency(noteKey) {
  const [name, octaveStr] = noteKey.split("/");
  // The note pools are all naturals, but a key's tonic can be sharp or flat
  // ("f#/4", "bb/4"), so any accidentals after the letter shift the semitone.
  const letter = name[0];
  let semitone = SEMITONE_FROM_C[letter];
  for (const mark of name.slice(1)) semitone += mark === "#" ? 1 : -1;
  const midi = (parseInt(octaveStr, 10) + 1) * 12 + semitone;
  return 440 * 2 ** ((midi - 69) / 12);
}

let audioCtx = null;

function getAudioContext() {
  if (!audioCtx) audioCtx = new AudioContext();
  return audioCtx;
}

// --- Instruments ---
// What the notes are played on, picked in the settings and kept under
// "instrument". Each is a set of recorded notes in sounds/<id>/, taken from
// the FluidR3_GM soundfont (see sounds/README.md for the licence). `level`
// evens the three out — the recordings peak around a tenth of full scale, and
// a clarinet holds its level where a piano's has fallen away. `sustain` says
// how much of a note's asked-for length the instrument is held for: a struck
// or plucked note dies away by itself, but a blown one lasts as long as it is
// let, and consecutive notes held their full length smear into each other.
const INSTRUMENTS = [
  { id: "piano", level: 7, sustain: 1 },
  { id: "guitar", level: 5, sustain: 1 },
  { id: "clarinet", level: 3.5, sustain: 0.55 },
];
const INSTRUMENT_STORAGE_KEY = "instrument";

function findInstrument(id) {
  return INSTRUMENTS.find((i) => i.id === id) || INSTRUMENTS[0];
}

let currentInstrument = findInstrument(
  localStorage.getItem(INSTRUMENT_STORAGE_KEY),
);

// Every third semitone is recorded, A1 through Es6, which is the whole of what
// the clefs, the key chords and an altered interval can ask for. A note in
// between is the nearest recording played a semitone fast or slow — close
// enough that the instrument still sounds like itself, at a third of the
// download.
const SAMPLE_NAMES = { 0: "C", 3: "Eb", 6: "Gb", 9: "A" };
const SAMPLE_LOWEST_MIDI = 33;
const SAMPLE_HIGHEST_MIDI = 87;
const SAMPLE_STEP = 3;

function sampleFile(instrumentId, midi) {
  const name = SAMPLE_NAMES[midi % 12] + (Math.floor(midi / 12) - 1);
  return `sounds/${instrumentId}/${name}.mp3`;
}

// Where a recording actually begins. An mp3 opens with a few hundredths of a
// second of nothing, which is enough to put a note audibly behind the picture
// it belongs to, so playback starts just ahead of the first real sample.
function sampleOnset(buffer) {
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) {
    if (Math.abs(data[i]) > 0.002) {
      return Math.max(0, i / buffer.sampleRate - 0.005);
    }
  }
  return 0;
}

// The recordings of each instrument asked for so far, as a promise of
// [{ midi, buffer, onset }] and — once it has settled — the list itself.
// Decoded on an OfflineAudioContext, so loading at startup does not have to
// open the real one before the player has pressed anything. A file that fails
// to load is simply left out and its neighbours cover for it; with none at all
// (the page opened straight off the disk, where fetch is refused) the list is
// empty and playTone falls back to the synthesised note.
const instrumentLoads = new Map();
const instrumentSamples = new Map();

// An instrument may name a narrower run of recordings than the full one with
// `low` and `high` — the listening game's instruments only have the octave and
// a half they are played in.
function loadInstrument(instrument) {
  if (instrumentLoads.has(instrument.id)) {
    return instrumentLoads.get(instrument.id);
  }
  const decoder = new OfflineAudioContext(1, 1, 44100);
  const loads = [];
  for (
    let midi = instrument.low ?? SAMPLE_LOWEST_MIDI;
    midi <= (instrument.high ?? SAMPLE_HIGHEST_MIDI);
    midi += SAMPLE_STEP
  ) {
    loads.push(
      fetch(sampleFile(instrument.id, midi))
        .then((response) => {
          if (!response.ok) throw new Error(response.statusText);
          return response.arrayBuffer();
        })
        .then((data) => decoder.decodeAudioData(data))
        .then((buffer) => ({ midi, buffer, onset: sampleOnset(buffer) }))
        .catch(() => null),
    );
  }
  const loading = Promise.all(loads).then((samples) => {
    const loaded = samples.filter(Boolean);
    instrumentSamples.set(instrument.id, loaded);
    return loaded;
  });
  instrumentLoads.set(instrument.id, loading);
  return loading;
}

// One note off an instrument's recordings, `length` seconds of it. Returns the
// nodes playing it, so a caller that may need to cut it short can, or null when
// there are no recordings to play it from.
function startSample(instrument, freq, length, delay, gain) {
  const samples = instrumentSamples.get(instrument.id);
  if (!samples || samples.length === 0) return null;

  const midi = 69 + 12 * Math.log2(freq / 440);
  let nearest = samples[0];
  for (const sample of samples) {
    if (Math.abs(sample.midi - midi) < Math.abs(nearest.midi - midi)) {
      nearest = sample;
    }
  }

  const ctx = getAudioContext();
  const now = ctx.currentTime + delay;
  const level = gain * instrument.level;

  const source = ctx.createBufferSource();
  source.buffer = nearest.buffer;
  source.playbackRate.value = 2 ** ((midi - nearest.midi) / 12);

  // Held, then let go over the last third rather than cut: the recording's own
  // decay does the shaping, and this only keeps the end from clicking.
  const env = ctx.createGain();
  env.gain.setValueAtTime(level, now);
  env.gain.setValueAtTime(level, now + length * 0.65);
  env.gain.exponentialRampToValueAtTime(0.001, now + length);

  source.connect(env);
  env.connect(ctx.destination);
  source.start(now, nearest.onset);
  source.stop(now + length + 0.05);
  return { source, env };
}

// One note off the current instrument's recordings. Returns false when there
// are none to play it from, which is playTone's cue to synthesise it instead.
function playSample(freq, duration, delay, gain) {
  const length = duration * currentInstrument.sustain;
  return startSample(currentInstrument, freq, length, delay, gain) !== null;
}

// One note. `delay` schedules it that many seconds ahead on the audio clock
// rather than on a timer, so the notes of a chord sound together; `gain` is
// turned down for those, since three of them play at once. It is played off
// the current instrument's recordings, and synthesised — layered sines with an
// exponential decay, the sound the app had before it had recordings — while
// those are still loading or where they cannot be had.
function playTone(freq, duration = 1.2, delay = 0, gain = 0.5) {
  if (!Number.isFinite(freq)) return;
  if (playSample(freq, duration, delay, gain)) return;

  const ctx = getAudioContext();
  const now = ctx.currentTime + delay;

  const harmonics = [
    { ratio: 1, gain: 0.4 },
    { ratio: 2, gain: 0.15 },
    { ratio: 3, gain: 0.06 },
    { ratio: 4, gain: 0.03 },
  ];

  const master = ctx.createGain();
  master.gain.setValueAtTime(gain, now);
  master.connect(ctx.destination);

  for (const h of harmonics) {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();

    osc.type = "sine";
    osc.frequency.setValueAtTime(freq * h.ratio, now);

    env.gain.setValueAtTime(h.gain, now);
    env.gain.exponentialRampToValueAtTime(0.001, now + duration);

    osc.connect(env);
    env.connect(master);
    osc.start(now);
    osc.stop(now + duration);
  }
}

function playPianoNote(noteKey, duration = 1.2, delay = 0) {
  playTone(noteFrequency(noteKey), duration, delay);
}

// --- Triads ---
// A key is heard as its tonic chord, and a signature belongs to two keys — the
// major and the relative minor sharing it. So both are sounded, one after the
// other, in the order the name reads: C major, then A minor.
//
// Built from semitone offsets off the major tonic's frequency rather than from
// note keys, because the spellings would be the awkward part: the third of a
// Cis major triad is Eis, and of an Ais minor one a plain Cis. What is being
// taught here is the sound of the chord, not how it is written.
const MAJOR_TRIAD = [0, 4, 7];
const MINOR_TRIAD = [0, 3, 7];
// Where the relative minor's tonic sits: a minor third below the major's.
const RELATIVE_MINOR_SEMITONES = -3;
// Long enough that the first chord is heard as a chord rather than as the front
// of the second one.
const TRIAD_GAP_SECONDS = 1.1;

function playTriad(rootFreq, offsets, delay = 0) {
  for (const semitones of offsets) {
    playTone(rootFreq * 2 ** (semitones / 12), 1.5, delay, 0.3);
  }
}

function playKeyTriads(key) {
  const root = noteFrequency(key.tonic);
  if (!Number.isFinite(root)) return;
  playTriad(root, MAJOR_TRIAD);
  playTriad(
    root * 2 ** (RELATIVE_MINOR_SEMITONES / 12),
    MINOR_TRIAD,
    TRIAD_GAP_SECONDS,
  );
}

function playErrorTone(duration = 0.35) {
  const ctx = getAudioContext();
  const now = ctx.currentTime;

  const master = ctx.createGain();
  master.gain.setValueAtTime(0.18, now);
  master.gain.exponentialRampToValueAtTime(0.001, now + duration);
  master.connect(ctx.destination);

  for (const freq of [185, 196]) {
    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(freq, now);
    osc.connect(master);
    osc.start(now);
    osc.stop(now + duration);
  }
}

// --- Melodies ---
// The round-length picker offers a handful of rounds that are a tune rather
// than a number. Each one is written as offsets in diatonic steps from the
// note it opens on, paired with that note's length in beats: the offsets place
// the tune in whatever clef is showing. The beats are kept as a record of the
// tune but nothing reads them — the staff draws it as plain quarter notes like
// every other round, and the finished tune is not played back. An offset of
// `null` is a rest: it is not a note to name, so it never reaches the staff.
//
// A tune can only be moved by whole octaves. Every note here is a natural and
// no clef's pool has accidentals, so shifting one by anything else would
// change the tune rather than transpose it. `opensOn` is the letter of the
// note at offset 0, and the candidate octaves are counted from it.
//
// Every tune is out of copyright — folk melodies and two dated compositions.
// They are listed narrowest span first and then shortest, because the span is
// what makes a tune hard to read and the picker is read from the top down.
const MELODIES = [
  {
    // Maijall' oli karitsa / Mary Had a Little Lamb — American traditional,
    // 1830s. Five notes, C to G, and the tune every beginner book opens with.
    id: "mary-lamb",
    opensOn: "e",
    notes: [
      [0, 1], [-1, 1], [-2, 1], [-1, 1],
      [0, 1], [0, 1], [0, 2],
      [-1, 1], [-1, 1], [-1, 2],
      [0, 1], [2, 1], [2, 2],
      [0, 1], [-1, 1], [-2, 1], [-1, 1],
      [0, 1], [0, 1], [0, 1], [0, 1],
      [-1, 1], [-1, 1], [0, 1], [-1, 1],
      [-2, 4],
    ],
  },
  {
    // Kulkuset / Jingle Bells — James Lord Pierpont, 1857. The chorus once
    // through, to the end of "one-horse open sleigh". The quarter rests after
    // each "jingle bells" are part of the tune, not padding: the gap is what
    // the phrase is heard by.
    id: "jingle-bells",
    opensOn: "e",
    notes: [
      [0, 1], [0, 1], [0, 1], [null, 1],
      [0, 1], [0, 1], [0, 1], [null, 1],
      [0, 1], [2, 1], [-2, 1.5], [-1, 0.5],
      [0, 3], [null, 1],
      [1, 1], [1, 1], [1, 1.5], [1, 0.5],
      [1, 1], [0, 1], [0, 1], [0, 0.5], [0, 0.5],
      [0, 1], [-1, 1], [-1, 1], [0, 1],
      [-1, 2], [2, 2],
    ],
  },
  {
    // Oodi ilolle — the "Freude" theme from the finale of Beethoven's Ninth
    // (1824). It opens on the third of the scale, so its candidate octaves are
    // the Es the clef can reach.
    id: "ode-to-joy",
    opensOn: "e",
    notes: [
      [0, 1], [0, 1], [1, 1], [2, 1],
      [2, 1], [1, 1], [0, 1], [-1, 1],
      [-2, 1], [-2, 1], [-1, 1], [0, 1],
      [0, 1.5], [-1, 0.5], [-1, 2],
      [0, 1], [0, 1], [1, 1], [2, 1],
      [2, 1], [1, 1], [0, 1], [-1, 1],
      [-2, 1], [-2, 1], [-1, 1], [0, 1],
      [-1, 1.5], [-2, 0.5], [-2, 2],
    ],
  },
  {
    // Ukko Nooa / Gubben Noak — Swedish traditional, the words Bellman's
    // (1766). The tune Finnish and Swedish piano schools start on, because it
    // asks for nothing but the five white keys from C to G. Form is A B B' A.
    id: "ukko-nooa",
    opensOn: "c",
    notes: [
      [0, 1], [0, 1], [0, 1], [2, 1],
      [1, 1], [1, 1], [1, 1], [3, 1],
      [2, 1], [2, 1], [1, 1], [1, 1], [0, 2],
      [2, 1], [2, 1], [2, 1], [2, 1], [4, 1], [3, 2],
      [1, 1], [1, 1], [1, 1], [1, 1], [3, 1], [2, 2],
      [0, 1], [0, 1], [0, 1], [2, 1],
      [1, 1], [1, 1], [1, 1], [3, 1],
      [2, 1], [2, 1], [1, 1], [1, 1], [0, 2],
    ],
  },
  {
    // Piippolan vaari / Old MacDonald — English traditional. Two verses' worth
    // of the strain, each ending on a held note and a rest.
    id: "old-macdonald",
    opensOn: "g",
    notes: [
      [0, 1], [0, 1], [0, 1], [-3, 1],
      [-2, 1], [-2, 1], [-3, 2],
      [2, 1], [2, 1], [1, 1], [1, 1],
      [0, 2], [null, 2],
      [0, 1], [0, 1], [0, 1], [-3, 1],
      [-2, 1], [-2, 1], [-3, 2],
      [2, 1], [2, 1], [1, 1], [1, 1],
      [0, 2], [null, 2],
    ],
  },
  {
    // Tuiki tuiki tähtönen / Blinka lilla stjärna — the French melody "Ah!
    // vous dirai-je, maman" (1761). Form is A A' B B A A', which is why it is
    // the longest round here: the middle phrase is sung twice.
    id: "twinkle",
    opensOn: "c",
    notes: [
      [0, 1], [0, 1], [4, 1], [4, 1], [5, 1], [5, 1], [4, 2],
      [3, 1], [3, 1], [2, 1], [2, 1], [1, 1], [1, 1], [0, 2],
      [4, 1], [4, 1], [3, 1], [3, 1], [2, 1], [2, 1], [1, 2],
      [4, 1], [4, 1], [3, 1], [3, 1], [2, 1], [2, 1], [1, 2],
      [0, 1], [0, 1], [4, 1], [4, 1], [5, 1], [5, 1], [4, 2],
      [3, 1], [3, 1], [2, 1], [2, 1], [1, 1], [1, 1], [0, 2],
    ],
  },
  {
    // Jaakko kulta / Broder Jakob — French traditional. The widest span of the
    // lot: nine steps, from the G below the opening C to the A above it, since
    // the last phrase drops a fourth for the bells.
    id: "frere-jacques",
    opensOn: "c",
    notes: [
      [0, 1], [1, 1], [2, 1], [0, 1],
      [0, 1], [1, 1], [2, 1], [0, 1],
      [2, 1], [3, 1], [4, 2],
      [2, 1], [3, 1], [4, 2],
      [4, 0.5], [5, 0.5], [4, 0.5], [3, 0.5], [2, 1], [0, 1],
      [4, 0.5], [5, 0.5], [4, 0.5], [3, 0.5], [2, 1], [0, 1],
      [0, 1], [-3, 1], [0, 2],
      [0, 1], [-3, 1], [0, 2],
    ],
  },
];

function findMelody(id) {
  return MELODIES.find((melody) => melody.id === id) ?? null;
}

// --- Clefs ---
// Each note key maps to a rung on the diatonic ladder (7 letters per octave).
// diatonicStep turns "c/4" into an absolute rung number, so we can ask "is this
// note at or above the clef's middle line?" — the rule that decides stem
// direction, independent of which clef is showing.
const LETTER_STEP = { c: 0, d: 1, e: 2, f: 3, g: 4, a: 5, b: 6 };

function diatonicStep(noteKey) {
  const [letter, octaveStr] = noteKey.split("/");
  return parseInt(octaveStr, 10) * 7 + LETTER_STEP[letter];
}

// --- Language ---
// Finnish is the default; Swedish is a full translation of the same UI. Note
// names are shared, not translated: both languages use the Nordic convention
// where the note B is called "H".
const LANGUAGES = [
  { id: "fi", label: "Suomi", code: "FI" },
  { id: "sv", label: "Svenska", code: "SV" },
];

const DEFAULT_LANGUAGE_ID = "fi";
const LANG_STORAGE_KEY = "language";

// Every user-visible string lives here, keyed the same way in both languages.
// Markup-free: the one sentence that wraps a <kbd> is split into the halves
// around it (results.hintBefore / results.hintAfter).
const STRINGS = {
  fi: {
    "app.title": "Nuottien tunnistaminen",
    "settings.title": "Asetukset",
    "settings.done": "Valmis",
    "settings.language": "Kieli",
    "settings.clef": "Nuottiavain",
    "settings.theme": "Teema",
    "settings.instrument": "Soitin",
    "instrument.piano": "Piano",
    "instrument.guitar": "Akustinen kitara",
    "instrument.clarinet": "Klarinetti",
    "settings.ranges": "Nuottialue",
    "settings.noNotes": "T\u00e4ll\u00e4 avaimella ei ole viel\u00e4 nuotteja.",
    "menu.groupNotes": "Nuotit",
    "menu.groupKeys": "S\u00e4vellajit",
    "menu.notes": "Tunnista nuotit",
    "menu.notesNote": "Nime\u00e4 nuotit yksi kerrallaan.",
    "menu.cards": "Nuottikortit",
    "menu.cardsNote": "Selaa nuotteja kortteina ja k\u00e4\u00e4nn\u00e4 nimi esiin.",
    "menu.noteChart": "Nuottitaulukko",
    "menu.noteChartNote": "Kaikki nuotit yhdell\u00e4 silm\u00e4yksell\u00e4.",
    "menu.keyChart": "S\u00e4vellajitaulukko",
    "menu.keyChartNote": "Kaikki s\u00e4vellajit yhdell\u00e4 silm\u00e4yksell\u00e4.",
    "chart.sharps": "Ylennysmerkit",
    "chart.flats": "Alennusmerkit",
    "menu.keyCards": "S\u00e4vellajikortit",
    "menu.keyCardsNote": "Selaa s\u00e4vellajeja kortteina ja k\u00e4\u00e4nn\u00e4 nimi esiin.",
    "menu.keys": "Tunnista s\u00e4vellaji",
    "menu.keysNote": "P\u00e4\u00e4ttele s\u00e4vellaji etumerkinn\u00e4st\u00e4.",
    "menu.groupIntervals": "Intervallit",
    "menu.intervals": "Tunnista intervalli",
    "menu.intervalsNote": "Nime\u00e4 kahden nuotin v\u00e4li.",
    "menu.groupInstruments": "Soittimet",
    "menu.listening": "Tunnista soitin",
    "menu.listeningNote": "Kuuntele ja valitse oikea soitin.",
    "nav.back": "Takaisin",
    "setup.title": "Valitse nuottien m\u00e4\u00e4r\u00e4.",
    "setup.titleKeys": "Valitse s\u00e4vellajien m\u00e4\u00e4r\u00e4.",
    "setup.titleIntervals": "Valitse intervallien m\u00e4\u00e4r\u00e4.",
    "setup.titleListening": "Valitse soitinten m\u00e4\u00e4r\u00e4.",
    "setup.played": "{label} \u2014 pelattu l\u00e4pi",
    "setup.melodyHeading": "Tai soita koko s\u00e4velm\u00e4",
    "melody.mary-lamb": "Maijall' oli karitsa",
    "melody.mary-lamb.source": "Amerikkalainen kansans\u00e4velm\u00e4",
    "melody.jingle-bells": "Kulkuset",
    "melody.jingle-bells.source": "Pierpont, 1857",
    "melody.ode-to-joy": "Oodi ilolle",
    "melody.ode-to-joy.source": "Beethoven, 1824",
    "melody.ukko-nooa": "Ukko Nooa",
    "melody.ukko-nooa.source": "Ruotsalainen kansans\u00e4velm\u00e4",
    "melody.old-macdonald": "Piippolan vaari",
    "melody.old-macdonald.source": "Englantilainen kansans\u00e4velm\u00e4",
    "melody.twinkle": "Tuiki tuiki t\u00e4ht\u00f6nen",
    "melody.twinkle.source": "Ranskalainen kansans\u00e4velm\u00e4",
    "melody.frere-jacques": "Jaakko kulta",
    "melody.frere-jacques.source": "Ranskalainen kansans\u00e4velm\u00e4",
    "keys.prompt": "Mik\u00e4 s\u00e4vellaji?",
    "keys.progress": "S\u00e4vellaji {index} / {total}",
    "key.cf": "Ces",
    "key.cf.minor": "as",
    "key.gf": "Ges",
    "key.gf.minor": "es",
    "key.df": "Des",
    "key.df.minor": "b",
    "key.af": "As",
    "key.af.minor": "f",
    "key.ef": "Es",
    "key.ef.minor": "c",
    "key.bf": "B",
    "key.bf.minor": "g",
    "key.f": "F",
    "key.f.minor": "d",
    "key.c": "C",
    "key.c.minor": "a",
    "key.g": "G",
    "key.g.minor": "e",
    "key.d": "D",
    "key.d.minor": "h",
    "key.a": "A",
    "key.a.minor": "fis",
    "key.e": "E",
    "key.e.minor": "cis",
    "key.b": "H",
    "key.b.minor": "gis",
    "key.fs": "Fis",
    "key.fs.minor": "dis",
    "key.cs": "Cis",
    "key.cs.minor": "ais",
    "intervals.prompt": "Mik\u00e4 intervalli?",
    "intervals.progress": "Intervalli {index} / {total}",
    "intervals.options": "Intervallipainikkeet",
    "intervals.scale": "Intervallien valikoima",
    "intervals.scaleMajor": "Duuriasteikkoiset intervallit",
    "intervals.scaleAll": "Kaikki intervallit",
    "intervals.scaleSuper": "Supertiet\u00e4j\u00e4",
    "interval.1": "priimi",
    "interval.2": "sekunti",
    "interval.3": "terssi",
    "interval.4": "kvartti",
    "interval.5": "kvintti",
    "interval.6": "seksti",
    "interval.7": "septimi",
    "interval.8": "oktaavi",
    "interval.perfect": "puhdas",
    "interval.major": "suuri",
    "interval.minor": "pieni",
    "interval.diminished": "v\u00e4hennetty",
    "interval.augmented": "ylinouseva",
    "intervals.qualities": "Intervallin laatu",
    "listening.prompt": "Mik\u00e4 soitin?",
    "listening.progress": "Soitin {index} / {total}",
    "listening.options": "Soitinvaihtoehdot",
    "listening.replay": "Kuuntele uudelleen",
    "listen.guitar": "Kitara",
    "listen.eguitar": "S\u00e4hk\u00f6kitara",
    "listen.upright": "Piano",
    "listen.grand": "Flyygeli",
    "listen.epiano": "S\u00e4hk\u00f6piano",
    "listen.organ": "Kirkkourut",
    "listen.accordion": "Harmonikka",
    "listen.bandoneon": "Bandoneon",
    "listen.clarinet": "Klarinetti",
    "listen.oboe": "Oboe",
    "listen.flute": "Poikkihuilu",
    "listen.recorder": "Nokkahuilu",
    "listen.trumpet": "Trumpetti",
    "listen.horn": "K\u00e4yr\u00e4torvi",
    "listen.trombone": "Pasuuna",
    "listen.tuba": "Tuuba",
    "listen.violin": "Viulu",
    "listen.viola": "Alttoviulu",
    "listen.cello": "Sello",
    "listen.contrabass": "Kontrabasso",
    "listen.ebass": "S\u00e4hk\u00f6basso",
    "listen.theremin": "Theremin",
    "menu.groupChords": "Soinnut",
    "menu.chords": "Tunnista soinnut",
    "menu.chordsNote": "Nimeä kolmisoinnun laji.",
    "setup.titleChords": "Valitse sointujen määrä.",
    "chords.prompt": "Mikä sointu?",
    "chords.progress": "Sointu {index} / {total}",
    "chords.hint": "Vihje",
    "chords.level": "Sointujen pohjasävelet",
    "chords.levelNatural": "Kantasävelet",
    "chords.levelAltered": "Myös # ja b",
    "chords.levelInversions": "Käännökset",
    "chords.inversion.0": "perusmuoto",
    "chords.inversion.1": "sekstisointu (1.\u00a0k\u00e4\u00e4nn\u00f6s)",
    "chords.inversion.2": "kvarttisekstisointu (2.\u00a0k\u00e4\u00e4nn\u00f6s)",
    "chord.major": "duuri",
    "chord.minor": "molli",
    "chord.augmented": "ylinouseva",
    "chord.diminished": "vähennetty",
    "chords.name.major": "{root}-duuri",
    "chords.name.minor": "{root}-molli",
    "chords.name.augmented": "{root} ylinouseva",
    "chords.name.diminished": "{root} vähennetty",
    "note.sharpEnding": "is",
    "note.flatEnding": "es",
    "note.flatEndingAfterVowel": "s",
    "game.correct": "Oikein",
    "game.wrong": "V\u00e4\u00e4rin",
    "game.streak": "Putki",
    "game.notePad": "Nuottipainikkeet",
    "game.progress": "Nuotti {index} / {total}",
    "game.emptyPool": "Lis\u00e4\u00e4 t\u00e4m\u00e4n avaimen nuotit (CLEFS, script.js).",
    "results.title": "Peli ohi!",
    "results.playAgain": "Pelaa uudelleen",
    "results.hintBefore": "Paina",
    "results.hintAfter": "pelataksesi uudelleen samalla nuottim\u00e4\u00e4r\u00e4ll\u00e4.",
    "results.accuracy": "Tarkkuus",
    "cards.title": "Nuottikortit",
    "cards.hint": "Paina v\u00e4lily\u00f6nti\u00e4 tai napauta korttia. Kortti vaihtuu itsest\u00e4\u00e4n.",
    "cards.order": "Korttien j\u00e4rjestys",
    "cards.inOrder": "J\u00e4rjestyksess\u00e4",
    "cards.random": "Satunnainen",
    "cards.titleKeys": "S\u00e4vellajikortit",
    "cards.position": "Kortti {index} / {total}",
    "cards.empty": "T\u00e4ll\u00e4 avaimella ei ole viel\u00e4 nuotteja.",
    "clef.treble": "G-avain",
    "clef.alto": "C-avain",
    "clef.bass": "F-avain",
    "theme.groupLight": "Vaalea",
    "theme.groupDark": "Tumma",
    "theme.parchment": "Pergamentti",
    "theme.arctic": "Arktinen",
    "theme.espresso": "Espresso",
    "theme.midnight": "Y\u00f6",
    "theme.storm": "Myrsky",
  },
  sv: {
    "app.title": "Notl\u00e4sning",
    "settings.title": "Inst\u00e4llningar",
    "settings.done": "Klar",
    "settings.language": "Spr\u00e5k",
    "settings.clef": "Klav",
    "settings.theme": "Tema",
    "settings.instrument": "Instrument",
    "instrument.piano": "Piano",
    "instrument.guitar": "Akustisk gitarr",
    "instrument.clarinet": "Klarinett",
    "settings.ranges": "Notomr\u00e5de",
    "settings.noNotes": "Den h\u00e4r klaven har inga noter \u00e4nnu.",
    "menu.groupNotes": "Noter",
    "menu.groupKeys": "Tonarter",
    "menu.notes": "K\u00e4nn igen noter",
    "menu.notesNote": "Namnge noterna en i taget.",
    "menu.cards": "Notkort",
    "menu.cardsNote": "Bl\u00e4ddra bland noterna som kort och v\u00e4nd fram namnet.",
    "menu.noteChart": "Nottabell",
    "menu.noteChartNote": "Alla noter p\u00e5 en g\u00e5ng.",
    "menu.keyChart": "Tonartstabell",
    "menu.keyChartNote": "Alla tonarter p\u00e5 en g\u00e5ng.",
    "chart.sharps": "H\u00f6jningstecken",
    "chart.flats": "S\u00e4nkningstecken",
    "menu.keyCards": "Tonartskort",
    "menu.keyCardsNote": "Bl\u00e4ddra bland tonarterna och v\u00e4nd fram namnet.",
    "menu.keys": "K\u00e4nn igen tonarten",
    "menu.keysNote": "Lista ut tonarten utifr\u00e5n f\u00f6rtecknen.",
    "menu.groupIntervals": "Intervall",
    "menu.intervals": "K\u00e4nn igen intervallet",
    "menu.intervalsNote": "Namnge avst\u00e5ndet mellan tv\u00e5 noter.",
    "menu.groupInstruments": "Instrument",
    "menu.listening": "K\u00e4nn igen instrumentet",
    "menu.listeningNote": "Lyssna och v\u00e4lj r\u00e4tt instrument.",
    "nav.back": "Tillbaka",
    "setup.title": "V\u00e4lj antal noter.",
    "setup.titleKeys": "V\u00e4lj antal tonarter.",
    "setup.titleIntervals": "V\u00e4lj antal intervall.",
    "setup.titleListening": "V\u00e4lj antal instrument.",
    "setup.played": "{label} \u2014 genomspelad",
    "setup.melodyHeading": "Eller spela en hel melodi",
    "melody.mary-lamb": "Mary hade ett litet lamm",
    "melody.mary-lamb.source": "Amerikansk folkmelodi",
    "melody.jingle-bells": "Bj\u00e4llerklang",
    "melody.jingle-bells.source": "Pierpont, 1857",
    "melody.ode-to-joy": "Hymn till gl\u00e4djen",
    "melody.ode-to-joy.source": "Beethoven, 1824",
    "melody.ukko-nooa": "Gubben Noak",
    "melody.ukko-nooa.source": "Svensk folkmelodi",
    "melody.old-macdonald": "Per Olsson",
    "melody.old-macdonald.source": "Engelsk folkmelodi",
    "melody.twinkle": "Blinka lilla stj\u00e4rna",
    "melody.twinkle.source": "Fransk folkmelodi",
    "melody.frere-jacques": "Broder Jakob",
    "melody.frere-jacques.source": "Fransk folkmelodi",
    "keys.prompt": "Vilken tonart?",
    "keys.progress": "Tonart {index} / {total}",
    "key.cf": "Cess",
    "key.cf.minor": "ass",
    "key.gf": "Gess",
    "key.gf.minor": "ess",
    "key.df": "Dess",
    "key.df.minor": "b",
    "key.af": "Ass",
    "key.af.minor": "f",
    "key.ef": "Ess",
    "key.ef.minor": "c",
    "key.bf": "B",
    "key.bf.minor": "g",
    "key.f": "F",
    "key.f.minor": "d",
    "key.c": "C",
    "key.c.minor": "a",
    "key.g": "G",
    "key.g.minor": "e",
    "key.d": "D",
    "key.d.minor": "h",
    "key.a": "A",
    "key.a.minor": "fiss",
    "key.e": "E",
    "key.e.minor": "ciss",
    "key.b": "H",
    "key.b.minor": "giss",
    "key.fs": "Fiss",
    "key.fs.minor": "diss",
    "key.cs": "Ciss",
    "key.cs.minor": "aiss",
    "intervals.prompt": "Vilket intervall?",
    "intervals.progress": "Intervall {index} / {total}",
    "intervals.options": "Intervallknappar",
    "intervals.scale": "Urval av intervall",
    "intervals.scaleMajor": "Durskalans intervall",
    "intervals.scaleAll": "Alla intervall",
    "intervals.scaleSuper": "Supervetare",
    "interval.1": "prim",
    "interval.2": "sekund",
    "interval.3": "ters",
    "interval.4": "kvart",
    "interval.5": "kvint",
    "interval.6": "sext",
    "interval.7": "septim",
    "interval.8": "oktav",
    "interval.perfect": "ren",
    "interval.major": "stor",
    "interval.minor": "liten",
    "interval.diminished": "f\u00f6rminskad",
    "interval.augmented": "\u00f6verstigande",
    "intervals.qualities": "Intervallets kvalitet",
    "listening.prompt": "Vilket instrument?",
    "listening.progress": "Instrument {index} / {total}",
    "listening.options": "Instrumentalternativ",
    "listening.replay": "Lyssna igen",
    "listen.guitar": "Gitarr",
    "listen.eguitar": "Elgitarr",
    "listen.upright": "Piano",
    "listen.grand": "Flygel",
    "listen.epiano": "Elpiano",
    "listen.organ": "Kyrkorgel",
    "listen.accordion": "Dragspel",
    "listen.bandoneon": "Bandoneon",
    "listen.clarinet": "Klarinett",
    "listen.oboe": "Oboe",
    "listen.flute": "Tv\u00e4rfl\u00f6jt",
    "listen.recorder": "Blockfl\u00f6jt",
    "listen.trumpet": "Trumpet",
    "listen.horn": "Valthorn",
    "listen.trombone": "Trombon",
    "listen.tuba": "Tuba",
    "listen.violin": "Violin",
    "listen.viola": "Altfiol",
    "listen.cello": "Cello",
    "listen.contrabass": "Kontrabas",
    "listen.ebass": "Elbas",
    "listen.theremin": "Theremin",
    "menu.groupChords": "Ackord",
    "menu.chords": "K\u00e4nn igen ackord",
    "menu.chordsNote": "Namnge treklangens typ.",
    "setup.titleChords": "V\u00e4lj antal ackord.",
    "chords.prompt": "Vilket ackord?",
    "chords.progress": "Ackord {index} / {total}",
    "chords.hint": "Ledtr\u00e5d",
    "chords.level": "Ackordens grundtoner",
    "chords.levelNatural": "Stamtoner",
    "chords.levelAltered": "\u00c4ven # och b",
    "chords.levelInversions": "Omv\u00e4ndningar",
    "chords.inversion.0": "grundl\u00e4ge",
    "chords.inversion.1": "sextackord (f\u00f6rsta omv\u00e4ndningen)",
    "chords.inversion.2": "kvartsextackord (andra omv\u00e4ndningen)",
    "chord.major": "dur",
    "chord.minor": "moll",
    "chord.augmented": "\u00f6verstigande",
    "chord.diminished": "f\u00f6rminskad",
    "chords.name.major": "{root}-dur",
    "chords.name.minor": "{root}-moll",
    "chords.name.augmented": "{root} \u00f6verstigande",
    "chords.name.diminished": "{root} f\u00f6rminskad",
    "note.sharpEnding": "iss",
    "note.flatEnding": "ess",
    "note.flatEndingAfterVowel": "ss",
    "game.correct": "R\u00e4tt",
    "game.wrong": "Fel",
    "game.streak": "I rad",
    "game.notePad": "Notknappar",
    "game.progress": "Not {index} / {total}",
    "game.emptyPool": "L\u00e4gg till noter f\u00f6r den h\u00e4r klaven (CLEFS, script.js).",
    "results.title": "Spelet \u00e4r slut!",
    "results.playAgain": "Spela igen",
    "results.hintBefore": "Tryck p\u00e5",
    "results.hintAfter": "f\u00f6r att spela igen med samma antal noter.",
    "results.accuracy": "Tr\u00e4ffs\u00e4kerhet",
    "cards.title": "Notkort",
    "cards.hint": "Tryck p\u00e5 mellanslag eller p\u00e5 kortet. Kortet byts av sig sj\u00e4lvt.",
    "cards.order": "Kortens ordning",
    "cards.inOrder": "I ordning",
    "cards.random": "Slumpm\u00e4ssig",
    "cards.titleKeys": "Tonartskort",
    "cards.position": "Kort {index} / {total}",
    "cards.empty": "Den h\u00e4r klaven har inga noter \u00e4nnu.",
    "clef.treble": "G-klav",
    "clef.alto": "C-klav",
    "clef.bass": "F-klav",
    "theme.groupLight": "Ljus",
    "theme.groupDark": "M\u00f6rk",
    "theme.parchment": "Pergament",
    "theme.arctic": "Arktisk",
    "theme.espresso": "Espresso",
    "theme.midnight": "Natt",
    "theme.storm": "Storm",
  },
};

function findLanguage(langId) {
  return (
    LANGUAGES.find((l) => l.id === langId) ??
    LANGUAGES.find((l) => l.id === DEFAULT_LANGUAGE_ID)
  );
}

// Resolved before anything is drawn: the clef and theme labels are all looked
// up through t() while their menus are built.
let currentLanguage = findLanguage(localStorage.getItem(LANG_STORAGE_KEY));

// A missing key falls back to Finnish rather than blanking the UI, so a
// half-finished translation still leaves a usable page.
function t(key, vars) {
  const table = STRINGS[currentLanguage.id] ?? STRINGS[DEFAULT_LANGUAGE_ID];
  const template = table[key] ?? STRINGS[DEFAULT_LANGUAGE_ID][key] ?? key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) =>
    name in vars ? String(vars[name]) : match,
  );
}

const CLEFS = [
  {
    id: "treble",
    glyph: "𝄞",
    // The middle (3rd) staff line is B4. Notes at or above it stem downward.
    middleLine: "b/4",
    notePool: [
      { key: "g/3", name: "g" },
      { key: "a/3", name: "a" },
      { key: "b/3", name: "h" },
      { key: "c/4", name: "c" },
      { key: "d/4", name: "d" },
      { key: "e/4", name: "e" },
      { key: "f/4", name: "f" },
      { key: "g/4", name: "g" },
      { key: "a/4", name: "a" },
      { key: "b/4", name: "h" },
      { key: "c/5", name: "c" },
      { key: "d/5", name: "d" },
      { key: "e/5", name: "e" },
      { key: "f/5", name: "f" },
      { key: "g/5", name: "g" },
      { key: "a/5", name: "a" },
      { key: "b/5", name: "h" },
      { key: "c/6", name: "c" },
    ],
  },
  {
    id: "alto",
    glyph: "𝄡",
    // The middle (3rd) line of the alto (C) clef is middle C itself.
    middleLine: "c/4",
    // Mirrors the treble pool's geometry on the alto staff: 5 steps below the
    // bottom line (F3) through 4 above the top line (G4), i.e. a/2 to d/5,
    // centered on middle C with two ledger lines either side.
    notePool: [
      { key: "a/2", name: "a" },
      { key: "b/2", name: "h" },
      { key: "c/3", name: "c" },
      { key: "d/3", name: "d" },
      { key: "e/3", name: "e" },
      { key: "f/3", name: "f" },
      { key: "g/3", name: "g" },
      { key: "a/3", name: "a" },
      { key: "b/3", name: "h" },
      { key: "c/4", name: "c" },
      { key: "d/4", name: "d" },
      { key: "e/4", name: "e" },
      { key: "f/4", name: "f" },
      { key: "g/4", name: "g" },
      { key: "a/4", name: "a" },
      { key: "b/4", name: "h" },
      { key: "c/5", name: "c" },
      { key: "d/5", name: "d" },
    ],
  },
  {
    id: "bass",
    glyph: "𝄢",
    // The middle (3rd) staff line of the bass clef is D3.
    middleLine: "d/3",
    // Mirrors the treble and alto pools' geometry on the bass staff: 5 steps
    // below the bottom line (G2) through 4 above the top line (A3), i.e. b/1 to
    // e/4, centered on D3 with two ledger lines either side. Middle C (c/4)
    // sits on the first ledger line above.
    notePool: [
      { key: "b/1", name: "h" },
      { key: "c/2", name: "c" },
      { key: "d/2", name: "d" },
      { key: "e/2", name: "e" },
      { key: "f/2", name: "f" },
      { key: "g/2", name: "g" },
      { key: "a/2", name: "a" },
      { key: "b/2", name: "h" },
      { key: "c/3", name: "c" },
      { key: "d/3", name: "d" },
      { key: "e/3", name: "e" },
      { key: "f/3", name: "f" },
      { key: "g/3", name: "g" },
      { key: "a/3", name: "a" },
      { key: "b/3", name: "h" },
      { key: "c/4", name: "c" },
      { key: "d/4", name: "d" },
      { key: "e/4", name: "e" },
    ],
  },
];

let currentClef = CLEFS[0];

// --- Note ranges ---
// Which notes can appear is the player's to set: the active clef's pool,
// cropped to a range dragged out in the settings dialog. The choice is stored
// per clef — a range that makes sense in the treble clef would be nonsense in
// the bass one — under localStorage key "noteRanges", as
// { "<clefId>": { low, high } } note keys.
const RANGE_STORAGE_KEY = "noteRanges";

// Ranges used to be kept per clef *and* per difficulty level, keyed
// "<clefId>:<difficultyId>". With the levels gone each clef keeps one range:
// the one saved for the level that used to be the default, or failing that
// whichever level was saved. The migrated shape is written back, so this only
// has to outlive the browsers still holding the old one.
const LEGACY_RANGE_LEVEL = "medium";

// Returns whether the entry was an old-shape one.
function migrateRange(ranges, key, value) {
  const [clefId, level] = key.split(":");
  const legacy = level !== undefined;
  if (!legacy || !(clefId in ranges) || level === LEGACY_RANGE_LEVEL) {
    ranges[clefId] = value;
  }
  return legacy;
}

function loadRanges() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(RANGE_STORAGE_KEY));
  } catch {
    // Corrupt or hand-edited storage shouldn't take the game down with it.
    return {};
  }
  if (!saved || typeof saved !== "object") return {};

  const ranges = {};
  let migrated = false;
  for (const [key, value] of Object.entries(saved)) {
    if (!value || typeof value !== "object") continue;
    if (migrateRange(ranges, key, value)) migrated = true;
  }
  if (migrated) localStorage.setItem(RANGE_STORAGE_KEY, JSON.stringify(ranges));
  return ranges;
}

let noteRanges = loadRanges();

// Where a clef starts before the player touches it. A staff spans 4 diatonic
// steps either side of its middle line (see diatonicStep), so a half-width of 6
// reaches one ledger line above and below: a range worth reading, and a clear
// place to drag out from.
const DEFAULT_SPREAD = 6;

// That default as a pair of notes: the clef's pool cropped to a band centered
// on the middle staff line. Pools are listed low to high, so the band's ends
// are its first and last entries.
function defaultRange(clef) {
  const pool = clef.notePool;
  if (pool.length === 0) return null;
  const middle = diatonicStep(clef.middleLine);
  const inBand = pool.filter(
    (note) => Math.abs(diatonicStep(note.key) - middle) <= DEFAULT_SPREAD,
  );
  // A clef whose pool sits entirely outside the band would leave nothing to
  // draw; fall back to the full pool rather than an empty staff.
  const band = inBand.length > 0 ? inBand : pool;
  return { low: band[0].key, high: band.at(-1).key };
}

// The range in force for a clef: the saved one when it still names notes this
// clef has, otherwise the default. Reversed ends are swapped rather than
// rejected, so an out-of-order pick still yields a playable range.
function rangeFor(clef) {
  const fallback = defaultRange(clef);
  const saved = noteRanges[clef.id];
  if (!fallback || !saved) return fallback;
  const keys = clef.notePool.map((note) => note.key);
  if (!keys.includes(saved.low) || !keys.includes(saved.high)) return fallback;
  return diatonicStep(saved.low) <= diatonicStep(saved.high)
    ? { low: saved.low, high: saved.high }
    : { low: saved.high, high: saved.low };
}

// The notes actually in play: the current clef's pool cropped to its range.
// Cropping (rather than listing a pool per clef per range) keeps a new clef
// working as soon as its notePool is filled in.
function activeNotePool() {
  const range = rangeFor(currentClef);
  if (!range) return currentClef.notePool;
  const low = diatonicStep(range.low);
  const high = diatonicStep(range.high);
  const pool = currentClef.notePool.filter((note) => {
    const step = diatonicStep(note.key);
    return step >= low && step <= high;
  });
  return pool.length > 0 ? pool : currentClef.notePool;
}

// "b/4" in the treble pool reads as "H4": Finnish note name, uppercase, with
// the octave number kept so two same-named notes stay tellable apart.
function noteLabel(clef, key) {
  const note = clef.notePool.find((n) => n.key === key);
  const [letter, octave] = key.split("/");
  return `${(note ? note.name : letter).toUpperCase()}${octave}`;
}

const notationEl = document.getElementById("notation");
const scoreEl = document.getElementById("score");
const mistakesEl = document.getElementById("mistakes");
const streakEl = document.getElementById("streak");
const progressEl = document.getElementById("progress");
const menuScreen = document.getElementById("menu-screen");
const setupScreen = document.getElementById("setup-screen");
const setupTitleEl = document.getElementById("setup-title");
const setupMelodyEl = document.getElementById("setup-melody");
const gameScreen = document.getElementById("game-screen");
const resultsScreen = document.getElementById("results-screen");
const noteCountOptionsEl = document.getElementById("note-count-options");
const resultsStatsEl = document.getElementById("results-stats");
const resultsFaceEl = document.getElementById("results-face");
const toolbarBack = document.getElementById("toolbar-back");
const appSettingsToggle = document.getElementById("app-settings-toggle");
const appSettingsMenu = document.getElementById("app-settings-menu");
const appSettingsBackdrop = document.getElementById("app-settings-backdrop");
const rangeRowsEl = document.getElementById("range-rows");
const keysScreen = document.getElementById("keys-screen");
const keysNotationEl = document.getElementById("keys-notation");
const keyOptionsEl = document.getElementById("key-options");
const keysProgressEl = document.getElementById("keys-progress");
const keysScoreEl = document.getElementById("keys-score");
const keysMistakesEl = document.getElementById("keys-mistakes");
const keysStreakEl = document.getElementById("keys-streak");
const intervalsScreen = document.getElementById("intervals-screen");
const intervalsNotationEl = document.getElementById("intervals-notation");
const intervalOptionsEl = document.getElementById("interval-options");
const intervalScaleEl = document.getElementById("interval-scale");
const listeningScreen = document.getElementById("listening-screen");
const listeningStageEl = document.getElementById("listening-stage");
const listeningReplayBtn = document.getElementById("listening-replay");
const listeningOptionsEl = document.getElementById("listening-options");
const listeningProgressEl = document.getElementById("listening-progress");
const listeningScoreEl = document.getElementById("listening-score");
const listeningMistakesEl = document.getElementById("listening-mistakes");
const listeningStreakEl = document.getElementById("listening-streak");
const intervalQualitiesEl = document.getElementById("interval-qualities");
const intervalsProgressEl = document.getElementById("intervals-progress");
const intervalsScoreEl = document.getElementById("intervals-score");
const intervalsMistakesEl = document.getElementById("intervals-mistakes");
const intervalsStreakEl = document.getElementById("intervals-streak");
const chordsScreen = document.getElementById("chords-screen");
const chordsNotationEl = document.getElementById("chords-notation");
const chordsPromptEl = document.getElementById("chords-prompt");
const chordOptionsEl = document.getElementById("chord-options");
const chordLevelEl = document.getElementById("chord-level");
const chordHintBtn = document.getElementById("chord-hint");
const chordsProgressEl = document.getElementById("chords-progress");
const chordsScoreEl = document.getElementById("chords-score");
const chordsMistakesEl = document.getElementById("chords-mistakes");
const chordsStreakEl = document.getElementById("chords-streak");
const noteChartScreen = document.getElementById("note-chart-screen");
const noteChartRowsEl = document.getElementById("note-chart-rows");
const keyChartScreen = document.getElementById("key-chart-screen");
const keyChartEl = document.getElementById("key-chart");
const cardsScreen = document.getElementById("cards-screen");
const noteCardsEl = document.getElementById("note-cards");
const cardsTitleEl = document.getElementById("cards-title");
const cardsPositionEl = document.getElementById("cards-position");
const cardOrderEl = document.getElementById("card-order");
const playAgainBtn = document.getElementById("play-again");
const notePadEl = document.getElementById("note-pad");

const NOTE_COUNT_PRESETS = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
// Note names for the on-screen answer pad (mobile), in scale order.
const NOTE_PAD_KEYS = ["c", "d", "e", "f", "g", "a", "h"];

let allNotes = [];
let currentIndex = 0;
let correct = 0;
let wrong = 0;
let streak = 0;
let totalNotes = 0;
let gameActive = false;
// Which game the round in progress belongs to. The two share the counters, the
// results screen and the setup screen, so almost everything that touches a
// running game has to know which one is running.
let gameMode = "notes";

function randomNote() {
  const pool = activeNotePool();
  return pool[Math.floor(Math.random() * pool.length)];
}

function ensureBuffer(upTo) {
  // Nothing to draw until the active clef has notes defined.
  if (currentClef.notePool.length === 0) return;
  while (allNotes.length <= upTo) {
    allNotes.push(randomNote());
  }
}

// The pool note sitting on a given rung of the diatonic ladder, or undefined
// if the clef does not reach that far.
function noteAtStep(clef, step) {
  return clef.notePool.find((note) => diatonicStep(note.key) === step);
}

// A tune placed in the clef being shown: the octave that puts it nearest the
// middle staff line, of those that fit inside the clef's pool. Returns the
// notes paired with their lengths — a rest keeps its length and carries a null
// note — or an empty list if no octave fits.
function melodyNotes(clef, melody) {
  const pool = clef.notePool;
  if (pool.length === 0) return [];

  const steps = pool.map((note) => diatonicStep(note.key));
  const poolLow = Math.min(...steps);
  const poolHigh = Math.max(...steps);
  const middle = diatonicStep(clef.middleLine);
  // Rests have no pitch, so they place no demand on the clef's reach.
  const offsets = melody.notes
    .map(([offset]) => offset)
    .filter((offset) => offset !== null);
  const lowest = Math.min(...offsets);
  const highest = Math.max(...offsets);

  let base = null;
  // Whole octaves only, for the reason MELODIES gives, counted from the letter
  // the tune opens on.
  for (let octave = 0; octave <= 9; octave++) {
    const candidate = octave * 7 + LETTER_STEP[melody.opensOn];
    if (candidate + lowest < poolLow || candidate + highest > poolHigh) continue;
    if (base === null || Math.abs(candidate - middle) < Math.abs(base - middle)) {
      base = candidate;
    }
  }
  if (base === null) return [];

  return melody.notes.map(([offset, beats]) => ({
    note: offset === null ? null : noteAtStep(clef, base + offset),
    beats,
  }));
}

// The tunes this clef can hold, in the order MELODIES lists them. A clef whose
// pool is too narrow for a tune simply does not offer it.
function availableMelodies(clef) {
  return MELODIES.filter((melody) => melodyNotes(clef, melody).length > 0);
}

function getVisibleCount() {
  const width = notationEl.clientWidth || 700;
  return Math.max(5, Math.min(12, Math.floor((width - 80) / 55)));
}

// Notes are shown one "line" (page) at a time. The player works through the
// whole line, and only when every note on it has been answered does the next
// line appear. getPageStart snaps the absolute index of the current note down
// to the start of its page, so the visible window jumps a full line at a time
// instead of scrolling one note at a time.
function getPageStart(index, pageSize) {
  return Math.floor(index / pageSize) * pageSize;
}

function renderNotation() {
  const pageSize = getVisibleCount();
  const windowStart = getPageStart(currentIndex, pageSize);
  let windowEnd = windowStart + pageSize;
  if (totalNotes > 0) windowEnd = Math.min(windowEnd, totalNotes);
  ensureBuffer(windowEnd - 1);

  const visibleNotes = allNotes.slice(windowStart, windowEnd);
  const currentPos = currentIndex - windowStart;

  notationEl.innerHTML = "";

  const width = notationEl.clientWidth || 700;
  const height = 180;

  const renderer = new Renderer(notationEl, Renderer.Backends.SVG);
  renderer.resize(width, height);
  const context = renderer.getContext();

  const styles = getComputedStyle(document.documentElement);
  const staffColor = styles.getPropertyValue("--staff-color").trim();
  const ledgerColor = styles.getPropertyValue("--text").trim();
  context.setFillStyle(staffColor);
  context.setStrokeStyle(staffColor);

  const staveWidth = width - 20;
  const stave = new Stave(10, 30, staveWidth);
  stave.addClef(currentClef.id);
  // Ledger lines default to a fixed dark grey (#444) that vanishes on dark
  // themes. The muted staff color was still too faint for these short
  // segments, so use the high-contrast text ink and a bolder stroke.
  stave.setDefaultLedgerLineStyle({
    strokeStyle: ledgerColor,
    fillStyle: ledgerColor,
    lineWidth: 2,
  });
  stave.setContext(context).draw();

  // The clef is drawn, but there are no notes to place yet (e.g. an unfilled
  // pool). Show a gentle hint instead of an empty staff.
  if (currentClef.notePool.length === 0) {
    const hint = document.createElement("p");
    hint.className = "clef-empty-hint";
    hint.textContent = t("game.emptyPool");
    notationEl.appendChild(hint);
    return;
  }

  const staveNotes = visibleNotes.map((note, i) => {
    // Notes sitting at or above the clef's middle line get a downward stem.
    const stemDown = diatonicStep(note.key) >= diatonicStep(currentClef.middleLine);
    const sn = new StaveNote({
      keys: [note.key],
      duration: "q",
      // Without this the note positions itself for the treble clef regardless
      // of the glyph drawn on the stave, sinking bass notes ~2 octaves too low.
      clef: currentClef.id,
      stem_direction: stemDown ? -1 : 1,
    });

    let color;
    if (i < currentPos) {
      color = styles.getPropertyValue("--note-past").trim();
    } else if (i === currentPos) {
      color = styles.getPropertyValue("--note-current").trim();
    } else {
      color = styles.getPropertyValue("--note-future").trim();
    }

    sn.setStyle({ fillStyle: color, strokeStyle: color });
    return sn;
  });

  if (staveNotes.length > 0) {
    const voice = new Voice({ num_beats: visibleNotes.length, beat_value: 4 });
    voice.addTickables(staveNotes);
    new Formatter().joinVoices([voice]).format([voice], staveWidth - 70);
    voice.draw(context, stave);
  }
}

function triggerFeedback(type, target = notationEl) {
  target.classList.remove("anim-correct", "anim-wrong");
  void target.offsetWidth;
  target.classList.add(type === "correct" ? "anim-correct" : "anim-wrong");
}

for (const area of [
  notationEl,
  keysNotationEl,
  intervalsNotationEl,
  listeningStageEl,
  chordsNotationEl,
]) {
  area.addEventListener("animationend", () => {
    area.classList.remove("anim-correct", "anim-wrong");
  });
}

// The games keep a status block each — same three counters, on their own
// screen — so the one being played is the one written to. Keyed by gameMode,
// since with three of them a chain of ternaries no longer reads as a table.
const STATUS_BLOCKS = {
  notes: {
    score: scoreEl,
    mistakes: mistakesEl,
    streak: streakEl,
    progress: progressEl,
    progressKey: "game.progress",
  },
  keys: {
    score: keysScoreEl,
    mistakes: keysMistakesEl,
    streak: keysStreakEl,
    progress: keysProgressEl,
    progressKey: "keys.progress",
  },
  intervals: {
    score: intervalsScoreEl,
    mistakes: intervalsMistakesEl,
    streak: intervalsStreakEl,
    progress: intervalsProgressEl,
    progressKey: "intervals.progress",
  },
  listening: {
    score: listeningScoreEl,
    mistakes: listeningMistakesEl,
    streak: listeningStreakEl,
    progress: listeningProgressEl,
    progressKey: "listening.progress",
  },
  chords: {
    score: chordsScoreEl,
    mistakes: chordsMistakesEl,
    streak: chordsStreakEl,
    progress: chordsProgressEl,
    progressKey: "chords.progress",
  },
};

function statusElements() {
  return STATUS_BLOCKS[gameMode] ?? STATUS_BLOCKS.notes;
}

function updateStatus() {
  const status = statusElements();
  status.score.textContent = String(correct);
  status.mistakes.textContent = String(wrong);
  status.streak.textContent = String(streak);
  status.progress.textContent = t(status.progressKey, {
    index: Math.min(currentIndex + 1, totalNotes),
    total: totalNotes,
  });
}

function handleGuess(key) {
  if (!gameActive) return;

  const note = allNotes[currentIndex];
  if (!note) return;

  const isCorrect = key === note.name || (note.name === "h" && key === "b");

  if (isCorrect) {
    playPianoNote(note.key);
    correct += 1;
    streak += 1;
    currentIndex += 1;
    triggerFeedback("correct");
    updateStatus();
    if (currentIndex >= totalNotes) {
      endGame();
    } else {
      renderNotation();
    }
  } else {
    playErrorTone();
    wrong += 1;
    streak = 0;
    triggerFeedback("wrong");
    updateStatus();
  }
}

// `notes` is empty for a round of random notes, which ensureBuffer then fills
// in as the player works through it, and preloaded for the melody, which is
// already as long as the round.
function startGame(notes = []) {
  allNotes = notes;
  currentIndex = 0;
  correct = 0;
  wrong = 0;
  streak = 0;
  renderNotation();
  updateStatus();
}

// Which round lengths have been played to the end, per game — a round that was
// abandoned partway does not count, so the marks say what was finished rather
// than what was attempted. Stored under "playedCounts" as
// { "<gameMode>": [count, ...] }.
const PLAYED_STORAGE_KEY = "playedCounts";

function loadPlayed() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(PLAYED_STORAGE_KEY));
  } catch {
    // Corrupt or hand-edited storage shouldn't take the game down with it.
    return {};
  }
  if (!saved || typeof saved !== "object") return {};

  const played = {};
  for (const [mode, ids] of Object.entries(saved)) {
    // A round is identified by its length, or by a melody's id for the tunes,
    // which have lengths of their own and are not among the presets.
    if (Array.isArray(ids)) {
      played[mode] = ids.filter(
        (id) => Number.isFinite(id) || typeof id === "string",
      );
    }
  }
  return played;
}

let playedCounts = loadPlayed();

function markPlayed(mode, id) {
  const ids = playedCounts[mode] ?? [];
  if (ids.includes(id)) return;
  playedCounts[mode] = [...ids, id];
  localStorage.setItem(PLAYED_STORAGE_KEY, JSON.stringify(playedCounts));
}

function hasPlayed(mode, id) {
  return (playedCounts[mode] ?? []).includes(id);
}

// Rebuilt whenever the picker is shown, so the round just finished is marked
// by the time the player is back here — and so are the marks for the other
// game when the picker is entered from the other menu entry.
function buildNoteCountOptions() {
  noteCountOptionsEl.replaceChildren();
  for (const n of NOTE_COUNT_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "note-count-btn";
    btn.dataset.count = String(n);
    btn.classList.toggle("played", hasPlayed(gameMode, n));

    const label = document.createElement("span");
    label.className = "note-count-label";
    label.textContent = String(n);
    btn.appendChild(label);

    if (hasPlayed(gameMode, n)) {
      // A tick rather than a colour alone: the marked and unmarked states have
      // to be tellable apart without relying on seeing the difference.
      const mark = document.createElement("span");
      mark.className = "note-count-mark";
      mark.textContent = "✓";
      mark.setAttribute("aria-hidden", "true");
      btn.appendChild(mark);
      btn.setAttribute("aria-label", t("setup.played", { label: n }));
    }

    noteCountOptionsEl.appendChild(btn);
  }

  buildMelodyOptions();
}

// Rounds of a fixed length, so they sit with the lengths rather than anywhere
// else — but tunes rather than numbers, so they get a list of their own under
// them, behind a heading that says what they are. Only the note game has them:
// a melody is a run of notes to name, which is not a question the key game
// asks. A tune the current clef cannot hold is left out rather than shown
// dead, so the list can come out empty and the heading goes with it.
function buildMelodyOptions() {
  setupMelodyEl.replaceChildren();
  if (gameMode !== "notes") return;

  const melodies = availableMelodies(currentClef);
  if (melodies.length === 0) return;

  const heading = document.createElement("h2");
  heading.className = "setup-melody-title";
  heading.id = "setup-melody-title";
  heading.textContent = t("setup.melodyHeading");

  const list = document.createElement("div");
  list.className = "melody-list";
  list.setAttribute("role", "group");
  list.setAttribute("aria-labelledby", heading.id);

  for (const melody of melodies) {
    const played = hasPlayed(gameMode, melody.id);
    const title = t(`melody.${melody.id}`);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "melody-btn";
    btn.dataset.melody = melody.id;
    btn.classList.toggle("played", played);

    const name = document.createElement("span");
    name.className = "melody-name";
    name.textContent = title;

    const composer = document.createElement("span");
    composer.className = "melody-composer";
    composer.textContent = t(`melody.${melody.id}.source`);

    btn.append(name, composer);

    if (played) {
      const mark = document.createElement("span");
      mark.className = "note-count-mark";
      mark.textContent = "✓";
      mark.setAttribute("aria-hidden", "true");
      btn.appendChild(mark);
      btn.setAttribute("aria-label", t("setup.played", { label: title }));
    }

    list.appendChild(btn);
  }

  setupMelodyEl.append(heading, list);
}

// The note range is edited on a staff of its own: the clef's whole pool drawn
// out, with the range highlighted and draggable. The staff is drawn by
// renderRangeStaff once it is in the document and has a width.
function buildRangeEditor() {
  rangeRowsEl.replaceChildren();

  if (currentClef.notePool.length === 0) {
    const empty = document.createElement("p");
    empty.className = "settings-note";
    empty.textContent = t("settings.noNotes");
    rangeRowsEl.appendChild(empty);
    return;
  }

  const staff = document.createElement("div");
  staff.className = "range-staff";
  rangeRowsEl.appendChild(staff);

  // A sibling rather than a child of the staff: the band and the hit areas are
  // absolutely positioned across the staff's full height, and letters inside
  // it would be swept under both. It shares the staff's width, so the same
  // note x-positions line up in it.
  const letters = document.createElement("div");
  letters.className = "range-letters";
  rangeRowsEl.appendChild(letters);

  renderRangeStaff(staff);
}

// How tall a staff has to be to hold a set of notes, and where its top line
// goes: notes reaching above or below the five lines need room for their
// ledger lines. Shared by the range editor and the note cards, which draw the
// same clef at different sizes and must agree on where the staff sits.
function staffGeometry(clef, steps) {
  // VexFlow's staff lines sit 10px apart, so one diatonic step is 5px.
  const STEP_PX = 5;
  const middle = diatonicStep(clef.middleLine);
  const aboveTop = Math.max(0, Math.max(...steps) - (middle + 4));
  const belowBottom = Math.max(0, middle - 4 - Math.min(...steps));
  // The clef glyph itself overhangs the staff, which sets the minimums.
  const padTop = Math.max(20, aboveTop * STEP_PX + 18);
  const padBottom = Math.max(30, belowBottom * STEP_PX + 18);
  // A Stave draws its top line four line-spaces below the y it is given —
  // room it reserves for ledger lines — so the y we want is that much higher.
  const STAVE_TOP_RESERVE = 40;
  const staveY = Math.max(0, padTop - STAVE_TOP_RESERVE);
  return { staveY, height: staveY + STAVE_TOP_RESERVE + 40 + padBottom };
}

// Draws a clef's whole pool across one staff: whole notes at even intervals of
// our own choosing, sized so ledger lines fit, each in whatever colour the
// caller asks for. Returns the noteheads' x positions and the spacing between
// them, which is what the range band, the hit areas and the letters underneath
// are all placed from.
//
// Shared by the range editor, where the colour says which notes are in range,
// and the note chart, where every note is drawn in plain ink.
//
// columns is how many note-slots the width is divided into, which is the pool's
// own length everywhere but the last row of a multi-row chart: a row holding
// fewer notes than the ones above it should keep their spacing and stop early,
// not spread three notes across the whole staff.
// The stave's own inset from the element it is drawn in, and how far short of
// the stave's right edge the last notehead's left edge stops. Together they say
// how much room there is to the right of the last note — which is what the band
// spreading into the gaps has to stay inside of.
const STAVE_INSET = 2;
const POOL_STAFF_TRAILING = 24;

function drawPoolStaff(staffEl, pool, colorFor, columns = pool.length) {
  const width = staffEl.clientWidth;
  staffEl.replaceChildren();

  const steps = pool.map((note) => diatonicStep(note.key));
  const { staveY, height } = staffGeometry(currentClef, steps);

  const renderer = new Renderer(staffEl, Renderer.Backends.SVG);
  renderer.resize(width, height);
  const context = renderer.getContext();

  const styles = getComputedStyle(document.documentElement);
  const staffColor = styles.getPropertyValue("--staff-color").trim();
  const ledgerColor = styles.getPropertyValue("--text").trim();
  context.setFillStyle(staffColor);
  context.setStrokeStyle(staffColor);

  const staveX = STAVE_INSET;
  const staveWidth = width - STAVE_INSET * 2;
  const stave = new Stave(staveX, staveY, staveWidth);
  stave.addClef(currentClef.id);
  stave.setDefaultLedgerLineStyle({
    strokeStyle: ledgerColor,
    fillStyle: ledgerColor,
    lineWidth: 2,
  });
  stave.setContext(context).draw();

  // Whole notes: no stems to clutter a staff that is a control or a table,
  // not music.
  const staveNotes = pool.map((note, i) => {
    const sn = new StaveNote({
      keys: [note.key],
      duration: "w",
      clef: currentClef.id,
    });
    const color = colorFor(i);
    sn.setStyle({ fillStyle: color, strokeStyle: color });
    sn.setContext(context).setStave(stave);
    // Each note gets a tick context of its own so its x is ours to set; the
    // x we hand it is measured from where the stave's notes begin.
    new TickContext().addTickable(sn).preFormat().setX(0);
    return sn;
  });

  // Where a note placed at x = 0 actually lands, i.e. just past the clef.
  const baseX = staveNotes[0].getAbsoluteX();
  // Insets keep the first and last noteheads — and their ledger lines — clear
  // of the clef and of the stave's right edge.
  const first = 10;
  const last = Math.max(
    first,
    staveX + staveWidth - POOL_STAFF_TRAILING - baseX,
  );
  const gap = columns > 1 ? (last - first) / (columns - 1) : 0;

  staveNotes.forEach((sn, i) => {
    sn.getTickContext().setX(first + i * gap);
    sn.draw();
  });

  return { xs: staveNotes.map((sn) => sn.getAbsoluteX()), gap, width };
}

// Draws every note of the pool on a staff of its own, in-range notes in the
// current-note color and the rest faded, then lays a transparent button over
// each note's column so the whole height of the staff is clickable — hitting a
// notehead exactly would be hopeless on a phone.
//
// Both the height and the note spacing are computed rather than fixed: a pool
// reaching two ledger lines above and below needs more vertical room than one
// that stays on the staff, and the notes are placed at even intervals of our
// own choosing so the tail of a long pool cannot bunch up past the stave's
// right edge the way an auto-justified voice does.
function renderRangeStaff(staffEl) {
  const range = rangeFor(currentClef);
  const pool = currentClef.notePool;
  if (!range || pool.length === 0) return;

  // A hidden dialog gives its staves no width. Drawing one at a made-up width
  // is worse than not drawing it: the over-wide SVG widens the grid track it
  // sits in, and the re-render when the dialog opens then measures that
  // inflated track instead of the dialog. Leave it until it has a width —
  // setAppSettingsOpen draws the staff once the dialog is on screen.
  const width = staffEl.clientWidth;
  if (width === 0) return;

  const low = diatonicStep(range.low);
  const high = diatonicStep(range.high);
  const steps = pool.map((note) => diatonicStep(note.key));

  const styles = getComputedStyle(document.documentElement);
  const inColor = styles.getPropertyValue("--note-current").trim();
  const outColor = styles.getPropertyValue("--note-future").trim();

  const { xs, gap } = drawPoolStaff(staffEl, pool, (i) =>
    steps[i] >= low && steps[i] <= high ? inColor : outColor,
  );

  // The band spanning the range. Positioned before it is in the document so
  // its first paint doesn't animate in from nowhere.
  const band = document.createElement("div");
  band.className = "range-band";
  positionRangeBand(
    band,
    pool.map((note, i) => ({ key: note.key, x: xs[i] })),
    gap,
    range,
  );
  staffEl.appendChild(band);

  // The hover preview, placed by updateRangeGhost once there is a pointer to
  // place it under.
  const ghost = document.createElement("div");
  ghost.className = "range-ghost";
  ghost.hidden = true;
  staffEl.appendChild(ghost);

  // Kept for the drag, which repositions the band without redrawing the staff.
  staffEl.dataset.noteGap = String(gap);

  // Column boundaries sit halfway between neighbouring noteheads, so every
  // pixel of the staff belongs to exactly one note.
  pool.forEach((note, i) => {
    const left = i === 0 ? 0 : (xs[i - 1] + xs[i]) / 2;
    const right = i === pool.length - 1 ? width : (xs[i] + xs[i + 1]) / 2;

    const hit = document.createElement("button");
    hit.type = "button";
    hit.className = "range-hit";
    hit.dataset.key = note.key;
    hit.dataset.x = String(xs[i]);
    hit.style.left = `${left}px`;
    hit.style.width = `${right - left}px`;
    hit.setAttribute(
      "aria-pressed",
      String(steps[i] >= low && steps[i] <= high),
    );
    hit.setAttribute("aria-label", noteLabel(currentClef, note.key));
    staffEl.appendChild(hit);
  });

  renderNoteLetters(
    rangeRowsEl.querySelector(".range-letters"),
    pool,
    xs,
    (i) => steps[i] >= low && steps[i] <= high,
  );

  // A redraw usually follows an edit made with the mouse still on the staff,
  // and the preview has to answer for the range as it now stands rather than
  // wait for the pointer to move again.
  updateRangeGhost(staffEl);
}

// A pool's note names spelled out under its staff, each centred on its own
// notehead, the lit ones in the colour their noteheads wear. In the range
// editor "lit" means in range — reading a range off noteheads alone asks the
// player to name the notes first, which is the very skill they came here to
// practise; on the note chart every letter is lit, since the whole point is
// the naming, and there they are ink rather than accent, like the notes above
// them. No octave numbers either place: the staff says which octave.
//
// Aria-hidden. In the editor the .range-hit buttons above already carry every
// note's name, and on the chart the staff is decoration around a list a screen
// reader is given in text.
// getAbsoluteX reports a note's left edge, not the middle of its head, so a
// letter centred on it sits half a notehead to the left of the note it names.
// Measured rather than guessed: a whole note's head is ~17px across at the
// size the staff is drawn, which puts its middle here.
const NOTEHEAD_HALF_WIDTH = 8.5;

// The middle of the head drawn at a column's x, which is what everything laid
// over the staff — the letters, the band's edges, the ghost — is placed from.
function noteCentreX(x) {
  return x + NOTEHEAD_HALF_WIDTH;
}

function renderNoteLetters(lettersEl, pool, xs, isLit) {
  if (!lettersEl) return;

  lettersEl.replaceChildren();
  lettersEl.setAttribute("aria-hidden", "true");

  pool.forEach((note, i) => {
    const letter = document.createElement("span");
    letter.className = "range-letter";
    letter.classList.toggle("lit", isLit(i));
    letter.style.left = `${noteCentreX(xs[i])}px`;
    letter.textContent = note.name.toUpperCase();
    lettersEl.appendChild(letter);
  });
}

// Redraws the staff wherever it is called from — a theme change, a resize, or
// the dialog opening on staves that had no width to lay out in while hidden.
function redrawRangeStaff() {
  const staffEl = rangeRowsEl.querySelector(".range-staff");
  if (staffEl) renderRangeStaff(staffEl);
}

// The band is drawn from the noteheads rather than from the column
// boundaries: a column at either end of the pool runs to the edge of the
// staff, and a band that ran out under the clef would read as a mistake.
function positionRangeBand(band, columns, gap, range) {
  const lowIdx = columns.findIndex((col) => col.key === range.low);
  const highIdx = columns.findIndex((col) => col.key === range.high);
  if (lowIdx < 0 || highIdx < 0) return;
  const pad = bandPad(gap);
  band.style.left = `${noteCentreX(columns[lowIdx].x) - pad}px`;
  band.style.width = `${columns[highIdx].x - columns[lowIdx].x + pad * 2}px`;
}

// How far past the outermost noteheads' centres the band's edges reach: half
// the gap, so an edge falls midway between the note it holds and the next one
// along — the same line the hit columns divide on, and the reason both ends sit
// the same distance from their note. The floor keeps the edge clear of the head
// itself where the columns are drawn narrower than the heads standing in them,
// which is every phone.
function bandPad(gap) {
  // Room to the right of the last notehead's centre: past that the band would
  // hang off the staff, and the dialog would grow a sideways scrollbar for it.
  const room = STAVE_INSET + POOL_STAFF_TRAILING - NOTEHEAD_HALF_WIDTH;
  return Math.max(NOTEHEAD_HALF_WIDTH + 3, Math.min(gap / 2, room));
}

// Which end of the range a note grabs: the nearer one, so a note outside the
// range pulls that end outward and one inside pushes it inward. A range
// collapsed onto a single note has no nearer end — there the note itself
// decides which way the range opens.
function edgeNearest(range, key) {
  const step = diatonicStep(key);
  const low = diatonicStep(range.low);
  const high = diatonicStep(range.high);
  if (low === high) return step >= low ? "high" : "low";
  return Math.abs(step - low) <= Math.abs(step - high) ? "low" : "high";
}

// The range with one end moved to a note. The moved end stops at the other
// rather than crossing it, so the range can shrink to a single note but never
// inverts.
function rangeWithEdgeAt(range, edge, key) {
  const step = diatonicStep(key);
  if (edge === "low") {
    return {
      low: step > diatonicStep(range.high) ? range.high : key,
      high: range.high,
    };
  }
  return {
    low: range.low,
    high: step < diatonicStep(range.low) ? range.low : key,
  };
}

// Saves a range and redraws the one staff it belongs to. An edit that changes
// nothing is dropped here rather than at each call site: the click that
// follows a tap re-applies the same edit, and redrawing for it would flicker.
function commitRange(range) {
  const current = rangeFor(currentClef);
  if (current && current.low === range.low && current.high === range.high) {
    return;
  }
  noteRanges[currentClef.id] = { ...range };
  localStorage.setItem(RANGE_STORAGE_KEY, JSON.stringify(noteRanges));
  redrawRangeStaff();
  redrawCards();
}

// The click path, which after the drag handlers below is left serving the
// keyboard: Enter or Space on a focused note.
function setRangeFromNote(key) {
  const range = rangeFor(currentClef);
  if (!range) return;
  commitRange(rangeWithEdgeAt(range, edgeNearest(range, key), key));
}

// --- Dragging an end of the range ---
// At phone widths a note's column is only ~15px wide, far too small to aim a
// finger at. So the whole staff is the control: a press anywhere grabs the
// nearer end of the range, and sliding drags it from note to note while the
// band tracks the finger — you steer by the band, not by hitting a column.
// Only the band moves during the drag; the staff is redrawn once, on release.
let rangeDrag = null;

// How far a press has to travel sideways before it counts as a drag. Below
// this it is still a tap, and a vertical swipe that started on a staff is left
// to scroll the dialog (see touch-action: pan-y on .range-staff).
const RANGE_DRAG_SLOP = 6;

function staffColumns(staffEl) {
  return [...staffEl.querySelectorAll(".range-hit")].map((hit) => ({
    key: hit.dataset.key,
    x: Number(hit.dataset.x),
    left: hit.offsetLeft,
    right: hit.offsetLeft + hit.offsetWidth,
  }));
}

// The note under a point on the staff. A finger that has slid off either end
// keeps dragging the outermost note rather than losing the drag.
function columnKeyAt(columns, offsetX) {
  const column = columns.find(
    (col) => offsetX >= col.left && offsetX < col.right,
  );
  if (column) return column.key;
  return offsetX < columns[0].left ? columns[0].key : columns.at(-1).key;
}

function offsetXOf(staffEl, event) {
  return event.clientX - staffEl.getBoundingClientRect().left;
}

function drawDragBand() {
  positionRangeBand(
    rangeDrag.band,
    rangeDrag.columns,
    rangeDrag.gap,
    rangeDrag.range,
  );
}

function endRangeDrag() {
  if (
    rangeDrag.moved &&
    rangeDrag.staffEl.hasPointerCapture(rangeDrag.pointerId)
  ) {
    rangeDrag.staffEl.releasePointerCapture(rangeDrag.pointerId);
  }
  rangeDrag = null;
}

rangeRowsEl.addEventListener("pointerdown", (event) => {
  // Left button / primary touch only: a right-click shouldn't move the range.
  if (event.button !== 0) return;
  const staffEl = event.target.closest(".range-staff");
  if (!staffEl) return;

  const columns = staffColumns(staffEl);
  if (columns.length === 0) return;

  const range = rangeFor(currentClef);
  const band = staffEl.querySelector(".range-band");
  if (!range || !band) return;

  const key = columnKeyAt(columns, offsetXOf(staffEl, event));
  const edge = edgeNearest(range, key);

  rangeDrag = {
    pointerId: event.pointerId,
    staffEl,
    band,
    columns,
    gap: Number(staffEl.dataset.noteGap) || 0,
    // Kept so a gesture the browser takes over can be put back.
    committed: range,
    range: rangeWithEdgeAt(range, edge, key),
    edge,
    startX: event.clientX,
    moved: false,
  };
  drawDragBand();
  // The band itself is now the thing to watch; a preview beside it would only
  // be a second answer to the same question.
  updateRangeGhost(staffEl);
});

// On the window rather than the staff: the first move has to be seen before
// the pointer is captured, and by then the finger may already be elsewhere.
window.addEventListener("pointermove", (event) => {
  if (!rangeDrag || event.pointerId !== rangeDrag.pointerId) return;

  if (!rangeDrag.moved) {
    if (Math.abs(event.clientX - rangeDrag.startX) < RANGE_DRAG_SLOP) return;
    rangeDrag.moved = true;
    // From here the drag owns the pointer, so it keeps tracking even when the
    // finger wanders off the staff.
    rangeDrag.staffEl.setPointerCapture(rangeDrag.pointerId);
  }

  const key = columnKeyAt(
    rangeDrag.columns,
    offsetXOf(rangeDrag.staffEl, event),
  );
  rangeDrag.range = rangeWithEdgeAt(rangeDrag.range, rangeDrag.edge, key);
  drawDragBand();
});

window.addEventListener("pointerup", (event) => {
  if (!rangeDrag || event.pointerId !== rangeDrag.pointerId) return;
  const { range } = rangeDrag;
  endRangeDrag();
  commitRange(range);
});

window.addEventListener("pointercancel", (event) => {
  if (!rangeDrag || event.pointerId !== rangeDrag.pointerId) return;
  // The browser took the gesture over to scroll: leave the range alone and put
  // the band back where the saved one is.
  const { band, columns, gap, committed } = rangeDrag;
  endRangeDrag();
  positionRangeBand(band, columns, gap, committed);
});

// --- Where a press would land ---
// The band wears a grip at each end; hovering draws that grip again in the
// faded colour the out-of-range notes wear, at the note the pointer is over.
// So a press is aimed rather than guessed at: the ghost says both which end
// would move — the nearer one, as ever — and where it would come to rest,
// including where it stops short because the other end is in the way.
//
// Mouse only. A finger has nowhere to hover, and the styles keep the preview
// out of touch devices whatever this code does.

// Mirrored from .range-ghost in styles.css: the ghost is as wide as the band's
// corner radius, since that is the room its curve needs, and carries its border
// down one side only. Lining that side up with where the band's edge would be
// is what makes the ghost land on the same pixels as the edge it stands in for.
const RANGE_GHOST_WIDTH = 10;

// Where the pointer last was, as an offset into the staff. Null whenever there
// is nothing hovering it — which is also what a redraw reads to decide whether
// to put a preview back.
let rangeHoverX = null;

// Which end the ghost stands for and where it belongs, or null when there is
// nothing to show: no pointer on the staff, a drag already under way — the band
// is the thing to watch by then — or a press that would leave the range exactly
// as it is.
function ghostPlacement(staffEl) {
  if (rangeDrag || rangeHoverX === null) return null;

  const range = rangeFor(currentClef);
  const columns = staffColumns(staffEl);
  if (!range || columns.length === 0) return null;

  const key = columnKeyAt(columns, rangeHoverX);
  const edge = edgeNearest(range, key);
  const moved = rangeWithEdgeAt(range, edge, key);
  if (moved.low === range.low && moved.high === range.high) return null;

  const column = columns.find((col) => col.key === moved[edge]);
  if (!column) return null;

  // The band's edge sits bandPad from the notehead's centre. The ghost's
  // bordered side goes where that edge would be: for the low end its left side,
  // so the box starts there; for the high end its right side, so it ends there.
  const pad = bandPad(Number(staffEl.dataset.noteGap) || 0);
  const centre = noteCentreX(column.x);
  const left =
    edge === "low" ? centre - pad : centre + pad - RANGE_GHOST_WIDTH;
  return { edge, left };
}

function updateRangeGhost(staffEl) {
  const ghost = staffEl.querySelector(".range-ghost");
  if (!ghost) return;
  const placement = ghostPlacement(staffEl);
  if (placement) {
    ghost.dataset.edge = placement.edge;
    ghost.style.left = `${placement.left}px`;
  }
  ghost.hidden = placement === null;
}

// Forgets the pointer and takes the preview down with it: on the way out of
// the staff, and whenever the dialog opens or closes on a stale position.
function clearRangeHover() {
  rangeHoverX = null;
  const staffEl = rangeRowsEl.querySelector(".range-staff");
  if (staffEl) updateRangeGhost(staffEl);
}

rangeRowsEl.addEventListener("pointermove", (event) => {
  if (event.pointerType !== "mouse") return;
  // The letters under the staff are a label rather than a target, and passing
  // over them is leaving the control.
  const staffEl = event.target.closest(".range-staff");
  if (!staffEl) {
    clearRangeHover();
    return;
  }
  rangeHoverX = offsetXOf(staffEl, event);
  updateRangeGhost(staffEl);
});

rangeRowsEl.addEventListener("pointerleave", clearRangeHover);

function buildNotePad() {
  if (!notePadEl) return;
  notePadEl.replaceChildren();
  for (const name of NOTE_PAD_KEYS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "note-pad-btn";
    btn.dataset.note = name;
    btn.textContent = name.toUpperCase();
    notePadEl.appendChild(btn);
  }
}

// --- Note cards ---
// A deck of the notes actually in play — the active clef's pool cropped to the
// chosen range. One card fills the screen at a time: the front is the note on
// a staff, the back its name, and a press flips it over. No score and no
// clock: this is the side of the app you read rather than play.

// Nordic H is the international B. The back carries both, so whichever naming
// the player was taught is on the card. Nothing else joins them — the card
// answers "which letter is this", so an octave number would be a second
// question the game never asks.
const INTERNATIONAL_NAMES = { h: "B" };

function cardNoteName(note) {
  const nordic = note.name.toUpperCase();
  const international = INTERNATIONAL_NAMES[note.name];
  return international ? `${nordic} / ${international}` : nordic;
}

// One card's front for the note deck: the clef and a single whole note. Cards
// are laid out by CSS rather than measured, so this draws correctly even while
// the screen is still hidden.
function renderCardStaff(faceEl, note, geometry) {
  const { staveY, height } = geometry;
  const WIDTH = 150;

  const renderer = new Renderer(faceEl, Renderer.Backends.SVG);
  renderer.resize(WIDTH, height);
  const context = renderer.getContext();

  const styles = getComputedStyle(document.documentElement);
  const staffColor = styles.getPropertyValue("--staff-color").trim();
  const ledgerColor = styles.getPropertyValue("--text").trim();
  const noteColor = styles.getPropertyValue("--note-current").trim();
  context.setFillStyle(staffColor);
  context.setStrokeStyle(staffColor);

  const staveX = 2;
  const staveWidth = WIDTH - 4;
  const stave = new Stave(staveX, staveY, staveWidth);
  stave.addClef(currentClef.id);
  stave.setDefaultLedgerLineStyle({
    strokeStyle: ledgerColor,
    fillStyle: ledgerColor,
    lineWidth: 2,
  });
  stave.setContext(context).draw();

  // A whole note, as on the range staff: no stem to place, and nothing that
  // reads as a rhythm on a card that is only about pitch.
  const staveNote = new StaveNote({
    keys: [note.key],
    duration: "w",
    clef: currentClef.id,
  });
  staveNote.setStyle({ fillStyle: noteColor, strokeStyle: noteColor });
  staveNote.setContext(context).setStave(stave);
  new TickContext().addTickable(staveNote).preFormat().setX(0);

  // Centred between the clef and the stave's right edge, using the same insets
  // the range staff keeps clear at either end.
  const baseX = staveNote.getAbsoluteX();
  const first = 10;
  const last = Math.max(
    first,
    staveX + staveWidth - POOL_STAFF_TRAILING - baseX,
  );
  staveNote.getTickContext().setX((first + last) / 2);
  staveNote.draw();

  scaleCardSvg(faceEl, WIDTH, height);
}

// --- Key signatures ---
// The major keys around the circle of fifths, seven flats through seven
// sharps. `vf` is VexFlow's key spec, which is what actually draws the
// signature (and places it correctly for whichever clef is showing);
// `accidentals` is the signed count, which the distractor picker measures
// distance with; `tonic` is what a right answer sounds.
//
// The names are translated, unlike the plain note letters: Finnish and Swedish
// spell the altered degrees differently (Es/Ess, Fis/Fiss), so they live in
// STRINGS under `key.<id>` rather than in this table.
const KEYS = [
  { id: "cf", vf: "Cb", accidentals: -7, tonic: "cb/4" },
  { id: "gf", vf: "Gb", accidentals: -6, tonic: "gb/4" },
  { id: "df", vf: "Db", accidentals: -5, tonic: "db/4" },
  { id: "af", vf: "Ab", accidentals: -4, tonic: "ab/4" },
  { id: "ef", vf: "Eb", accidentals: -3, tonic: "eb/4" },
  { id: "bf", vf: "Bb", accidentals: -2, tonic: "bb/4" },
  { id: "f", vf: "F", accidentals: -1, tonic: "f/4" },
  { id: "c", vf: "C", accidentals: 0, tonic: "c/4" },
  { id: "g", vf: "G", accidentals: 1, tonic: "g/4" },
  { id: "d", vf: "D", accidentals: 2, tonic: "d/4" },
  { id: "a", vf: "A", accidentals: 3, tonic: "a/4" },
  { id: "e", vf: "E", accidentals: 4, tonic: "e/4" },
  { id: "b", vf: "B", accidentals: 5, tonic: "b/4" },
  { id: "fs", vf: "F#", accidentals: 6, tonic: "f#/4" },
  { id: "cs", vf: "C#", accidentals: 7, tonic: "c#/4" },
];

// A signature belongs to two keys, so it is named as both: the major, then the
// minor a minor third below it, which the same accidentals spell. Major
// uppercase and minor lowercase is the Nordic convention and the whole of the
// distinction — "C-a" is C major and A minor, "Des-b" is Des major and B minor
// (Nordic B being B flat). Both halves are translated, since Finnish and
// Swedish spell the altered degrees differently.
function keyName(key) {
  return `${t(`key.${key.id}`)}-${t(`key.${key.id}.minor`)}`;
}

// Staff left past the signature, so it reads as a staff carrying one rather
// than as a signature cropped out of one.
const KEY_STAVE_TRAILING = 44;

// How many answers a question offers. Also the highest number key that answers
// one, so keep it in single digits.
const KEY_CHOICES = 4;

function shuffled(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// The wrong answers are drawn from the signatures nearest the right one on the
// circle of fifths. Picked from the whole circle they would mostly be a
// giveaway — telling four sharps from six flats needs no reading — where
// neighbours differ by an accidental or two and have to be counted.
function keyChoices(answer) {
  const near = KEYS.filter((key) => key.id !== answer.id)
    .sort(
      (a, b) =>
        Math.abs(a.accidentals - answer.accidentals) -
        Math.abs(b.accidentals - answer.accidentals),
    )
    .slice(0, (KEY_CHOICES - 1) * 2);
  return shuffled([answer, ...shuffled(near).slice(0, KEY_CHOICES - 1)]);
}

// One entry per question, built on demand and kept: a question the player is
// still getting wrong must keep the same four answers underneath them.
let keyQuestions = [];

function ensureKeyQuestion(index) {
  while (keyQuestions.length <= index) {
    const key = KEYS[Math.floor(Math.random() * KEYS.length)];
    keyQuestions.push({ key, choices: keyChoices(key) });
  }
  return keyQuestions[index];
}

// The signature on a staff of its own. Only the clef and the accidentals are
// drawn — there is no note to name here, so nothing else belongs on it.
function renderKeySignature() {
  const question = keyQuestions[currentIndex];
  if (!question) return;

  keysNotationEl.replaceChildren();

  const available = keysNotationEl.clientWidth || 700;
  const height = 120;

  const renderer = new Renderer(keysNotationEl, Renderer.Backends.SVG);
  const context = renderer.getContext();

  const styles = getComputedStyle(document.documentElement);
  const staffColor = styles.getPropertyValue("--staff-color").trim();
  context.setFillStyle(staffColor);
  context.setStrokeStyle(staffColor);

  // How wide the clef and signature come out, measured off a stave that is
  // never drawn. A signature runs from nothing at all (C) to seven accidentals,
  // and a staff sized for the widest would leave C floating in an empty field.
  const probe = new Stave(0, 0, available);
  probe.addClef(currentClef.id);
  probe.addKeySignature(question.key.vf);
  probe.setContext(context);
  const staveWidth = Math.min(
    available - 20,
    probe.getNoteStartX() + KEY_STAVE_TRAILING,
  );
  // Only as wide as it needs to be, and centred by .notation-area's own rule.
  renderer.resize(staveWidth + 20, height);

  const stave = new Stave(10, 15, staveWidth);
  stave.addClef(currentClef.id);
  stave.addKeySignature(question.key.vf);
  stave.setContext(context).draw();

  tintKeySignature(keysNotationEl, styles.getPropertyValue("--note-current").trim());
}

// Tints a drawn key signature. In the game the accidentals are what the player
// is being asked to read, so they wear the current-note colour the way the note
// being named does in the other game; on the chart, which asks nothing, they
// are ink.
// VexFlow gives the signature its own group in the SVG, which is the handle.
function tintKeySignature(container, color) {
  container
    .querySelectorAll(".vf-keysignature path, .vf-keysignature rect")
    .forEach((el) => {
      el.setAttribute("fill", color);
      el.setAttribute("stroke", color);
    });
}

// How long an answered signature stays on screen before the next question
// replaces it. A right answer sounds two chords — the major, then the relative
// minor TRIAD_GAP_SECONDS later — and the signature that earned them should
// still be up while they are heard rather than being swapped out under the
// first one. Measured off that gap so the two cannot drift apart: the front of
// the second chord, plus enough of it to be heard as a chord.
const KEY_REVEAL_HOLD_MS = (TRIAD_GAP_SECONDS + 0.9) * 1000;

// The answer being held on screen, or null while a question is still open.
// Like the interval game's climb it keeps the round where it is — currentIndex
// does not move until the hold is over — so the staff, the progress line and
// the lit answer all say the same thing, and a redraw during it draws the same
// question again.
let keyHold = null;
let keyHoldTimer = null;

function clearKeyHold() {
  if (keyHoldTimer !== null) clearTimeout(keyHoldTimer);
  keyHoldTimer = null;
  keyHold = null;
}

// The end of the hold, whether it was waited out or cut short. This is where
// the round actually moves on.
function finishKeyHold() {
  clearKeyHold();
  currentIndex += 1;
  updateStatus();
  if (currentIndex >= totalNotes) {
    endGame();
  } else {
    renderKeysRound();
  }
}

function renderKeyChoices() {
  const question = keyQuestions[currentIndex];
  keyOptionsEl.replaceChildren();
  if (!question) return;

  for (const key of question.choices) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "key-option";
    btn.dataset.key = key.id;

    // While the answer is being held on screen, the one that was right is lit,
    // so the pause reads as an answer rather than as a press that did nothing.
    if (keyHold && keyHold.key.id === key.id) btn.classList.add("correct");

    const name = document.createElement("span");
    name.className = "key-option-name";
    name.textContent = keyName(key);

    btn.appendChild(name);
    keyOptionsEl.appendChild(btn);
  }
}

function renderKeysRound() {
  ensureKeyQuestion(currentIndex);
  renderKeySignature();
  renderKeyChoices();
}

// Mirrors handleGuess: a wrong answer costs the streak and is counted, but the
// question stays until it is answered, so accuracy measures how many tries the
// round took rather than how much was skipped.
function handleKeyGuess(keyId) {
  if (!gameActive || gameMode !== "keys") return;

  // A press while the answer is up cuts the hold short and moves on, the same
  // bargain the interval climb and the card deck's reveal timer make: whoever
  // has already heard it is never held up, and whoever has not can simply
  // wait it out.
  if (keyHold) {
    finishKeyHold();
    return;
  }

  const question = keyQuestions[currentIndex];
  if (!question) return;

  if (keyId === question.key.id) {
    playKeyTriads(question.key);
    correct += 1;
    streak += 1;
    triggerFeedback("correct", keysNotationEl);
    updateStatus();
    // The round moves on at the end of the hold, not here — the signature
    // stays up until the chords it earned have sounded.
    keyHold = { key: question.key };
    renderKeyChoices();
    keyHoldTimer = setTimeout(finishKeyHold, KEY_REVEAL_HOLD_MS);
  } else {
    playErrorTone();
    wrong += 1;
    streak = 0;
    triggerFeedback("wrong", keysNotationEl);
    updateStatus();
    const missed = keyOptionsEl.querySelector(`[data-key="${keyId}"]`);
    if (missed) {
      missed.classList.remove("wrong");
      void missed.offsetWidth;
      missed.classList.add("wrong");
    }
  }
}

function startKeysGame() {
  clearKeyHold();
  keyQuestions = [];
  currentIndex = 0;
  correct = 0;
  wrong = 0;
  streak = 0;
  renderKeysRound();
  updateStatus();
}

keyOptionsEl.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-key]");
  if (!btn) return;
  handleKeyGuess(btn.dataset.key);
});

keyOptionsEl.addEventListener("animationend", (event) => {
  event.target.classList.remove("wrong");
});

// --- Listening game ---
// An instrument is heard and four are shown; the one that was playing is the
// answer. The question is the sound alone, so the options can carry both a
// picture and a name without giving anything away — and learning which name
// and which shape go with which sound is the point.
//
// `voice` is what plays it: a set of recordings in sounds/<id>/ like the ones
// the settings offer, but only the octave and a half the instrument is heard
// in here (`low` to `high`, every third semitone). `level` evens them out the
// way INSTRUMENTS' does, measured off the files. `held` marks the blown, bowed
// and squeezed ones, whose notes last as long as they are let: those are given
// exactly their beats, where a struck or plucked note is left to ring.
// The flyygeli, the guitar and the clarinet are the settings' own instruments,
// so their recordings are shared rather than fetched twice. `twin` names an
// instrument this one is never offered beside: nobody tells an upright from a
// grand by a soundfont, and a question that cannot be answered by listening
// has no business in a listening game.
const LISTENING_INSTRUMENTS = [
  { id: "guitar", voice: findInstrument("guitar"), root: 45 },
  { id: "eguitar", voice: { id: "eguitar", level: 5.8, low: 48, high: 66 } },
  { id: "upright", twin: "grand", voice: { id: "upright", level: 7, low: 48, high: 66 } },
  { id: "grand", twin: "upright", voice: findInstrument("piano"), root: 48 },
  { id: "epiano", voice: { id: "epiano", level: 7.5, low: 48, high: 66 } },
  { id: "organ", held: true, voice: { id: "organ", level: 3.7, low: 48, high: 66 } },
  { id: "accordion", held: true, voice: { id: "accordion", level: 5.5, low: 54, high: 72 } },
  { id: "bandoneon", held: true, voice: { id: "bandoneon", level: 5.5, low: 48, high: 66 } },
  { id: "clarinet", held: true, voice: findInstrument("clarinet"), root: 54 },
  { id: "oboe", held: true, voice: { id: "oboe", level: 3, low: 60, high: 78 } },
  { id: "flute", held: true, voice: { id: "flute", level: 3.4, low: 63, high: 81 } },
  { id: "recorder", held: true, voice: { id: "recorder", level: 3, low: 66, high: 84 } },
  { id: "trumpet", held: true, voice: { id: "trumpet", level: 5.5, low: 57, high: 75 } },
  { id: "horn", held: true, voice: { id: "horn", level: 3.7, low: 45, high: 63 } },
  { id: "trombone", held: true, voice: { id: "trombone", level: 3.3, low: 42, high: 60 } },
  { id: "tuba", held: true, voice: { id: "tuba", level: 3, low: 33, high: 51 } },
  { id: "violin", held: true, voice: { id: "violin", level: 3.5, low: 57, high: 75 } },
  { id: "viola", held: true, voice: { id: "viola", level: 3.7, low: 48, high: 66 } },
  { id: "cello", held: true, voice: { id: "cello", level: 3.6, low: 36, high: 54 } },
  { id: "contrabass", held: true, voice: { id: "contrabass", level: 4, low: 30, high: 48 } },
  { id: "ebass", voice: { id: "ebass", level: 5, low: 30, high: 48 } },
  // No recording at all: a theremin is an oscillator and a hand, and that much
  // the browser has. See startTheremin.
  { id: "theremin", held: true, root: 62 },
];

// How many answers a question offers, and the highest number key that picks
// one — the same four as the key game.
const LISTENING_CHOICES = 4;

// What is played: a handful of short figures, as semitones above the note each
// starts on paired with a length in beats. All of them stay inside an octave,
// which is what the recordings cover, and none is a tune anyone knows — the
// figure and the key change from question to question so that what is
// recognised is the instrument and not the phrase.
const LISTENING_PHRASES = [
  [[0, 1], [4, 1], [7, 1], [12, 2]],
  [[0, 1], [2, 1], [4, 1], [5, 1], [7, 2]],
  [[7, 1], [4, 1], [0, 1], [4, 1], [7, 2]],
  [[12, 1], [7, 1], [9, 1], [5, 1], [7, 2]],
  [[0, 1], [7, 1], [5, 1], [4, 1], [2, 1], [0, 2]],
];
const LISTENING_BEAT_SECONDS = 0.4;
// How long a struck or plucked note is left to ring past its own beats.
const LISTENING_RING_SECONDS = 0.9;
// How many semitones above its lowest starting note a phrase may begin. The
// recordings reach an octave and a half and a phrase spans an octave, so this
// is the half.
const LISTENING_ROOT_SPREAD = 6;

// One entry per question, built on demand and kept, like the other games': a
// question still being got wrong keeps its four answers and its phrase, so a
// replay is the same thing heard again.
let listeningQuestions = [];

function listeningChoices(answer) {
  const others = LISTENING_INSTRUMENTS.filter(
    (instrument) => instrument.id !== answer.id && instrument.id !== answer.twin,
  );
  return shuffled([
    answer,
    ...shuffled(others).slice(0, LISTENING_CHOICES - 1),
  ]);
}

function ensureListeningQuestion(index) {
  while (listeningQuestions.length <= index) {
    // Never the same instrument twice running: heard back to back, the second
    // would be answered from the first rather than from its sound.
    const previous = listeningQuestions.at(-1)?.instrument;
    const pool = LISTENING_INSTRUMENTS.filter((i) => i !== previous);
    const instrument = pool[Math.floor(Math.random() * pool.length)];
    const lowest = instrument.root ?? instrument.voice.low;
    listeningQuestions.push({
      instrument,
      choices: listeningChoices(instrument),
      phrase:
        LISTENING_PHRASES[Math.floor(Math.random() * LISTENING_PHRASES.length)],
      root: lowest + Math.floor(Math.random() * (LISTENING_ROOT_SPREAD + 1)),
    });
    // Fetched as soon as the question exists, which for every question but the
    // first is a whole answer ahead of when it is needed.
    if (instrument.voice) loadInstrument(instrument.voice);
  }
  return listeningQuestions[index];
}

// A theremin, synthesised: one oscillator whose pitch slides from note to note
// instead of stepping, with the slow wobble of a hand held in the air, and a
// second an octave up for a little of the edge the real one has. `notes` is
// [{ freq, at, length }] in seconds from now. Returns its nodes in the shape
// startSample does, so the phrase player can stop either kind the same way.
const THEREMIN_GLIDE_SECONDS = 0.11;
const THEREMIN_VIBRATO_HZ = 5.6;
const THEREMIN_VIBRATO_CENTS = 28;

function startTheremin(notes, gain) {
  const ctx = getAudioContext();
  const now = ctx.currentTime;
  const end = now + notes.at(-1).at + notes.at(-1).length;

  const env = ctx.createGain();
  env.gain.setValueAtTime(0.0001, now);
  env.gain.exponentialRampToValueAtTime(gain, now + 0.12);
  env.gain.setValueAtTime(gain, end - 0.3);
  env.gain.exponentialRampToValueAtTime(0.0001, end);
  env.connect(ctx.destination);

  const vibrato = ctx.createOscillator();
  const depth = ctx.createGain();
  vibrato.frequency.value = THEREMIN_VIBRATO_HZ;
  depth.gain.value = THEREMIN_VIBRATO_CENTS;
  vibrato.connect(depth);

  const voices = [
    { type: "sine", ratio: 1, level: 1 },
    { type: "triangle", ratio: 2, level: 0.12 },
  ].map(({ type, ratio, level }) => {
    const osc = ctx.createOscillator();
    const mix = ctx.createGain();
    osc.type = type;
    mix.gain.value = level;
    let pitch = notes[0].freq * ratio;
    osc.frequency.setValueAtTime(pitch, now);
    for (const note of notes.slice(1)) {
      // Held where it is until just before the next note, then slid there.
      const arrive = now + note.at;
      osc.frequency.setValueAtTime(pitch, arrive - THEREMIN_GLIDE_SECONDS);
      pitch = note.freq * ratio;
      osc.frequency.exponentialRampToValueAtTime(pitch, arrive);
    }
    depth.connect(osc.detune);
    osc.connect(mix);
    mix.connect(env);
    osc.start(now);
    osc.stop(end + 0.05);
    return osc;
  });
  vibrato.start(now);
  vibrato.stop(end + 0.05);

  return [...voices, vibrato].map((source) => ({ source, env }));
}

// Whatever of a phrase is still sounding, so it can be cut off when the next
// one starts or the screen is left. Without this a quick answer would lay the
// next instrument over the tail of the last.
let listeningVoices = [];

function stopListeningSound() {
  if (listeningVoices.length === 0) return;
  const now = getAudioContext().currentTime;
  for (const { source, env } of listeningVoices) {
    env.gain.cancelScheduledValues(now);
    env.gain.setTargetAtTime(0, now, 0.02);
    try {
      source.stop(now + 0.12);
    } catch {
      // Already stopped by itself.
    }
  }
  listeningVoices = [];
}

// Plays the question on the staff — or rather the one where a staff would be.
// The recordings may still be on their way for the very first question, so the
// phrase waits for them, and is dropped if the round has moved on meanwhile.
function playListeningQuestion() {
  const question = listeningQuestions[currentIndex];
  if (!question) return;
  stopListeningSound();

  const { instrument, phrase, root } = question;
  let at = 0;
  const notes = phrase.map(([semitones, beats]) => {
    const note = {
      freq: 440 * 2 ** ((root + semitones - 69) / 12),
      at,
      length: beats * LISTENING_BEAT_SECONDS,
    };
    at += note.length;
    return note;
  });

  if (!instrument.voice) {
    listeningVoices = startTheremin(notes, 0.22);
    return;
  }
  loadInstrument(instrument.voice).then(() => {
    const current = listeningQuestions[currentIndex];
    if (current !== question || !gameActive || gameMode !== "listening") return;
    stopListeningSound();
    listeningVoices = notes
      .map((note) =>
        startSample(
          instrument.voice,
          note.freq,
          instrument.held ? note.length : note.length + LISTENING_RING_SECONDS,
          note.at,
          0.5,
        ),
      )
      .filter(Boolean);
  });
}

// How long a right answer stays lit before the next instrument is heard: long
// enough to be seen as the answer, short enough not to be waited for.
const LISTENING_HOLD_MS = 900;

// The answer being held on screen, or null while a question is still open. The
// same arrangement as the key game's hold: currentIndex does not move until it
// is over, and any answer press cuts it short.
let listeningHold = null;
let listeningHoldTimer = null;

function clearListeningHold() {
  if (listeningHoldTimer !== null) clearTimeout(listeningHoldTimer);
  listeningHoldTimer = null;
  listeningHold = null;
}

function finishListeningHold() {
  clearListeningHold();
  currentIndex += 1;
  updateStatus();
  if (currentIndex >= totalNotes) {
    stopListeningSound();
    endGame();
  } else {
    renderListeningRound();
    playListeningQuestion();
  }
}

// The four answers. Rebuilt for every question and on a language change, since
// each carries the instrument's name. The picture is decoration beside that
// name as far as a screen reader is concerned, so its alt is empty.
function renderListeningChoices() {
  const question = listeningQuestions[currentIndex];
  listeningOptionsEl.replaceChildren();
  if (!question) return;

  for (const instrument of question.choices) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "listening-option";
    btn.dataset.instrument = instrument.id;
    if (listeningHold && listeningHold.instrument === instrument) {
      btn.classList.add("correct");
    }

    const picture = document.createElement("img");
    picture.className = "listening-option-picture";
    picture.src = `images/${instrument.id}.avif`;
    picture.alt = "";
    picture.draggable = false;

    const name = document.createElement("span");
    name.className = "listening-option-name";
    name.textContent = t(`listen.${instrument.id}`);

    btn.append(picture, name);
    listeningOptionsEl.appendChild(btn);
  }
}

// Draws the question without sounding it: this is what a theme or language
// change calls, and neither should play the phrase again.
function renderListeningRound() {
  ensureListeningQuestion(currentIndex);
  // The one after it too, so its recordings are in by the time it is asked.
  if (currentIndex + 1 < totalNotes) ensureListeningQuestion(currentIndex + 1);
  renderListeningChoices();
}

// Mirrors handleKeyGuess: a wrong answer is counted and costs the streak, but
// the question stays until it is answered.
function handleListeningGuess(instrumentId) {
  if (!gameActive || gameMode !== "listening") return;

  if (listeningHold) {
    finishListeningHold();
    return;
  }

  const question = listeningQuestions[currentIndex];
  if (!question) return;

  if (instrumentId === question.instrument.id) {
    correct += 1;
    streak += 1;
    triggerFeedback("correct", listeningStageEl);
    updateStatus();
    listeningHold = { instrument: question.instrument };
    renderListeningChoices();
    listeningHoldTimer = setTimeout(finishListeningHold, LISTENING_HOLD_MS);
  } else {
    playErrorTone();
    wrong += 1;
    streak = 0;
    triggerFeedback("wrong", listeningStageEl);
    updateStatus();
    shake(
      listeningOptionsEl.querySelector(`[data-instrument="${instrumentId}"]`),
    );
  }
}

function startListeningGame() {
  clearListeningHold();
  listeningQuestions = [];
  currentIndex = 0;
  correct = 0;
  wrong = 0;
  streak = 0;
  // Every picture, asked for up front: a card whose picture arrives a moment
  // after its name reads as a card that changed.
  for (const instrument of LISTENING_INSTRUMENTS) {
    new Image().src = `images/${instrument.id}.avif`;
  }
  renderListeningRound();
  updateStatus();
  playListeningQuestion();
}

listeningOptionsEl.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-instrument]");
  if (!btn) return;
  handleListeningGuess(btn.dataset.instrument);
});

listeningOptionsEl.addEventListener("animationend", (event) => {
  event.target.classList.remove("wrong");
});

listeningReplayBtn.addEventListener("click", () => {
  if (gameActive && gameMode === "listening" && !listeningHold) {
    playListeningQuestion();
  }
});

// --- Interval game ---
// The distance between two notes, named as the number it is: a terssi spans
// three letters, a kvintti five. That number is the whole answer, so the pad
// below the staff carries the eight of them in their own order and the number
// key that answers one is the number written on it — press 5 for a kvintti.
// Nothing here reshuffles between questions, unlike the key game's four
// choices: an interval's name is not one of four things it might be, it is a
// count, so the answer sits in the same place every time and the pad becomes a
// keyboard rather than a quiz.
//
// The number only, never the quality: counting the lines and spaces is the
// skill this app is for.
const INTERVAL_SIZES = [1, 2, 3, 4, 5, 6, 7, 8];

// Which intervals a round is made of, picked on the round-length screen and
// kept under "intervalScale". Every staff is signed in the lower note's own
// major scale, so in a "major" round each interval up from it is a major or a
// perfect one. "all" keeps the signature and puts an accidental of its own on
// the upper note as often as not, which lets the minor, diminished and
// augmented ones in — e to g under four sharps is a suuri terssi, and a pieni
// one once the g wears a natural. "super" — Supertietäjä — asks what "all"
// asks but takes the signature away: every note wears the accidental it needs
// in front of it instead, so the key has to be worked out from the notes
// rather than read off the start of the staff.
const INTERVAL_SCALE_STORAGE_KEY = "intervalScale";
const INTERVAL_SCALES = ["major", "all", "super"];
let intervalScale = INTERVAL_SCALES.includes(
  localStorage.getItem(INTERVAL_SCALE_STORAGE_KEY),
)
  ? localStorage.getItem(INTERVAL_SCALE_STORAGE_KEY)
  : "major";

// Whether a round asks for the quality as well as the number: every round but
// a major-scale one, where each size has only the one.
function intervalAsksQuality() {
  return intervalScale !== "major";
}

function markIntervalScale() {
  intervalScaleEl.querySelectorAll("[data-scale]").forEach((btn) => {
    const active = btn.dataset.scale === intervalScale;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", String(active));
  });
}

intervalScaleEl.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-scale]");
  if (!btn) return;
  intervalScale = btn.dataset.scale;
  localStorage.setItem(INTERVAL_SCALE_STORAGE_KEY, intervalScale);
  markIntervalScale();
});

// What each degree of a major scale is called above its tonic, as a key into
// STRINGS: the priimi, kvartti, kvintti and oktaavi are perfect, the rest
// major. Indexed by size - 1.
const MAJOR_SCALE_QUALITIES = [
  "perfect",
  "major",
  "major",
  "perfect",
  "perfect",
  "major",
  "major",
  "perfect",
];

// The qualities a round of all the intervals asks for, in the order they sit
// above the pad. Keys into STRINGS, like the two above.
const INTERVAL_QUALITIES = [
  "perfect",
  "minor",
  "major",
  "diminished",
  "augmented",
];

// What a question's interval is, from what its size is in the major scale and
// how far the upper note's accidental moves it off that: a semitone wider is
// augmented whatever it started as, a semitone narrower is diminished for a
// perfect interval and minor for a major one. The upper note never moves
// further than that, so a diminished terssi does not come up.
function intervalQuality(question) {
  const base = MAJOR_SCALE_QUALITIES[question.size - 1];
  if (question.top.alter > 0) return "augmented";
  if (question.top.alter < 0) return base === "perfect" ? "diminished" : "minor";
  return base;
}

// The major scale in semitones above its tonic, one entry per degree up to the
// octave — which is as far as an interval here reaches.
const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11, 12];

// A right answer is answered back with the count itself: the second note drops
// onto the first and climbs to its place a step at a time, sounding each rung
// and leaving its number beside it, so 1-2-3-4-5 is seen and heard on the way
// to "kvintti". The step is fast enough that a long round is not held up by it,
// and any answer key cuts it short anyway.
const INTERVAL_WALK_STEP_MS = 420;
// The beat at the top, after the two notes have sounded together, before the
// next question replaces them.
const INTERVAL_WALK_HOLD_MS = 1500;

// Where the two notes go, measured from where the clef leaves off: the first
// note's inset, the gap to the second, and the staff left past it — which is
// what the count written beside the climbing note stands in — kept there
// during the question too, so the staff does not resize the moment an answer
// is given. The notes are
// placed by hand rather than formatted, the way the range editor's are: a
// Formatter given two notes and a width of its own choosing crowds them both
// against the clef and leaves the rest of the staff empty.
const INTERVAL_NOTE_INSET = 18;
const INTERVAL_NOTE_GAP = 66;
const INTERVAL_NOTE_TRAILING = 70;

// Which sizes the range can actually hold. A pool is a run of consecutive
// diatonic steps, so it holds an interval of `size` exactly when it has that
// many notes: a range cropped to five notes tops out at a kvintti, and the game
// simply stops asking for more rather than posing a question with no answer.
function availableIntervalSizes(pool) {
  return INTERVAL_SIZES.filter((size) => size <= pool.length);
}

// The size is drawn first and the notes fitted to it, rather than two notes
// drawn and the size read off them: picking two notes at random out of a pool
// leans hard toward the small intervals, since there are far more pairs a
// sekunti apart than an oktaavi.
function makeIntervalQuestion() {
  const pool = activeNotePool();
  const sizes = availableIntervalSizes(pool);
  if (sizes.length === 0) return null;

  const size = sizes[Math.floor(Math.random() * sizes.length)];
  const bottom = Math.floor(Math.random() * (pool.length - size + 1));
  // Every note from one end to the other, not just the two that are written:
  // the rungs are what the reveal climbs and counts, and a pool is a run of
  // consecutive steps, so they are simply the slice between them. The lower
  // note always comes first: an interval is counted up from its bottom note,
  // and the signature names that note's scale, so it is the one to read first.
  const ladder = pool.slice(bottom, bottom + size);
  // The lower note is the tonic of the scale the staff is signed in.
  const tonic = ladder[0];
  const keys = intervalKeysFor(tonic.key[0]);
  const key = keys[Math.floor(Math.random() * keys.length)];
  // The upper note's own accidental, where the round has them. The question
  // carries it, so one already dealt keeps reading and sounding as posed.
  const top = intervalAsksQuality()
    ? randomTopAccidental(key, ladder.at(-1), size)
    : { sign: null, alter: 0 };
  // A Supertietäjä question is written without its signature, and carries
  // that too, so a redraw after the setting changes still draws it as dealt.
  const bare = intervalScale === "super";
  return { size, ladder, tonic, key, top, bare };
}

// The major keys a lower note written on `letter` may be the tonic of. The
// pool only has naturals, but the signature is what spells the tonic: a note
// on the h line under two flats *is* a b, with nothing written beside it. So
// every key whose tonic is written on that letter is on offer — the natural's
// own, and the flattened and sharpened ones beside it — all the way out to the
// two keys of seven, Ces and Cis.
function intervalKeysFor(letter) {
  return KEYS.filter((key) => key.vf[0].toLowerCase() === letter);
}

// Which letters a signature alters, in the order it adds them.
const SHARP_ORDER = ["f", "c", "g", "d", "a", "e", "b"];
const FLAT_ORDER = ["b", "e", "a", "d", "g", "c", "f"];

// What the signature does to a letter: +1 where it sharpens it, -1 where it
// flattens it, 0 where it leaves it alone.
function signatureAlteration(key, letter) {
  const count = Math.abs(key.accidentals);
  if (key.accidentals > 0 && SHARP_ORDER.slice(0, count).includes(letter)) {
    return 1;
  }
  if (key.accidentals < 0 && FLAT_ORDER.slice(0, count).includes(letter)) {
    return -1;
  }
  return 0;
}

// The pitches the upper note might be — flat, natural, sharp — as the sign
// VexFlow draws for each and the semitones it stands off the natural.
const TOP_ACCIDENTALS = [
  { sign: "b", pitch: -1 },
  { sign: "n", pitch: 0 },
  { sign: "#", pitch: 1 },
];

// Draws the upper note's accidental for a round of all the intervals. `alter`
// is how far it moves the note off the scale degree the signature gives it,
// which is what the sound is built from; `sign` is what is written, and null
// where the pick is what the signature already says. So a note the signature
// leaves alone may come out flat, sharp or as it is, and one the signature
// sharpens or flattens may be put back with a natural — "when needed" — or
// left. Never more than a semitone off the scale: the other side of an altered
// note would want a double sharp or flat, and a perfect interval moved two
// ways is a doubly diminished one, which is a spelling exercise rather than a
// count. A priimi is never lowered, since that would put the "upper" note
// underneath the one whose scale the staff is signed in.
function randomTopAccidental(key, note, size) {
  const signed = signatureAlteration(key, note.key[0]);
  const options = TOP_ACCIDENTALS.map(({ sign, pitch }) => ({
    sign: pitch === signed ? null : sign,
    alter: pitch - signed,
  })).filter(
    ({ alter }) => Math.abs(alter) <= 1 && !(size === 1 && alter < 0),
  );
  return options[Math.floor(Math.random() * options.length)];
}

// What a note of the question sounds like under its signature: the degree of
// the tonic's major scale it sits on, rather than the natural its notehead
// would be on a bare staff — a g over e is a gis once the staff says E major.
// Counted in semitones off the tonic for the reason the triads are: the
// spelling is the staff's business, the sound is what is wanted here.
function intervalFrequency(question, note) {
  const degree = diatonicStep(note.key) - diatonicStep(question.tonic.key);
  // The tonic as the signature spells it: the written natural, moved by
  // whatever the signature does to its own letter.
  const tonicShift = signatureAlteration(question.key, question.tonic.key[0]);
  return (
    noteFrequency(question.tonic.key) *
    2 ** ((tonicShift + MAJOR_SCALE[degree]) / 12)
  );
}

// The upper note as it is written: its scale degree, moved by whatever
// accidental of its own it carries.
function intervalTopFrequency(question) {
  return (
    intervalFrequency(question, question.ladder.at(-1)) *
    2 ** (question.top.alter / 12)
  );
}

// One entry per question, built on demand and kept: a question the player is
// still getting wrong must keep the same two notes underneath them.
let intervalQuestions = [];

function ensureIntervalQuestion(index) {
  while (intervalQuestions.length <= index) {
    const question = makeIntervalQuestion();
    if (!question) return null;
    intervalQuestions.push(question);
  }
  return intervalQuestions[index];
}

// The reveal in progress: null while a question is still open, otherwise the
// question being answered back and how many rungs the climbing note has taken.
// It holds its own question rather than reading the round's, because the round
// does not move on until the climb is over — the progress line should still say
// which interval is on the staff.
let intervalWalk = null;
let intervalWalkTimer = null;

function clearIntervalWalk() {
  if (intervalWalkTimer !== null) clearTimeout(intervalWalkTimer);
  intervalWalkTimer = null;
  intervalWalk = null;
}

// Which staff line a note sits on. Line 0 is the top line and one line is two
// diatonic steps, so the clef's middle line — line 2 — is what everything is
// measured from. Used to put the count beside the rung it belongs to.
function staveLineFor(noteKey) {
  return (
    2 - (diatonicStep(noteKey) - diatonicStep(currentClef.middleLine)) / 2
  );
}

// How far right of the climbing notehead the count is written, clear of a stem
// on either side of the head, and how big.
const INTERVAL_COUNT_OFFSET = 26;
const INTERVAL_COUNT_SIZE = 19;

// The count so far, beside the rung the climb has reached and moving with it:
// 1 where the two notes are level, 5 when the second has got where it was
// written. One numeral rather than the whole ladder left behind, because
// consecutive rungs are five pixels apart — a column of numbers that close
// together is a smudge, not a count.
function drawIntervalCount(context, stave, x, walk) {
  const styles = getComputedStyle(document.documentElement);
  const color = styles.getPropertyValue("--note-current").trim();
  context.setFont("DM Serif Display, Georgia, serif", INTERVAL_COUNT_SIZE);
  context.setFillStyle(color);
  context.setStrokeStyle(color);
  context.fillText(
    String(walk.step + 1),
    x + INTERVAL_COUNT_OFFSET,
    // The baseline sits a touch below the notehead's centre.
    stave.getYForLine(staveLineFor(walk.question.ladder[walk.step].key)) + 7,
  );
}

// Both notes wear the current-note colour: neither one is the answer, the gap
// between them is, so there is no past and future to tell apart here.
function renderIntervalNotation() {
  intervalsNotationEl.replaceChildren();

  const available = intervalsNotationEl.clientWidth || 700;
  // The same height the note game uses, so the staff does not jump between the
  // two: the pool reaches two ledger lines either side of the staff.
  const height = 180;

  const renderer = new Renderer(intervalsNotationEl, Renderer.Backends.SVG);
  const context = renderer.getContext();

  const styles = getComputedStyle(document.documentElement);
  const staffColor = styles.getPropertyValue("--staff-color").trim();
  const ledgerColor = styles.getPropertyValue("--text").trim();
  context.setFillStyle(staffColor);
  context.setStrokeStyle(staffColor);

  // How much room the clef and the signature take, measured off a stave that
  // is never drawn — the clefs are not all the same width and a signature runs
  // from nothing (C) to seven (Ces, Cis), and the notes start wherever they end.
  const question = intervalWalk
    ? intervalWalk.question
    : intervalQuestions[currentIndex];

  const probe = new Stave(0, 0, available);
  probe.addClef(currentClef.id);
  if (question?.key && !question.bare) probe.addKeySignature(question.key.vf);
  probe.setContext(context);
  const noteStart = probe.getNoteStartX();
  const staveWidth = Math.min(
    available - 20,
    noteStart + INTERVAL_NOTE_INSET + INTERVAL_NOTE_GAP + INTERVAL_NOTE_TRAILING,
  );
  renderer.resize(staveWidth + 20, height);

  const stave = new Stave(10, 30, staveWidth);
  stave.addClef(currentClef.id);
  // The lower note's major scale, so the two notes read as degrees of it.
  if (question?.key && !question.bare) stave.addKeySignature(question.key.vf);
  // Same reason as the note game's: VexFlow's default ledger grey vanishes on
  // the dark themes.
  stave.setDefaultLedgerLineStyle({
    strokeStyle: ledgerColor,
    fillStyle: ledgerColor,
    lineWidth: 2,
  });
  stave.setContext(context).draw();
  // Faded, the way the notes still to come are in the note game: the signature
  // is context for the two notes, not the thing being asked about.
  tintKeySignature(
    intervalsNotationEl,
    styles.getPropertyValue("--note-future").trim(),
  );

  // The clef is drawn but the pool is empty, so there is no interval to pose.
  if (!question) {
    const hint = document.createElement("p");
    hint.className = "clef-empty-hint";
    hint.textContent = t("game.emptyPool");
    intervalsNotationEl.appendChild(hint);
    return;
  }

  // The written question is the two ends of the ladder. During the reveal the
  // second note is wherever the climb has got to — at the first rung it is the
  // first note's own pitch, which is what makes the climb read as one.
  const climbing = intervalWalk
    ? question.ladder[intervalWalk.step]
    : question.ladder.at(-1);

  // The upper note's own accidental belongs to the place it is written, so
  // the climbing note only puts it on when it has got back there — the rungs
  // on the way are plain degrees of the scale.
  const atTop =
    !intervalWalk || intervalWalk.step === question.ladder.length - 1;
  const signs = [
    intervalNoteSign(question, question.ladder[0], false),
    intervalNoteSign(question, climbing, atTop),
  ];

  const color = styles.getPropertyValue("--note-current").trim();
  const staveNotes = [question.ladder[0], climbing].map((note, i) => {
    const stemDown =
      diatonicStep(note.key) >= diatonicStep(currentClef.middleLine);
    const sn = new StaveNote({
      keys: [note.key],
      duration: "q",
      clef: currentClef.id,
      stem_direction: stemDown ? -1 : 1,
    });
    sn.setStyle({ fillStyle: color, strokeStyle: color });
    if (signs[i]) {
      const accidental = new Accidental(signs[i]);
      accidental.setStyle({ fillStyle: color, strokeStyle: color });
      sn.addModifier(accidental, 0);
      // Formatting is what moves an accidental clear of its notehead, and with
      // no Formatter here the modifier context has to be handed over by hand.
      sn.addToModifierContext(new ModifierContext());
    }
    sn.setContext(context).setStave(stave);
    // A tick context each, so the x is ours to set — the same handling the
    // range editor gives its notes, and for the same reason.
    new TickContext()
      .addTickable(sn)
      .preFormat()
      .setX(INTERVAL_NOTE_INSET + i * INTERVAL_NOTE_GAP);
    sn.draw();
    return sn;
  });

  if (intervalWalk) {
    drawIntervalCount(context, stave, staveNotes[1].getAbsoluteX(), intervalWalk);
  }
}

// The accidental written in front of a note of the question, or null for none.
// Under a signature only the upper note's own one is written, and only once
// the note is back where it was written. With no signature — a Supertietäjä
// question — every note wears whatever the signature would have done to it,
// and the upper one its own accidental on top of that; which is never more
// than a sharp or a flat, since randomTopAccidental keeps the upper note
// within a semitone of the natural. An accidental holds for the rest of the
// bar, so an upper note on the lower one's letter — a priimi, or an oktaavi as
// a reminder — that is back to the plain natural gets a natural sign in front
// of it: the a over an as is written ♮a.
// The doubles are for the chord game, whose thirds and fifths can need them;
// nothing in the interval game moves a note that far.
const SIGNS_BY_ALTERATION = { "-2": "bb", "-1": "b", 0: null, 1: "#", 2: "##" };

function intervalNoteSign(question, note, atTop) {
  if (!question.bare) return atTop ? question.top.sign : null;
  const letter = note.key[0];
  const alter =
    signatureAlteration(question.key, letter) +
    (atTop ? question.top.alter : 0);
  const sign = SIGNS_BY_ALTERATION[alter] ?? null;
  const cancels =
    atTop &&
    !sign &&
    letter === question.tonic.key[0] &&
    signatureAlteration(question.key, letter) !== 0;
  return cancels ? "n" : sign;
}

// The quality picked for the question on the staff, or null before one is. In
// a round of all the intervals the answer has two halves, and this is the
// first: it is chosen and stays lit, and the number then answers with it — so
// the number is still the key that commits, as it is in a major-scale round.
let pickedIntervalQuality = null;

function markIntervalQuality() {
  intervalQualitiesEl.classList.remove("nudge");
  intervalQualitiesEl.querySelectorAll("[data-quality]").forEach((btn) => {
    const active = btn.dataset.quality === pickedIntervalQuality;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", String(active));
    // A shake from an earlier wrong answer is over by the time anything is
    // picked again; with reduced motion it never ran, so nothing else clears it.
    btn.classList.remove("wrong");
  });
}

function pickIntervalQuality(quality) {
  if (!gameActive || gameMode !== "intervals") return;
  // Picking the next answer's quality is as good a sign as any that the climb
  // has been read, so it cuts it short like an answer key does.
  if (intervalWalk) finishIntervalWalk();
  if (!gameActive) return;
  pickedIntervalQuality = quality;
  markIntervalQuality();
}

// The row above the pad. Only a round of all the intervals has it: in a
// major-scale one each size has one quality and the pad already names it.
function buildIntervalQualities() {
  intervalQualitiesEl.replaceChildren();
  intervalQualitiesEl.hidden = !intervalAsksQuality();
  for (const quality of INTERVAL_QUALITIES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "interval-quality";
    btn.dataset.quality = quality;
    btn.setAttribute("role", "radio");
    btn.textContent = t(`interval.${quality}`);
    intervalQualitiesEl.appendChild(btn);
  }
  markIntervalQuality();
}

intervalQualitiesEl.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-quality]");
  if (btn) pickIntervalQuality(btn.dataset.quality);
});

// The row's own nudge stays lit until a quality is picked, so only a button's
// shake is let go of here — the same as the pad's.
intervalQualitiesEl.addEventListener("animationend", (event) => {
  if (event.target.dataset.quality) event.target.classList.remove("wrong");
});

// Restarts an element's shake, for a second wrong press on the same thing.
function shake(el, className = "wrong") {
  if (!el) return;
  el.classList.remove(className);
  void el.offsetWidth;
  el.classList.add(className);
}

// The eight answers, in their own order and never in any other. Rebuilt on a
// language change, since each carries the interval's name under its numeral,
// and at the start of a round, since a major-scale one names the quality too:
// there each size has exactly one — "puhdas kvintti", "suuri terssi" — so it
// is part of the name rather than a second thing to answer. A round of all the
// intervals keeps the bare names, a terssi there being either kind.
function buildIntervalOptions() {
  buildIntervalQualities();
  intervalOptionsEl.replaceChildren();
  for (const size of INTERVAL_SIZES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "interval-option";
    btn.dataset.interval = String(size);

    const numeral = document.createElement("span");
    numeral.className = "interval-option-number";
    numeral.textContent = String(size);

    const name = document.createElement("span");
    name.className = "interval-option-name";
    if (intervalScale === "major") {
      const quality = document.createElement("span");
      quality.className = "interval-option-quality";
      quality.textContent = t(`interval.${MAJOR_SCALE_QUALITIES[size - 1]}`);
      name.append(quality, " ");
    }
    name.append(t(`interval.${size}`));

    btn.append(numeral, name);
    intervalOptionsEl.appendChild(btn);
  }
}

// The two ends sounded together at the top of the climb: the count just made,
// heard in one go as the thing it was counting.
const INTERVAL_TOGETHER_SECONDS = 2.4;

function playIntervalTogether(question) {
  playTone(
    intervalFrequency(question, question.ladder[0]),
    INTERVAL_TOGETHER_SECONDS,
  );
  playTone(intervalTopFrequency(question), INTERVAL_TOGETHER_SECONDS);
}

// How long a rung of the climb sounds, in seconds, and how many rungs' worth
// the last one gets — both its sound and the wait before the two are heard
// together. The note the climb arrives on is the one the count was for, so it
// is the one held: a run of even steps ends before it has been heard to end.
const INTERVAL_WALK_NOTE_SECONDS = 0.9;
const INTERVAL_WALK_LAST_NOTE_LENGTHS = 2;

// How many rungs' worth of time the rung the climb is on takes.
function intervalWalkLengths(walk) {
  return walk.step === walk.question.ladder.length - 1
    ? INTERVAL_WALK_LAST_NOTE_LENGTHS
    : 1;
}

// Starts the reveal: the second note back down on the first, and then a rung
// every INTERVAL_WALK_STEP_MS until it is home. A priimi's one rung is its
// last, so it is held like any other climb's.
function startIntervalWalk(question) {
  clearIntervalWalk();
  intervalWalk = { question, step: 0 };
  playTone(
    intervalFrequency(question, question.ladder[0]),
    INTERVAL_WALK_NOTE_SECONDS * intervalWalkLengths(intervalWalk),
  );
  renderIntervalNotation();
  scheduleIntervalWalkStep();
}

function scheduleIntervalWalkStep() {
  const wait = INTERVAL_WALK_STEP_MS * intervalWalkLengths(intervalWalk);
  intervalWalkTimer = setTimeout(() => {
    intervalWalkTimer = null;
    const walk = intervalWalk;
    if (!walk) return;

    if (walk.step < walk.question.ladder.length - 1) {
      walk.step += 1;
      const { question } = walk;
      playTone(
        walk.step === question.ladder.length - 1
          ? intervalTopFrequency(question)
          : intervalFrequency(question, question.ladder[walk.step]),
        INTERVAL_WALK_NOTE_SECONDS * intervalWalkLengths(walk),
      );
      renderIntervalNotation();
      scheduleIntervalWalkStep();
      return;
    }

    playIntervalTogether(walk.question);
    intervalWalkTimer = setTimeout(finishIntervalWalk, INTERVAL_WALK_HOLD_MS);
  }, wait);
}

// The end of the reveal, whether it was watched through or cut short. This is
// where the round actually moves on, so the progress line and the staff agree
// all the way through the climb.
function finishIntervalWalk() {
  clearIntervalWalk();
  pickedIntervalQuality = null;
  markIntervalQuality();
  currentIndex += 1;
  updateStatus();
  if (currentIndex >= totalNotes) {
    endGame();
  } else {
    renderIntervalsRound();
  }
}

function renderIntervalsRound() {
  ensureIntervalQuestion(currentIndex);
  renderIntervalNotation();
}

// Mirrors handleGuess and handleKeyGuess: a wrong answer is counted and costs
// the streak, but the question stays until it is answered.
function handleIntervalGuess(size) {
  if (!gameActive || gameMode !== "intervals") return;

  // A press while the climb is running cuts it short and moves on, the same
  // bargain the card deck makes with its timer: whoever has already read it
  // is never held up, and whoever has not can simply watch.
  if (intervalWalk) {
    finishIntervalWalk();
    return;
  }

  const question = intervalQuestions[currentIndex];
  if (!question) return;

  // A round of all the intervals is answered in two halves, and a number with
  // no quality picked is half an answer: it is pointed back at the row above
  // rather than counted, since nothing has been got wrong yet.
  const needsQuality = intervalAsksQuality();
  if (needsQuality && pickedIntervalQuality === null) {
    shake(intervalQualitiesEl, "nudge");
    return;
  }
  const sizeRight = size === question.size;
  const qualityRight =
    !needsQuality || pickedIntervalQuality === intervalQuality(question);

  if (sizeRight && qualityRight) {
    correct += 1;
    streak += 1;
    triggerFeedback("correct", intervalsNotationEl);
    updateStatus();
    // The round moves on at the end of the climb, not here.
    startIntervalWalk(question);
  } else {
    playErrorTone();
    wrong += 1;
    streak = 0;
    triggerFeedback("wrong", intervalsNotationEl);
    updateStatus();
    // One mistake however many halves were wrong, but each wrong half shakes,
    // so it is plain which one to think again about. The quality is let go of
    // either way, so the next try starts with both halves to answer afresh.
    if (!sizeRight) {
      shake(intervalOptionsEl.querySelector(`[data-interval="${size}"]`));
    }
    if (needsQuality) {
      const missed = intervalQualitiesEl.querySelector(
        `[data-quality="${pickedIntervalQuality}"]`,
      );
      pickedIntervalQuality = null;
      markIntervalQuality();
      if (!qualityRight) shake(missed);
    }
  }
}

function startIntervalsGame() {
  clearIntervalWalk();
  intervalQuestions = [];
  currentIndex = 0;
  correct = 0;
  wrong = 0;
  streak = 0;
  pickedIntervalQuality = null;
  buildIntervalOptions();
  renderIntervalsRound();
  updateStatus();
}

intervalOptionsEl.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-interval]");
  if (!btn) return;
  handleIntervalGuess(Number(btn.dataset.interval));
});

intervalOptionsEl.addEventListener("animationend", (event) => {
  event.target.classList.remove("wrong");
});

// --- Chord game ---
// A triad stacked in thirds on the staff — root, third, fifth, each wearing
// whatever accidental it needs, with no signature — and the question is which
// kind it is. The four answers sit in a fixed order, like the interval pad, so
// 1-4 always mean the same thing. Reading the kind off the notes means weighing
// up the thirds: D-Fis-A is a duuri, D-F-A a molli.
//
// `third` and `fifth` are semitones above the root.
const CHORD_QUALITIES = [
  { id: "major", third: 4, fifth: 7 },
  { id: "minor", third: 3, fifth: 7 },
  { id: "augmented", third: 4, fifth: 8 },
  { id: "diminished", third: 3, fifth: 6 },
];

// What a round builds, picked on the round-length screen and kept under
// "chordLevel": chords on the plain naturals; on those and the raised and
// lowered notes beside them; or on all of those and turned over, so the root
// is no longer necessarily the bottom note.
const CHORD_LEVEL_STORAGE_KEY = "chordLevel";
const CHORD_LEVELS = ["natural", "altered", "inversions"];
let chordLevel = CHORD_LEVELS.includes(
  localStorage.getItem(CHORD_LEVEL_STORAGE_KEY),
)
  ? localStorage.getItem(CHORD_LEVEL_STORAGE_KEY)
  : "natural";

function markChordLevel() {
  chordLevelEl.querySelectorAll("[data-level]").forEach((btn) => {
    const active = btn.dataset.level === chordLevel;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", String(active));
  });
}

chordLevelEl.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-level]");
  if (!btn) return;
  chordLevel = btn.dataset.level;
  localStorage.setItem(CHORD_LEVEL_STORAGE_KEY, chordLevel);
  markChordLevel();
});

// Whether a root may be raised or lowered by `alter`. Past the first level
// the roots are the whole chromatic scale as it is usually spelt — every black
// key both ways, Cis and Des, Fis and Ges — and not Eis, His, Ces or Fes,
// which are other names for a white key. A root is never more than a single
// sharp or flat; the third and fifth may need a double one.
function chordRootAllowed(letter, alter) {
  if (alter === 0) return true;
  if (chordLevel === "natural") return false;
  if (alter > 0) return letter !== "e" && letter !== "b";
  return letter !== "c" && letter !== "f";
}

// A natural note's pitch in semitones, octave included, so the distance
// between two written notes can be counted before any accidental moves them.
function naturalSemitone(noteKey) {
  const [letter, octave] = noteKey.split("/");
  return parseInt(octave, 10) * 12 + SEMITONE_FROM_C[letter];
}

// How a triad is stacked, bottom note first: which tone of the chord sits how
// many staff steps above the bottom one. The root position is thirds all the
// way up; the first inversion puts the third at the bottom and the root a
// sixth above it, the second the fifth at the bottom and the root a fourth
// above it.
const CHORD_INVERSIONS = [
  [
    { step: 0, tone: "root" },
    { step: 2, tone: "third" },
    { step: 4, tone: "fifth" },
  ],
  [
    { step: 0, tone: "third" },
    { step: 2, tone: "fifth" },
    { step: 5, tone: "root" },
  ],
  [
    { step: 0, tone: "fifth" },
    { step: 3, tone: "root" },
    { step: 5, tone: "third" },
  ],
];

// How many consecutive staff steps a stacking needs.
function chordSpan(inversion) {
  return CHORD_INVERSIONS[inversion].at(-1).step + 1;
}

// The three notes of a chord whose bottom note is pool[bottom], as written
// notes and the accidental each needs: each is moved off its natural by
// however far the written distance from the root falls short of the
// quality's — counted round the octave, since in an inversion the root can
// sit above the note being measured. Null where the root would need more than
// the `rootAlter` it is allowed, or where anything would need more than a
// double sharp or flat.
function buildChord(pool, bottom, inversion, rootAlter, quality) {
  const wanted = { root: 0, third: quality.third, fifth: quality.fifth };
  const placed = CHORD_INVERSIONS[inversion].map(({ step, tone }) => ({
    key: pool[bottom + step].key,
    tone,
  }));
  const root = placed.find((note) => note.tone === "root");
  if (!chordRootAllowed(root.key[0], rootAlter)) return null;
  const base = naturalSemitone(root.key);
  const notes = placed.map(({ key, tone }) => {
    let alter = rootAlter + wanted[tone] - (naturalSemitone(key) - base);
    alter = ((alter % 12) + 18) % 12 - 6;
    return { key, tone, alter };
  });
  return notes.every((note) => Math.abs(note.alter) <= 2) ? notes : null;
}

// The inversions a round deals: all three in a round of them, the root
// position alone otherwise.
function chordInversionsInPlay() {
  return chordLevel === "inversions" ? [0, 1, 2] : [0];
}

// The widest chord the round can deal needs that many consecutive staff
// steps. A range cropped narrower falls back on the clef's whole pool rather
// than leaving nothing to ask.
function chordNotePool() {
  const span = Math.max(...chordInversionsInPlay().map(chordSpan));
  const pool = activeNotePool();
  return pool.length >= span ? pool : currentClef.notePool;
}

// The kind and the inversion are drawn first and a chord fitted to them, so
// each comes up about equally often.
function makeChordQuestion() {
  const pool = chordNotePool();
  const inversions = shuffled(chordInversionsInPlay());
  for (const quality of shuffled(CHORD_QUALITIES)) {
    for (const inversion of inversions) {
      const candidates = [];
      for (let i = 0; i + chordSpan(inversion) <= pool.length; i++) {
        for (const alter of [-1, 0, 1]) {
          const notes = buildChord(pool, i, inversion, alter, quality);
          if (notes) candidates.push(notes);
        }
      }
      if (candidates.length > 0) {
        const notes = candidates[Math.floor(Math.random() * candidates.length)];
        return { quality, inversion, notes };
      }
    }
  }
  return null;
}

// One entry per question, built on demand and kept: a question the player is
// still getting wrong must keep the same chord on the staff.
let chordQuestions = [];

function ensureChordQuestion(index) {
  while (chordQuestions.length <= index) {
    const question = makeChordQuestion();
    if (!question) return null;
    chordQuestions.push(question);
  }
  return chordQuestions[index];
}

// The root's name, Nordic style: h for B, then -is for a sharp and -es for a
// flat, with the vowels' short forms (es, as) and B for the lowered h. The
// endings are translated, since Swedish doubles the s.
function chordRootName(note) {
  const letter = note.key[0];
  if (note.alter > 0) {
    return (letter === "b" ? "h" : letter) + t("note.sharpEnding");
  }
  if (note.alter < 0) {
    if (letter === "b") return "b";
    if (letter === "e" || letter === "a") {
      return letter + t("note.flatEndingAfterVowel");
    }
    return letter + t("note.flatEnding");
  }
  return letter === "b" ? "h" : letter;
}

// "Fis-duuri", "fis-molli": a minor root is written lowercase, the Nordic
// convention the key names follow too.
function chordName(question) {
  const root = chordRootName(question.notes.find((n) => n.tone === "root"));
  const shown =
    question.quality.id === "minor"
      ? root
      : root[0].toUpperCase() + root.slice(1);
  return t(`chords.name.${question.quality.id}`, { root: shown });
}

function chordFrequencies(question) {
  return question.notes.map(
    (note) => noteFrequency(note.key) * 2 ** (note.alter / 12),
  );
}

// The chord as one sound, which is what the hint plays.
const CHORD_SECONDS = 1.8;

function playChord(question, delay = 0) {
  for (const freq of chordFrequencies(question)) {
    playTone(freq, CHORD_SECONDS, delay, 0.3);
  }
}

// A right answer is played back broken, root up, and then together, so the
// thirds it was named by are heard one at a time before the chord they make.
const CHORD_ARPEGGIO_STEP = 0.3;
const CHORD_TOGETHER_AT = CHORD_ARPEGGIO_STEP * 3 + 0.1;

function playChordAnswer(question) {
  chordFrequencies(question).forEach((freq, i) => {
    playTone(freq, 0.9, i * CHORD_ARPEGGIO_STEP, 0.45);
  });
  playChord(question, CHORD_TOGETHER_AT);
}

// How long an answered chord stays up: through the broken chord and the whole
// of the full one, with time left after it to read the name — which in a round
// of inversions is two lines. Any answer key still cuts it short.
const CHORD_REVEAL_HOLD_MS = (CHORD_TOGETHER_AT + 2.2) * 1000;

// The answer being held on screen, the same bargain the key game makes: the
// round stays where it is until the hold is over, and any answer cuts it short.
let chordHold = null;
let chordHoldTimer = null;

function clearChordHold() {
  if (chordHoldTimer !== null) clearTimeout(chordHoldTimer);
  chordHoldTimer = null;
  chordHold = null;
}

function finishChordHold() {
  clearChordHold();
  currentIndex += 1;
  updateStatus();
  if (currentIndex >= totalNotes) {
    endGame();
  } else {
    renderChordsRound();
  }
}

// Room in front of the chord for up to three accidentals stacked side by
// side — double flats among them — and staff left past it so it does not sit
// against the end.
const CHORD_NOTE_INSET = 56;
const CHORD_NOTE_TRAILING = 90;

function renderChordNotation() {
  const question = chordQuestions[currentIndex];
  chordsNotationEl.replaceChildren();

  const available = chordsNotationEl.clientWidth || 700;
  // The note and interval games' height: the pool reaches two ledger lines
  // either side of the staff.
  const height = 180;

  const renderer = new Renderer(chordsNotationEl, Renderer.Backends.SVG);
  const context = renderer.getContext();

  const styles = getComputedStyle(document.documentElement);
  const staffColor = styles.getPropertyValue("--staff-color").trim();
  const ledgerColor = styles.getPropertyValue("--text").trim();
  context.setFillStyle(staffColor);
  context.setStrokeStyle(staffColor);

  const probe = new Stave(0, 0, available);
  probe.addClef(currentClef.id);
  probe.setContext(context);
  const staveWidth = Math.min(
    available - 20,
    probe.getNoteStartX() + CHORD_NOTE_INSET + CHORD_NOTE_TRAILING,
  );
  renderer.resize(staveWidth + 20, height);

  const stave = new Stave(10, 30, staveWidth);
  stave.addClef(currentClef.id);
  stave.setDefaultLedgerLineStyle({
    strokeStyle: ledgerColor,
    fillStyle: ledgerColor,
    lineWidth: 2,
  });
  stave.setContext(context).draw();

  if (!question) {
    const hint = document.createElement("p");
    hint.className = "clef-empty-hint";
    hint.textContent = t("game.emptyPool");
    chordsNotationEl.appendChild(hint);
    return;
  }

  // A whole note, as on the cards: a chord here is a sound, not a rhythm.
  const color = styles.getPropertyValue("--note-current").trim();
  const sn = new StaveNote({
    keys: question.notes.map((note) => note.key),
    duration: "w",
    clef: currentClef.id,
  });
  sn.setStyle({ fillStyle: color, strokeStyle: color });
  question.notes.forEach((note, i) => {
    const sign = SIGNS_BY_ALTERATION[note.alter];
    if (!sign) return;
    const accidental = new Accidental(sign);
    accidental.setStyle({ fillStyle: color, strokeStyle: color });
    sn.addModifier(accidental, i);
  });
  // No Formatter here, so the modifier context that staggers the accidentals
  // clear of each other is handed over by hand, as in the interval game.
  sn.addToModifierContext(new ModifierContext());
  sn.setContext(context).setStave(stave);
  new TickContext().addTickable(sn).preFormat().setX(CHORD_NOTE_INSET);
  sn.draw();
}

function renderChordOptions() {
  chordOptionsEl.replaceChildren();
  for (const quality of CHORD_QUALITIES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "key-option";
    btn.dataset.chord = quality.id;
    if (chordHold && chordHold.question.quality.id === quality.id) {
      btn.classList.add("correct");
    }
    const name = document.createElement("span");
    name.className = "key-option-name";
    name.textContent = t(`chord.${quality.id}`);
    btn.appendChild(name);
    chordOptionsEl.appendChild(btn);
  }
}

// While the answer is held, the prompt names the chord in full — "Fis-molli" —
// so the root is put into words alongside the kind that was asked about.
//
// In a round of inversions a second, smaller line says which one it was, the
// root position included — "sekstisointu (1. käännös)" — since that is the
// other half of what the player had to work out to name it. The line is kept,
// empty, while the question is open, so the answers below do not jump down
// under the finger the moment one of them is pressed.
function renderChordPrompt() {
  const name = document.createElement("span");
  name.className = "chord-prompt-name";
  name.textContent = chordHold
    ? chordName(chordHold.question)
    : t("chords.prompt");
  chordsPromptEl.replaceChildren(name);
  if (chordLevel !== "inversions") return;
  const detail = document.createElement("span");
  detail.className = "chord-prompt-detail";
  detail.textContent = chordHold
    ? t(`chords.inversion.${chordHold.question.inversion}`)
    : "";
  chordsPromptEl.appendChild(detail);
}

function renderChordsRound() {
  ensureChordQuestion(currentIndex);
  renderChordNotation();
  renderChordOptions();
  renderChordPrompt();
}

// Mirrors the other games: a wrong answer is counted and costs the streak, but
// the question stays until it is answered.
function handleChordGuess(qualityId) {
  if (!gameActive || gameMode !== "chords") return;

  if (chordHold) {
    finishChordHold();
    return;
  }

  const question = chordQuestions[currentIndex];
  if (!question) return;

  if (qualityId === question.quality.id) {
    playChordAnswer(question);
    correct += 1;
    streak += 1;
    triggerFeedback("correct", chordsNotationEl);
    updateStatus();
    chordHold = { question };
    renderChordOptions();
    renderChordPrompt();
    chordHoldTimer = setTimeout(finishChordHold, CHORD_REVEAL_HOLD_MS);
  } else {
    playErrorTone();
    wrong += 1;
    streak = 0;
    triggerFeedback("wrong", chordsNotationEl);
    updateStatus();
    shake(chordOptionsEl.querySelector(`[data-chord="${qualityId}"]`));
  }
}

// The hint plays the chord on the staff, as often as it is asked for and at no
// cost: hearing whether it is bright, dark, tense or hollow is a way in to
// reading it, not a way round it.
function playChordHint() {
  if (!gameActive || gameMode !== "chords") return;
  const question = chordHold ? chordHold.question : chordQuestions[currentIndex];
  if (question) playChord(question);
}

function startChordsGame() {
  clearChordHold();
  chordQuestions = [];
  currentIndex = 0;
  correct = 0;
  wrong = 0;
  streak = 0;
  renderChordsRound();
  updateStatus();
}

chordOptionsEl.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-chord]");
  if (!btn) return;
  handleChordGuess(btn.dataset.chord);
});

chordOptionsEl.addEventListener("animationend", (event) => {
  event.target.classList.remove("wrong");
});

chordHintBtn.addEventListener("click", playChordHint);

// --- Reference charts ---
// Two lookup pages rather than games: every note of the current clef on one
// staff, and every key signature drawn in that clef. Both follow the clef
// picked in the settings, and both say which clef they are showing, since a
// chart read in the wrong clef is worse than no chart.

// How much width a note wants on the chart. Eighteen notes across a phone
// leave a column each about as wide as a notehead, so the heads run into one
// another and the letters underneath collide — measured off the drawn staff:
// a notehead is ~17px, and this is that with air either side.
const CHART_MIN_NOTE_SPACING = 30;
// What the clef glyph takes off the front of every row before the notes start.
const CHART_CLEF_ROOM = 46;

// How many staves the pool is spread over: as few as will give every note its
// spacing. One row wherever there is room for one — this only splits when the
// screen is too narrow to read a single row, which in practice means a phone.
function noteChartRowCount(width, count) {
  const perRow = Math.floor((width - CHART_CLEF_ROOM) / CHART_MIN_NOTE_SPACING);
  if (perRow >= count) return 1;
  return Math.ceil(count / Math.max(2, perRow));
}

function renderNoteChart() {
  noteChartRowsEl.replaceChildren();

  const pool = currentClef.notePool;
  if (pool.length === 0) return;

  // A hidden screen gives the staff no width to lay out in, the same trap the
  // range editor has — showNoteChart draws it once it is on screen.
  const width = noteChartRowsEl.clientWidth;
  if (width === 0) return;

  // Ink, not accent: the accent colour means "this is the note being asked
  // about", and on a lookup page there is no such note. Nothing is picked out
  // here, so every notehead and every letter is drawn the same.
  const inkColor = getComputedStyle(document.documentElement)
    .getPropertyValue("--text")
    .trim();

  // Rows of equal length, so the spacing is the same down the whole chart and
  // a short last row simply stops early rather than spreading itself out.
  const rows = noteChartRowCount(width, pool.length);
  const perRow = Math.ceil(pool.length / rows);

  for (let start = 0; start < pool.length; start += perRow) {
    const notes = pool.slice(start, start + perRow);

    const row = document.createElement("div");
    row.className = "chart-staff-row";
    const staffEl = document.createElement("div");
    staffEl.className = "range-staff";
    const lettersEl = document.createElement("div");
    lettersEl.className = "range-letters chart-letters";
    row.append(staffEl, lettersEl);
    // In the document before it is drawn: drawPoolStaff measures the staff.
    noteChartRowsEl.appendChild(row);

    const { xs } = drawPoolStaff(staffEl, notes, () => inkColor, perRow);
    renderNoteLetters(lettersEl, notes, xs, () => true);
  }
}

// One tile: the clef and a signature, with the key's name under it. Sized like
// the key cards — one canvas for the whole chart, so the tiles are all at the
// same scale and can be compared down a column.
function buildKeyChartTile(key, staveWidth) {
  const tile = document.createElement("div");
  tile.className = "key-chart-tile";

  const staff = document.createElement("div");
  staff.className = "key-chart-staff";
  tile.appendChild(staff);

  const renderer = new Renderer(staff, Renderer.Backends.SVG);
  const context = renderer.getContext();

  const styles = getComputedStyle(document.documentElement);
  const staffColor = styles.getPropertyValue("--staff-color").trim();
  context.setFillStyle(staffColor);
  context.setStrokeStyle(staffColor);

  const staveY = 14;
  const height = staveY + 40 + 40 + 26;
  const width = staveWidth + 20;
  renderer.resize(width, height);

  const stave = new Stave(10, staveY, staveWidth);
  stave.addClef(currentClef.id);
  stave.addKeySignature(key.vf);
  stave.setContext(context).draw();

  // Ink rather than the accent colour: on a lookup page the accidentals are
  // not a question being asked, they are the entry being looked up.
  tintKeySignature(staff, styles.getPropertyValue("--text").trim());
  scaleCardSvg(staff, width, height);

  const name = document.createElement("span");
  name.className = "key-chart-name";
  name.textContent = keyName(key);
  tile.appendChild(name);

  return tile;
}

// The widest signature there is, in the clef being shown. Every tile is drawn
// on a canvas that size, so C major does not come out at the same width as
// seven sharps with its accidentals shrunk to match.
function widestKeySignature() {
  const probeHost = document.createElement("div");
  const renderer = new Renderer(probeHost, Renderer.Backends.SVG);
  const context = renderer.getContext();
  let widest = 0;
  for (const key of KEYS) {
    const probe = new Stave(0, 0, 400);
    probe.addClef(currentClef.id);
    probe.addKeySignature(key.vf);
    probe.setContext(context);
    widest = Math.max(widest, probe.getNoteStartX());
  }
  return widest + KEY_STAVE_TRAILING;
}

// Grouped the way a signature is actually looked up: the sharp keys in order
// of how many sharps they carry, then the flat ones in order of their flats.
// Both columns start at C, which carries neither — a column that opened on one
// flat would read as though the counting started at one.
function renderKeyChart() {
  keyChartEl.replaceChildren();

  const staveWidth = widestKeySignature();
  const groups = [
    ["chart.sharps", KEYS.filter((key) => key.accidentals >= 0)],
    ["chart.flats", [...KEYS.filter((key) => key.accidentals <= 0)].reverse()],
  ];

  for (const [labelKey, keys] of groups) {
    const section = document.createElement("section");
    section.className = "key-chart-group";

    const heading = document.createElement("h2");
    heading.className = "key-chart-heading";
    heading.textContent = t(labelKey);
    section.appendChild(heading);

    const grid = document.createElement("div");
    grid.className = "key-chart-grid";
    for (const key of keys) grid.appendChild(buildKeyChartTile(key, staveWidth));
    section.appendChild(grid);

    keyChartEl.appendChild(section);
  }
}

// Both charts read their colours from CSS at draw time and both follow the
// clef, so anything that moves either redraws them — but only the one being
// looked at.
function redrawCharts() {
  if (!noteChartScreen.hidden) renderNoteChart();
  if (!keyChartScreen.hidden) renderKeyChart();
}

function showNoteChart() {
  gameActive = false;
  showScreen(noteChartScreen);
  // After the screen is up: the staff is measured, and a hidden one has no
  // width to measure.
  renderNoteChart();
}

function showKeyChart() {
  gameActive = false;
  renderKeyChart();
  showScreen(keyChartScreen);
}

document.getElementById("menu-notechart").addEventListener("click", showNoteChart);
document.getElementById("menu-keychart").addEventListener("click", showKeyChart);

// Which deck is on the cards screen: the clef's notes, or the key signatures.
// The two decks work the same way — a staff on the front, a name on the back —
// so they share the screen, the flip and the stepping, and differ only in what
// is drawn and what is named.
let cardMode = "notes";

function cardDeck() {
  return cardMode === "keys" ? keyCardOrder() : activeNotePool();
}

// The key deck runs outward from the middle of the circle of fifths: C first,
// then the one-accidental keys, and so on out to the seven. A deck that opened
// on seven flats would be teaching the hardest card first; this way each card
// adds an accidental to the one before it. Sharps come before flats at equal
// distance, arbitrarily but consistently.
function keyCardOrder() {
  return [...KEYS].sort(
    (a, b) =>
      Math.abs(a.accidentals) - Math.abs(b.accidentals) ||
      b.accidentals - a.accidentals,
  );
}

// One card's front for the key deck: the clef and a signature. Every card is
// drawn on the same canvas, sized to the widest signature there is, so a
// seven-sharp signature and a bare C major staff come out at the same scale
// instead of each being blown up to fill the card.
function renderCardKeySignature(faceEl, key) {
  const renderer = new Renderer(faceEl, Renderer.Backends.SVG);
  const context = renderer.getContext();

  const styles = getComputedStyle(document.documentElement);
  const staffColor = styles.getPropertyValue("--staff-color").trim();
  context.setFillStyle(staffColor);
  context.setStrokeStyle(staffColor);

  let widest = 0;
  for (const entry of KEYS) {
    const probe = new Stave(0, 0, 400);
    probe.addClef(currentClef.id);
    probe.addKeySignature(entry.vf);
    probe.setContext(context);
    widest = Math.max(widest, probe.getNoteStartX());
  }

  const staveWidth = widest + KEY_STAVE_TRAILING;
  const WIDTH = staveWidth + 20;
  // Room above and below the five lines for the accidentals that sit outside
  // them, plus what the clef glyph overhangs.
  const staveY = 14;
  const height = staveY + 40 + 40 + 26;
  renderer.resize(WIDTH, height);

  const stave = new Stave(10, staveY, staveWidth);
  stave.addClef(currentClef.id);
  stave.addKeySignature(key.vf);
  stave.setContext(context).draw();

  tintKeySignature(faceEl, styles.getPropertyValue("--note-current").trim());
  scaleCardSvg(faceEl, WIDTH, height);
}

// Hands the SVG over to CSS: a viewBox and no size of its own, so the card's
// width decides how big the staff comes out. VexFlow writes the size it was
// resized to as attributes *and* as an inline style, and the inline one would
// otherwise outrank the stylesheet.
function scaleCardSvg(faceEl, width, height) {
  const svg = faceEl.querySelector("svg");
  if (!svg) return;
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.removeAttribute("width");
  svg.removeAttribute("height");
  svg.style.width = "";
  svg.style.height = "";
}

// --- The order the deck is worked through ---
// Straight through it, or shuffled. Shuffled asks the same thing of the player
// that the note game does: with no telling what is coming, there is a moment to
// name the card to yourself before turning it over. It is a shuffle rather than
// a draw, so every card still comes up once before any comes up twice — the
// deck is a deck, not a bag. The choice persists under "cardOrder", and it
// works both decks, since the control sits on the screen they share.
const CARD_ORDER_STORAGE_KEY = "cardOrder";
let cardShuffle = localStorage.getItem(CARD_ORDER_STORAGE_KEY) === "random";

// Positions into cardDeck(), in the order the cards come out: deck order
// itself, or a shuffle of it. renderCards rebuilds it whenever the deck it
// indexes into has changed length underneath it.
let cardOrder = [];

// `avoidFirst` is the position just seen, where there is one: a reshuffle that
// deals the same card again reads as the deck having stuck rather than as
// chance, so it is moved one place down.
function resetCardOrder(avoidFirst = null) {
  const positions = cardDeck().map((_, i) => i);
  cardOrder = cardShuffle ? shuffled(positions) : positions;
  if (cardOrder.length > 1 && cardOrder[0] === avoidFirst) {
    [cardOrder[0], cardOrder[1]] = [cardOrder[1], cardOrder[0]];
  }
}

// Which card of the deck is showing. cardIndex counts through the order, and
// the order is what points into the deck. It is kept across redraws — a theme
// change should not send the player back to the first card — and clamped by
// renderCards when the deck it indexes into gets shorter.
let cardIndex = 0;

function currentCard() {
  return cardDeck()[cardOrder[cardIndex]];
}

function markCardOrder() {
  cardOrderEl.querySelectorAll("[data-order]").forEach((btn) => {
    const active = (btn.dataset.order === "random") === cardShuffle;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", String(active));
  });
}

function applyCardOrder(order) {
  cardShuffle = order === "random";
  localStorage.setItem(CARD_ORDER_STORAGE_KEY, order);
  markCardOrder();
  // The new order starts at its own first card: a position counted through an
  // order that no longer holds would point at nothing in particular.
  cardIndex = 0;
  resetCardOrder();
  redrawCards();
}

cardOrderEl.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-order]");
  if (!btn) return;
  applyCardOrder(btn.dataset.order);
});

function renderCards() {
  noteCardsEl.replaceChildren();
  cardsPositionEl.textContent = "";

  // Only the note deck can come out empty — the key signatures are a fixed
  // list, not something a clef has to have notes for.
  if (cardMode === "notes" && currentClef.notePool.length === 0) {
    const empty = document.createElement("p");
    empty.className = "settings-note";
    empty.textContent = t("cards.empty");
    noteCardsEl.appendChild(empty);
    return;
  }

  const deck = cardDeck();
  // The deck can have changed length since the order was dealt — a narrowed
  // range, or the other deck entirely.
  if (cardOrder.length !== deck.length) resetCardOrder();
  cardIndex = Math.min(Math.max(cardIndex, 0), deck.length - 1);
  const entry = deck[cardOrder[cardIndex]];

  const card = document.createElement("button");
  card.type = "button";
  card.className = "note-card";
  card.setAttribute("aria-pressed", "false");

  const inner = document.createElement("span");
  inner.className = "note-card-inner";

  const front = document.createElement("span");
  front.className = "note-card-face note-card-front";

  const name = document.createElement("span");
  name.className = "note-card-name";

  if (cardMode === "keys") {
    card.setAttribute("aria-label", keyName(entry));
    renderCardKeySignature(front, entry);
    name.textContent = keyName(entry);
  } else {
    card.dataset.tonic = entry.key;
    // The drawing on the front is out of a screen reader's reach, so the
    // card's name is the note's — the answer, which is what the front says to
    // everyone who can see it.
    card.setAttribute("aria-label", noteLabel(currentClef, entry.key));
    // The geometry is measured across the whole deck rather than this one
    // note, so the staff keeps the same size and the same middle line from
    // card to card — otherwise a note with ledger lines would shift the staff
    // under the player as they step through.
    renderCardStaff(
      front,
      entry,
      staffGeometry(
        currentClef,
        deck.map((note) => diatonicStep(note.key)),
      ),
    );
    name.textContent = cardNoteName(entry);
  }

  const back = document.createElement("span");
  back.className = "note-card-face note-card-back";
  back.appendChild(name);

  inner.append(front, back);
  card.appendChild(inner);
  noteCardsEl.appendChild(card);

  cardsPositionEl.textContent = t("cards.position", {
    index: cardIndex + 1,
    total: deck.length,
  });
}

// Moves on through the deck, wrapping at the end: a deck worked through with
// one key has no last page to be stranded on, and the position line says where
// you are. The card is rebuilt, which turns it back face-up — the next one is
// a new question, not the previous answer.
function stepCard(delta) {
  const total = cardDeck().length;
  if (total === 0) return;
  const next = cardIndex + delta;
  // Off the end and round again. A shuffled deck is dealt afresh at that point,
  // so a second pass is a second order rather than a rerun of the first.
  if (cardShuffle && (next >= total || next < 0)) {
    resetCardOrder(cardOrder[cardIndex]);
  }
  cardIndex = (next + total) % total;
  renderCards();
}

// Note colours are read from CSS at draw time and the deck follows the clef
// and the range, so anything that moves those redraws the cards — but only
// while they are the screen being looked at.
function redrawCards() {
  if (!cardsScreen.hidden) renderCards();
}

// How long the answer stays up before the deck moves on. Long enough to read a
// name and hear the note under it; a second press cuts it short.
const CARD_REVEAL_MS = 1600;
let cardAdvanceTimer = null;

function clearCardAdvance() {
  if (cardAdvanceTimer === null) return;
  clearTimeout(cardAdvanceTimer);
  cardAdvanceTimer = null;
}

// The whole deck is worked through with one key. A press turns the card over
// and sounds it, and the deck moves on by itself a moment later; a press while
// the answer is up skips that wait, so reading fast is never held up by the
// timer.
function revealOrAdvance() {
  const card = noteCardsEl.querySelector(".note-card");
  if (!card) return;

  clearCardAdvance();

  if (card.classList.contains("flipped")) {
    stepCard(1);
    return;
  }

  card.classList.add("flipped");
  card.setAttribute("aria-pressed", "true");
  // Hearing the card alongside its name is half of what the deck is for: the
  // note itself, or — since a key card names two keys — the two chords built on
  // the tonics it names.
  if (cardMode === "keys") {
    playKeyTriads(currentCard());
  } else {
    playPianoNote(card.dataset.tonic);
  }
  cardAdvanceTimer = setTimeout(() => {
    cardAdvanceTimer = null;
    stepCard(1);
  }, CARD_REVEAL_MS);
}

noteCardsEl.addEventListener("click", (event) => {
  if (!event.target.closest(".note-card")) return;
  revealOrAdvance();
});

window.addEventListener("keydown", (event) => {
  if (cardsScreen.hidden || !appSettingsMenu.hidden) return;
  if (event.key !== " " && event.code !== "Space") return;
  // Stops the page scrolling — and stops a card that has the focus being
  // activated a second time by the click a Space on a button leaves behind.
  // Above the repeat guard rather than below it, since a held Space would go
  // on scrolling the page on every repeat this handler declined to act on.
  event.preventDefault();
  // A held Space would riffle through the deck several cards a second, each
  // one flipped and gone before it could be read. One press, one card.
  if (event.repeat) return;
  revealOrAdvance();
});

function showScreen(screen) {
  // Leaving the cards screen cancels an advance that has not fired yet, a
  // half-climbed interval cancels the rest of it, and a held key signature
  // stops waiting for a question nobody is looking at.
  clearCardAdvance();
  clearIntervalWalk();
  clearKeyHold();
  // And an instrument still playing stops: its question is no longer there.
  clearListeningHold();
  stopListeningSound();
  clearChordHold();
  // One way out, in the same place on every screen. The menu is the one screen
  // there is nothing behind, so it is the one screen without it.
  toolbarBack.hidden = screen === menuScreen;
  for (const s of [
    menuScreen,
    setupScreen,
    cardsScreen,
    noteChartScreen,
    keyChartScreen,
    gameScreen,
    keysScreen,
    intervalsScreen,
    listeningScreen,
    chordsScreen,
    resultsScreen,
  ]) {
    s.hidden = s !== screen;
  }
}

// The start screen: one entry per thing the app can do. Everything else is
// reached from here, and every other screen has a way back to it.
function showMenu() {
  gameActive = false;
  showScreen(menuScreen);
}

// The note-count picker is shared: which game it starts is whichever one led
// here. The title names that game, and it names it through data-i18n rather
// than by being written directly, so a language change re-translates the right
// string.
const SETUP_TITLE_KEYS = {
  notes: "setup.title",
  keys: "setup.titleKeys",
  intervals: "setup.titleIntervals",
  listening: "setup.titleListening",
  chords: "setup.titleChords",
};

function showSetup(mode = gameMode) {
  gameActive = false;
  gameMode = mode;
  setupTitleEl.dataset.i18n =
    SETUP_TITLE_KEYS[mode] ?? SETUP_TITLE_KEYS.notes;
  setupTitleEl.textContent = t(setupTitleEl.dataset.i18n);
  intervalScaleEl.hidden = mode !== "intervals";
  chordLevelEl.hidden = mode !== "chords";
  buildNoteCountOptions();
  showScreen(setupScreen);
}

// The heading names the deck being shown, and it names it through data-i18n
// rather than by being written directly, so a language change re-translates
// the right string. The hint is the same for both decks: it describes the one
// key that works them, not what is on the cards.
function showCards(mode = "notes") {
  gameActive = false;
  cardMode = mode;
  cardsTitleEl.dataset.i18n =
    mode === "keys" ? "cards.titleKeys" : "cards.title";
  cardsTitleEl.textContent = t(cardsTitleEl.dataset.i18n);
  cardIndex = 0;
  // A shuffled deck is dealt afresh every time it is opened.
  resetCardOrder();
  renderCards();
  showScreen(cardsScreen);
}

// Which tune the round in progress is, and its notes as placed in the current
// clef, or null when the round is a run of random notes. It is what tells the
// round apart afterwards — for the replay on the results screen, for a restart
// on a clef change, for the playback that ends it, and for the tick the tune
// earns rather than the length it happened to be.
let melodyRound = null;

function beginGame(questionCount) {
  melodyRound = null;
  totalNotes = questionCount;
  if (gameMode === "keys") {
    showScreen(keysScreen);
    startKeysGame();
  } else if (gameMode === "intervals") {
    showScreen(intervalsScreen);
    startIntervalsGame();
  } else if (gameMode === "listening") {
    showScreen(listeningScreen);
    // Set before the round starts rather than after it, as below: the first
    // phrase is played from in there and checks that a round is running.
    gameActive = true;
    startListeningGame();
  } else if (gameMode === "chords") {
    showScreen(chordsScreen);
    startChordsGame();
  } else {
    showScreen(gameScreen);
    startGame();
  }
  gameActive = true;
}

// Returns false when the tune is not one the current clef can hold, so a
// caller re-placing a round in a new clef can fall back rather than leave the
// round it was restarting half-started.
function beginMelody(melodyId) {
  const melody = findMelody(melodyId);
  if (!melody) return false;
  const entries = melodyNotes(currentClef, melody);
  if (entries.length === 0) return false;
  // A rest is not a question, so the round is only as long as the tune's
  // sounding notes; the rests are kept in melodyRound for the playback.
  const notes = entries.filter((entry) => entry.note).map((entry) => entry.note);
  gameMode = "notes";
  melodyRound = { melody, entries };
  totalNotes = notes.length;
  showScreen(gameScreen);
  startGame(notes);
  gameActive = true;
  return true;
}

// Starts the round in progress over: a clef change makes the notes on screen
// unreadable in the new clef, and the melody has to be placed in it afresh.
function restartRound() {
  if (gameMode === "keys") {
    startKeysGame();
  } else if (gameMode === "intervals") {
    startIntervalsGame();
  } else if (gameMode === "listening") {
    // Nothing on this screen is written in a clef, so a new one changes
    // nothing about the round.
  } else if (gameMode === "chords") {
    startChordsGame();
  } else if (melodyRound) {
    // A clef too narrow for the tune leaves it unplaceable; the round carries
    // on as a run of that many random notes rather than stopping dead.
    if (!beginMelody(melodyRound.melody.id)) {
      melodyRound = null;
      startGame();
    }
  } else {
    startGame();
  }
}

// Whatever is on screen, redrawn for a new palette, a new clef or a new
// window width. Both games read their colours from CSS at draw time.
function redrawCurrentGame() {
  if (gameMode === "keys") {
    renderKeysRound();
  } else if (gameMode === "intervals") {
    renderIntervalNotation();
  } else if (gameMode === "listening") {
    renderListeningChoices();
  } else if (gameMode === "chords") {
    renderChordsRound();
  } else {
    renderNotation();
  }
}

// The closing emoji reacts to how clean the round was. Accuracy is the right
// signal here: since a note can't be passed until it's answered correctly, the
// only thing that varies is how many wrong guesses it took. Tiers are checked
// top-down — the first one whose `min` accuracy is reached wins — so keep them
// ordered high to low. Tweak the thresholds or swap the emoji to taste.
const FACE_TIERS = [
  { min: 100, emoji: "🥳" }, // flawless
  { min: 90, emoji: "😄" }, //  great
  { min: 80, emoji: "🙂" }, //  good
  { min: 70, emoji: "😐" }, //  neutral
  { min: 55, emoji: "😕" }, //  shaky
  { min: 0, emoji: "😢" }, //   rough
];

function faceForAccuracy(accuracy) {
  return FACE_TIERS.find((tier) => accuracy >= tier.min) ?? FACE_TIERS.at(-1);
}

// Kept so the results can be redrawn in the other language while they are
// still on screen.
let lastAccuracy = 0;

function renderResults(accuracy) {
  resultsFaceEl.textContent = faceForAccuracy(accuracy).emoji;

  const stats = [
    [t("game.correct"), correct],
    [t("game.wrong"), wrong],
    [t("results.accuracy"), `${accuracy} %`],
  ];

  resultsStatsEl.replaceChildren();
  for (const [label, value] of stats) {
    const row = document.createElement("div");
    row.className = "status-row";
    const span = document.createElement("span");
    span.textContent = label;
    const strong = document.createElement("strong");
    strong.textContent = String(value);
    row.append(span, strong);
    resultsStatsEl.appendChild(row);
  }
}

function endGame() {
  gameActive = false;
  markPlayed(gameMode, melodyRound ? melodyRound.melody.id : totalNotes);

  const total = correct + wrong;
  lastAccuracy = total > 0 ? Math.round((correct / total) * 100) : 0;
  renderResults(lastAccuracy);
  showScreen(resultsScreen);
}

window.addEventListener("keydown", (event) => {
  // The settings dialog owns the keyboard while it is open, so a stray letter
  // there is not counted as an answer.
  if (!appSettingsMenu.hidden) return;
  // A held key auto-repeats, and every repeat would be counted as another
  // wrong answer — a leaned-on key could run the whole round out. Only the
  // first press of a key answers; releasing it and pressing again is still as
  // fast as the player can manage, which is not something to slow down.
  if (event.repeat) return;
  // On the results screen, Tab quickly replays the same round — of whichever
  // game the round that just ended belonged to.
  if (event.key === "Tab" && !resultsScreen.hidden) {
    event.preventDefault();
    // Same fallback as restartRound: a clef changed since the round ended may
    // no longer hold the tune, and Tab should still start something.
    if (!melodyRound || !beginMelody(melodyRound.melody.id)) {
      beginGame(totalNotes);
    }
    return;
  }
  // The key game is answered by 1-4, which count along the options from the
  // left; the note game by the letter naming a note. Neither is meaningful in
  // the other. The numbers are not drawn on the options — they would be four
  // more things to read on a screen that is already asking one question — so
  // this is a shortcut for whoever finds it, not the advertised way in.
  if (gameMode === "keys") {
    const choice = Number(event.key);
    if (!Number.isInteger(choice) || choice < 1 || choice > KEY_CHOICES) return;
    const btn = keyOptionsEl.children[choice - 1];
    if (btn) handleKeyGuess(btn.dataset.key);
    return;
  }
  // The listening game is answered like the key game, 1-4 along the options,
  // and Space plays the phrase again — the one thing on its screen to repeat.
  if (gameMode === "listening") {
    if (event.key === " " && gameActive) {
      event.preventDefault();
      if (!listeningHold) playListeningQuestion();
      return;
    }
    const choice = Number(event.key);
    if (
      !Number.isInteger(choice) ||
      choice < 1 ||
      choice > LISTENING_CHOICES
    ) {
      return;
    }
    const btn = listeningOptionsEl.children[choice - 1];
    if (btn) handleListeningGuess(btn.dataset.instrument);
    return;
  }
  // The interval game is answered by the interval's own number — 5 for a
  // kvintti — which is why its pad never reshuffles: the key and the button
  // say the same thing, and both say it in the same place every time.
  if (gameMode === "intervals") {
    // The qualities have no numbers of their own to be typed, the digits
    // being taken, so the arrows walk the pick along the row instead.
    if (
      intervalAsksQuality() &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight")
    ) {
      event.preventDefault();
      const step = event.key === "ArrowRight" ? 1 : -1;
      const count = INTERVAL_QUALITIES.length;
      const at = INTERVAL_QUALITIES.indexOf(pickedIntervalQuality);
      const next = at === -1 ? (step === 1 ? 0 : count - 1) : at + step;
      pickIntervalQuality(INTERVAL_QUALITIES[(next + count) % count]);
      return;
    }
    const choice = Number(event.key);
    if (!Number.isInteger(choice) || !INTERVAL_SIZES.includes(choice)) return;
    handleIntervalGuess(choice);
    return;
  }
  // The chord game is answered by 1-4 along its fixed row of kinds.
  if (gameMode === "chords") {
    const choice = Number(event.key);
    if (!Number.isInteger(choice) || choice < 1) return;
    const quality = CHORD_QUALITIES[choice - 1];
    if (quality) handleChordGuess(quality.id);
    return;
  }
  const key = event.key.toLowerCase();
  if (!/^[a-z]$/.test(key)) return;
  handleGuess(key);
});

noteCountOptionsEl.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-count]");
  if (!btn) return;
  beginGame(Number(btn.dataset.count));
});

setupMelodyEl.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-melody]");
  if (!btn) return;
  beginMelody(btn.dataset.melody);
});

// Mouse and touch are served by the drag handlers, so what is left here is the
// keyboard: Enter or Space on a focused note. A press has already applied
// itself by the time the click it leaves behind arrives, and re-applying it
// would not even be a no-op — where the press had to stop the dragged end at
// the other one, the click would read the clamped range and move the far end
// instead. detail is 0 only for a keyboard activation; every pointer-derived
// click, tap included, counts at least one.
rangeRowsEl.addEventListener("click", (event) => {
  if (event.detail !== 0) return;
  const hit = event.target.closest(".range-hit");
  if (!hit) return;
  setRangeFromNote(hit.dataset.key);
});

// Wrapped rather than passed directly: showSetup takes a mode, and a listener
// hands its own first argument — the click event — straight into it.
playAgainBtn.addEventListener("click", () => showSetup());

// --- Main menu ---
// The key-signature game (#menu-keys) is in the markup but disabled: it is
// announced here rather than hidden, so the shape of the app is visible before
// the game behind it exists. Give it a click handler when it does.
document
  .getElementById("menu-notes")
  .addEventListener("click", () => showSetup("notes"));
document
  .getElementById("menu-keys")
  .addEventListener("click", () => showSetup("keys"));
document
  .getElementById("menu-intervals")
  .addEventListener("click", () => showSetup("intervals"));
document
  .getElementById("menu-listening")
  .addEventListener("click", () => showSetup("listening"));
document
  .getElementById("menu-chords")
  .addEventListener("click", () => showSetup("chords"));
document
  .getElementById("menu-cards")
  .addEventListener("click", () => showCards("notes"));
document
  .getElementById("menu-keycards")
  .addEventListener("click", () => showCards("keys"));

notePadEl.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-note]");
  if (!btn) return;
  handleGuess(btn.dataset.note);
});

window.addEventListener("resize", () => {
  redrawCurrentGame();
  if (!appSettingsMenu.hidden) redrawRangeStaff();
  // The note chart's staff is measured, so it has to be redrawn at the new
  // width; the key chart's tiles are scaled by CSS and look after themselves.
  if (!noteChartScreen.hidden) renderNoteChart();
});

// --- Language picker (a section of the settings menu) ---
const langMenu = document.getElementById("lang-menu");

function buildLangMenu() {
  langMenu.replaceChildren();
  for (const lang of LANGUAGES) {
    const btn = document.createElement("button");
    btn.className = "lang-menu-item";
    btn.dataset.lang = lang.id;
    btn.setAttribute("role", "option");
    btn.classList.toggle("active", lang.id === currentLanguage.id);

    // A two-letter badge rather than a flag emoji: flags render as bare
    // letter pairs wherever the emoji font lacks them.
    const code = document.createElement("span");
    code.className = "lang-code";
    code.textContent = lang.code;
    btn.appendChild(code);

    // Language names are never translated: someone hunting for Swedish looks
    // for "Svenska", whatever the page currently speaks.
    btn.appendChild(document.createTextNode(lang.label));
    langMenu.appendChild(btn);
  }
}

// --- Instrument picker (a section of the settings menu) ---
// Shares the language list's rules, like the clef list does. Rebuilt on a
// language change, since the names are translated.
const instrumentMenu = document.getElementById("instrument-menu");

function buildInstrumentMenu() {
  instrumentMenu.replaceChildren();
  for (const instrument of INSTRUMENTS) {
    const btn = document.createElement("button");
    btn.className = "lang-menu-item";
    btn.dataset.instrument = instrument.id;
    btn.setAttribute("role", "option");
    btn.classList.toggle("active", instrument.id === currentInstrument.id);
    btn.textContent = t(`instrument.${instrument.id}`);
    instrumentMenu.appendChild(btn);
  }
}

// The note a pick is answered with, so the choice is heard rather than taken
// on trust: the a every clef's pool holds.
const INSTRUMENT_PREVIEW_NOTE = "a/3";

function applyInstrument(id) {
  currentInstrument = findInstrument(id);
  localStorage.setItem(INSTRUMENT_STORAGE_KEY, currentInstrument.id);
  buildInstrumentMenu();
  // Sounded once the recordings are in, and only if this is still the pick —
  // a second click while the first was loading should not be answered twice.
  const picked = currentInstrument;
  loadInstrument(picked).then(() => {
    if (currentInstrument === picked) playPianoNote(INSTRUMENT_PREVIEW_NOTE);
  });
}

instrumentMenu.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-instrument]");
  if (btn) applyInstrument(btn.dataset.instrument);
});

// The markup holds the Finnish text plus a data-i18n key naming its string;
// data-i18n-aria does the same for labels that are only read out.
function translateStaticText() {
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll("[data-i18n-aria]").forEach((el) => {
    el.setAttribute("aria-label", t(el.dataset.i18nAria));
  });
}

// Everything drawn from JS carries a translated label somewhere, so switching
// language simply rebuilds it — the builders re-mark the active entries, which
// keeps the selections intact. A running game is deliberately left running:
// only the words change.
function applyLanguage(langId) {
  currentLanguage = findLanguage(langId);
  document.documentElement.lang = currentLanguage.id;
  // <title> carries a data-i18n key like every other static string.
  translateStaticText();
  buildLangMenu();
  buildInstrumentMenu();
  buildThemeMenu();
  buildClefMenu();
  buildNoteCountOptions();
  buildIntervalOptions();
  buildRangeEditor();
  redrawCards();
  redrawCharts();
  redrawCurrentGame();
  if (gameActive) updateStatus();
  if (!resultsScreen.hidden) renderResults(lastAccuracy);
}

langMenu.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-lang]");
  if (!btn) return;
  const id = btn.dataset.lang;
  localStorage.setItem(LANG_STORAGE_KEY, id);
  applyLanguage(id);
});

// `chip` is the palette the picker's miniature staff is drawn in: the theme's
// --notation-bg, --notation-border, --staff-color and --note-current. They are
// repeated here because the chip is built in JS, while the palettes live in CSS
// where only the theme in use can be read.
const THEMES = [
  { id: "parchment", group: "light", chip: { bg: "#ece5da", border: "#d4cabb", line: "#6b5e50", note: "#b86a3e" } },
  { id: "arctic", group: "light", chip: { bg: "#edf3f9", border: "#d0dce8", line: "#5a7a94", note: "#d45d5d" } },
  { id: "espresso", group: "dark", chip: { bg: "#1d150e", border: "#3e3125", line: "#bca387", note: "#ec9a44" } },
  { id: "midnight", group: "dark", chip: { bg: "#151d30", border: "#2a3654", line: "#8098c0", note: "#e0884a" } },
  { id: "storm", group: "dark", chip: { bg: "#353b49", border: "#4c566a", line: "#a0aec0", note: "#bf616a" } },
];

// A three-line staff carrying one note, in place of a plain colour dot: it
// shows what the theme does to the notation rather than just its paper colour,
// and it does not read as an empty radio button the way a circle did.
function buildThemeChip({ bg, border, line, note }) {
  const chip = document.createElement("span");
  chip.className = "theme-chip";
  chip.innerHTML = `
    <svg viewBox="0 0 30 22" width="30" height="22" aria-hidden="true">
      <rect x="0.5" y="0.5" width="29" height="21" rx="4.5"
            fill="${bg}" stroke="${border}" />
      <g stroke="${line}" stroke-width="0.9" opacity="0.7">
        <line x1="5" y1="6.5" x2="25" y2="6.5" />
        <line x1="5" y1="11" x2="25" y2="11" />
        <line x1="5" y1="15.5" x2="25" y2="15.5" />
      </g>
      <ellipse cx="13" cy="13.2" rx="3" ry="2.3" fill="${note}"
               transform="rotate(-20 13 13.2)" />
      <line x1="15.9" y1="12.8" x2="15.9" y2="5.5" stroke="${note}"
            stroke-width="1.1" stroke-linecap="round" />
    </svg>`;
  return chip;
}

const themeMenu = document.getElementById("theme-menu");

// Rebuilt from scratch on a language change, so the active entry is marked
// from the attribute already on <html> rather than passed in.
function buildThemeMenu() {
  themeMenu.replaceChildren();
  const activeId = document.documentElement.getAttribute("data-theme");
  for (const [groupKey, groupId] of [
    ["theme.groupLight", "light"],
    ["theme.groupDark", "dark"],
  ]) {
    const section = document.createElement("div");
    section.className = "theme-menu-section";
    section.dataset.group = groupId;

    const header = document.createElement("div");
    header.className = "theme-menu-group";
    header.textContent = t(groupKey);
    section.appendChild(header);

    for (const theme of THEMES.filter((entry) => entry.group === groupId)) {
      const btn = document.createElement("button");
      btn.className = "theme-menu-item";
      btn.dataset.themeId = theme.id;
      btn.setAttribute("role", "option");
      btn.classList.toggle("active", theme.id === activeId);

      btn.appendChild(buildThemeChip(theme.chip));

      btn.appendChild(document.createTextNode(t(`theme.${theme.id}`)));
      section.appendChild(btn);
    }
    themeMenu.appendChild(section);
  }
}

function applyTheme(themeId) {
  const theme = THEMES.find((entry) => entry.id === themeId) || THEMES[0];
  document.documentElement.setAttribute("data-theme", theme.id);
  themeMenu.querySelectorAll(".theme-menu-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.themeId === theme.id);
  });
  redrawCurrentGame();
  // Note colors are read from CSS at draw time, so the range staff has to be
  // redrawn for the new palette.
  if (!appSettingsMenu.hidden) redrawRangeStaff();
  redrawCards();
  redrawCharts();
}

buildThemeMenu();

// Theme ids that are no longer in THEMES but may still be saved in someone's
// browser: "dark" and "light" predate the named themes, and "storm" was called
// "nord" while it still wore the name of the palette it was drawn from. The
// resolved id is written back, so an entry here only has to survive until
// everyone using it has opened the page once.
const LEGACY_THEME_IDS = {
  dark: "espresso",
  light: "parchment",
  nord: "storm",
};

const savedTheme = localStorage.getItem("theme");
const migratedTheme = LEGACY_THEME_IDS[savedTheme] ?? savedTheme;
const initialTheme = THEMES.find((entry) => entry.id === migratedTheme)
  ? migratedTheme
  : "parchment";
if (migratedTheme !== savedTheme) localStorage.setItem("theme", initialTheme);
applyTheme(initialTheme);

themeMenu.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-theme-id]");
  if (!btn) return;
  const id = btn.dataset.themeId;
  localStorage.setItem("theme", id);
  applyTheme(id);
});

// --- Clef picker (a second section of the same settings menu) ---
const clefMenu = document.getElementById("clef-menu");

function buildClefMenu() {
  clefMenu.replaceChildren();
  for (const c of CLEFS) {
    const btn = document.createElement("button");
    btn.className = "clef-menu-item";
    btn.dataset.clef = c.id;
    btn.setAttribute("role", "option");
    btn.classList.toggle("active", c.id === currentClef.id);

    const glyph = document.createElement("span");
    glyph.className = "clef-glyph";
    glyph.textContent = c.glyph;
    btn.appendChild(glyph);

    btn.appendChild(document.createTextNode(t(`clef.${c.id}`)));
    clefMenu.appendChild(btn);
  }
}

function applyClef(clefId) {
  currentClef = CLEFS.find((c) => c.id === clefId) || CLEFS[0];
  clefMenu.querySelectorAll(".clef-menu-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.clef === currentClef.id);
  });
  // A single staff can only carry one clef, so switching mid-game would mix
  // incompatible note positions — restart the round with the new clef instead.
  // The range is per clef, so the panel has to be redrawn for the clef that is
  // now showing.
  buildRangeEditor();
  redrawCards();
  redrawCharts();
  // Which tunes are on offer follows the clef too, and the picker may be the
  // screen showing when the clef is changed from the dialog over it.
  buildMelodyOptions();
  if (gameActive) {
    restartRound();
  } else {
    redrawCurrentGame();
  }
}

buildClefMenu();

const savedClef = localStorage.getItem("clef");
applyClef(CLEFS.find((c) => c.id === savedClef) ? savedClef : CLEFS[0].id);

clefMenu.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-clef]");
  if (!btn) return;
  const id = btn.dataset.clef;
  localStorage.setItem("clef", id);
  // The dialog stays open — applyClef rebuilds the range staff below for the
  // clef that is now showing, and that is worth seeing.
  applyClef(id);
});

// --- Settings dialog ---
// Clef, theme and note ranges are all set once and then forgotten, so none of
// them sit on screen for the whole game: the gear button opens them together.
function setAppSettingsOpen(open) {
  // The staff is about to appear under, or vanish from under, a pointer that
  // has not moved: whatever it was hovering no longer holds.
  clearRangeHover();
  appSettingsMenu.hidden = !open;
  appSettingsBackdrop.hidden = !open;
  appSettingsToggle.setAttribute("aria-expanded", String(open));
  // A hidden dialog has no width, so the range staff can only be laid out once
  // it is on screen.
  if (open) redrawRangeStaff();
}

function closeAppSettings() {
  setAppSettingsOpen(false);
}

toolbarBack.addEventListener("click", showMenu);

appSettingsToggle.addEventListener("click", () => {
  setAppSettingsOpen(appSettingsMenu.hidden);
});

appSettingsBackdrop.addEventListener("click", closeAppSettings);

document
  .getElementById("app-settings-done")
  .addEventListener("click", closeAppSettings);

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  // The dialog is on top, so it goes first; a second Escape then steps back
  // out of whichever screen the menu led to. A running game is left alone —
  // there is no half-finished round to walk out of by accident.
  if (!appSettingsMenu.hidden) {
    closeAppSettings();
  } else if (
    !cardsScreen.hidden ||
    !setupScreen.hidden ||
    !noteChartScreen.hidden ||
    !keyChartScreen.hidden
  ) {
    showMenu();
  }
});

buildNoteCountOptions();
buildIntervalOptions();
buildRangeEditor();
buildNotePad();
markCardOrder();
markIntervalScale();
markChordLevel();
// Fetched now rather than at the first note, which would otherwise have to be
// synthesised while its recording was still on the way.
loadInstrument(currentInstrument);
// Last, so it can rebuild every menu above in the saved language.
applyLanguage(currentLanguage.id);
showMenu();

// --- Ambient background: rising note particles + pointer parallax ---
const prefersReducedMotion = window.matchMedia(
  "(prefers-reduced-motion: reduce)",
).matches;

function buildNoteParticles(count = 9) {
  const layer = document.querySelector(".notes-layer");
  if (!layer) return;
  const glyphs = ["♪", "♫", "♩", "♬"];
  for (let i = 0; i < count; i++) {
    const el = document.createElement("span");
    el.className = "note-particle";
    el.textContent = glyphs[Math.floor(Math.random() * glyphs.length)];
    el.style.setProperty("--x", `${Math.random() * 100}%`);
    el.style.setProperty("--size", `${(1.2 + Math.random() * 2.2).toFixed(2)}rem`);
    el.style.setProperty("--dur", `${(14 + Math.random() * 12).toFixed(1)}s`);
    // Negative delay starts each note mid-flight, so the screen is never empty.
    el.style.setProperty("--delay", `${(-Math.random() * 26).toFixed(1)}s`);
    el.style.setProperty("--spin", `${Math.round(Math.random() * 80 - 40)}deg`);
    el.style.setProperty("--peak", (0.1 + Math.random() * 0.12).toFixed(2));
    layer.appendChild(el);
  }
}

if (!prefersReducedMotion) {
  buildNoteParticles();
  window.addEventListener("pointermove", (event) => {
    const x = (event.clientX / window.innerWidth - 0.5) * 2;
    const y = (event.clientY / window.innerHeight - 0.5) * 2;
    document.documentElement.style.setProperty("--px", x.toFixed(3));
    document.documentElement.style.setProperty("--py", y.toFixed(3));
  });
}
