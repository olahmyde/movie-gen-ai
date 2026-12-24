"""MovieGenAI server: serves the studio and a small JSON API behind a password.

No GPU: every model runs on fal.ai, paid per use, with one key (the FAL_KEY secret).
Scripts come from a language model, faces and places from Z-Image Turbo, and clips, with
their voices and sound, from MiniMax H3 or Meta's Muse Video 2.

    python app.py adduser you@example.com     # set a password (asks for it)
    python app.py                             # serve on :8000
"""
import getpass, hashlib, hmac, io, json, math, os, queue, re, secrets, shutil, subprocess, sys, threading, time, uuid
import urllib.request
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, RedirectResponse

ROOT = Path(__file__).resolve().parent.parent          # the repo: front-end files live here
DATA = Path(os.environ.get("MOVIEGEN_DATA", "/workspace/moviegen"))
FILES = DATA / "files"
USERS = DATA / "users.json"
FAL_KEY = os.environ.get("FAL_KEY", "").strip()  # from a Runpod secret, never committed
# Both make picture, voices and sound together. H3 animates a still we draw first; Muse takes the pictures of the
# characters and the place directly. Prices are in app.js.
FAL_MODELS = {"turbo": "minimax/h3-max-turbo/image-to-video", "muse": "meta/muse-video-2"}
MAX_SECONDS = {"turbo": 15, "muse": 30}
LLM = os.environ.get("MOVIEGEN_LLM", "anthropic/claude-haiku-5.5")  # through fal.ai's any-llm, $0.001 a request
IDLE_STOP_MIN = int(os.environ.get("MOVIEGEN_IDLE_STOP_MIN", "30"))
FAKE = os.environ.get("MOVIEGEN_FAKE") == "1"           # local testing without fal.ai
FILES.mkdir(parents=True, exist_ok=True)

# The voices films were cast with before H3 spoke the lines: id -> (name, gender, age), with the
# accent from the id. The studio turns an old cast's voice into words for H3.
KOKORO = {
    "af_heart": ("Heart", "woman", "adult"), "af_alloy": ("Alloy", "woman", "adult"), "af_aoede": ("Aoede", "woman", "adult"),
    "af_bella": ("Bella", "woman", "young"), "af_jessica": ("Jessica", "woman", "young"), "af_kore": ("Kore", "woman", "adult"),
    "af_nicole": ("Nicole", "woman", "young"), "af_nova": ("Nova", "woman", "adult"), "af_river": ("River", "woman", "adult"),
    "af_sarah": ("Sarah", "woman", "adult"), "af_sky": ("Sky", "woman", "young"),
    "am_adam": ("Adam", "man", "adult"), "am_echo": ("Echo", "man", "adult"), "am_eric": ("Eric", "man", "adult"),
    "am_fenrir": ("Fenrir", "man", "adult"), "am_liam": ("Liam", "man", "young"), "am_michael": ("Michael", "man", "adult"),
    "am_onyx": ("Onyx", "man", "older"), "am_puck": ("Puck", "man", "young"), "am_santa": ("Santa", "man", "older"),
    "bf_alice": ("Alice", "woman", "adult"), "bf_emma": ("Emma", "woman", "adult"), "bf_isabella": ("Isabella", "woman", "young"),
    "bf_lily": ("Lily", "woman", "young"), "bm_daniel": ("Daniel", "man", "older"), "bm_fable": ("Fable", "man", "young"),
    "bm_george": ("George", "man", "older"), "bm_lewis": ("Lewis", "man", "adult"),
}
def voices():
    return [{"id": f"kokoro:{k}", "name": n, "gender": g, "age": a, "accent": "American" if k[0] == "a" else "British"}
            for k, (n, g, a) in KOKORO.items()]


def hash_pw(pw, salt=None):
    salt = salt or secrets.token_hex(16)
    return salt, hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt), 300_000).hex()

def load_users():
    try:
        return json.loads(USERS.read_text())
    except FileNotFoundError:
        return {}

SHORTEST = 10
USERS_LOCK = threading.Lock()

def change_users(change):
    """change(users) edits the logins in place; the file is replaced whole, so it is never half written."""
    with USERS_LOCK:
        users = load_users()
        change(users)
        tmp = USERS.with_suffix(".tmp")
        tmp.touch(0o600)
        tmp.write_text(json.dumps(users, indent=2))
        tmp.replace(USERS)

def set_pw(email, pw):
    salt, h = hash_pw(pw)
    change_users(lambda users: users.update({email: {"salt": salt, "hash": h}}))  # an existing login keeps its position

def owner():
    """The first login ever made runs the studio: only it adds and removes people."""
    return next(iter(load_users()), None)

def sign_out_all(email, keep=None):
    for t in [t for t, e in list(SESSIONS.items()) if e == email and t != keep]:
        SESSIONS.pop(t, None)

def check_pw(email, pw):
    u = load_users().get(email.lower())
    if not u:
        hash_pw(pw)  # same work either way, so timing doesn't reveal which emails exist
        return False
    return hmac.compare_digest(hash_pw(pw, u["salt"])[1], u["hash"])

SESSIONS = {}          # token -> email; in memory, so a restart signs everyone out
FAILS = {}             # ip -> (count, first_fail_time)
last_activity = time.time()

def user(request: Request):
    email = SESSIONS.get(request.cookies.get("mg_session", ""))
    if not email:
        raise HTTPException(401, "Sign in first.")
    global last_activity
    last_activity = time.time()
    return email


# ---------- the GPU queue ----------

# Two lanes: voices are small enough to run beside a video render, so a voice sample never
# waits behind a 2-minute clip. Scripts, clips and movie builds share the heavy lane.
JOBS = {}
LANES = {"heavy": queue.PriorityQueue()}
SEQ = iter(range(10**12))  # keeps first-come order within a priority

def submit(kind, fn, priority=0):
    """priority 0 is a person waiting; 1 is background warm-up, which always yields to people."""
    job = {"id": uuid.uuid4().hex[:12], "kind": kind, "state": "queued", "progress": 0.0, "result": None, "error": None, "done": threading.Event()}
    JOBS[job["id"]] = job
    LANES["heavy"].put((priority, next(SEQ), job, fn))
    return job

def worker(lane):
    while True:
        _, _, job, fn = LANES[lane].get()
        job["state"] = "busy"
        try:
            job["result"] = fn(job)
            job["state"], job["progress"] = "done", 1.0
        except Exception as e:  # the message goes back to the screen, so keep it human
            job["state"], job["error"] = "error", str(e) or e.__class__.__name__
        job["done"].set()

def run_now(kind, fn, timeout=900):
    job = submit(kind, fn)
    if not job["done"].wait(timeout):
        raise HTTPException(504, "The GPU is still busy with an earlier job. Try again in a minute.")
    if job["state"] == "error":
        raise HTTPException(500, job["error"])
    return job["result"]

def fal_run(model, body, job=None, span=(0, 1), expected_s=60):
    """Run one fal.ai model through its queue and return its result, reporting time-based progress within span."""
    if not FAL_KEY:
        raise RuntimeError("The studio needs its fal.ai key. Add it as the fal_key secret in Runpod and connect it to the pod.")
    def call(url, data=None):
        req = urllib.request.Request(url, data=json.dumps(data).encode() if data else None, method="POST" if data else "GET",
                                     headers={"Authorization": f"Key {FAL_KEY}", "Content-Type": "application/json"})
        for left in (range(5, -1, -1) if data is None else (0,)):  # only checks are retried: sending the job again would pay twice
            try:
                with urllib.request.urlopen(req, timeout=120) as r:
                    return json.load(r)
            except urllib.error.HTTPError as e:
                if left and (e.code >= 500 or e.code == 429):
                    time.sleep(3)
                    continue
                detail = e.read().decode(errors="replace")
                print("fal error:", model, e.code, detail[:600], flush=True)
                try:  # fal says what's wrong in detail[].msg
                    d = json.loads(detail)["detail"]
                    detail = d if isinstance(d, str) else " ".join(x["msg"] for x in d)
                except (ValueError, KeyError, TypeError):
                    pass
                raise RuntimeError("fal.ai turned this down: " + ("the key is wrong or out of credit." if e.code in (401, 403) else detail[:300]))
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                if not left:
                    raise RuntimeError("The studio couldn't reach fal.ai. Try again in a minute.")
                time.sleep(3)
    q = call(f"https://queue.fal.run/{model}", body)
    t0 = time.time()
    while True:
        time.sleep(1.5)
        if job is not None:
            job["progress"] = span[0] + (span[1] - span[0]) * min(0.95, (time.time() - t0) / expected_s)
        if call(q["status_url"]).get("status") == "COMPLETED":
            return call(q["response_url"])
        if time.time() - t0 > 1200:
            raise RuntimeError("fal.ai took over 20 minutes on this. Try again.")

def download(url, suffix):
    out = FILES / f"{uuid.uuid4().hex}{suffix}"
    with urllib.request.urlopen(url, timeout=300) as r, open(out, "wb") as f:
        shutil.copyfileobj(r, f)
    return out

PLACES_SCHEMA = {"type": "array", "items": {"type": "object", "required": ["name", "inside", "look"], "properties": {
    "name": {"type": "string"}, "inside": {"type": "boolean"}, "look": {"type": "string"}}}}
CAST_SCHEMA = {"type": "array", "items": {"type": "object", "required": ["name", "look", "gender", "age", "accent"], "properties": {
    "name": {"type": "string"}, "look": {"type": "string"}, "gender": {"type": "string", "enum": ["woman", "man"]},
    "age": {"type": "string", "enum": ["child", "young", "adult", "older"]}, "accent": {"type": "string"}}}}
PLACES_HOW = ("List every place the film uses, as few as the story needs. The inside and the outside of a building are two places. "
              "For each give a short name, whether it is inside, and a one-line look that never changes: size, walls or surroundings, "
              "windows, furniture and where it stands, materials and colours; no people, weather or time of day. ")
WHO_HOW = ("For each scene give its place, by exact name, and who: the full name of every cast member on camera, including when the shot "
           "only says \"the couple\" or \"they\". ")
SCRIPT_SCHEMA = {
    "type": "object", "required": ["title", "cast", "places", "scenes"],
    "properties": {
        "title": {"type": "string"},
        "everywhere": {"type": "array", "items": {"type": "string"}},
        "cast": CAST_SCHEMA,
        "places": PLACES_SCHEMA,
        "scenes": {"type": "array", "items": {"type": "object", "required": ["number", "title", "place", "who", "shot", "lines"], "properties": {
            "number": {"type": "integer"}, "first": {"type": "string"}, "title": {"type": "string"}, "place": {"type": "string"}, "who": {"type": "array", "items": {"type": "string"}}, "shot": {"type": "string"},
            "lines": {"type": "array", "items": {"type": "object", "required": ["who", "text"], "properties": {"who": {"type": "string"}, "text": {"type": "string"}}}},
        }}},
    },
}

def ask_json(role, schema, prompt, temperature=0.8):
    system = f"{role} Answer with one JSON object and nothing else, matching this JSON schema: {json.dumps(schema)}"
    for left in (2, 1, 0):
        text = fal_run("fal-ai/any-llm", {"model": LLM, "system_prompt": system, "prompt": prompt, "temperature": temperature, "max_tokens": 32000})["output"] or ""
        try:
            return json.loads(text[text.index("{"):text.rindex("}") + 1], strict=False)  # models sometimes wrap JSON in a code fence
        except ValueError:  # now and then a quote in the dialogue breaks the JSON; asking again (a tenth of a cent) fixes it
            print("script came back broken:", repr(text[-200:]), flush=True)
    raise RuntimeError("The script writer's answer was garbled three times. Try again.")

as_cast = lambda c: {"name": c["name"], "look": c.get("look", ""),
                     "sound": {"gender": c.get("gender", ""), "age": c.get("age", ""), "accent": c.get("accent", ""), "notes": ""}}
as_place = lambda p: {"name": p["name"], "inside": bool(p.get("inside")), "look": p.get("look", "")}

def sentences(text):
    """The writer's text in pieces that join back into exactly the same text."""
    return [p for p in re.findall(r'.+?(?:[.!?]+["”’)]*\s+|\n+|$)', text, re.S) if p]

HEADING = re.compile(r"[\s#*\[(]*(?i:(scene|clip|part))\s*#?(\d{1,3})\b(?=\s*(?:[^\w\s]|$)|\s+[A-Z])[\s:.,)\]*–—-]*")

def marked(parts):
    """Where the writer marked the cuts themselves ("Scene 1", "Clip 2:"): the pieces those lines start, or nothing."""
    for word in ("clip", "scene", "part"):
        found = [(i, int(m[2])) for i, p in enumerate(parts) if (i == 0 or parts[i - 1].endswith("\n")) and (m := HEADING.match(p)) and m[1].lower() == word]
        if len(found) > 1 and [n for _, n in found] == list(range(found[0][1], found[0][1] + len(found))):
            return [i for i, _ in found]
    return []

plain = lambda t: " ".join(re.findall(r"\w+", str(t).lower()))

def begins(parts, quotes):
    """The number of the sentence each scene starts with, from its first words; None where they aren't in the text. Quoted, because the script model miscounts."""
    out, at = [], 0
    for q in map(plain, quotes):
        hit = next((i for i in range(at, len(parts)) if q and (p := plain(parts[i])) and (p.startswith(q) or q.startswith(p + " "))), None)
        out.append(None if hit is None else hit + 1)
        at = at if hit is None else hit + 1
    return out

def own_words(idea, starts, everywhere=(), marks=()):
    """Cuts the idea into scenes where the script (or the writer's own marks) says each one starts. Nothing is lost: every sentence is in
    exactly one scene, except those said for the whole film ("no subtitles"), which every scene gets."""
    parts, n = sentences(idea), len(starts)
    if len(parts) < n:
        return None
    if marks:
        at = list(marks)
        rules = set(range(at[0]))  # what comes before the first mark is about the whole film
        parts = [HEADING.sub("", p, count=1) if i in marks else p for i, p in enumerate(parts)]
    else:
        at, rules = [0], set()
        for i, s in enumerate(starts[1:], 1):  # always forward, with at least one sentence left for each scene after it
            guess = at[-1] + (len(parts) - at[-1]) // (n - i + 1)  # an even share, when we don't know
            at.append(min(max(int(s) - 1 if s else guess, at[-1] + 1), len(parts) - (n - i)))
    spans = [range(a, b) for a, b in zip(at, at[1:] + [len(parts)])]
    said = {plain(p) for e in everywhere for p in sentences(str(e))} - {""}
    more = rules | {i for i, p in enumerate(parts) if plain(p) in said}
    if all(any(i not in more and parts[i].strip() for i in span) for span in spans):  # unless that would leave a scene with nothing of its own
        rules = more
    return ["".join(parts[i] for i in sorted(rules | set(span))).strip() for span in spans]

def keep_references(idea, film):
    """What the writer said about a reference holds in every scene, even where the script model forgot it."""
    for said, picture in re.findall(r"([^.!?\n]{2,60}?)\s+is\s+(?:exactly\s+|shown in\s+|in\s+|from\s+)?@?(image ?\d{1,2})\b", idea, re.I):
        look = f"exactly as in @{picture.lower().replace(' ', '')}"
        for c in film["cast"]:
            if named(c, said, film["cast"]):
                c["look"] = look
        for p in film["places"]:
            if any(len(w) > 3 and w.lower() in said.lower() for w in p["name"].split()):
                p["look"] = look
    for line in sentences(idea):  # a voice or music is for the whole film, not only the scene it was mentioned in
        sounds = {called(m) for m in MENTION.finditer(line) if m[1].lower() == "audio"}
        if not sounds or len(line) > 200 or not re.search(r"voice|speak|sound(s)? like|music|song|score|background|throughout", line, re.I):
            continue
        about = [c["name"] for c in film["cast"] if named(c, line, film["cast"])]
        for s in film["scenes"]:
            if (not about or set(about) & {*s["who"], *(l["who"] for l in s["lines"])}) and not sounds <= {called(m) for m in MENTION.finditer(s["shot"])}:
                s["shot"] = f"{s['shot']} {line.strip()}"
    return film

def write_script(idea, seconds, look, scene_len=10, cast=(), images=(), own=False):
    n = max(1, math.ceil(seconds / scene_len))    # H3 makes clips of up to 15 s, Muse up to 30
    dur = max(4, min(30, round(seconds / n)))
    parts = sentences(idea)
    marks = marked(parts) if own else []
    if marks:
        n, dur = len(marks), scene_len
        if n > 60:
            raise ValueError(f"That's {n} scenes; one film can have 60. Split it into two films.")
    elif own:
        n = min(n, len(parts))
    if FAKE:
        time.sleep(float(os.environ.get("MOVIEGEN_FAKE_DELAY", "0")))
        out = {"title": idea[:40], "cast": [{"name": "Ada", "look": "woman in her thirties, short dark hair, green coat"}, {"name": "Marcus", "look": "man in his forties, grey beard, navy jacket"}],
               "places": [{"name": "Lighthouse room", "inside": True, "look": "round white room, iron stairs"}],
               "scenes": [{"title": f"Scene {i + 1}", "place": "Lighthouse room", "who": ["Ada"], "shot": idea, "lines": [{"who": "Ada", "text": "Test line."}]} for i in range(n)]}
        for s, shot in zip(out["scenes"], own_words(idea, [i * len(parts) // n + 1 for i in range(n)], (), marks) if own else []):
            s.update(shot=shot, lines=[])
    else:
        detailed = own or len(idea) > 300
        # A long description is filmed in the writer's own words; asked to copy it, the script model cuts it to a fifth
        verbatim = own or len(idea) / n >= 500
        told = "\n".join(p.strip() for p in parts if p.strip()) if verbatim else idea
        prompt = (f"Write a short film of exactly {n} scene{'s' if n > 1 else ''}, each about {dur} seconds on screen. Number them 1 to {n} and write all {n}.\n"
                  f"Idea:\n<<<\n{told}\n>>>\n"
                  + ("The idea is one sentence a line. It is filmed in the writer's own words, so for each scene give first: the line that scene starts with, "
                     "copied word for word, in order, " + (f"exactly these, because the writer marked them: {json.dumps([parts[m].strip() for m in marks])}. " if marks else
                     "scene 1 with the first line, shared out evenly: every scene gets about the same amount of action, and cuts fall where a new beat begins, "
                     "never inside one action or one exchange of dialogue. ")
                     + "In everywhere, copy word for word the lines that hold for the whole film rather than for one moment: rules (\"No subtitles\"), "
                     "the overall style, camera, light or sound, who the characters are and where it all happens. Never put there anything someone does, "
                     "says or that happens at one point in the story; when in doubt, leave it out. Keep shot to one short sentence. " if verbatim else
                     "The idea is detailed: the writer has already decided what happens. Keep all of it, in the writer's own order and words: every action, "
                     "object, gesture, camera move, light and sound goes into the shots, which may be as long as that needs. Put their dialogue in "
                     "lines, word for word. Do not shorten, summarise or replace anything; only divide it between the scenes"
                     + (". " if n > 1 else ", which here is one single scene. ") if detailed else "") +
                  f"Visual look: {look}.\nFor each scene give a short title, a one-paragraph shot description a video model "
                  f"can render (subject, action, setting, camera, light; no dialogue in it), and {'every line the writer wrote, never one they did not' if detailed else f'up to {max(1, dur // 4)} short spoken lines that fit comfortably in {dur} seconds'}. When a scene has a line, its shot must show that character on camera, "
                  f"facing us and speaking it; a scene with nobody speaking has no lines. {'The characters of the idea' if detailed else 'Two to four characters'}, each with a full name (first and last), and lines "
                  f"that call them by that name. Everyone who speaks is in the cast. For each character "
                  f"give a one-line look (age, build, face, hair, clothes) and repeat it word for word whenever they appear in a shot, "
                  f"and their voice: woman or man, child, young, adult or older, and an accent that suits the story. "
                  + (f"The film must use these characters, under exactly these names: {json.dumps(cast)}. Keep every look that is given. " if cast else "")
                  + PLACES_HOW + WHO_HOW
                  + (f"The writer attached pictures or sounds, called {', '.join(images)}. You can't see or hear them, so never guess what they are. "
                     "Wherever the writer uses one of those names, keep it in the shot exactly as written, every time. One exception to the rules about looks: "
                     "when the writer says a picture is a character (\"Maya is image1\") or a place (\"the kitchen is image2\"), that one's look is exactly "
                     "the words \"exactly as in image1\", with the right number, and nothing else, because the picture already shows it. " if images else "")
                  + "Each shot happens in that one place and names its characters. Never describe the inside and the "
                  "outside of a building in the same shot. "
                  + ("A scene this long needs two or three beats in its shot, in order. " if dur > 15 else "")
                  + "Title the film in five words or fewer.")
        out = ask_json("You write short films for a video model.", SCRIPT_SCHEMA, prompt)
        while len(out["scenes"]) < len(marks):  # a scene the script model forgot is still filmed
            out["scenes"].append({"title": f"Scene {len(out['scenes']) + 1}", "lines": []})
        shots = own_words(idea, begins(parts, [s.get("first") for s in out["scenes"][:n]]), out.get("everywhere") or (), marks) if verbatim else None
        for s, shot in zip(out["scenes"], shots or []):
            s["shot"] = shot
            if QUOTED.search(shot):  # what they say is already in the writer's words
                s["lines"] = []
    cast = [as_cast(c) for c in out["cast"][:6]]
    scenes, t = [], 0
    for s in out["scenes"][:n]:
        scenes.append({"id": uuid.uuid4().hex, "title": s["title"], "shot": s["shot"], "place": s.get("place", ""),
                       "who": s.get("who", []), "lines": s["lines"][:12], "start": t, "dur": dur})
        t += dur
    film = {"title": out["title"], "cast": cast, "places": [as_place(p) for p in out.get("places", [])[:12]], "scenes": scenes}
    if images:
        keep_references(idea, film)
    by = {p["name"]: p for p in film["places"]}
    for s in scenes:  # where it happens is part of the prompt, in the same words every time, so it can be read and changed there
        p = by.get(s.pop("place"))
        if p:
            s["shot"] += f"\nSetting: {p['name']}, {'indoors' if p['inside'] else 'outdoors'}. {p['look']}"
    return film


# ---------- stills and faces: Z-Image Turbo on fal.ai, about half a cent each ----------

QUOTED = re.compile(r'["“][^"”]{2,}["”]')
TITLES = {"pastor", "father", "mother", "sister", "doctor", "nurse", "captain", "officer", "grandma", "grandpa", "uncle", "auntie", "chief"}

def named(c, shot, cast):
    """Is this character in the shot's words? Scripts say "Maya" as often as "Maya Thornfield"."""
    if c["name"].lower() in shot.lower():
        return True
    others = {w for o in cast if o["name"] != c["name"] for w in o["name"].split()}
    words = [w for w in c["name"].split() if len(w) > 2 and w not in others]
    return any(re.search(rf"\b{re.escape(w)}\b", shot, re.I if w.lower() in TITLES else 0) for w in words)

def present(shot, lines, cast, who=()):
    """Everyone on camera: speakers first, then who the script lists, then anyone the shot names."""
    names = [l["who"] for l in lines] + list(who) + [c["name"] for c in cast if named(c, shot, cast)]
    by = {c["name"]: c for c in cast}
    return [by[n] for n in dict.fromkeys(names) if n in by]

def with_looks(shot, people):
    """Put each character's fixed look into the shot, and say how many there are, so nobody is doubled or swapped."""
    out = shot + "".join(f" {c['name']} is {c['look'].rstrip('.')}." for c in people if c.get("look"))
    if len(people) > 1:
        out += f" {' and '.join(c['name'] for c in people)} are {len(people)} different people; each appears exactly once."
    return out

def setting(place, shot=""):
    """The scene's place in fixed words, so a pew never ends up on the lawn. A shot that already describes it isn't told twice."""
    if not place:
        return ""
    where = ("This is indoors: the camera is inside the room, with its walls and ceiling around everyone." if place.get("inside")
             else "This is outdoors.")
    if place["look"] and place["look"] in shot:
        return f" {where}"
    return f" The setting is {place['name']}: {place['look'].rstrip('.')}. {where}"

def make_place(job, place, film_look):
    if FAKE:
        out = FILES / f"{uuid.uuid4().hex}.png"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720", "-frames:v", "1", str(out)], check=True)
        return out
    return zimage(job, f"{film_look}. Cinematic wide film still of an empty place, no people.{setting(place)} Realistic, no text.", (1280, 720))

# Portraits: Z-Image Turbo, wired as ComfyUI's own template (8 steps, CFG 1).
def zimage(job, prompt, size, span=(0, 1)):
    r = fal_run("fal-ai/z-image/turbo", {"prompt": prompt, "image_size": {"width": size[0], "height": size[1]},
                                         "output_format": "png", "num_images": 1}, job, span, 15)
    return download(r["images"][0]["url"], ".png")

def make_portrait(job, name, look, film_look):
    if FAKE:
        out = FILES / f"{uuid.uuid4().hex}.png"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=512x512", "-frames:v", "1", str(out)], check=True)
        return out
    prompt = (f"{film_look}. Cinematic film still, medium close-up portrait of {name}, {look}. "
              f"Facing the camera, mouth closed, natural expression, realistic skin, shallow depth of field, soft film lighting.")
    return zimage(job, prompt, (1024, 1024))

def make_keyframe(job, shot, look, people, speaker, span, place=None, images=()):
    """The scene as one still for H3 to animate. With pictures of the characters or the place it is drawn from them
    (Nano Banana, 4 cents), so they look the same in every scene; without any, Z-Image draws from the words (half a cent)."""
    if FAKE:
        out = FILES / f"{uuid.uuid4().hex}.png"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=1024x576", "-frames:v", "1", str(out)], check=True)
        return out
    prompt = f"{look}. Cinematic film still, wide 16:9 frame. {with_looks(shot, people)}{setting(place, shot)}"
    if speaker:
        prompt += f" {speaker} is in the foreground facing the camera, face clearly visible, speaking."
    prompt += " Realistic, natural skin, film grain, no text."
    prompt, refs, _ = name_images(prompt, images, references(people, place, 3), "reference image ")
    if not refs:
        return zimage(job, prompt, (1280, 720), span)
    r = fal_run("fal-ai/nano-banana/edit", {"prompt": (guide(refs, "Reference image ") + " " + prompt)[:50000],
                                            "image_urls": [data_uri(p) for _, _, p in refs],
                                            "aspect_ratio": "16:9", "output_format": "png", "num_images": 1}, job, span, 20)
    return download(r["images"][0]["url"], ".png")

SHAPES = {"wide": ("16:9", (1536, 864)), "square": ("1:1", (1152, 1152)), "tall": ("9:16", (864, 1536))}

def make_picture(job, prompt, shape, images, who):
    """A picture on its own, from the Pictures page: Z-Image from words (under a cent), Nano Banana when the prompt names pictures (4 cents)."""
    ratio, size = SHAPES[shape]
    text, refs, _ = name_images(prompt, images, [], "reference image ")
    if FAKE:
        out = FILES / f"{uuid.uuid4().hex}.png"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", f"testsrc2=size={size[0]}x{size[1]}", "-frames:v", "1", str(out)], check=True)
    elif refs:
        r = fal_run("fal-ai/nano-banana/edit", {"prompt": f"{guide(refs, 'Reference image ')} {text}", "image_urls": [data_uri(p) for _, _, p in refs],
                                                "aspect_ratio": ratio, "output_format": "png", "num_images": 1}, job, (0, 1), 20)
        out = download(r["images"][0]["url"], ".png")
    else:
        out = zimage(job, text, size)
    # Listed here, not by the page, so a picture that was paid for is kept even if the page was closed meanwhile
    pic = {"id": out.stem, "url": url_of(out), "prompt": prompt, "shape": shape, "at": int(time.time() * 1000), "by": who}
    (PICTURES / f"{out.stem}.json").write_text(json.dumps(pic))
    return pic

def references(people, place, most):
    """The pictures a scene is made from: (kind, name, file), faces first, then the place."""
    refs = [("face", c["name"], c["face"]) for c in people if c.get("face")][:most]
    return refs + ([("place", place["name"], place["picture"])] if place and place.get("picture") else [])

def guide(refs, tag):
    """Tells the model what each picture is for. tag is how it calls them: "Reference image 1" or "@Image1"."""
    out = [f"{tag}{i + 1} is {name}." if kind == "face" else f"{tag}{i + 1} is the place, {name}."
           for i, (kind, name, _) in enumerate(refs) if kind != "image"]
    if any(k == "face" for k, _, _ in refs):
        out.append("Keep each person's face, skin tone, hair and build exactly as in their picture.")
    if any(k == "place" for k, _, _ in refs):
        out.append("Keep the same room or surroundings, furniture, windows, materials and colours as in the place's picture, seen from the "
                   "camera angle this scene asks for.")
    if any(k == "image" for k, _, _ in refs):
        out.append("Where the text names a picture, copy what it shows faithfully: the same person, object, clothes or place.")
    return " ".join(out)

MENTION = re.compile(r"@?\b(image|audio) ?(\d{1,2})\b", re.I)
called = lambda m: (m[1] + m[2]).lower().replace(" ", "")

def name_images(text, images, refs, tag):
    """The writer's own pictures and sounds: image1 in the text becomes the model's name for it, and only the ones the text uses are sent."""
    files, refs, sounds, at = {i["name"]: i["file"] for i in images}, list(refs), [], {}
    for name in dict.fromkeys(called(m) for m in MENTION.finditer(text)):
        if name in files and name.startswith("audio"):
            sounds.append(files[name])
            at[name] = f"@Audio{len(sounds)}"
        elif name in files:  # the same file may already be someone's face
            same = next((i for i, r in enumerate(refs) if str(r[2]) == str(files[name])), None)
            if same is None:
                refs.append(("image", name, files[name]))
            at[name] = f"{tag}{len(refs) if same is None else same + 1}"
    return MENTION.sub(lambda m: at.get(called(m), m[0]), text), refs, sounds

def data_uri(path):
    import base64, mimetypes
    mime = mimetypes.guess_type(str(path))[0] or "image/png"
    return f"data:{mime};base64," + base64.b64encode(Path(path).read_bytes()).decode()

def fal_clip(job, key, prompt, seconds, engine, res):
    """MiniMax H3 on fal.ai animates the still and makes its own voices and sound, so mouths match the words."""
    body = {"prompt": prompt[:50000], "image_url": data_uri(key), "duration": seconds, "resolution": res,
            "prompt_expansion_mode": "disabled"}
    return download(fal_run(FAL_MODELS[engine], body, job, (0.2, 1), 20 + 8 * seconds)["video"]["url"], ".mp4")

def muse_clip(job, prompt, seconds, refs, sounds=()):
    """Meta's Muse Video 2 on fal.ai makes the scene straight from the pictures: no still in between."""
    heard = "Use each named sound as the text says: a voice keeps its sound but speaks the words written here, music plays under the scene. " if sounds else ""
    prompt = f"{guide(refs, '@Image')} {heard}{prompt}".strip()
    if len(prompt) > 32000:
        raise ValueError(f"This scene is too long for Muse by {len(prompt) - 32000:,} characters. Shorten the shot a little.")
    body = {"prompt": prompt, "duration": max(4, round(seconds)), "resolution": "720p", "aspect_ratio": "16:9"}
    if refs:
        body["reference_image_urls"] = [data_uri(p) for _, _, p in refs]
    if sounds:
        body["reference_audio_urls"] = [data_uri(p) for p in sounds]
    kind = "reference-to-video" if refs or sounds else "text-to-video"
    return download(fal_run(f"{FAL_MODELS['muse']}/{kind}", body, job, (0, 1), 60 + 8 * seconds)["video"]["url"], ".mp4")

def voice(c):
    """How a character was cast to sound, in words: "Nigerian woman, warm"."""
    v = c.get("sound") or {}
    out = " ".join(x for x in (v.get("accent"), {"older": "older", "child": "child", "young": "young"}.get(v.get("age"), ""),
                               {"woman": "woman", "man": "man"}.get(v.get("gender"), "")) if x)
    return ", ".join(x for x in (out, v.get("notes")) if x)

def spoken(lines, cast):
    """The script's lines as the video model should say them, each with the voice the character was cast with."""
    out = []
    for l in lines:
        sound = voice(next((c for c in cast if c["name"] == l["who"]), {}))
        how = f" ({sound} voice)" if sound else ""
        out.append(f'{l["who"]}{how} says: "{l["text"]}"')
    return " ".join(out)

def make_clip(job, shot, look, seconds, cast=(), lines=(), engine="turbo", res="768P", place=None, who=(), images=()):
    people = present(shot, lines, cast, who)
    said = QUOTED.search(shot)  # someone writing the whole scene themselves puts the words in the shot
    talk = f" {spoken(lines, cast)} They start speaking right away; lips move in sync with the words; natural room sound." if lines \
        else (" The quoted words are spoken aloud, lips in sync; natural room sound."
              + "".join(f" {c['name']} has a {v} voice." for c in people if (v := voice(c)))) if said else " Natural ambient sound, no speech."
    prompt = f"{look}. {with_looks(shot, people)}{setting(place, shot)}{talk}"
    if engine == "muse" and not FAKE:
        prompt, refs, sounds = name_images(prompt, images, references(people, place, 8), "@Image")
        return muse_clip(job, prompt, seconds, refs, sounds)
    key = make_keyframe(job, shot, look, people, lines[0]["who"] if lines else None, (0, 0.2), place, images)
    job["keyframe"] = key
    if FAKE:
        out = FILES / f"{uuid.uuid4().hex}.mp4"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-loop", "1", "-i", str(key), "-f", "lavfi", "-i", f"sine=duration={seconds}",
                        "-t", str(seconds), "-vf", "scale=640:360", "-pix_fmt", "yuv420p", "-shortest", str(out)], check=True)
        return out
    have = {i["name"] for i in images}  # H3 only sees the still, where those pictures already are
    prompt = MENTION.sub(lambda m: "the picture" if called(m) in have else m[0], prompt)
    return fal_clip(job, key, prompt, seconds, engine, res)


# ---------- the movie (ffmpeg) ----------

def file_of(url):
    if not url:
        return None
    p = (FILES / Path(url).name).resolve()
    if p.parent != FILES.resolve() or not p.exists():
        raise ValueError("A clip or voice file is missing. Remake that scene.")
    return p

def has_audio(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", str(path)], capture_output=True, text=True)
    return bool(r.stdout.strip())

def height(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "stream=height", "-of", "csv=p=0", str(path)], capture_output=True, text=True)
    return int(r.stdout.strip().strip(",") or 0)

def build_movie(job, scenes):
    parts = []
    w, h = (1920, 1080) if any(height(file_of(s["clipUrl"])) >= 1000 for s in scenes if s.get("clipUrl")) else (1280, 720)
    for i, s in enumerate(scenes):
        job["progress"] = i / len(scenes)
        clip, voice = file_of(s.get("clipUrl")), file_of(s.get("voiceUrl"))
        if clip and has_audio(clip):
            voice = clip  # lip-synced clips already carry their voice
        if not clip:
            raise ValueError("Every scene needs a clip before the movie can be built.")
        part = FILES / f"part-{uuid.uuid4().hex}.mp4"
        audio = ["-i", str(voice)] if voice else ["-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo"]
        subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(clip), *audio, "-map", "0:v", "-map", "1:a", "-af", "apad",
                        "-vf", f"scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1",
                        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", "24", "-c:a", "aac", "-ar", "44100", "-ac", "2", "-shortest", str(part)], check=True)
        parts.append(part)
    listing = FILES / f"list-{uuid.uuid4().hex}.txt"
    listing.write_text("".join(f"file '{p}'\n" for p in parts))
    out = FILES / f"movie-{uuid.uuid4().hex}.mp4"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(listing), "-c", "copy", "-movflags", "+faststart", str(out)], check=True)
    for p in [*parts, listing]:
        p.unlink(missing_ok=True)
    return out


# ---------- stopping the pod ----------

def stop_pod():
    pod = os.environ.get("RUNPOD_POD_ID")
    if not pod:
        return False
    def go():
        time.sleep(2)
        req = urllib.request.Request(f"https://rest.runpod.io/v1/pods/{pod}/stop", method="POST",
                                     headers={"Authorization": f"Bearer {os.environ.get('RUNPOD_API_KEY', '')}"})
        try:
            urllib.request.urlopen(req, timeout=30)
        except Exception as e:
            print("couldn't stop the pod:", e, flush=True)
    threading.Thread(target=go, daemon=True).start()
    return True

def idle_watch():
    while True:
        time.sleep(60)
        if IDLE_STOP_MIN and all(q.empty() for q in LANES.values()) and not any(j["state"] == "busy" for j in JOBS.values()) \
                and time.time() - last_activity > IDLE_STOP_MIN * 60:
            print(f"idle for {IDLE_STOP_MIN} min, stopping the pod", flush=True)
            if stop_pod():
                return


# ---------- HTTP ----------

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
url_of = lambda p: f"/files/{p.name}"

@app.middleware("http")
async def json_only_writes(request: Request, call_next):
    # A cross-site form can't send JSON, so this plus SameSite cookies blocks CSRF.
    # The upload routes take a file, and the session cookie is SameSite=Strict.
    if (request.method in ("POST", "PUT") and request.url.path.startswith("/api/") and request.url.path not in ("/api/voices/clone", "/api/portrait/upload", "/api/audio/upload")
            and "application/json" not in request.headers.get("content-type", "")):
        return Response('{"detail":"Send JSON."}', 415, media_type="application/json")
    return await call_next(request)

@app.post("/api/login")
async def login(body: dict, request: Request, response: Response):
    # Per address, plus an overall cap: behind the proxy an attacker can fake their address.
    ip = request.client.host if request.client else "?"
    now = time.time()
    for key, cap in ((ip, 5), ("*", 30)):
        n, t = FAILS.get(key, (0, now))
        if n >= cap and now - t < 600:
            raise HTTPException(429, "Too many tries. Wait ten minutes.")
    email, pw = str(body.get("email", "")).strip().lower(), str(body.get("password", ""))
    if not check_pw(email, pw):
        for key in (ip, "*"):
            n, t = FAILS.get(key, (0, now))
            FAILS[key] = (n + 1, t) if n and now - t < 600 else (1, now)
        raise HTTPException(401, "That email and password don't match.")
    FAILS.pop(ip, None)
    token = secrets.token_urlsafe(32)
    SESSIONS[token] = email
    # Runpod's proxy is HTTPS (forwarded headers say so); plain HTTP only happens in local tests.
    response.set_cookie("mg_session", token, httponly=True, secure=request.url.scheme == "https", samesite="strict", max_age=14 * 86400)
    global last_activity
    last_activity = time.time()
    return {"email": email}

@app.post("/api/logout")
async def logout(request: Request, response: Response):
    SESSIONS.pop(request.cookies.get("mg_session", ""), None)
    response.delete_cookie("mg_session")
    return {}

@app.get("/api/me")
def me(request: Request):
    email = user(request)
    boss = email == owner()
    return {"email": email, "owner": boss, "people": list(load_users()) if boss else []}

def long_enough(pw):
    if len(pw) < SHORTEST:
        raise HTTPException(400, f"Use at least {SHORTEST} characters for the password.")
    if len(pw) > 200:
        raise HTTPException(400, "Keep the password under 200 characters.")

@app.post("/api/password")
def password(body: dict, request: Request):
    email, now = user(request), time.time()
    key = f"pw:{email}"
    n, t = FAILS.get(key, (0, now))
    if n >= 5 and now - t < 600:
        raise HTTPException(429, "Too many tries. Wait ten minutes.")
    new = str(body.get("new", ""))
    long_enough(new)
    if not check_pw(email, str(body.get("current", ""))[:200]):
        FAILS[key] = (n + 1, t) if n and now - t < 600 else (1, now)
        raise HTTPException(400, "That isn't your current password.")
    FAILS.pop(key, None)
    set_pw(email, new)
    sign_out_all(email, keep=request.cookies.get("mg_session"))  # anyone else using the old password is out
    return {}

def only_owner(request):
    email = user(request)
    if email != owner():
        raise HTTPException(403, "Only the studio's owner can do that.")
    return email

@app.post("/api/people")
def people_add(body: dict, request: Request):
    only_owner(request)
    email, pw = str(body.get("email", "")).strip().lower(), str(body.get("password", ""))
    if len(email) > 200 or not re.fullmatch(r"[^\s@/]+@[^\s@/]+\.[^\s@/]+", email):
        raise HTTPException(400, "Enter a full email address.")
    if email in load_users():
        raise HTTPException(400, "That person already has a login. To give them a new password, remove them and add them again.")
    long_enough(pw)
    set_pw(email, pw)
    return {}

@app.delete("/api/people/{email}")
def people_remove(email: str, request: Request):
    email = email.lower()
    if email == only_owner(request):
        raise HTTPException(400, "You can't remove your own login.")
    change_users(lambda users: users.pop(email, None))
    sign_out_all(email)
    return {}

@app.get("/api/server")
def server_info(request: Request):
    user(request)
    return {"idleStopMinutes": IDLE_STOP_MIN, "fal": bool(FAL_KEY)}

REFERENCES, SOUNDS = 10, 5  # attached to one film, images and audio together; with 8 faces and a place that stays under Muse's 20 pictures, and 5 is its most for audio
NAME = re.compile(r"(image|audio)\d{1,2}")
LONGEST = 20000  # characters someone can write in one box; Muse itself takes 32,000 with the cast and lines added
def whole(text, what):
    """Says so when a text is too long, instead of quietly cutting it."""
    if len(text) > LONGEST:
        raise HTTPException(400, f"{what} is {len(text):,} characters; the most is {LONGEST:,}.")
    return text

@app.post("/api/script")
def script(body: dict, request: Request):
    user(request)
    idea = whole(str(body.get("idea", "")).strip(), "The prompt")
    if not idea:
        raise HTTPException(400, "Describe the film first.")
    seconds = min(max(int(body.get("seconds", 30)), 5), 600)
    scene_len = min(max(int(body.get("sceneSeconds", 10)), 5), 30)
    cast = [{"name": str(c.get("name", ""))[:60], "look": str(c.get("look", ""))[:1500]} for c in body.get("cast") or [] if isinstance(c, dict)][:6]
    images = [str(n) for n in body.get("images") or [] if NAME.fullmatch(str(n))][:REFERENCES]
    # A job, like the clips: a long script can take longer than the 100 seconds Runpod's link allows
    return {"id": submit("script", lambda j: write_script(idea, seconds, str(body.get("look", ""))[:100], scene_len, cast, images, body.get("own") is True))["id"]}

def clean_place(p):
    if not isinstance(p, dict) or not str(p.get("name", "")).strip():
        return None
    return {"name": str(p["name"])[:60], "inside": bool(p.get("inside")), "look": str(p.get("look", ""))[:1500], "picture": own_file(p.get("picture"))}

def own_file(u):
    """A picture from this studio's own files, or nothing."""
    try:
        return file_of(u) if isinstance(u, str) and u.startswith("/files/") else None
    except ValueError:
        return None

@app.post("/api/place")
def place_picture(body: dict, request: Request):
    user(request)
    p = clean_place(body)
    if not p or not p["look"].strip():
        raise HTTPException(400, "Describe the location first.")
    return {"id": submit("place", lambda j: make_place(j, p, str(body.get("filmLook", ""))[:100]))["id"]}

@app.get("/api/voices")
def list_voices(request: Request):
    user(request)
    return {"voices": voices()}

# ---------- films: one JSON file each, shared by everyone who signs in ----------

FILMS = DATA / "films"
FILMS.mkdir(parents=True, exist_ok=True)
film_path = lambda fid: FILMS / f"{fid}.json" if fid.replace("-", "").isalnum() and len(fid) <= 64 else None

@app.get("/api/films")
def films_list(request: Request):
    user(request)
    films = [json.loads(p.read_text()) for p in FILMS.glob("*.json")]
    return {"films": sorted(films, key=lambda f: f.get("updatedAt", 0), reverse=True)}

@app.put("/api/films/{fid}")
def films_save(fid: str, body: dict, request: Request):
    who = user(request)
    p = film_path(fid)
    if not p or body.get("id") != fid:
        raise HTTPException(400, "That film id isn't valid.")
    raw = json.dumps({**body, "updatedAt": int(time.time() * 1000), "updatedBy": who})
    if len(raw) > 2_000_000:
        raise HTTPException(413, "This film is too large to save.")
    tmp = p.with_suffix(".tmp")
    tmp.write_text(raw)
    tmp.replace(p)  # never leave a half-written film behind
    return {"updatedAt": json.loads(raw)["updatedAt"]}

@app.delete("/api/films/{fid}")
def films_delete(fid: str, request: Request):
    user(request)
    p = film_path(fid)
    if p:
        p.unlink(missing_ok=True)
    return {}

PICTURES = DATA / "pictures"
PICTURES.mkdir(parents=True, exist_ok=True)

@app.get("/api/pictures")
def pictures_list(request: Request):
    user(request)
    return {"pictures": sorted((json.loads(p.read_text()) for p in PICTURES.glob("*.json")), key=lambda p: p["at"], reverse=True)}

@app.post("/api/picture")
def picture(body: dict, request: Request):
    who = user(request)
    prompt = whole(str(body.get("prompt", "")).strip(), "The prompt")
    if not prompt:
        raise HTTPException(400, "Describe the picture first.")
    images, _ = attached(body, prompt)
    shape = body.get("shape") if body.get("shape") in SHAPES else "wide"
    return {"id": submit("picture", lambda j: make_picture(j, prompt, shape, images, who))["id"]}

@app.delete("/api/pictures/{pid}")
def pictures_delete(pid: str, request: Request):
    user(request)
    if re.fullmatch(r"[0-9a-f]{32}", pid):  # the file itself stays: a film may use it
        (PICTURES / f"{pid}.json").unlink(missing_ok=True)
    return {}

def attached(body, text):
    """The pictures and sounds sent along, and the names the text uses. Says so before anyone pays if one is missing."""
    images = [{"name": i["name"], "file": own_file(i.get("url"))} for i in body.get("images") or []
              if isinstance(i, dict) and NAME.fullmatch(str(i.get("name", ""))) and own_file(i.get("url"))][:REFERENCES]
    used = {n.lower() for n in re.findall(r"\b(?:image|audio)\d{1,2}\b", text, re.I)}
    lost = sorted(used - {i["name"] for i in images})
    if lost:
        raise HTTPException(400, f"The prompt mentions @{lost[0]}, but nothing with that name is attached. Add it, or take the name out.")
    return images, used

@app.post("/api/clip")
def clip(body: dict, request: Request):
    user(request)
    shot, look = whole(str(body.get("shot", "")), "The shot"), str(body.get("look", ""))[:100]
    if not shot.strip():
        raise HTTPException(400, "Write what happens in this clip first.")
    engine = body.get("engine") if body.get("engine") in FAL_MODELS else "turbo"
    seconds = min(max(float(body.get("seconds", 5)), 1), MAX_SECONDS[engine])
    res = body.get("resolution") if body.get("resolution") in ("480P", "768P", "1080P") else "768P"
    sound = lambda d: {k: str(d.get(k, ""))[:60] for k in ("gender", "age", "accent", "notes")} if isinstance(d, dict) else {}
    cast = [{"name": str(c.get("name", ""))[:60], "look": str(c.get("look", ""))[:1500], "sound": sound(c.get("sound")),
             "face": own_file(c.get("portrait"))} for c in body.get("cast", [])[:10]]
    lines = [{"who": str(l.get("who", ""))[:60], "text": str(l.get("text", ""))[:1000]} for l in body.get("lines", [])[:12] if isinstance(l, dict)]
    place, who = clean_place(body.get("place")), [str(n)[:60] for n in body.get("who") or []][:10]
    images, used = attached(body, shot)
    heard = [n for n in used if n.startswith("audio")]
    if heard and engine != "muse":
        raise HTTPException(400, "Audio references only work with Muse Video 2. Switch this scene to Muse, or take the audio out of the prompt.")
    if len(heard) > SOUNDS:
        raise HTTPException(400, f"One scene can use {SOUNDS} audio references at most.")
    job = submit("clip", lambda j: make_clip(j, shot, look, seconds, cast, lines, engine, res, place, who, images))
    return {"id": job["id"]}

@app.post("/api/portrait")
def portrait(body: dict, request: Request):
    user(request)
    name, look = str(body.get("name", ""))[:60], str(body.get("look", "")).strip()[:1500]
    if not look:
        raise HTTPException(400, "Describe how the character looks first.")
    job = submit("portrait", lambda j: make_portrait(j, name, look, str(body.get("filmLook", ""))[:100]))
    return {"id": job["id"]}

def read_photo(data, out):
    """Any photo a phone or browser saves (JPG, PNG, WebP, iPhone HEIC, AVIF) as a JPG: upright, at most 1024 px, on white where it is see-through."""
    from PIL import Image, ImageOps
    from pillow_heif import register_heif_opener
    register_heif_opener()
    im = ImageOps.exif_transpose(Image.open(io.BytesIO(data)))
    im.thumbnail((1024, 1024))
    if im.mode == "CMYK":
        im = im.convert("RGB")
    im = im.convert("RGBA")
    Image.alpha_composite(Image.new("RGBA", im.size, "white"), im).convert("RGB").save(out, quality=92)

@app.post("/api/portrait/upload")
async def portrait_upload(request: Request):
    user(request)
    f = (await request.form()).get("file")
    if not f or not hasattr(f, "read"):
        raise HTTPException(400, "Choose a photo.")
    data = await f.read()
    if len(data) > 15 * 1024 * 1024:
        raise HTTPException(413, "Keep the photo under 15 MB.")
    out = FILES / f"{uuid.uuid4().hex}.jpg"
    try:
        await run_in_threadpool(read_photo, data, out)
    except Exception as e:  # Pillow has many ways to say no
        print("photo not read:", repr(e)[:200], data[:16], flush=True)
        raise HTTPException(400, "That file isn't a photo we can read. Try a JPG or PNG.")
    return {"url": url_of(out)}

@app.post("/api/audio/upload")
async def audio_upload(request: Request):
    user(request)
    f = (await request.form()).get("file")
    if not f or not hasattr(f, "read"):
        raise HTTPException(400, "Choose an audio file.")
    data = await f.read()
    if len(data) > 25 * 1024 * 1024:
        raise HTTPException(413, "Keep the audio under 25 MB.")
    raw, out = FILES / f"{uuid.uuid4().hex}.upload", FILES / f"{uuid.uuid4().hex}.mp3"
    raw.write_bytes(data)
    try:  # Muse listens to the first 30 seconds
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(raw), "-vn", "-t", "30", "-ac", "2", "-b:a", "160k", str(out)], check=True)
    except subprocess.CalledProcessError:
        raise HTTPException(400, "That file isn't audio we can read. Try an MP3, WAV or M4A.")
    finally:
        raw.unlink(missing_ok=True)
    return {"url": url_of(out)}

@app.get("/api/clip/{job_id}")
def clip_status(job_id: str, request: Request):
    user(request)
    j = JOBS.get(job_id)
    if not j:
        raise HTTPException(404, "That render isn't known here. The server may have restarted; make the clip again.")
    return {"state": j["state"], "progress": j["progress"], "error": j["error"], "url": url_of(j["result"]) if isinstance(j["result"], Path) else None,
            "data": j["result"] if isinstance(j["result"], dict) else None,
            "keyframe": url_of(j["keyframe"]) if j.get("keyframe") else None}

@app.post("/api/movie")
def movie(body: dict, request: Request):
    user(request)
    scenes = body.get("scenes", [])[:60]
    if not scenes:
        raise HTTPException(400, "Make at least one scene first.")
    # A long film takes minutes to join and Runpod's link drops requests at 100 seconds, so it's a job like the clips
    return {"id": submit("movie", lambda j: build_movie(j, scenes))["id"]}

@app.get("/files/{name}")
def files(name: str, request: Request):
    user(request)
    p = (FILES / name).resolve()
    if p.parent != FILES.resolve() or not p.is_file():
        raise HTTPException(404, "Not found.")
    return FileResponse(p)

PUBLIC = {".html", ".css", ".js", ".jpg", ".png", ".svg", ".mp4"}

@app.get("/")
def home():
    return RedirectResponse("/login.html")

@app.get("/{path:path}")
def static(path: str):
    p = (ROOT / path).resolve()
    inside = p.is_relative_to(ROOT) and not p.is_relative_to(ROOT / "server") and ".git" not in p.parts
    if not inside or p.suffix not in PUBLIC or not p.is_file():
        raise HTTPException(404, "Not found.")
    # Pages and styles are checked on every visit, so an update shows at once; pictures may be kept
    return FileResponse(p, headers={"Cache-Control": "no-cache" if p.suffix in {".html", ".css", ".js"} else "max-age=86400"})


def adduser(email):
    pw = getpass.getpass(f"Password for {email}: ")
    if len(pw) < SHORTEST:
        sys.exit(f"Use at least {SHORTEST} characters.")
    set_pw(email.lower(), pw)
    print(f"Saved {email}.")


if __name__ == "__main__":
    if sys.argv[1:2] == ["adduser"] and len(sys.argv) == 3:
        adduser(sys.argv[2])
        sys.exit()
    for lane in LANES:
        for _ in range(4):  # fal.ai does the heavy work, so one person's clip doesn't hold up the other's script
            threading.Thread(target=worker, args=(lane,), daemon=True).start()
    threading.Thread(target=idle_watch, daemon=True).start()
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8000")), proxy_headers=True, forwarded_allow_ips="*")
