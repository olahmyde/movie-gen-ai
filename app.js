// Not signed in: go to the landing page. This only routes people; the real lock is on the server.
if (!api.session()) location.replace("login.html");

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const CURRENT = "moviegen:current"; // which film this browser had open; the films live on the server

let store = { films: [], current: null };
let voiceList = [];

const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const running = () => true; // every model runs on fal.ai, so the studio is always ready
const total = (scenes) => scenes.reduce((a, s) => a + s.dur, 0);
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const film = () => store.films.find((f) => f.id === store.current) || store.films[0];
const voiceById = (id) => voiceList.find((v) => v.id === id);
const describe = (v) => (v ? [v.accent, v.gender, v.age].filter(Boolean).join(", ") : "");

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 4500);
}

// A button that's working: it pulses and says what it's doing, without a counter.
function busy(btn, label) {
  const was = btn.textContent;
  btn.setAttribute("aria-busy", "true"); btn.disabled = true; btn.textContent = label;
  return () => { btn.removeAttribute("aria-busy"); btn.disabled = false; btn.textContent = was; };
}

/* ---------- Saving: every change to the open film reaches the server a moment later ---------- */
function blankFilm() { return { id: crypto.randomUUID(), title: "Untitled film", idea: "", look: "", engine: "turbo", res: "768P", sceneLen: 10, cast: [], scenes: [], movie: null }; }

/* ---------- H3 on fal.ai makes every clip. Per-second prices from fal's model pages, Dec 2026. ---------- */
const RATES = { turbo: { "480P": 0.025, "768P": 0.04, "1080P": 0.08 }, max: { "480P": 0.05, "768P": 0.08, "1080P": 0.16 } };
const ENGINE_NAME = { turbo: "H3 Turbo", max: "H3 Max" };
const rate = (f = film()) => RATES[f.engine || "turbo"][f.res || "768P"];
const money = (d) => (d < 1 ? `${Math.round(d * 100)}¢` : `$${d.toFixed(2)}`);

let saveTimer = null, saving = Promise.resolve();
function save() {
  const f = film();
  if (!f) return;
  setSaveState("Saving");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const copy = JSON.parse(JSON.stringify(f));
    saving = saving.then(() => api.saveFilm(copy))
      .then((r) => { f.updatedAt = r.updatedAt; setSaveState("Saved"); })
      .catch((err) => setSaveState(`Not saved: ${err.message}`, "error"));
  }, 600);
}
function setSaveState(text, tone = "") { const el = $("#save-state"); el.textContent = text; el.dataset.tone = tone; }
function remember() { try { localStorage.setItem(CURRENT, store.current); } catch {} }

/* ---------- Status ---------- */
function renderGpu() { renderBoard(); renderSteps(); renderReel(); }
$("#sign-out").addEventListener("click", () => { api.signOut(); location.replace("login.html"); });

/* ---------- Library ---------- */
function showLibrary(on) {
  stopPlayback();
  $("#library").hidden = !on;
  $("#studio").hidden = on;
  $("#reel").hidden = on;
  $("#bar-title").hidden = on;
  $("#films-btn").hidden = on;
  if (on) renderLibrary(); else render();
}
function renderLibrary() {
  const ul = $("#films");
  ul.innerHTML = "";
  store.films.forEach((f) => {
    const li = document.createElement("li");
    li.className = "filmcard";
    const firstClip = f.scenes.find((s) => s.clipUrl)?.clipUrl;
    li.innerHTML = `<button class="filmcard__open" type="button"><span class="frame"></span><span class="filmcard__title"></span><span class="filmcard__meta num"></span></button>
      <button class="btn btn--text filmcard__delete" type="button">Delete</button>`;
    const frame = $(".frame", li);
    if (firstClip) {
      const v = Object.assign(document.createElement("video"), { src: `${firstClip}#t=0.5`, muted: true, preload: "metadata", playsInline: true });
      frame.append(v);
    } else frame.append(Object.assign(document.createElement("span"), { className: "frame__label", textContent: f.scenes.length ? "No clips yet" : "Empty" }));
    $(".filmcard__title", li).textContent = f.title;
    const done = f.scenes.filter((s) => s.clip === "done").length;
    $(".filmcard__meta", li).textContent = f.scenes.length ? `${f.scenes.length} scenes, ${done} rendered${f.updatedAt ? `, ${new Date(f.updatedAt).toLocaleDateString([], { month: "short", day: "numeric" })}` : ""}` : "No script yet";
    $(".filmcard__open", li).setAttribute("aria-label", `Open ${f.title}`);
    $(".filmcard__open", li).addEventListener("click", () => { store.current = f.id; remember(); showLibrary(false); });
    $(".filmcard__delete", li).setAttribute("aria-label", `Delete ${f.title}`);
    $(".filmcard__delete", li).addEventListener("click", async () => {
      if (!confirm(`Delete "${f.title}"? Its script, voices and clips go with it, for everyone. This can't be undone.`)) return;
      try { await api.deleteFilm(f.id); } catch (err) { return toast(`Couldn't delete it: ${err.message}`); }
      store.films = store.films.filter((x) => x.id !== f.id);
      if (!store.films.length) store.films.push(blankFilm());
      if (store.current === f.id) { store.current = store.films[0].id; remember(); }
      renderLibrary();
    });
    ul.append(li);
  });
}
// The film menu: switch films or start one without leaving the studio.
$("#film-menu").addEventListener("toggle", (e) => {
  if (e.newState !== "open") return;
  const ul = $("#menu-films");
  ul.innerHTML = "";
  store.films.slice(0, 8).forEach((f) => {
    const li = document.createElement("li"), b = document.createElement("button");
    b.type = "button"; b.className = "menu__film";
    b.innerHTML = `<span class="menu__name"></span><span class="menu__meta num"></span>`;
    $(".menu__name", b).textContent = f.title;
    $(".menu__meta", b).textContent = f.scenes.length ? `${f.scenes.length} scenes, ${fmt(total(f.scenes))}` : "No script yet";
    if (f.id === store.current) b.setAttribute("aria-current", "true");
    b.addEventListener("click", () => { $("#film-menu").hidePopover(); store.current = f.id; remember(); showLibrary(false); });
    li.append(b); ul.append(li);
  });
});
$("#menu-all").addEventListener("click", () => { $("#film-menu").hidePopover(); showLibrary(true); });
$("#menu-new").addEventListener("click", () => { $("#film-menu").hidePopover(); $("#film-new").click(); });
$(".mark").addEventListener("click", (e) => { e.preventDefault(); showLibrary(true); });
$("#film-new").addEventListener("click", () => {
  const f = blankFilm();
  store.films.unshift(f); store.current = f.id; remember(); save();
  showLibrary(false);
  $("#title-input").select();
});

/* ---------- Title: edit it right in the bar ---------- */
$("#title-input").addEventListener("change", (e) => {
  const name = e.target.value.trim();
  if (!name) { e.target.value = film().title; return; }
  film().title = name; save();
});
$("#title-input").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === "Escape") e.target.blur(); });

/* ---------- Script ---------- */
$("#idea-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const idea = String(form.get("idea")).trim();
  if (!idea) return;
  const cur = film();
  if (cur.scenes.length && !confirm("Rewrite the script? The scenes, voices and clips of this film are replaced.")) return;
  stopPlayback();
  const done = busy($("#write-btn"), "Writing the script");
  $("#empty").hidden = true; $("#final").hidden = true; $("#make-all").hidden = true;
  // Placeholder cards in the shape of what's coming
  const n = Math.max(2, Math.ceil(Number(form.get("length")) / Number(form.get("scenelen"))));
  const list = $("#shots");
  list.setAttribute("aria-busy", "true");
  list.innerHTML = Array.from({ length: n }, () => `<li class="shot shot--ghost"><span class="frame shimmer"></span><span class="ghostline shimmer"></span><span class="ghostline ghostline--short shimmer"></span></li>`).join("");
  $("#board-meta").textContent = "Writing the scenes, shots and lines";
  try {
    const s = await api.writeScript({ idea, seconds: Number(form.get("length")), sceneSeconds: Number(form.get("scenelen")), look: form.get("look") });
    const named = cur.title !== "Untitled film" && cur.title !== "New film" ? cur.title : null; // a film you named keeps your name
    Object.assign(cur, { idea, look: form.get("look"), engine: form.get("engine"), res: form.get("res"), sceneLen: Number(form.get("scenelen")),
      movie: null, ...s, scenes: s.scenes.map((x) => ({ ...x, clip: "none" })) });
    if (named) cur.title = named;
    save();
  } catch (err) {
    $("#write-hint").hidden = false; $("#write-hint").dataset.tone = "error";
    $("#write-hint").textContent = `The script didn't come back: ${err.message}`;
  }
  done();
  list.setAttribute("aria-busy", "false");
  render(); renderGpu();
});
// What the film costs on H3: the whole runtime before a script, then what's left to make.
function paintCost() {
  const f = film(), r = rate(f), form = $("#idea-form");
  const secs = f.scenes.length ? total(f.scenes) : Number(new FormData(form).get("length"));
  const left = f.scenes.filter((s) => s.clip !== "done").reduce((a, s) => a + s.dur, 0);
  $("#cost-hint").textContent = `${ENGINE_NAME[f.engine || "turbo"]} at ${(f.res || "768P").toLowerCase()}: ${money(r)} a second, about ${money(secs * r)} for the film`
    + (f.scenes.length && left < secs ? `, ${money(left * r)} left to make.` : ".") + " A scene with a character's face adds 4¢ for its still.";
  $("#settings-cost").textContent = $("#cost-hint").textContent;
  $("#settings-sum").textContent = `${ENGINE_NAME[f.engine || "turbo"]} at ${(f.res || "768P").toLowerCase()}, ${f.sceneLen || 10}-second scenes, ${(f.look || $("#look").value).toLowerCase()}`;
}
$("#settings-open").addEventListener("click", () => $("#settings-dialog").showModal());
$("#settings-close").addEventListener("click", () => $("#settings-dialog").close());
$("#look").addEventListener("change", (e) => { film().look = e.target.value; save(); paintCost(); });
$$('input[name="engine"], input[name="res"], input[name="scenelen"], input[name="length"]').forEach((r) => r.addEventListener("change", () => {
  const f = film();
  if (r.name === "engine") f.engine = r.value;
  if (r.name === "res") f.res = r.value;
  if (r.name === "scenelen") f.sceneLen = Number(r.value);
  save(); paintCost(); renderBoard();
}));

/* ---------- Cast: pick a character, narrow down, play, save ---------- */
let castChar = null; // name of the character open in the sheet
function renderCast() {
  const f = film();
  $("#cast").hidden = !f.cast.length;
  if (!f.cast.length) return;
  f.cast.forEach((c) => { // films cast before H3 picked a library voice; keep what it sounded like
    if (!c.sound) { const v = voiceById(c.voice); c.sound = { accent: v?.accent || "", gender: v?.gender || "", age: v?.age || "", notes: "" }; }
  });
  const missing = f.cast.filter((c) => !c.portrait).length;
  $("#cast-hint").textContent = missing ? "Give each character a face so they look the same in every scene." : "Every character has a face, used in every scene.";
  const ul = $("#cast-list");
  ul.innerHTML = "";
  f.cast.forEach((c) => {
    const li = document.createElement("li"), b = document.createElement("button");
    b.type = "button"; b.className = "castrow";
    b.innerHTML = `<span class="castrow__face"></span><span class="castrow__text"><span class="castrow__name"></span><span class="castrow__meta"></span></span><span class="castrow__edit">Edit</span>`;
    if (c.portrait) $(".castrow__face", b).append(Object.assign(document.createElement("img"), { src: c.portrait, alt: "" }));
    else $(".castrow__face", b).textContent = c.name.slice(0, 1);
    $(".castrow__name", b).textContent = c.name;
    const voice = [c.sound?.accent, c.sound?.gender].filter(Boolean).join(" ");
    $(".castrow__meta", b).textContent = (c.portrait ? "Face set" : "No face yet") + (voice ? `, ${voice} voice` : "");
    if (!c.portrait) b.dataset.missing = "";
    b.setAttribute("aria-label", `Edit ${c.name}`);
    b.addEventListener("click", () => openChar(c.name));
    li.append(b); ul.append(li);
  });
}
function openChar(name) {
  castChar = name;
  loadCastFilters();
  $("#cd-title").textContent = name;
  $("#char-dialog").showModal();
}
$("#cd-close").addEventListener("click", () => $("#char-dialog").close());
const castMember = () => film().cast.find((x) => x.name === castChar);
function paintFace(c) {
  const frame = $("#face-frame");
  $("img", frame)?.remove();
  $(".frame__label", frame).textContent = c?.portrait ? "" : "No face yet";
  if (c?.portrait) frame.prepend(Object.assign(document.createElement("img"), { src: c.portrait, alt: `${c.name}'s face` }));
  $("#face-make").textContent = c?.portrait ? "Try another face" : "Generate face";
}
function loadCastFilters() {
  const c = castMember();
  paintFace(c);
  $("#cast-name").value = c?.name || "";
  $("#cast-look").value = c?.look || "";
  $("#cast-accent").value = c?.sound?.accent || "";
  $("#cast-notes").value = c?.sound?.notes || "";
  setRadio("c-gender", c?.sound?.gender || "");
  setRadio("c-age", c?.sound?.age || "");
}
const setRadio = (name, value) => $$(`input[name="${name}"]`).forEach((r) => (r.checked = r.value === value));
const radio = (name) => $(`input[name="${name}"]:checked`)?.value ?? "";
$("#cast-look").addEventListener("change", (e) => { const c = castMember(); if (c) { c.look = e.target.value.trim(); save(); } });

function setFace(c, url) { c.portrait = url; markClipsStale(c.name); save(); paintFace(c); renderCast(); }
$("#face-make").addEventListener("click", async (e) => {
  const c = castMember();
  if (!c) return;
  c.look = $("#cast-look").value.trim();
  if (!c.look) { $("#face-hint").dataset.tone = "error"; $("#face-hint").textContent = "Describe their face and build first: age, face, hair, clothes."; return; }
  $("#face-hint").dataset.tone = "";
  const done = busy(e.currentTarget, "Generating the face"), frame = $("#face-frame");
  frame.classList.add("shimmer"); $(".frame__label", frame).textContent = "";
  try {
    const url = await api.makePortrait(c.name, c.look, film().look);
    if (url) setFace(c, url); else toast("Faces need the studio server; demo mode can’t make one.");
  } catch (err) { toast(`The face didn't come out: ${err.message}`); }
  frame.classList.remove("shimmer");
  done(); paintFace(c);
});
$("#face-upload").addEventListener("change", async (e) => {
  const c = castMember(), file = e.target.files[0];
  e.target.value = "";
  if (!c || !file) return;
  const frame = $("#face-frame");
  frame.classList.add("shimmer");
  try { setFace(c, await api.uploadPortrait(file)); }
  catch (err) { toast(`That photo didn't upload: ${err.message}`); }
  frame.classList.remove("shimmer");
});
$("#cast-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = film(), c = castMember();
  if (!c) return;
  const name = $("#cast-name").value.trim().replace(/\s+/g, " ");
  if (!name) { $("#cast-name").focus(); return toast("Give the character a name."); }
  if (name !== c.name && f.cast.some((x) => x.name.toLowerCase() === name.toLowerCase())) return toast(`There's already a character called ${name}.`);
  if (name !== c.name) { // the script follows the new name
    f.scenes.forEach((s) => s.lines.forEach((l) => { if (l.who === c.name) l.who = name; }));
    c.name = name; castChar = name;
  }
  c.look = $("#cast-look").value.trim();
  const sound = { accent: $("#cast-accent").value.trim(), gender: radio("c-gender"), age: radio("c-age"), notes: $("#cast-notes").value.trim() };
  if (JSON.stringify(sound) !== JSON.stringify(c.sound)) { c.sound = sound; markClipsStale(c.name); }
  save(); renderCast(); renderBoard();
  $("#char-dialog").close();
  toast(`Saved ${c.name}.`);
});

let voicePlayer = null;
function say(lines) { // demo only, when there's no server
  if (!("speechSynthesis" in window)) return;
  speechSynthesis.cancel();
  lines.forEach((l) => speechSynthesis.speak(new SpeechSynthesisUtterance(l.text)));
}
// A character's new voice makes the clips they speak in out of date.
function markClipsStale(name) {
  film().scenes.forEach((s) => {
    if (s.clip === "done" && s.lines.some((l) => l.who === name)) { s.clip = "none"; delete s.clipUrl; film().movie = null; }
  });
  renderBoard(); renderReel();
}

/* ---------- Frames: black until there's a picture ---------- */
function paintFrame(frame, s, { controls = false } = {}) {
  let vid = $("video", frame);
  frame.dataset.state = s.clip || "none";
  frame.classList.toggle("shimmer", s.clip === "busy");
  const label = $(".frame__label", frame);
  $(".shot__face", frame)?.remove();
  $(".frame__still", frame)?.remove();
  if (s.clip !== "done" && s.still) frame.prepend(Object.assign(document.createElement("img"), { className: "frame__still", src: s.still, alt: "" }));
  if (s.clip !== "done" && s.face) frame.append(Object.assign(document.createElement("img"), { className: "shot__face", src: s.face, alt: "" }));
  if (s.clip === "done" && s.clipUrl) {
    if (!vid) { vid = Object.assign(document.createElement("video"), { playsInline: true, preload: "metadata" }); frame.prepend(vid); }
    vid.muted = !controls; vid.controls = controls;
    if (!vid.getAttribute("src")?.startsWith(s.clipUrl)) vid.src = controls ? s.clipUrl : `${s.clipUrl}#t=0.5`;
    if (label) label.textContent = "";
    return vid;
  }
  vid?.remove();
  if (label) label.textContent = { busy: "Rendering", error: "Render failed", none: s.clip === undefined ? "" : "No clip yet" }[s.clip || "none"] ?? "";
  if (s.clip === "done" && !s.clipUrl && label) label.textContent = s.title; // demo mode has no file
}
function setBar(frame, p) { const bar = $(".frame__bar > span", frame); if (bar) bar.style.transform = `scaleX(${p})`; }

/* ---------- Playback ---------- */
let playback = null;
function stopPlayback() { playback?.stop(); playback = null; }
// H3 clips carry their own voices and sound; clips from before H3 play the scene's voice beside them.
const ownSound = (s) => !!s.clipUrl && (s.lipsync || ["premium", "h3"].includes(s.clipQuality));
function voiceOf(s) {
  voicePlayer?.pause();
  if (ownSound(s)) return; // the clip speaks for itself
  if (s.voiceUrl) { voicePlayer = new Audio(s.voiceUrl); voicePlayer.play().catch(() => {}); }
  else if (api.demo) say(s.lines);
}
// Plays scenes in a frame: each clip with its voice, one after another.
function play(frame, scenes, btn) {
  stopPlayback();
  let i = -1, timer;
  const next = () => {
    i++; clearTimeout(timer);
    if (i >= scenes.length) return end();
    const s = scenes[i], vid = paintFrame(frame, s);
    if (vid) {
      if (vid.getAttribute("src") !== s.clipUrl) vid.src = s.clipUrl; // the whole clip, not the card's preview start
      vid.muted = !ownSound(s); vid.currentTime = 0; vid.onended = next;
      vid.play().catch(() => {});
      timer = setTimeout(next, (s.dur + 4) * 1000); // in case "ended" never fires
    } else timer = setTimeout(next, s.dur * 1000);
    voiceOf(s);
  };
  const end = () => {
    clearTimeout(timer);
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    voicePlayer?.pause();
    const vid = $("video", frame);
    if (vid) { vid.onended = null; vid.pause(); }
    if (btn) btn.textContent = "Play scene";
    if (playback?.frame === frame) playback = null;
  };
  if (btn) btn.textContent = "Stop";
  playback = { frame, stop: end };
  next();
}

/* ---------- The storyboard ---------- */
function render() {
  const f = film();
  $("#title-input").value = f.title;
  $("#idea").value = f.idea;
  if (f.look) $("#look").value = f.look;
  setRadio("engine", f.engine || "turbo"); setRadio("res", f.res || "768P"); setRadio("scenelen", String(f.sceneLen || 10)); paintCost();
  $("#write-btn").textContent = f.scenes.length ? "Rewrite the script" : "Write the script";
  $("#empty").hidden = !!f.scenes.length;
  renderCast(); renderBoard(); renderSteps(); renderReel(); renderFinal();
}

function renderBoard() {
  const f = film();
  if (!f || $("#shots").getAttribute("aria-busy") === "true") return;
  $("#board-meta").textContent = f.scenes.length ? `${f.scenes.length} scenes, ${fmt(total(f.scenes))}, ${ENGINE_NAME[f.engine || "turbo"]} at ${(f.res || "768P").toLowerCase()}` : "";
  paintCost();
  const ul = $("#shots");
  ul.innerHTML = "";
  f.scenes.forEach((s, i) => ul.append(shotCard(s, i)));
  const todo = f.scenes.filter((s) => s.clip !== "done").length;
  const all = $("#make-all");
  all.hidden = !f.scenes.length || (!todo && !batchRunning);
  all.disabled = !running() || batchRunning;
  all.textContent = batchRunning ? "Making every scene" : `Make every scene (${todo} left)`;
  if (batchRunning) all.setAttribute("aria-busy", "true"); else all.removeAttribute("aria-busy");
  if ($("#shot-dialog").open) paintSheet();
}

const CHIP = { none: "Clip", busy: "Clip", done: "Clip", error: "Clip failed" };
function shotCard(s, i) {
  const li = $("#shot-tpl").content.firstElementChild.cloneNode(true);
  li.dataset.id = s.id;
  $(".shot__title", li).textContent = s.title;
  $(".shot__time", li).textContent = `${s.dur} s, from ${fmt(s.start)}`;
  $(".shot__line", li).textContent = s.lines.length ? `${s.lines[0].who}: “${s.lines[0].text}”` : "No lines";
  s.face = film().cast.find((c) => c.name === s.lines[0]?.who)?.portrait;
  paintFrame($("[data-frame]", li), s);
  const chip = $('[data-chip="clip"]', li);
  chip.textContent = CHIP[s.clip]; chip.dataset.state = s.clip;
  $(".shot__open", li).setAttribute("aria-label", `Open ${s.title}`);
  $(".shot__open", li).addEventListener("click", () => openSheet(s.id));
  // One next step per card: make the clip, then watch it.
  const next = $(".shot__next", li);
  if (s.clip === "busy") {
    next.textContent = "Rendering"; next.disabled = true; next.setAttribute("aria-busy", "true");
  } else if (s.clip !== "done") {
    next.textContent = `${s.clip === "error" ? "Retry clip" : "Make clip"}, ${money(s.dur * rate())}`;
    next.disabled = !running();
    next.addEventListener("click", () => runTask(s));
  } else {
    next.textContent = "Watch";
    next.addEventListener("click", () => openSheet(s.id, true));
  }
  return li;
}

/* ---------- The scene sheet ---------- */
let sheetId = null;
const sheetScene = () => film().scenes.find((s) => s.id === sheetId);
function openSheet(id, autoplay = false) {
  sheetId = id;
  paintSheet(true);
  $("#shot-dialog").showModal();
  if (autoplay) play($("#sd-frame"), [sheetScene()], $("#sd-play"));
}
function paintSheet(full = false) {
  const s = sheetScene();
  if (!s) return $("#shot-dialog").close();
  $("#sd-title").textContent = s.title;
  $("#sd-time").textContent = `${fmt(s.start)} to ${fmt(s.start + s.dur)}`;
  if (full) {
    $("#sd-shot").value = s.shot;
    const ul = $("#sd-lines");
    ul.innerHTML = "";
    s.lines.forEach((l, n) => {
      const li = document.createElement("li");
      li.className = "line";
      li.innerHTML = `<label class="line__who"></label><input type="text" maxlength="300">`;
      const [who, input] = li.children;
      who.textContent = l.who; who.htmlFor = input.id = `sd-line-${n}`;
      input.value = l.text;
      input.addEventListener("change", () => {
        l.text = input.value.trim() || l.text; input.value = l.text;
        if (s.clip === "done") { s.clip = "none"; delete s.clipUrl; delete s.lipsync; } // new words need a new take
        film().movie = null; save(); renderBoard(); renderReel();
      });
      ul.append(li);
    });
  }
  if (playback?.frame !== $("#sd-frame")) paintFrame($("#sd-frame"), s);
  $("#sd-play").disabled = s.clip !== "done";
  const row = $("#sd-clip"), state = $(".task__state", row), btn = $('[data-act="clip"]', row), cost = money(s.dur * rate());
  row.dataset.state = s.clip; state.dataset.tone = s.clip;
  state.textContent = { none: `Not made yet. About ${cost} a take.`, busy: "Rendering", done: `Ready. A remake costs about ${cost}.`, error: `Failed: ${s.err || "try again"}` }[s.clip];
  btn.textContent = { none: "Make clip", busy: "Rendering", done: "Remake clip", error: "Try again" }[s.clip];
  btn.disabled = !running() || s.clip === "busy";
  if (s.clip === "busy") btn.setAttribute("aria-busy", "true"); else btn.removeAttribute("aria-busy");
}
$("#sd-close").addEventListener("click", () => $("#shot-dialog").close());
$("#shot-dialog").addEventListener("close", () => { if (playback?.frame === $("#sd-frame")) stopPlayback(); });
$("#sd-play").addEventListener("click", () => (playback?.frame === $("#sd-frame") ? stopPlayback() : play($("#sd-frame"), [sheetScene()], $("#sd-play"))));
$('#sd-clip [data-act="clip"]').addEventListener("click", () => runTask(sheetScene()));
$("#sd-shot").addEventListener("change", (e) => {
  const s = sheetScene();
  s.shot = e.target.value;
  if (s.clip === "done") { s.clip = "none"; delete s.clipUrl; film().movie = null; }
  save(); renderBoard(); renderReel();
});

/* ---------- Making clips: a still from the script, then H3 animates it and speaks the lines ---------- */
async function runTask(s) {
  const f = film();
  if (!s || s.clip === "busy") return;
  s.clip = "busy"; delete s.err; delete s.still;
  renderBoard(); renderReel();
  const onProgress = (p, j) => {
    if (j?.keyframe && s.still !== j.keyframe) { s.still = j.keyframe; renderBoard(); } // the scene's still, while it animates
    setReel(s.id, p);
    const card = $(`.shot[data-id="${s.id}"] [data-frame]`);
    if (card) setBar(card, p);
    if (sheetId === s.id) setBar($("#sd-frame"), p);
  };
  try {
    s.clipUrl = (await api.makeClip(s, onProgress, f.look, {
      engine: f.engine || "turbo", resolution: f.res || "768P", lines: s.lines,
      cast: f.cast.map((c) => ({ name: c.name, look: c.look || "", sound: c.sound || {}, portrait: c.portrait || "" })),
    })).url;
    s.lipsync = false; s.clipQuality = "h3";
    f.movie = null; // anything new makes the built movie out of date
    s.clip = "done";
  } catch (err) {
    s.clip = "error"; s.err = err.message;
  }
  save(); renderBoard(); renderSteps(); renderReel(); renderFinal();
}

let batchRunning = false;
$("#make-all").addEventListener("click", async () => {
  const f = film(), todo = f.scenes.filter((s) => s.clip !== "done" && s.clip !== "busy");
  const secs = todo.reduce((a, s) => a + s.dur, 0);
  if (!api.demo && !confirm(`Make ${todo.length} scenes on ${ENGINE_NAME[f.engine || "turbo"]} at ${(f.res || "768P").toLowerCase()}? About ${money(secs * rate(f))} on fal.ai.`)) return;
  batchRunning = true; renderBoard();
  for (const s of todo) {
    if (film() !== f || !running()) break;
    await runTask(s);
  }
  batchRunning = false; renderBoard();
  const left = f.scenes.filter((s) => s.clip !== "done").length;
  toast(left ? `${left} scenes still need work. Check the ones marked failed.` : "Every scene is made. Build the movie when you’re ready.");
});

/* ---------- Steps, reel and the movie ---------- */
function renderSteps() {
  const f = film();
  if (!f) return;
  const done = { script: f.scenes.length > 0, clips: f.scenes.length > 0 && f.scenes.every((s) => s.clip === "done"), movie: !!f.movie };
  let current = false;
  $$("#steps li").forEach((li) => {
    const state = done[li.dataset.step] ? "done" : current ? "todo" : ((current = true), "current");
    li.dataset.state = state;
    if (state === "current") li.setAttribute("aria-current", "step"); else li.removeAttribute("aria-current");
  });
}
function renderReel() {
  const f = film(), track = $("#reel-track");
  if (!f) return;
  track.innerHTML = "";
  f.scenes.forEach((s) => {
    const d = document.createElement("div");
    d.className = "reel__span"; d.dataset.id = s.id;
    d.style.setProperty("--dur", s.dur);
    d.style.setProperty("--fill", s.clip === "done" ? 1 : 0);
    if (s.clip === "done") d.dataset.done = "";
    if (s.clip === "busy") d.dataset.busy = "";
    d.append(Object.assign(document.createElement("span"), { textContent: s.title }));
    track.append(d);
  });
  const done = f.scenes.filter((s) => s.clip === "done");
  const all = f.scenes.length > 0 && done.length === f.scenes.length;
  $("#reel-meta").textContent = f.scenes.length ? `${fmt(total(done))} of ${fmt(total(f.scenes))} rendered, ${done.length} of ${f.scenes.length} clips` : "Nothing on the timeline";
  const btn = $("#export-btn");
  if (btn.getAttribute("aria-busy") === "true") return;
  btn.textContent = f.movie ? "Watch the movie" : "Build the movie";
  btn.disabled = f.movie ? false : !all || !running();
}
function setReel(id, p) { const el = $(`.reel__span[data-id="${id}"]`); if (el) el.style.setProperty("--fill", p); }

function renderFinal() {
  const f = film();
  $("#final").hidden = !f.movie;
  if (!f.movie) return;
  $("#final-meta").textContent = `${fmt(total(f.scenes))}, ${f.scenes.length} scenes, built ${new Date(f.movie.builtAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`;
  const frame = $("#final-frame");
  if (!$(".frame__label", frame)) frame.append(Object.assign(document.createElement("span"), { className: "frame__label" }));
  paintFrame(frame, { title: f.title, clip: "done", clipUrl: f.movie.url }, { controls: true });
  $("#download-btn").disabled = !f.movie.url;
  $("#download-hint").textContent = f.movie.url ? "" : "In demo mode there's no file to download. With the server connected, this saves the MP4.";
}
$("#export-btn").addEventListener("click", async (e) => {
  const f = film(), btn = e.currentTarget;
  if (!f.movie) {
    const done = busy(btn, "Building the movie");
    try { f.movie = { ...(await api.buildMovie(f)), builtAt: Date.now() }; save(); }
    catch (err) { toast(`The movie didn't build: ${err.message}`); }
    done();
    renderSteps(); renderReel(); renderFinal();
  }
  if (f.movie) $("#final").scrollIntoView({ behavior: reduced() ? "auto" : "smooth" });
});
$("#download-btn").addEventListener("click", () => {
  const f = film(), u = f.movie?.url;
  if (u) Object.assign(document.createElement("a"), { href: u, download: `${f.title}.mp4` }).click();
});

/* ---------- Boot ---------- */
$("#demo-note").hidden = !api.demo;
Promise.all([
  api.listVoices().catch(() => ({ voices: [], default: [] })),
  api.listFilms().catch((err) => { toast(`Couldn't load your films: ${err.message}`); return []; }),
]).then(async ([v, films]) => {
  voiceList = v.voices;
  // Films made before saving moved to the server lived in this browser only: move them up once.
  try {
    const old = JSON.parse(localStorage.getItem("moviegen:films"))?.films?.filter((f) => f.scenes?.length && !films.some((x) => x.id === f.id)) || [];
    for (const f of old) { await api.saveFilm(f); films.push(f); }
    localStorage.removeItem("moviegen:films");
    if (old.length) toast(`Moved ${old.length} film${old.length > 1 ? "s" : ""} from this browser to the studio.`);
  } catch {}
  // A job running when the page closed didn't finish here; show it as not made.
  films.forEach((f) => f.scenes.forEach((s) => { if (s.clip === "busy") s.clip = "none"; }));
  store.films = films.length ? films : [blankFilm()];
  let last = null;
  try { last = localStorage.getItem(CURRENT); } catch {}
  store.current = store.films.some((f) => f.id === last) ? last : store.films[0].id;
  setSaveState(films.length ? "Saved" : "");
  // Several films: start in the library. One or none: straight into the studio.
  showLibrary(store.films.length > 1 && !last);
  renderGpu();
});
