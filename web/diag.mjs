import puppeteer from "puppeteer-core";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
  ],
});
const page = await browser.newPage();
const logs = [];
page.on("console", (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
page.on("response", (r) => { if (r.status() >= 400) logs.push(`[http ${r.status()}] ${r.url()}`); });

await page.goto("http://localhost:5173/", { waitUntil: "networkidle2", timeout: 15000 });
await new Promise((r) => setTimeout(r, 600));

// --- Direct Web Audio test: does the analyser receive the fake mic tone? ---
const audioTest = await page.evaluate(async () => {
  const out = {};
  try {
    const ctx = new AudioContext();
    out.stateBefore = ctx.state;
    await ctx.resume();
    out.stateAfter = ctx.state;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    out.tracks = stream.getAudioTracks().map((t) => t.label || "(no label)");
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    src.connect(an);
    const sink = ctx.createGain();
    sink.gain.value = 0;
    an.connect(sink);
    sink.connect(ctx.destination);
    await new Promise((r) => setTimeout(r, 700));
    const buf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(buf);
    let max = 0, sumsq = 0;
    for (const v of buf) { max = Math.max(max, Math.abs(v)); sumsq += v * v; }
    out.peak = +max.toFixed(5);
    out.rms = +Math.sqrt(sumsq / buf.length).toFixed(5);
  } catch (e) {
    out.error = String(e);
  }
  return out;
});

// --- App tuner flow ---
const before = await page.evaluate(() => ({
  hidden: document.getElementById("tuner").hidden,
  display: getComputedStyle(document.getElementById("tuner")).display,
}));
await page.click("#tunerBtn");
const afterOpen = await page.evaluate(() => ({
  hidden: document.getElementById("tuner").hidden,
  display: getComputedStyle(document.getElementById("tuner")).display,
}));
// enable mic via panel button (only if visible)
let micClicked = false;
try { await page.click("#tunerMic"); micClicked = true; } catch (e) { logs.push("[click tunerMic] " + e.message); }
await new Promise((r) => setTimeout(r, 1500));
const readout = await page.evaluate(() => ({
  note: document.getElementById("tunerNote").textContent,
  cents: document.getElementById("tunerCents").textContent,
  needle: document.getElementById("tunerNeedle").style.left,
}));
await page.click("#closeTuner");
const afterClose = await page.evaluate(() => document.getElementById("tuner").hidden);

console.log("AUDIO TEST:", JSON.stringify(audioTest));
console.log("tuner before:", JSON.stringify(before));
console.log("tuner afterOpen:", JSON.stringify(afterOpen), "micClicked:", micClicked);
console.log("readout after mic:", JSON.stringify(readout));
console.log("afterClose hidden:", afterClose);
console.log("--- logs ---");
for (const l of logs) console.log(l);
await browser.close();
