"""MovieGenAI server: serves the studio and a small JSON API behind a password.

No GPU: every model runs on fal.ai, paid per use, with one key (the FAL_KEY secret).
Scripts come from a language model, stills and faces from Z-Image Turbo, and clips, with
their voices and sound, from MiniMax H3.

    python app.py adduser you@example.com     # set a password (asks for it)
    python app.py                             # serve on :8000
"""
import getpass, hashlib, hmac, json, math, os, queue, secrets, shutil, subprocess, sys, threading, time, uuid
import urllib.request
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, RedirectResponse

ROOT = Path(__file__).resolve().parent.parent          # the repo: front-end files live here
DATA = Path(os.environ.get("MOVIEGEN_DATA", "/workspace/moviegen"))
FILES = DATA / "files"
USERS = DATA / "users.json"
FAL_KEY = os.environ.get("FAL_KEY", "").strip()  # from a Runpod secret, never committed
# H3 on fal.ai makes every clip: picture, voices and sound together. Per-second prices from fal's model pages, Dec 2026.
FAL_MODELS = {"turbo": "minimax/h3-max-turbo/image-to-video", "max": "minimax/h3-max/image-to-video"}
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
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:300]
            print("fal error:", model, e.code, detail, flush=True)
            raise RuntimeError("fal.ai turned this down: " + ("the key is wrong or out of credit." if e.code in (401, 403) else detail))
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

SCRIPT_SCHEMA = {
    "type": "object", "required": ["title", "cast", "scenes"],
    "properties": {
        "title": {"type": "string"},
        "cast": {"type": "array", "items": {"type": "object", "required": ["name", "look", "gender", "age", "accent"], "properties": {
            "name": {"type": "string"}, "look": {"type": "string"}, "gender": {"type": "string", "enum": ["woman", "man"]},
            "age": {"type": "string", "enum": ["child", "young", "adult", "older"]}, "accent": {"type": "string"}}}},
        "scenes": {"type": "array", "items": {"type": "object", "required": ["title", "shot", "lines"], "properties": {
            "title": {"type": "string"}, "shot": {"type": "string"},
            "lines": {"type": "array", "items": {"type": "object", "required": ["who", "text"], "properties": {"who": {"type": "string"}, "text": {"type": "string"}}}},
        }}},
    },
}

def write_script(idea, seconds, look, scene_len=10):
    n = max(2, math.ceil(seconds / scene_len))    # H3 makes clips of up to 15 s
    dur = max(3, min(15, round(seconds / n)))
    if FAKE:
        time.sleep(float(os.environ.get("MOVIEGEN_FAKE_DELAY", "0")))
        out = {"title": idea[:40], "cast": [{"name": "Ada", "look": "woman in her thirties, short dark hair, green coat"}, {"name": "Marcus", "look": "man in his forties, grey beard, navy jacket"}],
               "scenes": [{"title": f"Scene {i + 1}", "shot": idea, "lines": [{"who": "Ada", "text": "Test line."}]} for i in range(n)]}
    else:
        prompt = (f"Write a short film of exactly {n} scenes, each about {dur} seconds on screen. Idea: {idea}\n"
                  f"Visual look: {look}.\nFor each scene give a short title, a one-paragraph shot description a video model "
                  f"can render (subject, action, setting, camera, light; no dialogue in it), and up to {max(1, dur // 4)} short spoken "
                  f"lines that fit comfortably in {dur} seconds. When a scene has a line, its shot must show that character on camera, "
                  f"facing us and speaking it; a scene with nobody speaking has no lines. Two to four characters, each with a full name (first and last), and lines "
                  f"that call them by that name. For each character "
                  f"give a one-line look (age, build, face, hair, clothes) and repeat it word for word whenever they appear in a shot, "
                  f"and their voice: woman or man, child, young, adult or older, and an accent that suits the story. "
                  f"Title the film in five words or fewer.")
        system = ("You write short films for a video model. Answer with one JSON object and nothing else, matching this JSON schema: "
                  + json.dumps(SCRIPT_SCHEMA))
        text = fal_run("fal-ai/any-llm", {"model": LLM, "system_prompt": system, "prompt": prompt, "temperature": 0.8})["output"]
        out = json.loads(text[text.index("{"):text.rindex("}") + 1])  # models sometimes wrap JSON in a code fence
    cast = [{"name": c["name"], "look": c.get("look", ""),
             "sound": {"gender": c.get("gender", ""), "age": c.get("age", ""), "accent": c.get("accent", ""), "notes": ""}} for c in out["cast"][:4]]
    scenes, t = [], 0
    for s in out["scenes"][:n]:
        scenes.append({"id": uuid.uuid4().hex, "title": s["title"], "shot": s["shot"], "lines": s["lines"][:4], "start": t, "dur": dur})
        t += dur
    return {"title": out["title"], "cast": cast, "scenes": scenes}


# ---------- stills and faces: Z-Image Turbo on fal.ai, about half a cent each ----------

def with_looks(shot, cast):
    """Put each named character's fixed look into the shot, so the video model draws the same person every time."""
    looks = [f"{c['name']} is {c['look']}" for c in cast if c.get("look") and c["name"].lower() in shot.lower()]
    return shot + (" " + ". ".join(looks) + "." if looks else "")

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

def faces_in(shot, lines, cast):
    """The characters in this scene who have a face picture, speaker first, at most three."""
    names = [l["who"] for l in lines] + [c["name"] for c in cast if c["name"].lower() in shot.lower()]
    seen, out = set(), []
    for n in names:
        c = next((c for c in cast if c["name"] == n and c.get("face")), None)
        if c and n not in seen:
            seen.add(n); out.append(c)
    return out[:3]

def make_keyframe(job, shot, look, cast, speaker, span, lines=()):
    """The scene as one still, drawn from the script. Characters with a face picture are drawn from it (Nano Banana,
    4 cents), so they look the same in every scene; without one, Z-Image draws from the Look text (half a cent)."""
    if FAKE:
        out = FILES / f"{uuid.uuid4().hex}.png"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=1024x576", "-frames:v", "1", str(out)], check=True)
        return out
    prompt = f"{look}. Cinematic film still, wide 16:9 frame. {with_looks(shot, cast)}"
    if speaker:
        prompt += f" {speaker} is in the foreground facing the camera, face clearly visible, speaking."
    prompt += " Realistic, natural skin, film grain, no text."
    faces = faces_in(shot, lines, cast)
    if not faces:
        return zimage(job, prompt, (1280, 720), span)
    who = " ".join(f"Reference image {i + 1} is {c['name']}." for i, c in enumerate(faces))
    prompt = (f"{who} Draw these exact people, keeping each one's face, skin tone, hair and build exactly as in their reference "
              f"image, in this new scene. {prompt}")
    r = fal_run("fal-ai/nano-banana/edit", {"prompt": prompt[:4000], "image_urls": [data_uri(c["face"], "image/png") for c in faces],
                                            "aspect_ratio": "16:9", "output_format": "png", "num_images": 1}, job, span, 20)
    return download(r["images"][0]["url"], ".png")

def data_uri(path, mime):
    import base64
    return f"data:{mime};base64," + base64.b64encode(Path(path).read_bytes()).decode()

def fal_clip(job, key, prompt, seconds, engine, res):
    """MiniMax H3 on fal.ai animates the still and makes its own voices and sound, so mouths match the words."""
    body = {"prompt": prompt[:2000], "image_url": data_uri(key, "image/png"), "duration": seconds, "resolution": res,
            "prompt_expansion_mode": "disabled"}
    return download(fal_run(FAL_MODELS[engine], body, job, (0.2, 1), 20 + 8 * seconds)["video"]["url"], ".mp4")

def spoken(lines, cast):
    """The script's lines as H3 should say them, each with the voice the character was cast with."""
    out = []
    for l in lines:
        c = next((c for c in cast if c["name"] == l["who"]), {})
        v = c.get("sound") or {}
        sound = " ".join(x for x in (v.get("accent"), {"older": "older", "child": "child", "young": "young"}.get(v.get("age"), ""),
                                     {"woman": "woman", "man": "man"}.get(v.get("gender"), "")) if x)
        if v.get("notes"):
            sound = f"{sound}, {v['notes']}" if sound else v["notes"]
        how = f" ({sound} voice)" if sound else ""
        out.append(f'{l["who"]}{how} says: "{l["text"]}"')
    return " ".join(out)

def make_clip(job, shot, look, seconds, cast=(), lines=(), engine="turbo", res="768P"):
    """Every scene starts from a still of the script; H3 animates it and speaks the lines with the picture."""
    speaker = lines[0]["who"] if lines else None
    key = make_keyframe(job, shot, look, cast, speaker, (0, 0.2), lines)
    job["keyframe"] = key
    talk = f" {spoken(lines, cast)} They start speaking right away; lips move in sync with the words; natural room sound." if lines \
        else " Natural ambient sound, no speech."
    if FAKE:
        out = FILES / f"{uuid.uuid4().hex}.mp4"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-loop", "1", "-i", str(key), "-f", "lavfi", "-i", f"sine=duration={seconds}",
                        "-t", str(seconds), "-vf", "scale=640:360", "-pix_fmt", "yuv420p", "-shortest", str(out)], check=True)
        return out
    return fal_clip(job, key, f"{look}. {with_looks(shot, cast)}{talk}", seconds, engine, res)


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

def build_movie(scenes):
    parts = []
    for s in scenes:
        clip, voice = file_of(s.get("clipUrl")), file_of(s.get("voiceUrl"))
        if clip and has_audio(clip):
            voice = clip  # lip-synced clips already carry their voice
        if not clip:
            raise ValueError("Every scene needs a clip before the movie can be built.")
        part = FILES / f"part-{uuid.uuid4().hex}.mp4"
        audio = ["-i", str(voice)] if voice else ["-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo"]
        subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(clip), *audio, "-map", "0:v", "-map", "1:a", "-af", "apad",
                        "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "24", "-c:a", "aac", "-ar", "44100", "-ac", "2", "-shortest", str(part)], check=True)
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
    # The one upload route takes a file, and its session cookie is SameSite=Strict.
    if (request.method in ("POST", "PUT") and request.url.path.startswith("/api/") and request.url.path not in ("/api/voices/clone", "/api/portrait/upload")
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
    return {"email": user(request)}

@app.get("/api/server")
def server_info(request: Request):
    user(request)
    return {"idleStopMinutes": IDLE_STOP_MIN, "fal": bool(FAL_KEY)}

@app.post("/api/script")
def script(body: dict, request: Request):
    user(request)
    idea = str(body.get("idea", "")).strip()[:2000]
    if not idea:
        raise HTTPException(400, "Describe the film first.")
    seconds = min(max(int(body.get("seconds", 30)), 10), 600)
    scene_len = min(max(int(body.get("sceneSeconds", 10)), 5), 15)
    return run_now("script", lambda j: write_script(idea, seconds, str(body.get("look", ""))[:100], scene_len))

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

@app.post("/api/clip")
def clip(body: dict, request: Request):
    user(request)
    shot, look = str(body.get("shot", ""))[:1500], str(body.get("look", ""))[:100]
    seconds = min(max(float(body.get("seconds", 5)), 1), 15)
    engine = body.get("engine") if body.get("engine") in FAL_MODELS else "turbo"
    res = body.get("resolution") if body.get("resolution") in ("480P", "768P", "1080P") else "768P"
    sound = lambda d: {k: str(d.get(k, ""))[:60] for k in ("gender", "age", "accent", "notes")} if isinstance(d, dict) else {}
    def face(u):  # the character's face picture, only from this studio's own files
        try:
            return file_of(u) if isinstance(u, str) and u.startswith("/files/") else None
        except ValueError:
            return None
    cast = [{"name": str(c.get("name", ""))[:60], "look": str(c.get("look", ""))[:400], "sound": sound(c.get("sound")),
             "face": face(c.get("portrait"))} for c in body.get("cast", [])[:6]]
    lines = [{"who": str(l.get("who", ""))[:60], "text": str(l.get("text", ""))[:300]} for l in body.get("lines", [])[:4] if isinstance(l, dict)]
    job = submit("clip", lambda j: make_clip(j, shot, look, seconds, cast, lines, engine, res))
    return {"id": job["id"]}

@app.post("/api/portrait")
def portrait(body: dict, request: Request):
    user(request)
    name, look = str(body.get("name", ""))[:60], str(body.get("look", "")).strip()[:400]
    if not look:
        raise HTTPException(400, "Describe how the character looks first.")
    job = submit("portrait", lambda j: make_portrait(j, name, look, str(body.get("filmLook", ""))[:100]))
    return {"id": job["id"]}

@app.post("/api/portrait/upload")
async def portrait_upload(request: Request):
    user(request)
    f = (await request.form()).get("file")
    if not f or not hasattr(f, "read"):
        raise HTTPException(400, "Choose a photo.")
    data = await f.read()
    if len(data) > 15 * 1024 * 1024:
        raise HTTPException(413, "Keep the photo under 15 MB.")
    raw, out = FILES / f"{uuid.uuid4().hex}.upload", FILES / f"{uuid.uuid4().hex}.png"
    raw.write_bytes(data)
    try:  # one frame, at most 1024 px on the long side
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(raw), "-frames:v", "1",
                        "-vf", "scale='min(1024,iw)':'min(1024,ih)':force_original_aspect_ratio=decrease", str(out)], check=True)
    except subprocess.CalledProcessError:
        raise HTTPException(400, "That file isn't a photo we can read. Try a JPG or PNG.")
    finally:
        raw.unlink(missing_ok=True)
    return {"url": url_of(out)}

@app.get("/api/clip/{job_id}")
def clip_status(job_id: str, request: Request):
    user(request)
    j = JOBS.get(job_id)
    if not j:
        raise HTTPException(404, "That render isn't known here. The server may have restarted; make the clip again.")
    return {"state": j["state"], "progress": j["progress"], "error": j["error"], "url": url_of(j["result"]) if j["result"] else None,
            "keyframe": url_of(j["keyframe"]) if j.get("keyframe") else None}

@app.post("/api/movie")
def movie(body: dict, request: Request):
    user(request)
    return {"url": url_of(run_now("movie", lambda j: build_movie(body.get("scenes", [])[:60])))}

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
    return FileResponse(p)


def adduser(email):
    pw = getpass.getpass(f"Password for {email}: ")
    if len(pw) < 10:
        sys.exit("Use at least 10 characters.")
    users = load_users()
    salt, h = hash_pw(pw)
    users[email.lower()] = {"salt": salt, "hash": h}
    USERS.write_text(json.dumps(users, indent=2))
    USERS.chmod(0o600)
    print(f"Saved {email}.")


if __name__ == "__main__":
    if sys.argv[1:2] == ["adduser"] and len(sys.argv) == 3:
        adduser(sys.argv[2])
        sys.exit()
    for lane in LANES:
        threading.Thread(target=worker, args=(lane,), daemon=True).start()
    threading.Thread(target=idle_watch, daemon=True).start()
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8000")), proxy_headers=True, forwarded_allow_ips="*")
