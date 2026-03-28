const audioEl = document.getElementById("bgm");
const startBtn = document.getElementById("startBtn");
const stopBtn  = document.getElementById("stopBtn");
const canvas   = document.getElementById("overlay");
const g        = canvas.getContext("2d");
const scoreImg = document.getElementById("score");

const songSel  = document.getElementById("songSel");
const condSel  = document.getElementById("condSel");

const pitchEl  = document.getElementById("pitch");
const noteEl   = document.getElementById("note");
const centsEl  = document.getElementById("cents");
const accEl    = document.getElementById("acc");
const hitEl    = document.getElementById("hit");
const debugEl  = document.getElementById("debug");

function debug(msg){
  console.log(msg);
  if(debugEl) debugEl.textContent += msg + "\n";
}

let timeline = [];
let songLen = 1;

let animId = null;
let micAnimId = null;

let audioCtx = null;
let analyser = null;
let micStream = null;
let micSource = null;
let buffer = null;

let scoreSum = 0;
let scoreN   = 0;
let hitN     = 0;
let evalN    = 0;

let lastMidiSmoothed = null;
let pitchHistory = [];
let lastPitchTime = 0;

const STAFF_LINES = 4;
const TOP_MARGIN = 0.05;
const BOTTOM_MARGIN = 0.05;

const INTRO_DELAY = 22;
const GRACE_TIME = 0.15;

// 정확도 관련 설정
const HIT_CENTS = 70;         // hit 판정 기준
const MAX_CENTS_FOR_SCORE = 200; // 이 이상 틀리면 거의 0점
const MIN_VALID_HZ = 80;
const MAX_VALID_HZ = 1000;


// ---------- Canvas ----------
function resizeCanvasToImage(){
  const rect = scoreImg.getBoundingClientRect();
  canvas.width  = Math.round(rect.width);
  canvas.height = Math.round(rect.height);
}

scoreImg.onload = () => {
  resizeCanvasToImage();
  redrawStatic();
};

window.addEventListener("resize", () => {
  resizeCanvasToImage();
  redrawStatic();
});


// ---------- Utilities ----------
function midiFromStep(step, alter, octave) {
  const base = { C:0, D:2, E:4, F:5, G:7, A:9, B:11 }[step];
  return (parseInt(octave,10) + 1) * 12 + base + (alter ? parseInt(alter,10) : 0);
}

function hzToMidi(hz){
  return 69 + 12 * Math.log2(hz / 440);
}

function midiToNoteName(m){
  const names = ["C","C#","D","D#","E","F","F#","G","G#","A","A#","B"];
  const mm = Math.round(m);
  const name = names[(mm % 12 + 12) % 12];
  const oct = Math.floor(mm / 12) - 1;
  return `${name}${oct}`;
}

function centsDiff(m1, m2){
  return Math.abs(m1 - m2) * 100;
}

function clamp(v,min,max){
  return Math.max(min, Math.min(max, v));
}

function median(arr){
  const a = [...arr].sort((x,y)=>x-y);
  return a[Math.floor(a.length / 2)];
}

function getCurrentNote(time){
  for(let i=0;i<timeline.length;i++){
    const n = timeline[i];
    if(time >= n.start && time < n.end) return n;
  }
  return null;
}


// ---------- Load MusicXML ----------
async function loadMusicXML(fileName){

  debug("Loading XML: " + fileName);

  const res = await fetch(fileName);
  const text = await res.text();

  const xml = new DOMParser().parseFromString(text, "application/xml");
  const part = xml.querySelector("part");

  let divisions = 1;
  let tempo = 90;
  let t = 0;

  timeline = [];

  const measures = part.querySelectorAll("measure");

  measures.forEach(measure => {

    const divNode = measure.querySelector("attributes > divisions");
    if(divNode) divisions = parseInt(divNode.textContent,10);

    const soundNode = measure.querySelector("sound[tempo]");
    if(soundNode) tempo = parseFloat(soundNode.getAttribute("tempo"));

    const quarterSec = 60 / tempo;
    const notes = measure.querySelectorAll("note");

    notes.forEach(n => {

      const durNode = n.querySelector("duration");
      if(!durNode) return;

      const dur = parseInt(durNode.textContent,10);
      const beats = dur / divisions;
      const sec = beats * quarterSec;

      if(n.querySelector("rest")){
        if(!n.querySelector("chord")) t += sec;
        return;
      }

      const pitch = n.querySelector("pitch");
      if(!pitch){
        if(!n.querySelector("chord")) t += sec;
        return;
      }

      const step = pitch.querySelector("step")?.textContent;
      const alter = pitch.querySelector("alter")?.textContent;
      const octave = pitch.querySelector("octave")?.textContent;
      const lyric = n.querySelector("lyric > text")?.textContent ?? "";

      if(step && octave){
        const midi = midiFromStep(step, alter, octave);
        timeline.push({
          start: t,
          end: t + sec,
          midi,
          lyric
        });
      }

      if(!n.querySelector("chord")) t += sec;
    });
  });

  songLen = timeline[timeline.length-1]?.end ?? 1;

  debug("Notes loaded: " + timeline.length);
  debug("songLen: " + songLen.toFixed(2) + " sec");
}


// ---------- Drawing ----------
function redrawStatic(){
  g.clearRect(0,0,canvas.width,canvas.height);
}


// ---------- Red line ----------
function drawRedLine(){

  const t = audioEl.currentTime - INTRO_DELAY;

  if(t <= 0){
    redrawStatic();
    animId = requestAnimationFrame(drawRedLine);
    return;
  }

  const progress = t / songLen;
  const clamped = Math.max(0, Math.min(progress, 0.999));

  const W = canvas.width;
  const H = canvas.height;

  const lineIndex = Math.floor(clamped * STAFF_LINES);
  const lineProgress = (clamped * STAFF_LINES) - lineIndex;

  const usableHeight = H * (1 - TOP_MARGIN - BOTTOM_MARGIN);
  const lineHeight = usableHeight / STAFF_LINES;

  const safeLineIndex = Math.min(lineIndex, STAFF_LINES - 1);

  const yTop = H * TOP_MARGIN + safeLineIndex * lineHeight;
  const yBottom = yTop + lineHeight;

  const x = lineProgress * W;

  redrawStatic();

  g.save();
  g.strokeStyle = "red";
  g.lineWidth = 3;

  g.beginPath();
  g.moveTo(x, yTop);
  g.lineTo(x, yBottom);
  g.stroke();

  g.restore();

  animId = requestAnimationFrame(drawRedLine);
}


// ---------- Mic ----------
async function setupMic(){

  micStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    }
  });

  audioCtx = new AudioContext();
  micSource = audioCtx.createMediaStreamSource(micStream);

  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.0;

  micSource.connect(analyser);
  buffer = new Float32Array(analyser.fftSize);
}


// ---------- Pitch detect ----------
function autoCorrelate(buf, sampleRate){

  let SIZE = buf.length;
  let rms = 0;

  for(let i=0;i<SIZE;i++) rms += buf[i]*buf[i];
  rms = Math.sqrt(rms/SIZE);

  if(rms < 0.01) return -1;

  let bestOffset = -1;
  let bestCorr = 0;

  for(let offset=20; offset<1000; offset++){
    let corr = 0;
    for(let i=0;i<SIZE-offset;i++){
      corr += buf[i] * buf[i+offset];
    }

    if(corr > bestCorr){
      bestCorr = corr;
      bestOffset = offset;
    }
  }

  if(bestOffset === -1) return -1;
  return sampleRate / bestOffset;
}


// ---------- Accuracy / Pitch Loop ----------
function resetPitchTracking(){
  lastMidiSmoothed = null;
  pitchHistory = [];
  lastPitchTime = performance.now();
}

function scoreFromCents(cd){
  // 0 cents -> 100점
  // MAX_CENTS_FOR_SCORE 이상 -> 0점
  const score = 100 * (1 - (cd / MAX_CENTS_FOR_SCORE));
  return clamp(score, 0, 100);
}

function startPitchLoop(){

  resetPitchTracking();

  const loop = () => {

    analyser.getFloatTimeDomainData(buffer);

    const hz = autoCorrelate(buffer, audioCtx.sampleRate);
    const now = performance.now();
    const dt = (now - lastPitchTime) / 1000;
    lastPitchTime = now;

    const time = audioEl.currentTime - INTRO_DELAY;
    const cur = getCurrentNote(time);

    if(time <= 0 || !cur){
      pitchEl.textContent = "-";
      noteEl.textContent = "-";
      centsEl.textContent = "-";
      micAnimId = requestAnimationFrame(loop);
      return;
    }

    const targetName = midiToNoteName(cur.midi);

    if(hz > MIN_VALID_HZ && hz < MAX_VALID_HZ){

      const rawMidi = hzToMidi(hz);

      pitchHistory.push(rawMidi);
      if(pitchHistory.length > 5) pitchHistory.shift();

      const med = median(pitchHistory);

      // EMA smoothing
      lastMidiSmoothed = (lastMidiSmoothed == null)
        ? med
        : (0.25 * med + 0.75 * lastMidiSmoothed);

      const sungName = midiToNoteName(lastMidiSmoothed);
      const cd = centsDiff(lastMidiSmoothed, cur.midi);
      const noteAge = time - cur.start;

      pitchEl.textContent = hz.toFixed(1);
      noteEl.textContent = `${sungName} → ${targetName}`;
      centsEl.textContent = cd.toFixed(0);

      // 음 시작 직후는 점수 계산 안 함
      if(noteAge > GRACE_TIME){

        const acc = scoreFromCents(cd);

        // 시간가중치
        const w = clamp(dt, 0.01, 0.08);

        scoreSum += acc * w;
        scoreN += w;

        evalN++;
        if(cd <= HIT_CENTS) hitN++;

        accEl.textContent = scoreN > 0 ? (scoreSum / scoreN).toFixed(1) : "0";
        hitEl.textContent = ((hitN / Math.max(1, evalN)) * 100).toFixed(0);
      }

    } else {
      pitchEl.textContent = "-";
      noteEl.textContent = `- → ${targetName}`;
      centsEl.textContent = "-";
    }

    micAnimId = requestAnimationFrame(loop);
  };

  micAnimId = requestAnimationFrame(loop);
}


// ---------- Controls ----------
function resetScores(){

  scoreSum = 0;
  scoreN = 0;
  hitN = 0;
  evalN = 0;

  accEl.textContent = "0";
  hitEl.textContent = "0";
  pitchEl.textContent = "-";
  noteEl.textContent = "-";
  centsEl.textContent = "-";
}


// ---------- START ----------
async function startAll(){

  startBtn.disabled = true;
  stopBtn.disabled = false;

  resetScores();

  await loadMusicXML(songSel.value);

  resizeCanvasToImage();

  audioEl.currentTime = 0;
  audioEl.load();

  if(!micStream) await setupMic();

  if(audioCtx.state === "suspended") {
    await audioCtx.resume();
  }

  try{
    await audioEl.play();
    debug("Audio started successfully");
  }
  catch(err){
    debug("Audio play error: " + err);
  }

  if(animId) cancelAnimationFrame(animId);
  if(micAnimId) cancelAnimationFrame(micAnimId);

  drawRedLine();
  startPitchLoop();
}


// ---------- STOP ----------
function stopAll(){

  startBtn.disabled = false;
  stopBtn.disabled = true;

  audioEl.pause();
  audioEl.currentTime = 0;

  if(animId){
    cancelAnimationFrame(animId);
    animId = null;
  }

  if(micAnimId){
    cancelAnimationFrame(micAnimId);
    micAnimId = null;
  }
}

startBtn.onclick = () => startAll();
stopBtn.onclick = () => stopAll();


// ---------- Audio Debug ----------
audioEl.addEventListener("loadeddata", ()=>debug("Audio loaded"));
audioEl.addEventListener("error", e=>debug("Audio error"));