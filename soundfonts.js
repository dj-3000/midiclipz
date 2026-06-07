/* soundfonts.js — the SOUND CHIP registry.
   Each visitor gets a random chip; previews are pre-rendered per chip as
   clips/<id>__<key>.mp3. Broad set for now (works across every genre);
   genre-matched chips + studio-agent selection come later. */
var SOUNDFONTS = [
  { key:"vintage",  name:"VINTAGE '99", blip:"lo-fi general-midi straight outta a 1999 sound card" },
  { key:"fm",       name:"FM ADLIB",    blip:"DOS OPL / AdLib FM chip — pure chiptune crunch" },
  { key:"ringtone", name:"RINGTONE",    blip:"motorola V171 cellphone synth — peak 2004" },
];
function sfByKey(k){ for(var i=0;i<SOUNDFONTS.length;i++) if(SOUNDFONTS[i].key===k) return SOUNDFONTS[i]; return SOUNDFONTS[0]; }

/* genre -> native chip. the "AUTO" mode plays each track in its home voice.
   FM for the chiptune/synth genres, ringtone for the quirky tiny stuff,
   vintage GM for everything warm + acoustic. unmapped -> vintage. */
var GENRE_CHIP = {
  "SPACE SHRED": "fm",
  "BOSS THEME":  "fm",
  "SYNTH POP":   "fm",      // 80s synth-pop was literally FM synthesis
  "ISLAND VIBEZ":"vintage",
  "ODD METER":   "ringtone",
  "A.I. POP":    "ringtone",
  "SECRET":      "vintage"    // the Totaka-spirit lounge secrets sound best warm
};
function chipForGenre(g){ return GENRE_CHIP[g] || "vintage"; }
