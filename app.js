// Not signed in: go to the landing page. This only routes people; the real lock is on the server.
if (!api.session()) location.replace("login.html");

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const CURRENT = "moviegen:current"; // which film this browser had open; the films live on the server

let store = { films: [], current: null };
let voiceList = [];

const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const count = (n) => `${n} clip${n === 1 ? "" : "s"}`;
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
function blankFilm() { return { id: crypto.randomUUID(), title: "Untitled film", idea: "", look: "", engine: "muse", res: "768P", length: 30, sceneLen: 30, cast: [], scenes: [], movie: null }; }

/* ---------- What a clip costs. Per-second prices from fal's model pages, Dec 2026. ---------- */
const MUSE_SALE_ENDS = Date.parse("2027-01-01T08:00:00Z"); // midnight Pacific
const museOnSale = () => Date.now() < MUSE_SALE_ENDS;
const H3_RATES = { "480P": 0.025, "768P": 0.04, "1080P": 0.08 };
const STILL = 0.04; // H3 animates a still we draw first; Muse works straight from the pictures
const ENGINE_NAME = { turbo: "H3 Turbo", muse: "Muse Video 2" };
const filmEngine = (f = film()) => (f.engine === "muse" ? "muse" : "turbo");
const engineOf = (s, f = film()) => (s.dur > 15 ? "muse" : filmEngine(f)); // H3 stops at 15 seconds
const perSecond = (engine, f = film()) => (engine === "muse" ? (museOnSale() ? 0.04 : 0.08) : H3_RATES[f.res || "768P"]);
const clipCost = (dur, engine, f = film()) => dur * perSecond(engine, f) + (engine === "muse" ? 0 : STILL);
const costOf = (scenes, f = film()) => scenes.reduce((a, s) => a + clipCost(s.dur, engineOf(s, f), f), 0);
const modelText = (f = film()) => (filmEngine(f) === "muse" ? "Muse Video 2 at 720p" : `H3 Turbo at ${(f.res || "768P").toLowerCase()}`);
const money = (d) => (d < 1 ? `${Math.round(d * 100)}¢` : `$${d.toFixed(2)}`);

let saveTimer = null, saving = Promise.resolve();
function save() {
  const f = film();
  if (!f) return;
  setSaveState("Saving changes");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const copy = JSON.parse(JSON.stringify(f));
    saving = saving.then(() => api.saveFilm(copy))
      .then((r) => { f.updatedAt = r.updatedAt; setSaveState(""); })
      .catch((err) => setSaveState(`Not saved: ${err.message}`, "error"));
  }, 600);
}
function setSaveState(text, tone = "") { const el = $("#save-state"); el.textContent = text; el.dataset.tone = tone; }
function remember() { try { localStorage.setItem(CURRENT, store.current); } catch {} }

/* ---------- Status ---------- */
$("#sign-out").addEventListener("click", () => { api.signOut(); location.replace("login.html"); });

/* ---------- Account: your password, and (for the owner) who can sign in ---------- */
async function paintAccount() {
  const { email, owner, people } = await api.me();
  $("#ac-email").textContent = `Signed in as ${email}${owner ? ", the owner" : ""}`;
  $("#people").hidden = !owner;
  $("#people-list").replaceChildren(...people.map((p) => {
    const li = document.createElement("li"), name = document.createElement("span");
    name.textContent = p; li.append(name);
    if (p === email) li.append(Object.assign(document.createElement("span"), { className: "hint", textContent: "You" }));
    else {
      const x = Object.assign(document.createElement("button"), { type: "button", className: "btn btn--text", textContent: "Remove" });
      x.setAttribute("aria-label", `Remove ${p}`);
      x.addEventListener("click", async () => {
        if (!confirm(`Remove ${p}? They are signed out now and can't sign in again. The films stay.`)) return;
        try { await api.removePerson(p); await paintAccount(); toast(`${p} can't sign in any more.`); } catch (err) { toast(err.message); }
      });
      li.append(x);
    }
    return li;
  }));
}
$("#account-open").addEventListener("click", async () => {
  $$("#account-dialog form").forEach((f) => { f.reset(); note(f, ""); });
  $("#pw-show").checked = false; showPasswords();
  try { await paintAccount(); $("#account-dialog").showModal(); } catch (err) { toast(err.message); }
});
const showPasswords = () => $$("#pw-now, #pw-new, #pp-pw").forEach((i) => (i.type = $("#pw-show").checked ? "text" : "password"));
$("#pw-show").addEventListener("change", showPasswords);
function note(form, text, tone = "") { const p = $(".hint", form); p.textContent = text; p.dataset.tone = tone; p.hidden = !text; }
function accountForm(form, run) {
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const b = $("button", form);
    b.disabled = true; note(form, "");
    try { const done = await run(); form.reset(); note(form, done); } catch (err) { note(form, err.message, "error"); }
    b.disabled = false;
  });
}
accountForm($("#pw-form"), async () => {
  await api.changePassword($("#pw-now").value, $("#pw-new").value);
  return "Password changed. Any other device you were signed in on is now signed out.";
});
accountForm($("#person-form"), async () => {
  const email = $("#pp-email").value.trim();
  await api.addPerson(email, $("#pp-pw").value);
  await paintAccount();
  return `${email} can sign in now. They can change the password here themselves.`;
});

/* ---------- The three pages: Home, Studio, Pictures ---------- */
const VIEWS = { home: "#library", studio: "#studio", pictures: "#pictures" };
function showView(name) {
  stopPlayback(); closeTitle();
  for (const [v, page] of Object.entries(VIEWS)) {
    $(page).hidden = v !== name;
    if (v === name) $(`#nav-${v}`).setAttribute("aria-current", "page"); else $(`#nav-${v}`).removeAttribute("aria-current");
  }
  $("#bar-title").hidden = name !== "studio";
  try { sessionStorage.setItem("moviegen:view", name); } catch {}
  scrollTo(0, 0);
  ({ home: renderLibrary, studio: render, pictures: renderPictures })[name]();
}
const showLibrary = (on) => showView(on ? "home" : "studio");
// Stories to start from: each has its picture, and picking one puts it on the stage
const STARTS = [
  ["lighthouse", "The keeper’s letter", "A lighthouse keeper finds a letter he wrote to himself thirty years ago, and reads it aloud before the last storm of the year."],
  ["kitchen", "An hour before the wedding", "A bride hides in her grandmother's kitchen an hour before the wedding. Her grandmother hands her an apron and starts making jollof."],
  ["piano", "The night shift", "Two night-shift cleaners discover a piano in an empty office, and one of them can really play."],
  ["taxi", "The back seat", "A taxi driver in Lagos realises his passenger is the teacher who once told him he would amount to nothing."],
  ["robot", "Rain on the cobbles", "A small rusty robot finds a kitten in the rain and gives up its umbrella, though water is the one thing it fears."],
  ["desert", "Salt flat", "A woman rides her late father's motorcycle across a salt flat to scatter his ashes, with a storm closing in behind her."],
];
function stage(key) {
  const box = $("#stage-pics");
  if (box.dataset.on === key) return;
  box.dataset.on = key;
  const img = Object.assign(document.createElement("img"), { src: `assets/start-${key}.jpg`, alt: "", width: 1536, height: 864 });
  const old = [...box.children];
  box.append(img);
  if (old.length && !reduced()) img.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 420, easing: "ease-out" }).finished.then(() => old.forEach((o) => o.remove()), () => {});
  else old.forEach((o) => o.remove());
}
function renderStarts() {
  const box = $("#home-idea"), now = STARTS.find((s) => s[2] === box.value)?.[0];
  if (now || !$("#stage-pics").children.length) stage(now || STARTS[0][0]);
  if (!$("#starts").children.length) STARTS.forEach(([key, title, idea]) => {
    const li = document.createElement("li"), b = document.createElement("button");
    b.type = "button"; b.className = "starts__one"; b.dataset.key = key;
    b.append(Object.assign(document.createElement("img"), { src: `assets/start-${key}.jpg`, alt: "", width: 1536, height: 864 }), Object.assign(document.createElement("span"), { textContent: title }));
    b.addEventListener("click", () => {
      if (box.value.trim() && !STARTS.some((s) => s[2] === box.value) && !confirm("Replace what you wrote with this story?")) return;
      box.value = idea; box.dispatchEvent(new Event("input"));
      $("#library .stage").scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "nearest" });
      box.focus({ preventScroll: true });
    });
    li.append(b); $("#starts").append(li);
  });
  $$(".starts__one").forEach((b) => b.setAttribute("aria-pressed", b.dataset.key === now));
}

// What the home page is collecting; it becomes a film when the script is asked for
const OWN_HINT = "Paste your whole script here: what happens, who says what, the light, the camera.";
const scriptLabel = (f) => (!f.own ? "Write the script" : planned(f).length > 1 ? "Split into clips" : "Use my script");
let draft = blankFilm();
function readHome() {
  draft.engine = $("#home-engine").value; draft.own = !!radio("home-own"); draft.idea = $("#home-idea").value.trim();
  paintLengths(draft, "#home-length", "#home-cliplen"); hintPics($('[data-pics="home-idea"]'));
  $("#home-idea").placeholder = draft.own ? `${OWN_HINT} To choose the cuts yourself, start each one on a new line with Scene 1, Scene 2.` : $("#home-idea").dataset.idea;
  $("#home-go").textContent = scriptLabel(draft);
  $("#home-cost").textContent = `${planText(draft)} About ${money(costOf(planned(draft), draft))}, paid once you like the script.`;
}
$("#home-idea").dataset.idea = $("#home-idea").placeholder; $("#idea").dataset.idea = $("#idea").placeholder;
$("#home-engine").addEventListener("change", readHome);
$("#home-length").addEventListener("change", (e) => { setLength(draft, Number(e.target.value)); readHome(); });
$("#home-cliplen").addEventListener("change", (e) => { draft.sceneLen = Number(e.target.value); readHome(); });
$$('input[name="home-own"]').forEach((r) => r.addEventListener("change", readHome));
$("#home-idea").addEventListener("input", () => { renderStarts(); readHome(); });
$("#home-form").addEventListener("submit", (e) => {
  e.preventDefault();
  draft.idea = $("#home-idea").value.trim();
  if (!draft.idea) return;
  if (uploading) return toast("Your pictures are still uploading. Try again in a moment.");
  if (writing || batchRunning) return toast("The studio is still working on another film. Let it finish first.");
  readHome();
  store.films.unshift(draft); store.current = draft.id; remember(); save();
  draft = blankFilm(); $("#home-idea").value = "";
  showLibrary(false); showTab("script");
  $("#pane-script").requestSubmit();
});

// A moving picture that plays while you point at it
function preview(url, host) {
  const v = Object.assign(document.createElement("video"), { src: `${url}#t=0.5`, muted: true, preload: "metadata", playsInline: true, loop: true });
  host.addEventListener("pointerenter", () => { if (!reduced()) v.play().catch(() => {}); });
  host.addEventListener("pointerleave", () => v.pause());
  return v;
}
const cover = (f) => f.scenes.find((s) => s.still)?.still || f.places?.find((p) => p.picture)?.picture || f.cast.find((c) => c.portrait)?.portrait || f.images?.find((i) => i.name.startsWith("image"))?.url;
function openFilm(f) { store.current = f.id; remember(); showLibrary(false); }
function renderLibrary() {
  renderStarts(); readHome(); renderPics();
  const ul = $("#films"), shown = store.films.filter((f) => f.scenes.length || f.idea || f.cast.length || f.images?.length);
  ul.innerHTML = "";
  shown.forEach((f) => {
    const li = document.createElement("li");
    li.className = "filmcard";
    li.innerHTML = `<button class="filmcard__open" type="button"><span class="frame"></span><span class="filmcard__title"></span><span class="filmcard__meta num"></span></button>
      <button class="filmcard__delete" type="button"><svg class="i" aria-hidden="true"><use href="#i-trash"/></svg></button>`;
    const frame = $(".frame", li), open = $(".filmcard__open", li), clip = f.scenes.find((s) => s.clipUrl)?.clipUrl, pic = cover(f);
    if (clip) frame.append(preview(clip, open));
    else if (pic) frame.append(Object.assign(document.createElement("img"), { src: pic, alt: "" }));
    else frame.append(Object.assign(document.createElement("span"), { className: "frame__label", textContent: f.scenes.length ? "Script ready, no clips yet" : "No script yet" }));
    const done = f.scenes.filter((s) => s.clipUrl).length, n = f.scenes.length;
    $(".filmcard__title", li).textContent = f.title;
    $(".filmcard__meta", li).textContent = !n ? "No script yet" : f.movie ? `Finished movie, ${fmt(total(f.scenes))}` : done === n ? (n === 1 ? "Clip ready" : `All ${n} clips ready, join them into a movie`) : `${done} of ${count(n)} ready`;
    if (n) { frame.append(Object.assign(document.createElement("span"), { className: "filmcard__bar" })); frame.style.setProperty("--made", done / n); }
    open.setAttribute("aria-label", `Open ${f.title}`);
    open.addEventListener("click", () => openFilm(f));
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
  $("#home-films").hidden = !shown.length;
  // The newest films' clips, ready to watch or change
  const clips = shown.flatMap((f) => f.scenes.filter((s) => s.clipUrl).map((s) => [f, s])).slice(0, 12), wall = $("#clips");
  wall.innerHTML = "";
  clips.forEach(([f, s]) => {
    const li = document.createElement("li"), b = document.createElement("button");
    b.type = "button"; b.className = "clips__one";
    b.innerHTML = `<span class="frame"></span><span class="clips__title"></span><span class="clips__film"></span>`;
    $(".frame", b).append(preview(s.clipUrl, b));
    $(".clips__title", b).textContent = s.title; $(".clips__film", b).textContent = f.title;
    b.setAttribute("aria-label", `Watch or edit ${s.title}, from ${f.title}`);
    b.addEventListener("click", () => { openFilm(f); openSheet(s.id, true); });
    li.append(b); wall.append(li);
  });
  $("#home-clips").hidden = !clips.length;
}

/* ---------- References you attach: image1, image2, audio1… to use by name in any prompt of the film ---------- */
const MOST_REFS = 10, MOST_SOUNDS = 5; // the same limits as the server; 5 is the most audio Muse takes
let uploading = 0;
const pad = { images: [], engine: "muse" }; // the Pictures page's references
const picsFilm = (key) => ({ "home-idea": draft, "pic-idea": pad })[key] || film();
const named = (text) => new Set([...text.matchAll(/@?\b(image|audio) ?(\d{1,2})\b/gi)].map((m) => (m[1] + m[2]).toLowerCase()));
function renderPics() { $$("[data-pics]").forEach(paintPics); }
function paintPics(box) {
  const f = picsFilm(box.dataset.pics), area = $(`#${box.dataset.pics}`), list = f?.images || [];
  box.innerHTML = `<ul class="pics__row"></ul><p class="hint pics__hint" role="status"></p>`;
  const row = $(".pics__row", box);
  list.forEach((im) => {
    const li = document.createElement("li");
    li.className = "pic";
    li.innerHTML = `<button class="pic__use" type="button">${im.name.startsWith("audio") ? `<svg class="i" aria-hidden="true"><use href="#i-voice"/></svg>` : `<img alt="">`}<span>@${im.name}</span></button><button class="pic__x" type="button"><svg class="i" aria-hidden="true"><use href="#i-close"/></svg></button>`;
    if ($("img", li)) $("img", li).src = im.url;
    const [use, x] = li.children;
    use.title = im.file || "";
    use.setAttribute("aria-label", `Put @${im.name} in the prompt`); x.setAttribute("aria-label", `Remove ${im.name}`);
    use.addEventListener("click", () => putName(area, im.name));
    x.addEventListener("click", () => {
      f.images = f.images.filter((o) => o !== im);
      if (f === film()) save();
      renderPics();
    });
    row.append(li);
  });
  if (uploading) row.append(Object.assign(document.createElement("li"), { className: "pic pic--wait shimmer" }));
  const li = document.createElement("li"), full = list.length >= MOST_REFS;
  li.innerHTML = `<label class="pics__add"><input type="file" accept="image/*,.heic,.heif,audio/*" multiple class="visually-hidden"><svg class="i" aria-hidden="true"><use href="#i-image"/></svg><span>${full ? "All added" : f === pad ? "Add or paste images" : "Add or paste images, audio"}<span class="pics__count num">${list.length} of ${MOST_REFS} references</span></span></label>`;
  $("input", li).disabled = full;
  $("input", li).addEventListener("change", (e) => addPics(box.dataset.pics, [...e.target.files]));
  row.append(li);
  hintPics(box);
}
function putName(area, name) {
  const before = area.value.slice(0, area.selectionStart), after = area.value.slice(area.selectionEnd);
  area.setRangeText(`${before && !/\s$/.test(before) ? " " : ""}@${name}${/^[\s.,;:!?]/.test(after) ? "" : " "}`, area.selectionStart, area.selectionEnd, "end");
  area.focus();
  area.dispatchEvent(new Event("input")); area.dispatchEvent(new Event("change"));
}
function hintPics(box) {
  const f = picsFilm(box.dataset.pics), hint = $(".pics__hint", box);
  if (!hint) return;
  const list = f?.images || [], used = named($(`#${box.dataset.pics}`).value), whole = !["sd-shot", "qc-shot"].includes(box.dataset.pics);
  const idle = whole ? list.filter((i) => !used.has(i.name)) : [], lost = list.length ? [...used].filter((n) => !list.some((i) => i.name === n)) : [];
  $$(".pic__use", box).forEach((b, i) => list[i] && b.classList.toggle("is-used", used.has(list[i].name)));
  const deaf = [...used].some((n) => n.startsWith("audio")) && f.engine !== "muse" && list.length;
  hint.dataset.tone = lost.length || deaf ? "error" : "";
  hint.textContent = lost.length ? `@${lost[0]} is in the prompt, but nothing with that name is attached.`
    : deaf ? "Audio references only work with Muse Video 2."
    : idle.length ? `Say what @${idle[0].name} is in the prompt, like “${idle[0].name.startsWith("audio") ? `Maya speaks with the voice in @${idle[0].name}` : `Maya is @${idle[0].name}`}”. Click it to put its name in.${idle.some((i) => i.name.startsWith("audio")) ? " Only use a voice you have permission for." : ""}` : "";
  hint.hidden = !hint.textContent;
}
const isPhoto = (x) => /^image\//.test(x.type) || /\.hei[cf]$/i.test(x.name); // Windows doesn't know what an iPhone photo is
function addRef(f, kind, url, file) {
  const have = new Set((f.images ||= []).map((i) => i.name));
  let n = 1;
  while (have.has(`${kind}${n}`)) n++;
  f.images.push({ name: `${kind}${n}`, url, file });
  f.images.sort((a, b) => b.name.slice(0, 5).localeCompare(a.name.slice(0, 5)) || a.name.localeCompare(b.name, "en", { numeric: true })); // images, then audio
  if (f === film()) save();
  return `${kind}${n}`;
}
async function addPics(key, files) { // each one's name goes in the text too, where the cursor is
  const f = picsFilm(key), scene = sheetId;
  files = files.filter((x) => isPhoto(x) || (f !== pad && /^audio\//.test(x.type)));
  f.images ||= [];
  for (const file of files) {
    const kind = isPhoto(file) ? "image" : "audio";
    if (f.images.length >= MOST_REFS) { toast(`You can attach ${MOST_REFS} references.`); break; }
    if (kind === "audio" && f.images.filter((i) => i.name.startsWith("audio")).length >= MOST_SOUNDS) { toast(`Muse takes ${MOST_SOUNDS} audio references at most.`); continue; }
    uploading++; renderPics();
    try {
      const url = await (kind === "audio" ? api.uploadAudio(file) : api.uploadPortrait(file));
      const name = addRef(f, kind, url, file.name);
      if (picsFilm(key) === f && (key !== "sd-shot" || (sheetId === scene && $("#shot-dialog").open))) putName($(`#${key}`), name);
    } catch (err) { toast(`${file.name} didn't upload: ${err.message}`); }
    uploading--; renderPics();
  }
}
$$("[data-pics]").forEach((box) => {
  const area = $(`#${box.dataset.pics}`), drop = area.closest(".composer, .prompt, .field");
  area.addEventListener("input", () => hintPics(box));
  drop.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); });
  drop.addEventListener("drop", (e) => { if (e.dataTransfer.files.length) { e.preventDefault(); addPics(box.dataset.pics, [...e.dataTransfer.files]); } });
});
// Paste a picture anywhere: it goes to the character or prompt you have open
document.addEventListener("paste", (e) => {
  const files = [...e.clipboardData.files], text = e.clipboardData.getData("text/plain").trim();
  if (!files.length || (text && !files.some((x) => text.includes(x.name)))) return; // text copied from Word brings a picture of itself along
  const open = $("dialog[open]")?.id, photo = files.find(isPhoto);
  if (open && !["char-dialog", "shot-dialog", "quick-dialog"].includes(open)) return;
  e.preventDefault();
  if (open === "char-dialog") return usePhoto(photo);
  const key = open === "quick-dialog" ? "qc-shot" : open ? "sd-shot" : !$("#library").hidden ? "home-idea" : !$("#pictures").hidden ? "pic-idea" : "idea";
  if (key === "idea") showTab("script");
  addPics(key, files);
});
// "Maya is image1": that picture is Maya's face, so none is drawn for her. The same for places.
const pictured = (look) => { const m = /\bas in @?image ?(\d{1,2})\b/i.exec(look || ""); return m ? `image${m[1]}` : ""; };
function adoptPics(f) {
  const url = (n) => f.images?.find((i) => i.name === n)?.url;
  f.cast.forEach((c) => { const n = pictured(c.look); if (n && !c.portrait && f.cast.filter((o) => pictured(o.look) === n).length === 1 && url(n)) c.portrait = url(n); });
  f.places?.forEach((p) => { const n = pictured(p.look); if (n && !p.picture && url(n)) p.picture = url(n); });
}
$("#nav-home").addEventListener("click", () => showLibrary(true));
$("#nav-studio").addEventListener("click", () => showLibrary(false));
$("#nav-pictures").addEventListener("click", () => showView("pictures"));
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
    $(".menu__meta", b).textContent = f.scenes.length ? `${count(f.scenes.length)}, ${fmt(total(f.scenes))}` : "No script yet";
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
  showLibrary(false); showTab("script");
  $("#idea").focus();
});

/* ---------- The movie's name: plain text until you press Rename ---------- */
function closeTitle(keep = true) {
  const input = $("#title-input"), name = input.value.trim();
  if (input.hidden) return;
  if (keep && name && name !== film().title) { film().title = name; save(); }
  input.hidden = true; $("#title-text").hidden = false;
  $("#title-text").textContent = film().title; $("#title-btn").textContent = "Rename movie";
}
$("#title-btn").addEventListener("pointerdown", (e) => { if (!$("#title-input").hidden) e.preventDefault(); }); // keeps the box focused, so the click saves once
$("#title-btn").addEventListener("click", () => {
  const input = $("#title-input");
  if (!input.hidden) return closeTitle();
  input.value = film().title; input.hidden = false; $("#title-text").hidden = true;
  $("#title-btn").textContent = "Save name";
  input.focus(); input.select();
});
$("#title-input").addEventListener("blur", (e) => { if (e.relatedTarget !== $("#title-btn")) closeTitle(); });
$("#title-input").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== "Escape") return;
  closeTitle(e.key === "Enter"); $("#title-btn").focus();
});

/* ---------- Script ---------- */
$("#pane-script").addEventListener("submit", async (e) => {
  e.preventDefault();
  const cur = film(), idea = $("#idea").value.trim();
  if (!idea) return;
  if (cur.scenes.length && !confirm(`${cur.own ? "Split your script again" : "Rewrite the script"}? Every clip in this movie is replaced. Characters you added stay.`)) return;
  stopPlayback();
  writing = true; recut = null;
  const { length = 30, sceneLen = 30 } = cur, look = $("#look").value, mine = cur.cast.filter((c) => c.mine);
  $("#empty").hidden = true; $("#final").hidden = true; $("#write-hint").hidden = true;
  // Placeholder cards in the shape of what's coming
  const list = $("#shots");
  list.setAttribute("aria-busy", "true");
  list.innerHTML = Array.from({ length: planned({ ...cur, idea, scenes: [] }).length }, () => `<li class="shot shot--ghost"><span class="frame shimmer"></span><span class="ghostline shimmer"></span><span class="ghostline ghostline--short shimmer"></span></li>`).join("");
  $("#board-meta").textContent = cur.own ? "Splitting your script into clips" : "Writing the clips and their lines";
  renderGo();
  try {
    const s = await api.writeScript({ idea, seconds: length, sceneSeconds: sceneLen, own: !!cur.own, look, images: (cur.images || []).map((i) => i.name), cast: mine.map((c) => ({ name: c.name, look: c.photo && c.portrait ? "exactly as in their picture" : c.look })) });
    const kept = cur.title !== "Untitled film" && cur.title !== "New film" ? cur.title : null; // a film you named keeps your name
    const written = new Map(s.cast.map((c) => [c.name, c]));
    mine.forEach((c) => { // your characters keep their face, look and voice; the script fills what you left empty
      const w = written.get(c.name);
      written.set(c.name, { ...c, look: c.look || (c.photo && c.portrait ? "" : w?.look || ""), sound: Object.values(c.sound || {}).some(Boolean) ? c.sound : w?.sound || {} });
    });
    Object.assign(cur, { idea, look, movie: null, ...s, cast: [...written.values()], scenes: s.scenes.map((x) => ({ ...x, clip: "none" })) });
    if (kept) cur.title = kept;
    adoptPics(cur);
    save();
  } catch (err) {
    $("#write-hint").hidden = false; $("#write-hint").dataset.tone = "error";
    $("#write-hint").textContent = `The script didn't come back: ${err.message}`;
  }
  writing = false;
  list.setAttribute("aria-busy", "false"); list.innerHTML = "";
  render();
});
$("#example").addEventListener("click", () => {
  const ideas = STARTS.map((s) => s[2]), i = $("#idea");
  i.value = ideas[(ideas.indexOf(i.value) + 1) % ideas.length];
  film().idea = i.value; save(); showTab("script"); i.focus();
});
$("#idea").addEventListener("change", (e) => { film().idea = e.target.value.trim(); save(); paintSettings(); });

/* ---------- The left panel's tabs ---------- */
const TABS = ["script", "cast"];
function showTab(name, focus = false) {
  TABS.forEach((t) => {
    const tab = $(`#tab-${t}`), on = t === name;
    tab.setAttribute("aria-selected", on); tab.tabIndex = on ? 0 : -1;
    $(`#pane-${t}`).hidden = !on;
    if (on && focus) tab.focus();
  });
}
TABS.forEach((t, i) => {
  $(`#tab-${t}`).addEventListener("click", () => showTab(t));
  $(`#tab-${t}`).addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (step) { e.preventDefault(); showTab(TABS[(i + step + TABS.length) % TABS.length], true); }
  });
});
$("#refs-open").addEventListener("click", () => showTab("cast", true));

/* ---------- The big button: always the one next step, with its price ---------- */
let writing = false, batchRunning = false, batchStop = false;
function nextStep(f) {
  const todo = f.scenes.filter((s) => s.clip !== "done" && s.clip !== "busy" && s.shot.trim());
  if (writing) return { label: f.own ? "Splitting your script" : "Writing the script", busy: true };
  if (building) return { label: "Joining the clips", busy: true };
  if (batchRunning) return { label: batchStop ? "Stopping after this clip" : "Stop after this clip", tone: "stop", off: batchStop, run: () => { batchStop = true; renderGo(); } };
  if (!f.scenes.length) return { label: scriptLabel(f), cost: "under 1¢", run: () => $("#pane-script").requestSubmit() };
  if (todo.length) return { label: todo.length === 1 ? "Generate clip" : `Generate ${todo.length} clips`, cost: money(costOf(todo, f)), run: () => makeAll(todo) };
  if (f.scenes.some((s) => s.clip === "busy")) return { label: "Generating the clip", busy: true };
  const again = f.scenes.filter((s) => s.changed && s.shot.trim());
  if (again.length) return { label: again.length === 1 ? "Remake the edited clip" : `Remake ${again.length} edited clips`, cost: money(costOf(again, f)), run: () => makeAll(again) };
  return { label: "Generate clip", run: openQuick }; // all made: write the next one. Joining and watching are in the timeline
}
function renderGo() {
  const n = nextStep(film()), b = $("#go");
  $("#go-label").textContent = n.label; $("#go-cost").textContent = n.cost || "";
  b.dataset.tone = n.tone || ""; b.disabled = !!(n.busy || n.off);
  if (n.busy) b.setAttribute("aria-busy", "true"); else b.removeAttribute("aria-busy");
  $("#rewrite-btn").textContent = film().own ? "Split my script again" : "Rewrite the script";
  $("#rewrite-btn").hidden = !film().scenes.length || writing || batchRunning;
  $("#offer").hidden = !museOnSale() || filmEngine() === "muse";
}
$("#go").addEventListener("click", () => nextStep(film()).run?.());
$("#offer-use").addEventListener("click", () => setEngine("muse"));

// What the film costs with each model: the planned runtime before a script, then the real scenes.
function planned(f) {
  if (f.scenes.length) return f.scenes;
  const secs = f.length || 30, len = f.sceneLen || 30, marks = f.own ? (f.idea || "").match(/^[\s#*[(]*(scene|clip|part)\s*#?\d{1,3}\b/gim)?.length || 0 : 0;
  if (marks > 1) return Array.from({ length: marks }, () => ({ dur: len })); // their own script says where the cuts are
  const n = Math.max(1, Math.ceil(secs / len));
  return Array.from({ length: n }, () => ({ dur: secs / n }));
}
// A movie is one clip, or several joined: only lengths that divide it evenly, and that the model can make
const LENGTHS = [5, 10, 15, 30, 60, 120, 300], CLIP_LENGTHS = [5, 10, 15, 30], LONGEST = { muse: 30, turbo: 15 };
const spell = (s) => (s < 60 ? `${s} s` : `${s / 60} min`);
const clipLengths = (f) => CLIP_LENGTHS.filter((s) => s <= LONGEST[filmEngine(f)] && (f.length || 30) % s === 0);
$$("[data-lengths]").forEach((el) => el.replaceChildren(...LENGTHS.map((s) => new Option(`${spell(s)} movie`, s))));
function setLength(f, secs) {
  const single = f.sceneLen >= f.length;
  f.length = secs;
  if (single) f.sceneLen = clipLengths(f).at(-1); // one clip stays one clip for as long as the model allows
}
function paintLengths(f, movie, clip) {
  const ok = clipLengths(f);
  if (!ok.includes(f.sceneLen)) f.sceneLen = ok.at(-1);
  $(movie).value = String(f.length || 30);
  $(clip).replaceChildren(...ok.map((s) => new Option(`${s} s per clip`, s, false, s === f.sceneLen)));
}
function planText(f) {
  const p = planned({ ...f, scenes: [] }), all = total(p);
  return p.length === 1 ? `One ${spell(all)} clip, no cuts.` : `${p.length} clips of ${p[0].dur} s each, joined into one ${all < 60 || all % 60 === 0 ? spell(all) : fmt(all)} movie.`;
}
let recut = null; // the film whose lengths were changed after its script was written
const MODEL = { muse: { pic: "assets/demo-scene.jpg", note: "Best quality, clips up to 30 seconds" }, turbo: { pic: "assets/demo-church.jpg", note: "Good for drafts, clips up to 15 seconds" } };
function paintSettings() {
  const f = film(), e = filmEngine(f), scenes = planned(f);
  $("#model-big").textContent = $("#model-name").textContent = ENGINE_NAME[e];
  $("#model-note").textContent = MODEL[e].note;
  if ($("#model-pic").getAttribute("src") !== MODEL[e].pic) $("#model-pic").src = MODEL[e].pic;
  setRadio("engine", e);
  setRadio("own", f.own ? "own" : ""); $("#own-hint").hidden = !f.own;
  $("#idea-label").textContent = f.own ? "Your script" : "Prompt";
  $("#idea").placeholder = f.own ? OWN_HINT : $("#idea").dataset.idea;
  paintLengths(f, "#length", "#scenelen");
  $("#plan").textContent = !f.scenes.length ? planText(f) : recut === f.id ? `This movie already has ${count(f.scenes.length)}. Press “${f.own ? "Split my script again" : "Rewrite the script"}” to change it to: ${planText(f).toLowerCase()}` : "";
  $("#plan").hidden = !$("#plan").textContent;
  // Muse makes one size; H3 lets you choose
  const res = $("#res");
  $('option[value="720P"]', res)?.remove();
  if (e === "muse") res.append(new Option("720p", "720P"));
  res.value = e === "muse" ? "720P" : f.res || "768P"; res.disabled = e === "muse";
  if (f.look) $("#look").value = f.look;
  $$("[data-cost]").forEach((el) => {
    el.textContent = `${money(scenes.reduce((a, s) => a + clipCost(s.dur, s.dur > 15 ? "muse" : el.dataset.cost), 0))} this movie`;
  });
  $("#muse-sale").textContent = museOnSale() ? "On sale until 1 January, then twice the price." : "";
  $("#model-hint").textContent = scenes.some((s) => s.dur > 15) ? "Clips longer than 15 seconds are always made with Muse."
    : "Prices are estimates, paid to fal.ai when a clip is made. You can also switch model for a single clip.";
  renderGo();
}
function setEngine(e) {
  const f = film();
  f.engine = e;
  save(); paintSettings(); renderPics(); renderBoard();
}
$$('input[name="engine"]').forEach((r) => r.addEventListener("change", () => setEngine(r.value)));
// A click picks and closes; the arrow keys (detail 0) only move between the two
$$('input[name="engine"]').forEach((r) => r.addEventListener("click", (e) => { if (e.detail) $("#model-menu").hidePopover(); }));
const setting = (id, key, read = (v) => v) => $(id).addEventListener("change", (e) => { film()[key] = read(e.target.value); save(); paintSettings(); renderBoard(); });
$("#length").addEventListener("change", (e) => { const f = film(); setLength(f, Number(e.target.value)); recut = f.id; save(); paintSettings(); });
$("#scenelen").addEventListener("change", (e) => { const f = film(); f.sceneLen = Number(e.target.value); recut = f.id; save(); paintSettings(); });
setting("#res", "res"); setting("#look", "look");
$$('input[name="own"]').forEach((r) => r.addEventListener("change", () => { film().own = !!r.value; save(); paintSettings(); }));
$$("[data-close]").forEach((b) => b.addEventListener("click", () => b.closest("dialog").close()));
$("#how-copy").append($("#empty .how").cloneNode(true));
$("#how-open").addEventListener("click", () => $("#how-dialog").showModal());

/* ---------- Cast: pick a character, narrow down, play, save ---------- */
let castChar = null; // name of the character open in the sheet
function renderCast() {
  const f = film();
  f.cast.forEach((c) => { // films cast before H3 picked a library voice; keep what it sounded like
    if (!c.sound) { const v = voiceById(c.voice); c.sound = { accent: v?.accent || "", gender: v?.gender || "", age: v?.age || "", notes: "" }; }
  });
  const missing = f.cast.filter((c) => !c.portrait).length;
  $("#tab-cast").textContent = f.cast.length ? `Characters (${f.cast.length})` : "Characters";
  renderRefs();
  $("#cast-hint").textContent = !f.cast.length ? "The script brings its own characters. To use someone in particular, add them here first, with a photo if you have one." : missing ? "Anyone without a face gets one the first time they appear. Open a character to choose it yourself." : "Every character has a face, used in every clip.";
  const ul = $("#cast-list");
  ul.innerHTML = "";
  f.cast.forEach((c) => {
    const li = document.createElement("li"), b = document.createElement("button");
    b.type = "button"; b.className = "castrow";
    b.innerHTML = `<span class="castrow__face"></span><span class="castrow__text"><span class="castrow__name"></span><span class="castrow__meta"></span></span><svg class="i" aria-hidden="true"><use href="#i-next"/></svg>`;
    if (c.portrait) $(".castrow__face", b).append(Object.assign(document.createElement("img"), { src: c.portrait, alt: "" }));
    else $(".castrow__face", b).textContent = c.name.slice(0, 1);
    $(".castrow__name", b).textContent = c.name;
    const voice = [c.sound?.accent, c.sound?.gender].filter(Boolean).join(" ");
    $(".castrow__meta", b).textContent = (c.portrait ? "Face set" : "No face yet") + (voice ? `, ${voice} voice` : "");
    b.setAttribute("aria-label", `Edit ${c.name}`);
    b.addEventListener("click", () => openChar(c.name));
    li.append(b); ul.append(li);
  });
}
// The faces going into this film, as small round pictures
function renderRefs() {
  const f = film(), pics = f.cast.map((c) => c.portrait).filter(Boolean), box = $("#refs-pics");
  box.innerHTML = pics.length ? "" : ["face", "voice"].map((i) => `<svg class="i" aria-hidden="true"><use href="#i-${i}"/></svg>`).join("");
  pics.slice(0, pics.length > 5 ? 4 : 5).forEach((src) => box.append(Object.assign(document.createElement("img"), { src, alt: "" })));
  if (pics.length > 5) box.append(Object.assign(document.createElement("span"), { className: "refs__more", textContent: `+${pics.length - 4}` }));
  $("#refs-note").textContent = pics.length ? "Used in every clip they appear in" : "Optional. Add a photo or let the script choose";
}
$("#cast-add").addEventListener("click", () => {
  const f = film();
  let n = 1, name = "New character";
  while (f.cast.some((c) => c.name === name)) name = `New character ${++n}`;
  f.cast.push({ name, look: "", sound: { accent: "", gender: "", age: "", notes: "" }, mine: true });
  save(); renderCast(); openChar(name);
  $("#cast-name").select();
});
$("#cast-remove").addEventListener("click", () => {
  const f = film(), c = castMember();
  if (f.scenes.some((s) => s.who?.includes(c.name) || s.lines.some((l) => l.who === c.name))) return toast(`${c.name} is in the script. Rewrite the script to take them out.`);
  f.cast = f.cast.filter((x) => x !== c);
  save(); renderCast();
  $("#char-dialog").close();
});
function openChar(name) {
  castChar = name;
  loadCastFilters();
  $("#cd-title").textContent = name;
  $("#char-dialog").showModal();
}
const castMember = () => film().cast.find((x) => x.name === castChar);
function paintFace(c) {
  const frame = $("#face-frame");
  $("img", frame)?.remove();
  $(".frame__label", frame).textContent = c?.portrait ? "" : "No face yet";
  if (c?.portrait) frame.prepend(Object.assign(document.createElement("img"), { src: c.portrait, alt: `${c.name}'s face` }));
  $("#face-make").textContent = c?.portrait ? "Try another face" : "Generate face";
  // A photo already shows the face, build and age, so only the voice is left to choose
  const photo = !!c?.photo, hint = $("#face-hint");
  setRadio("c-photo", photo ? "photo" : "");
  $("#face-make").hidden = $("#look-field").hidden = $("#age-field").hidden = photo;
  $("#face-pick").hidden = !photo; $("#face-pick span").textContent = c?.portrait ? "Choose another photo" : "Choose a photo";
  hint.dataset.tone = "";
  hint.textContent = photo ? "Every clip uses this photo. Pick a clear one of one face, looking at the camera. You can also paste it here. The voice can wait until later."
    : "Every clip draws this character from this picture, so they look the same throughout.";
}
$$('input[name="c-photo"]').forEach((r) => r.addEventListener("change", () => { const c = castMember(); if (c) { c.photo = !!r.value; save(); paintFace(c); } }));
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

function setFace(c, url) { c.portrait = url; markClipsStale(c.name); save(); if (castMember() === c) paintFace(c); renderCast(); }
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
$("#face-upload").addEventListener("change", (e) => { const file = e.target.files[0]; e.target.value = ""; usePhoto(file); });
async function usePhoto(file) {
  const c = castMember();
  if (!c || !file) return;
  const frame = $("#face-frame");
  frame.classList.add("shimmer");
  try { const url = await api.uploadPortrait(file); c.photo = true; setFace(c, url); }
  catch (err) { $("#face-hint").dataset.tone = "error"; $("#face-hint").textContent = `That photo didn't upload: ${err.message}`; }
  frame.classList.remove("shimmer");
}
$("#cast-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = film(), c = castMember();
  if (!c) return;
  const name = $("#cast-name").value.trim().replace(/\s+/g, " ");
  if (!name) { $("#cast-name").focus(); return toast("Give the character a name."); }
  if (name !== c.name && f.cast.some((x) => x.name.toLowerCase() === name.toLowerCase())) return toast(`There's already a character called ${name}.`);
  if (name !== c.name) { // the script follows the new name
    f.scenes.forEach((s) => {
      s.lines.forEach((l) => { if (l.who === c.name) l.who = name; });
      s.who = s.who?.map((n) => (n === c.name ? name : n));
    });
    c.name = name; castChar = name;
  }
  c.look = $("#cast-look").value.trim();
  const sound = { accent: $("#cast-accent").value.trim(), gender: radio("c-gender"), age: radio("c-age"), notes: $("#cast-notes").value.trim() };
  if (JSON.stringify(sound) !== JSON.stringify(c.sound)) { c.sound = sound; markClipsStale(c.name); }
  save(); renderCast(); renderBoard();
  $("#char-dialog").close();
  toast(`Saved ${c.name}.`);
});

/* ---------- Where a clip happens is written in its prompt ("Setting: ..."). A place described in the same words in several
   clips gets one picture they share, so it looks the same in each; change the words in a prompt and that clip no longer uses it. ---------- */
const placeOf = (f, s) => f.places?.find((p) => p.look && s.shot.includes(p.look));
// Two clips made at once must share one new picture, not draw one each.
const pending = new Map();
function once(key, fn) {
  if (!pending.has(key)) pending.set(key, fn().finally(() => pending.delete(key)));
  return pending.get(key);
}
// Before a scene is made, its place and everyone in it get a picture if they don't have one.
async function ensurePictures(f, s) {
  if (api.demo) return;
  adoptPics(f);
  const names = new Set([...(s.who || []), ...s.lines.map((l) => l.who)]), place = placeOf(f, s);
  await Promise.all([
    ...f.cast.filter((c) => names.has(c.name) && c.look && !c.portrait && !pictured(c.look)).map((c) => once(`face:${f.id}:${c.name}`, async () => { c.portrait = await api.makePortrait(c.name, c.look, f.look); })),
    ...(place?.look && !place.picture && !pictured(place.look) ? [once(`place:${f.id}:${place.name}`, async () => { place.picture = await api.makePlace(place, f.look); })] : []),
  ]);
  save();
  if (film() === f) renderCast();
}
let voicePlayer = null;
function say(lines) { // demo only, when there's no server
  if (!("speechSynthesis" in window)) return;
  speechSynthesis.cancel();
  lines.forEach((l) => speechSynthesis.speak(new SpeechSynthesisUtterance(l.text)));
}
// A changed scene keeps its clip until a new one is made
function edited(s) { if (s.clipUrl) s.changed = true; save(); renderGo(); }
function markClipsStale(name) {
  film().scenes.forEach((s) => { if (s.lines.some((l) => l.who === name)) edited(s); });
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
    if (vid.controls !== controls || !vid.src) { vid.controls = controls; vid.muted = !controls; }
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
// New clips carry their own voices and sound; clips from before H3 play the scene's voice beside them.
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
    if (btn) btn.textContent = "Play clip";
    if (playback?.frame === frame) playback = null;
  };
  if (btn) btn.textContent = "Stop";
  playback = { frame, stop: end };
  next();
}

/* ---------- The storyboard ---------- */
function render() {
  const f = film();
  closeTitle(); $("#title-text").textContent = f.title;
  $("#idea").value = f.idea;
  $("#rewrite-btn").hidden = !f.scenes.length;
  $("#empty").hidden = !!f.scenes.length;
  paintSettings(); renderCast(); renderPics(); renderBoard(); renderReel(); renderFinal();
}

function renderBoard() {
  const f = film();
  if (!f || $("#shots").getAttribute("aria-busy") === "true") return;
  $("#board-meta").textContent = f.scenes.length ? `${count(f.scenes.length)}, ${fmt(total(f.scenes))}, ${modelText(f)}` : "";
  renderGo();
  const ul = $("#shots");
  ul.innerHTML = "";
  f.scenes.forEach((s, i) => ul.append(shotCard(s, i)));
  if (f.scenes.length) {
    const li = document.createElement("li");
    li.className = "shot--add";
    li.innerHTML = `<button type="button"><svg class="i" aria-hidden="true"><use href="#i-plus"/></svg>Add a clip</button>`;
    li.firstChild.addEventListener("click", openQuick);
    ul.append(li);
  }
  if ($("#shot-dialog").open) paintSheet();
}

function shotCard(s, i) {
  const li = $("#shot-tpl").content.firstElementChild.cloneNode(true);
  li.dataset.id = s.id;
  $(".shot__title", li).textContent = s.title;
  $(".shot__time", li).textContent = `${s.dur} s${s.madeWith && s.clip === "done" ? `, ${s.madeWith === "muse" ? "Muse" : "H3"}` : ""}${s.changed ? ", edited" : ""}`;
  $(".shot__line", li).textContent = s.lines.length ? `${s.lines[0].who}: “${s.lines[0].text}”` : s.shot;
  s.face = film().cast.find((c) => c.name === s.lines[0]?.who)?.portrait;
  paintFrame($("[data-frame]", li), s);
  $(".shot__open", li).setAttribute("aria-label", `${s.clip === "done" ? "Watch" : "Open"} ${s.title}`);
  $(".shot__open", li).addEventListener("click", () => openSheet(s.id, s.clip === "done"));
  // One next step per card: make the clip, then watch it.
  const next = $(".shot__next", li);
  if (s.clip === "busy") {
    next.textContent = "Rendering"; next.disabled = true; next.setAttribute("aria-busy", "true");
  } else if (s.clip !== "done") {
    next.textContent = `${s.clip === "error" ? "Try again" : "Generate clip"}, ${money(clipCost(s.dur, engineOf(s)))}`;
    next.addEventListener("click", () => runTask(s));
  } else {
    next.textContent = "Edit or remake";
    next.addEventListener("click", () => { openSheet(s.id); $("#sd-shot").focus(); });
  }
  return li;
}

/* ---------- The scene sheet ---------- */
let sheetId = null, sheetEngine = "turbo"; // the sheet can make one clip with the other model
const sheetScene = () => film().scenes.find((s) => s.id === sheetId);
function openSheet(id, autoplay = false) {
  sheetId = id; sheetEngine = engineOf(sheetScene());
  paintSheet(true);
  $("#shot-dialog").showModal();
  const vid = $("#sd-frame video");
  if (autoplay && vid?.controls) { vid.currentTime = 0; vid.play().catch(() => {}); }
  else if (autoplay) play($("#sd-frame"), [sheetScene()], $("#sd-play"));
}
function paintSheet(full = false) {
  const s = sheetScene();
  if (!s) return $("#shot-dialog").close();
  $("#sd-title").textContent = s.title;
  $("#sd-time").textContent = `${fmt(s.start)} to ${fmt(s.start + s.dur)}`;
  if (full) {
    $("#sd-shot").value = s.shot;
    const lens = [...new Set([...CLIP_LENGTHS, s.dur])].sort((a, b) => a - b);
    $("#sd-len").replaceChildren(...lens.map((n) => new Option(n > 15 ? `${n} s, Muse only` : `${n} s`, n, false, n === s.dur)));
    paintLines(s); paintPics($('[data-pics="sd-shot"]'));
  }
  const own = s.clip === "done" && ownSound(s); // these play with the browser's own controls
  if (playback?.frame !== $("#sd-frame")) paintFrame($("#sd-frame"), s, { controls: own });
  $("#sd-play").hidden = own || s.clip !== "done"; $("#sd-prev").hidden = !s.prev || s.clip === "busy";
  $("#sd-len").disabled = $("#sd-del").disabled = s.clip === "busy";
  const row = $("#sd-clip"), state = $(".task__state", row), btn = $('[data-act="clip"]', row), cost = money(clipCost(s.dur, sheetEngine));
  $$('input[name="sd-engine"]').forEach((r) => {
    r.checked = r.value === sheetEngine;
    r.disabled = s.clip === "busy" || (r.value === "turbo" && s.dur > 15);
    r.nextElementSibling.textContent = r.disabled && s.dur > 15 ? `${ENGINE_NAME[r.value]}, up to 15 s` : `${ENGINE_NAME[r.value]}, ${money(clipCost(s.dur, r.value))}`;
  });
  row.dataset.state = s.clip; state.dataset.tone = s.err && s.clip === "done" ? "error" : s.clip;
  state.textContent = { none: s.shot.trim() ? `Not made yet. About ${cost}.` : "Write the prompt, then generate the clip.", busy: "Rendering", done: s.err ? `The remake failed: ${s.err} Your last take is still here.` : s.changed ? "You changed this clip since it was made. The old one stays until the new one is ready." : `${s.madeWith ? `Made with ${ENGINE_NAME[s.madeWith]}.` : "Ready."} Change the prompt or a line, then remake it.`, error: `Failed: ${s.err || "try again"}` }[s.clip];
  btn.textContent = { none: `Generate clip, ${cost}`, busy: "Rendering", done: `${s.changed ? "Remake with your changes" : "Remake clip"}, ${cost}`, error: "Try again" }[s.clip];
  btn.disabled = s.clip === "busy" || !s.shot.trim();
  if (s.clip === "busy") btn.setAttribute("aria-busy", "true"); else btn.removeAttribute("aria-busy");
}
/* ---------- Adding, resizing and deleting clips ---------- */
function retime(f) { f.scenes.reduce((t, s) => { s.start = t; return t + s.dur; }, 0); }
// The + after the last clip: a small window, and nothing joins the movie until Generate is pressed
let quickFilm = null;
function openQuick() {
  const f = film();
  if (writing) return toast("The script is still being written. Add a clip when it’s done.");
  if (f.scenes.length >= 60) return toast("One movie can have 60 clips.");
  if (quickFilm !== f.id) { // a prompt you didn't generate waits here until you change film
    quickFilm = f.id; $("#qc-shot").value = ""; $("#qc-engine").value = filmEngine(f); paintQuick(f.sceneLen || 10);
  }
  paintQuick(); paintPics($('[data-pics="qc-shot"]'));
  $("#quick-dialog").showModal(); $("#qc-shot").focus();
}
function paintQuick(want = Number($("#qc-len").value)) {
  const e = $("#qc-engine").value, dur = Math.min(want, LONGEST[e]);
  $("#qc-len").replaceChildren(...CLIP_LENGTHS.filter((n) => n <= LONGEST[e]).map((n) => new Option(`${n} s`, n, false, n === dur)));
  $("#qc-go").textContent = `Generate clip, ${money(clipCost(dur, e))}`;
}
$("#qc-engine").addEventListener("change", () => paintQuick());
$("#qc-len").addEventListener("change", () => paintQuick());
$("#quick-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = film(), shot = $("#qc-shot").value.trim();
  if (!shot) return;
  if (uploading) return toast("Your pictures are still uploading. Try again in a moment.");
  let n = f.scenes.length + 1;
  while (f.scenes.some((s) => s.title === `Clip ${n}`)) n++;
  const s = { id: crypto.randomUUID(), title: `Clip ${n}`, shot, who: [], lines: [], dur: Number($("#qc-len").value), clip: "none" };
  f.scenes.push(s); retime(f); save();
  $("#qc-shot").value = ""; $("#quick-dialog").close();
  render(); runTask(s, $("#qc-engine").value);
  $(`.shot[data-id="${s.id}"]`).scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "center" });
});
function dropClip(s) {
  const f = film();
  f.scenes = f.scenes.filter((x) => x !== s); retime(f);
  if (s.clipUrl) f.movie = null;
  save(); render();
}
$("#sd-del").addEventListener("click", () => {
  const s = sheetScene();
  if ((s.clipUrl || s.shot.trim()) && !confirm(`Delete "${s.title}"? Its prompt and video leave this movie. This can't be undone.`)) return;
  dropClip(s); // the window closes itself once its clip is gone
});
$("#sd-len").addEventListener("change", (e) => {
  const s = sheetScene();
  s.dur = Number(e.target.value);
  if (s.dur > 15) sheetEngine = "muse";
  retime(film()); edited(s); paintSheet(); renderReel();
});
$("#shot-dialog").addEventListener("close", () => { if (playback?.frame === $("#sd-frame")) stopPlayback(); $("#sd-frame video")?.pause(); renderBoard(); });
$("#sd-play").addEventListener("click", () => (playback?.frame === $("#sd-frame") ? stopPlayback() : play($("#sd-frame"), [sheetScene()], $("#sd-play"))));
$('#sd-clip [data-act="clip"]').addEventListener("click", () => runTask(sheetScene(), sheetEngine));
$$('input[name="sd-engine"]').forEach((r) => r.addEventListener("change", () => { sheetEngine = r.value; paintSheet(); }));
$("#sd-shot").addEventListener("input", (e) => { const s = sheetScene(); s.shot = e.target.value; edited(s); paintSheet(); });
// Who says what: change the words or the speaker, add a line, or take one out
function paintLines(s) {
  const ul = $("#sd-lines"), names = [...new Set([...film().cast.map((c) => c.name), ...s.lines.map((l) => l.who)])];
  ul.innerHTML = "";
  s.lines.forEach((l, n) => {
    const li = document.createElement("li");
    li.className = "line";
    li.innerHTML = `<select aria-label="Who speaks"></select><button class="line__x" type="button"><svg class="i" aria-hidden="true"><use href="#i-close"/></svg></button><textarea rows="1" maxlength="1000" aria-label="What they say"></textarea>`;
    const [who, x, text] = li.children;
    who.replaceChildren(...names.map((name) => new Option(name, name, false, name === l.who)));
    text.value = l.text;
    const change = () => { edited(s); paintSheet(); };
    who.addEventListener("change", () => { l.who = who.value; change(); });
    text.addEventListener("input", () => { l.text = text.value; change(); });
    x.setAttribute("aria-label", `Remove line ${n + 1}`);
    x.addEventListener("click", () => { s.lines.splice(n, 1); change(); paintLines(s); $("#sd-line-add").focus(); });
    ul.append(li);
  });
  $("#sd-said").hidden = !/["“][^"”]{2,}["”]/.test(s.shot);
  $("#sd-line-add").hidden = !names.length || s.lines.length >= 12;
}
$("#sd-line-add").addEventListener("click", () => {
  const s = sheetScene();
  s.lines.push({ who: s.lines.at(-1)?.who || s.who?.[0] || film().cast[0].name, text: "" });
  paintLines(s); $("#sd-lines li:last-child textarea").focus();
});

const take = ({ clipUrl, madeWith, clipQuality, lipsync }) => ({ clipUrl, madeWith, clipQuality, lipsync });
$("#sd-prev").addEventListener("click", () => {
  const s = sheetScene(), now = take(s);
  Object.assign(s, s.prev, { prev: now, clip: "done" }); delete s.err;
  film().movie = null;
  save(); renderBoard(); renderReel(); renderFinal();
});

/* ---------- Making clips: from the pictures of the place and the people in it ---------- */
async function runTask(s, engine = s && engineOf(s)) {
  const f = film();
  if (!s || s.clip === "busy") return;
  if (!s.shot.trim()) return toast("Write what happens in this clip first.");
  const had = s.clipUrl ? take(s) : null, wasChanged = s.changed;
  s.clip = "busy"; delete s.err; delete s.still; delete s.changed;
  renderBoard(); renderReel();
  const onProgress = (p, j) => {
    if (j?.keyframe && s.still !== j.keyframe) { s.still = j.keyframe; renderBoard(); } // the clip's still, while it animates
    setReel(s.id, p);
    const card = $(`.shot[data-id="${s.id}"] [data-frame]`);
    if (card) setBar(card, p);
    if (sheetId === s.id) setBar($("#sd-frame"), p);
  };
  try {
    await ensurePictures(f, s);
    const url = (await api.makeClip(s, onProgress, f.look, {
      engine, resolution: f.res || "768P", lines: s.lines.filter((l) => l.text.trim()), who: s.who || [], place: placeOf(f, s) || null, images: f.images || [],
      cast: f.cast.map((c) => ({ name: c.name, look: c.photo && c.portrait ? "" : c.look || "", sound: c.sound || {}, portrait: c.portrait || "" })),
    })).url;
    if (had) s.prev = had;
    s.clipUrl = url; s.lipsync = false; s.clipQuality = "h3"; s.madeWith = engine; // "h3" here means: carries its own sound
    f.movie = null; // anything new makes the built movie out of date
    s.clip = "done";
  } catch (err) {
    s.clip = had ? "done" : "error"; s.err = err.message; // a failed remake leaves the clip you had
    if (had && wasChanged) s.changed = true;
    if (had) toast(`${s.title} wasn't remade: ${err.message}`);
  }
  save(); renderBoard(); renderReel(); renderFinal();
}

async function makeAll(todo) {
  const f = film();
  if (!api.demo && !confirm(`Generate ${todo.length === 1 ? "this clip" : `${todo.length} clips`} with ${modelText(f)}? About ${money(costOf(todo, f))} on fal.ai.`)) return;
  batchRunning = true; batchStop = false; renderBoard();
  for (const s of todo) {
    if (film() !== f || batchStop) break;
    if (f.scenes.includes(s)) await runTask(s); // it may have been deleted meanwhile
  }
  const stopped = batchStop;
  batchRunning = batchStop = false; renderBoard();
  const left = f.scenes.filter((s) => s.clip !== "done").length;
  toast(stopped ? `Stopped. ${count(left)} left.` : left ? `${count(left)} still to make. Check any marked failed.` : f.scenes.length === 1 ? "Your clip is ready." : "Every clip is ready. Join them into one movie when you like.");
}

/* ---------- Timeline and the movie ---------- */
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
  const done = f.scenes.filter((s) => s.clip === "done"), all = done.length === f.scenes.length;
  $("#reel").hidden = !f.scenes.length;
  $("#reel-meta").textContent = all ? `${done.length === 1 ? "Clip" : `All ${done.length} clips`} ready, ${fmt(total(done))}` : `${done.length} of ${f.scenes.length} clip${f.scenes.length === 1 ? "" : "s"} ready, ${fmt(total(done))} of ${fmt(total(f.scenes))}`;
  // Join at any point: what's ready becomes one video, and you can join again when there's more
  const btn = $("#export-btn");
  btn.textContent = building ? "Joining the clips" : f.movie ? "Watch the movie" : all ? "Join into one movie" : done.length > 1 ? `Join the ${done.length} ready clips` : "Join into one movie";
  btn.disabled = building || (!f.movie && done.length < Math.min(2, f.scenes.length));
  renderGo();
}
function setReel(id, p) { const el = $(`.reel__span[data-id="${id}"]`); if (el) el.style.setProperty("--fill", p); }

function renderFinal() {
  const f = film();
  $("#final").hidden = !f.movie;
  if (!f.movie) return;
  $("#final-meta").textContent = `${f.movie.count && f.movie.count < f.scenes.length ? `${f.movie.count} of ${f.scenes.length} clips so far` : `${count(f.scenes.length)}, ${fmt(total(f.scenes))}`}, joined ${new Date(f.movie.builtAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`;
  const frame = $("#final-frame");
  if (!$(".frame__label", frame)) frame.append(Object.assign(document.createElement("span"), { className: "frame__label" }));
  paintFrame(frame, { title: f.title, clip: "done", clipUrl: f.movie.url }, { controls: true });
  $("#download-btn").disabled = !f.movie.url;
  $("#download-hint").textContent = f.movie.url ? "" : "In demo mode there's no file to download. With the server connected, this saves the MP4.";
}
let building = false;
async function exportMovie() {
  const f = film();
  if (!f.movie) {
    building = true; renderReel();
    try { f.movie = { ...(await api.buildMovie(f, (p) => { $("#export-btn").textContent = `Joining the clips, ${Math.round(p * 100)}%`; })), count: f.scenes.filter((s) => s.clip === "done").length, builtAt: Date.now() }; save(); }
    catch (err) { toast(`The movie didn't build: ${err.message}`); }
    building = false;
    renderReel(); renderFinal();
  }
  if (f.movie) $("#final").scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "start" });
}
$("#export-btn").addEventListener("click", exportMovie);
$("#download-btn").addEventListener("click", () => {
  const f = film(), u = f.movie?.url;
  if (u) Object.assign(document.createElement("a"), { href: u, download: `${f.title}.mp4` }).click();
});

/* ---------- Pictures: images on their own ---------- */
const RATIO = { wide: 16 / 9, square: 1, tall: 9 / 16 };
let pictures = [], drawing = [], picOpen = null, listed = false;
// Made with this page's own model from these exact words; a different six each visit
const SAMPLES = [
  ["market", "wide", "A flower seller on a wooden boat piled with pink lotus at a floating market, soft dawn mist over the water, 35mm photo"],
  ["fox", "wide", "A red fox asleep in fresh snow under a pine tree, snowflakes on its fur, blue early light, wildlife photo"],
  ["house", "wide", "A small glass house on a mossy cliff above a grey sea, warm lamps on inside, dusk, architecture photo"],
  ["perfume", "square", "A green glass perfume bottle on wet black stone with one fern leaf, hard side light, product photo"],
  ["ramen", "square", "A bowl of ramen seen from above on a dark blue table, steam rising, a soft egg and spring onions, food photo"],
  ["paper", "square", "A paper cut-out city at night with layered blue paper hills and a round yellow moon, handmade illustration"],
  ["dancer", "tall", "A dancer in a flowing cobalt blue dress mid-leap against a plain red wall, sharp midday sun, fashion photo"],
  ["elder", "tall", "Portrait of an elderly Yoruba man in an embroidered white agbada and cap, laughing, soft window light, dark green wall"],
  ["astronaut", "tall", "An astronaut watering a tomato plant inside a small greenhouse on the moon, storybook gouache painting"],
];
function renderSamples() {
  if ($("#samples").children.length) return;
  const mix = (a) => a.map((x) => [Math.random(), x]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
  const by = ["wide", "square", "tall"].map((s) => mix(SAMPLES.filter((x) => x[1] === s)));
  // one of each shape in each half, so any row is the same height; a phone shows the first half
  [0, 1].flatMap((n) => mix(by.map((x) => x[n]))).forEach(([key, shape, words]) => {
    const li = document.createElement("li"), b = document.createElement("button"), box = $("#pic-idea");
    li.style.setProperty("--ratio", RATIO[shape]);
    b.type = "button"; b.title = words; b.setAttribute("aria-label", `Start from: ${words}`);
    b.append(Object.assign(document.createElement("img"), { src: `assets/pic-${key}.jpg`, alt: "" }));
    b.addEventListener("click", () => {
      if (box.value.trim() && !SAMPLES.some((s) => s[2] === box.value) && !confirm("Replace what you wrote with this picture's words?")) return;
      box.value = words; $("#pic-shape").value = shape; box.dispatchEvent(new Event("input")); box.focus();
    });
    li.append(b); $("#samples").append(li);
  });
}
async function renderPictures() {
  renderSamples(); renderPics(); picCost(); paintWall();
  try { pictures = await api.listPictures(); listed = true; } catch (err) { toast(`Couldn't load your pictures: ${err.message}`); }
  paintWall();
}
// From words it costs under a cent; copying what's in your pictures takes the 4 cent model
const picCost = () => ($("#pic-cost").textContent = [...named($("#pic-idea").value)].some((n) => pad.images.some((i) => i.name === n)) ? "4¢ a picture" : "Under 1¢ a picture");
function paintWall() {
  $("#wallbox").hidden = listed && !pictures.length && !drawing.length;
  $("#wall").replaceChildren(...drawing.map((d) => {
    const li = Object.assign(document.createElement("li"), { className: "wall__one shimmer" });
    li.style.setProperty("--ratio", RATIO[d.shape]); li.setAttribute("aria-label", "Generating a picture");
    return li;
  }), ...pictures.map((p) => {
    const li = document.createElement("li"), b = document.createElement("button");
    li.className = "wall__one"; li.style.setProperty("--ratio", RATIO[p.shape]);
    b.type = "button"; b.setAttribute("aria-label", `Open picture: ${p.prompt.slice(0, 80)}`);
    b.append(Object.assign(document.createElement("img"), { src: p.url, alt: "", loading: "lazy" }));
    b.addEventListener("click", () => {
      picOpen = p;
      $("#pv-prompt").textContent = p.prompt;
      $("#pv-pic").replaceChildren(Object.assign(document.createElement("img"), { src: p.url, alt: p.prompt }));
      $("#pv-use").textContent = `Use in “${film().title}”`;
      $("#pic-dialog").showModal();
    });
    li.append(b);
    return li;
  }));
}
$("#pic-idea").addEventListener("input", picCost);
$("#pic-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const prompt = $("#pic-idea").value.trim(), shape = $("#pic-shape").value, d = { shape }, error = $("#pic-error");
  if (!prompt) return;
  if (uploading) return toast("Your pictures are still uploading. Try again in a moment.");
  error.hidden = true; drawing.unshift(d); paintWall();
  let p = null;
  try { p = await api.makePicture({ prompt, shape, images: pad.images }); }
  catch (err) { error.hidden = false; error.dataset.tone = "error"; error.textContent = `The picture didn't come out: ${err.message}`; }
  drawing = drawing.filter((x) => x !== d);
  if (p && !pictures.some((x) => x.id === p.id)) pictures.unshift(p);
  paintWall();
});
$("#pv-save").addEventListener("click", () => Object.assign(document.createElement("a"), { href: picOpen.url, download: `picture-${picOpen.id.slice(0, 6)}.png` }).click());
$("#pv-use").addEventListener("click", () => {
  const f = film();
  if ((f.images || []).length >= MOST_REFS) return toast(`“${f.title}” already has ${MOST_REFS} references. Remove one first.`);
  const name = addRef(f, "image", picOpen.url, "From Pictures");
  $("#pic-dialog").close();
  toast(`Added to “${f.title}” as @${name}. Write @${name} in any of its prompts to use it.`);
});
$("#pv-del").addEventListener("click", async () => {
  if (!confirm("Delete this picture? This can't be undone.")) return;
  try { await api.deletePicture(picOpen.id); } catch (err) { return toast(`Couldn't delete it: ${err.message}`); }
  pictures = pictures.filter((p) => p !== picOpen);
  $("#pic-dialog").close(); paintWall();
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
  films.forEach((f) => f.scenes.forEach((s) => { if (s.clip === "busy") s.clip = s.clipUrl ? "done" : "none"; }));
  store.films = films.length ? films : [blankFilm()];
  let last = null;
  try { last = localStorage.getItem(CURRENT); } catch {}
  store.current = store.films.some((f) => f.id === last) ? last : store.films[0].id;
  // Locations used to be picked beside the prompt; now the prompt says where the clip happens.
  films.forEach((f) => f.scenes.forEach((s) => {
    const p = f.places?.find((x) => x.name === s.place);
    if (p?.look && !s.shot.includes(p.look)) s.shot += `\nSetting: ${p.name}, ${p.inside ? "indoors" : "outdoors"}. ${p.look}`;
    delete s.place;
  }));
  // Signing in lands on Home; reloading stays where you were.
  let view = null;
  try { view = sessionStorage.getItem("moviegen:view"); } catch {}
  showView(VIEWS[view] ? view : "home");
});
