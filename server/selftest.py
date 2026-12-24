"""End-to-end check of server/app.py with fake models (no GPU, needs ffmpeg).

    MOVIEGEN_FAKE=1 python server/selftest.py
"""
import http.cookiejar, json, os, subprocess, sys, tempfile, time, urllib.error, urllib.request
from pathlib import Path

data = tempfile.mkdtemp()
env = {**os.environ, "MOVIEGEN_FAKE": "1", "MOVIEGEN_DATA": data, "PORT": "8765"}
here = Path(__file__).parent
sys.path.insert(0, str(here))
os.environ.update(env)
import app  # noqa: E402  (reads MOVIEGEN_DATA at import)

salt, h = app.hash_pw("correct horse battery")
app.USERS.write_text(json.dumps({"test@example.test": {"salt": salt, "hash": h}}))

srv = subprocess.Popen([sys.executable, str(here / "app.py")], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
base = "http://localhost:8765"
jar = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))

def req(path, body=None, ctype="application/json", opener=op, method=None):
    data = None if body is None else (json.dumps(body).encode() if ctype == "application/json" else body)
    r = urllib.request.Request(base + path, data, {"Content-Type": ctype} if data is not None else {}, method=method)
    try:
        with opener.open(r, timeout=60) as resp:
            raw = resp.read()
            return resp.status, (json.loads(raw) if resp.headers.get_content_type() == "application/json" else raw)
    except urllib.error.HTTPError as e:
        return e.code, e.read()

try:
    for _ in range(50):
        try:
            urllib.request.urlopen(base + "/login.html", timeout=1); break
        except Exception:
            time.sleep(0.2)

    assert req("/login.html")[0] == 200
    assert req("/server/app.py")[0] == 404, "server code must not be served"
    assert req("/api/me")[0] == 401, "API needs a session"
    assert req("/api/login", b"email=x", "application/x-www-form-urlencoded")[0] == 415, "form posts are refused (CSRF)"
    assert req("/api/login", {"email": "test@example.test", "password": "wrong"})[0] == 401

    s, r = req("/api/login", {"email": "TEST@example.test", "password": "correct horse battery"})
    assert s == 200 and r["email"] == "test@example.test", r
    assert req("/api/me")[1]["email"] == "test@example.test"
    assert req("/api/server")[1]["idleStopMinutes"] >= 0

    # the first login is the owner: it adds and removes people; everyone changes only their own password
    def person():
        return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    anon, wife, wife2 = person(), person(), person()
    new = {"email": "Wife@example.test", "password": "a long enough one"}
    assert req("/api/people", new, opener=anon)[0] == 401 and req("/api/password", {"current": "x", "new": "y" * 12}, opener=anon)[0] == 401
    assert req("/api/people", {**new, "password": "short"})[0] == 400 and req("/api/people", {**new, "email": "nope"})[0] == 400
    assert req("/api/people", new)[0] == 200 and req("/api/people", new)[0] == 400, "no silent overwrite"
    for o in (wife, wife2):
        assert req("/api/login", new, opener=o)[0] == 200
    assert req("/api/me", opener=wife)[1] == {"email": "wife@example.test", "owner": False, "people": []}
    assert req("/api/me")[1]["people"] == ["test@example.test", "wife@example.test"]
    assert req("/api/people", {**new, "email": "c@example.test"}, opener=wife)[0] == 403
    assert req("/api/people/test@example.test", method="DELETE", opener=wife)[0] == 403 and req("/api/people/test@example.test", method="DELETE")[0] == 400
    assert req("/api/password", {"current": "wrong", "new": "another long one"}, opener=wife)[0] == 400
    assert req("/api/password", {"current": new["password"], "new": "another long one"}, opener=wife)[0] == 200
    assert req("/api/me", opener=wife)[0] == 200 and req("/api/me", opener=wife2)[0] == 401, "a new password signs out everywhere else"
    assert req("/api/login", new, opener=wife2)[0] == 401 and req("/api/login", {**new, "password": "another long one"}, opener=wife2)[0] == 200
    assert req("/api/password", {"current": "correct horse battery", "new": "owner new password"})[0] == 200 and req("/api/me")[1]["owner"], "the owner stays the owner"
    assert req("/api/people/wife@example.test", method="DELETE")[0] == 200
    assert req("/api/me", opener=wife)[0] == 401 and req("/api/login", {**new, "password": "another long one"}, opener=wife)[0] == 401, "removed at once"
    assert app.USERS.stat().st_mode & 0o777 == 0o600, "only the server reads the logins"

    s, vs = req("/api/voices")  # the old voice library, so old casts can be described in words
    assert s == 200 and "kokoro:af_heart" in [v["id"] for v in vs["voices"]], vs
    assert req("/api/voice/sample", {"voice": "kokoro:bm_george"})[0] in (404, 405), "no local voices any more"

    # films are saved on the server and shared
    fid = "0b9c1a2e-1111-4a4a-9f9f-123456789abc"
    s, sv = req(f"/api/films/{fid}", {"id": fid, "title": "Test film", "scenes": []}, method="PUT")
    assert s == 200 and sv["updatedAt"], sv
    assert any(f["id"] == fid and f["title"] == "Test film" for f in req("/api/films")[1]["films"])
    assert req("/api/films/..%2Fusers", {"id": "../users"}, method="PUT")[0] != 200, "no writing outside films/"
    req(f"/api/films/{fid}", method="DELETE")
    assert not req("/api/films")[1]["films"]

    # faces: generated (on fal.ai, faked here) and uploaded
    s, pj = req("/api/portrait", {"name": "Jack", "look": "man in his forties, grey beard", "filmLook": "Night"})
    assert s == 200, pj
    while (st := req(f"/api/clip/{pj['id']}")[1])["state"] not in ("done", "error"):
        time.sleep(0.2)
    assert st["state"] == "done" and st["url"].endswith(".png"), st
    face_url = st["url"]
    png = subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=gray:s=64x64", "-frames:v", "1", "-f", "image2", "-c:v", "png", "-"], capture_output=True, check=True).stdout
    b = "----mgface"
    body = f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="f.png"\r\nContent-Type: image/png\r\n\r\n'.encode() + png + f"\r\n--{b}--\r\n".encode()
    s, up = req("/api/portrait/upload", body, f"multipart/form-data; boundary={b}")
    assert s == 200 and up["url"].endswith(".jpg"), up
    def answer(i):
        while (st := req(f"/api/clip/{i}")[1])["state"] not in ("done", "error"):
            time.sleep(0.2)
        return st["data"]
    long = "Maya walks in. " * 1200  # 18,000 characters, kept whole
    s, one = req("/api/script", {"idea": long, "seconds": 30, "sceneSeconds": 30, "look": "Night"})
    one = answer(one["id"])
    assert len(one["scenes"]) == 1 and one["scenes"][0]["dur"] == 30 and one["scenes"][0]["shot"].startswith(long.strip()), "one long scene, nothing cut"
    assert req("/api/script", {"idea": "x" * 20001})[0] == 400 and req("/api/clip", {"shot": "x" * 20001})[0] == 400, "too long is said, not cut"
    s, film = req("/api/script", {"idea": "A keeper finds a letter.", "seconds": 30, "sceneSeconds": 10, "look": "Night"})
    film = answer(film["id"])
    assert s == 200 and len(film["scenes"]) == 3 and film["scenes"][0]["dur"] == 10 and film["scenes"][1]["start"] == 10, film

    for sc in film["scenes"]:  # H3 (faked here) makes each clip with its own voices and sound
        cast = [{**c, "sound": {"gender": "woman", "age": "adult", "accent": "Nigerian", "notes": "warm"}} for c in film["cast"]]
        s, j = req("/api/clip", {"shot": sc["shot"], "look": "Night", "seconds": sc["dur"], "cast": cast, "lines": sc["lines"],
                                 "engine": "turbo", "resolution": "768P"})
        while True:
            s, st = req(f"/api/clip/{j['id']}")
            if st["state"] in ("done", "error"): break
            time.sleep(0.3)
        assert st["state"] == "done" and st["keyframe"].endswith(".png"), st
        sc["clipUrl"] = st["url"]
    assert 'Ada (Nigerian woman, warm voice) says: "Test line."' == app.spoken([{"who": "Ada", "text": "Test line."}], cast)
    # who is on camera: speakers, then the script's list, then first names in the shot; pictures become references, place last
    fc = [{"name": "Maya Thornfield", "look": "curly hair", "face": "m.png"}, {"name": "Eli Carrington", "look": "sandy hair", "face": "e.png"},
          {"name": "Pastor Hollis Grant", "look": "black robe"}]
    names = lambda *a: [c["name"] for c in app.present(*a)]
    assert names("Maya holds a hymnal. Eli leans across.", [{"who": "Eli Carrington", "text": "hi"}], fc) == ["Eli Carrington", "Maya Thornfield"]
    assert names("The pastor blesses the couple.", [], fc, ["Maya Thornfield", "Eli Carrington", "Nobody"]) == [c["name"] for c in fc]
    assert names("They grant a wish to Mayan elites.", [], fc) == [], "parts of other words are not names"
    nave = {"name": "Nave", "inside": True, "look": "white walls", "picture": "n.png"}
    assert [r[1] for r in app.references(fc, nave, 8)] == ["Maya Thornfield", "Eli Carrington", "Nave"]
    assert "@Image3 is the place, Nave." in app.guide(app.references(fc, nave, 8), "@Image")
    assert "indoors" in app.setting(nave) and app.setting(None) == ""

    # the writer's own pictures: image1 becomes the model's name for it, only used ones are sent, a face is not sent twice
    mine = [{"name": "image1", "file": "m.png"}, {"name": "image2", "file": "dress.jpg"}, {"name": "image3", "file": "unused.jpg"}, {"name": "audio2", "file": "v.mp3"}]
    text, refs, snd = app.name_images("Maya from image1, voiced as audio2, wears the dress in Image 2, then image2 again; image 9 stays.", mine, app.references(fc, nave, 8), "@Image")
    assert snd == ["v.mp3"] and text == "Maya from @Image1, voiced as @Audio1, wears the dress in @Image4, then @Image4 again; image 9 stays.", text
    assert [str(r[2]) for r in refs] == ["m.png", "e.png", "n.png", "dress.jpg"] and "image2" not in app.guide(refs, "@Image"), refs
    assert req("/api/clip", {"shot": "She holds image2.", "images": [{"name": "image1", "url": up["url"]}]})[0] == 400, "a missing picture is said before paying"
    assert req("/api/clip", {"shot": "She holds image1.", "images": [{"name": "image1", "url": up["url"]}]})[0] == 200
    wav = subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=40", "-f", "wav", "-"], capture_output=True, check=True).stdout
    s, au = req("/api/audio/upload", body.replace(png, wav), f"multipart/form-data; boundary={b}")
    assert s == 200 and au["url"].endswith(".mp3") and req("/api/audio/upload", body.replace(png, b"nope"), f"multipart/form-data; boundary={b}")[0] == 400, au
    talk = {"shot": "She sounds like audio1.", "seconds": 4, "images": [{"name": "audio1", "url": au["url"]}]}
    assert req("/api/clip", {**talk, "engine": "muse"})[0] == 200 and req("/api/clip", {**talk, "engine": "turbo"})[0] == 400, "audio needs Muse"
    # a long description is filmed in the writer's own words, however the script model places the cuts
    idea = 'Maya is image1. She waits… "Not today!" she says.\nRain starts; 3.5 minutes pass. Then Eli comes in. He sits.'
    assert "".join(app.sentences(idea)) == idea
    for starts in ([1], [1, 3, 5], [1, 1, 1], [1, 99, 2], [None, None, None]):
        got = app.own_words(idea, starts)
        assert len(got) == len(starts) and all(got) and "".join("".join(got).split()) == "".join(idea.split()), (starts, got)
    assert app.own_words("One. Two.", [1, 2, 3]) is None
    assert app.begins(["A runs. ", "“Go,” he says. ", "A runs. ", "End."], ["A runs.", "Go, he says", "a runs", "Made up"]) == [1, 2, 3, None]
    assert app.own_words("A. B. C. D. E. F. G. H.", [1, None, None, None]) == ["A. B.", "C. D.", "E. F.", "G. H."], "an unknown cut is an even one"
    # their own script: they mark the cuts, and what holds for the whole film is in every scene
    script = "Warm light throughout.\nScene 1: The church\nMaya waits. In scene 2 she leaves.\nSCENE 2 - INT. BUS\nShe rides home.\nNo subtitles."
    parts = app.sentences(script)
    assert app.marked(parts) == [1, 4], parts
    assert app.own_words(script, [None, None], ["No subtitles"], app.marked(parts)) == ["Warm light throughout.\nThe church\nMaya waits. In scene 2 she leaves.\nNo subtitles.",
                                                                       "Warm light throughout.\nINT. BUS\nShe rides home.\nNo subtitles."], app.own_words(script, [None, None], ["No subtitles"], app.marked(parts))
    assert app.own_words("A runs. B sits. No subtitles.", [1, 2], ["No subtitles.", "Made up."]) == ["A runs. No subtitles.", "B sits. No subtitles."]
    assert app.own_words("A runs. No subtitles.", [1, 2], ["No subtitles."]) == ["A runs.", "No subtitles."], "a rule is never all a scene has"
    for text in ("Scene 1 only.\nThen more.", "Scene 1 and scene 2 are in church.\nScene 2 is dark.", "Part of it.\nPart 3 a\nScene 5\nScene 9"):
        assert app.marked(app.sentences(text)) == [], text
    mine2 = answer(req("/api/script", {"idea": script, "seconds": 30, "sceneSeconds": 15, "own": True})[1]["id"])
    assert [x["dur"] for x in mine2["scenes"]] == [15, 15] and "She rides home." in mine2["scenes"][1]["shot"] and "Maya" not in mine2["scenes"][1]["shot"], mine2
    assert len(answer(req("/api/script", {"idea": "He runs. He falls.", "seconds": 60, "sceneSeconds": 10, "own": True})[1]["id"])["scenes"]) == 2, "never more scenes than sentences"
    kept = app.keep_references("Maya is image1. The old kitchen is image2. Maya speaks with the voice in audio1. audio2 is soft music throughout.", {
        "cast": [{"name": "Maya Cole", "look": "guessed"}, {"name": "Eli Voss", "look": "tall"}], "places": [{"name": "Grandma's Kitchen", "look": "guessed"}, {"name": "Garden", "look": "green"}],
        "scenes": [{"shot": "She waits.", "who": ["Maya Cole"], "lines": []}, {"shot": "He waits.", "who": ["Eli Voss"], "lines": []}]})
    assert [x["look"] for x in kept["cast"] + kept["places"]] == ["exactly as in @image1", "tall", "exactly as in @image2", "green"], kept
    assert ["audio1" in s["shot"] for s in kept["scenes"]] == [True, False] and all("audio2" in s["shot"] for s in kept["scenes"]), kept
    clear = subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black@0:s=64x64,format=rgba", "-frames:v", "1", "-f", "image2", "-c:v", "png", "-"], capture_output=True, check=True).stdout
    s, see = req("/api/portrait/upload", body.replace(png, clear), f"multipart/form-data; boundary={b}")
    px = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(app.file_of(see["url"])), "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True).stdout
    assert min(px) > 240, "see-through pictures sit on white"
    from io import BytesIO
    from PIL import Image
    from pillow_heif import register_heif_opener
    register_heif_opener()
    for kind in ("HEIF", "AVIF", "WEBP", "JPEG", "GIF"):  # what iPhones, WhatsApp and browsers save, straight or in CMYK
        pic, turned = BytesIO(), Image.Exif()
        turned[0x0112] = 6
        Image.new("CMYK" if kind == "JPEG" else "RGB", (1600, 800)).save(pic, kind, **({"exif": turned} if kind == "JPEG" else {}))
        s, got = req("/api/portrait/upload", body.replace(png, pic.getvalue()), f"multipart/form-data; boundary={b}")
        assert s == 200 and Image.open(app.file_of(got["url"])).size == ((512, 1024) if kind == "JPEG" else (1024, 512)), (kind, got)
    assert req("/api/portrait/upload", body.replace(png, b"not a photo"), f"multipart/form-data; boundary={b}")[0] == 400

    # pictures on their own: listed for everyone, whatever shape, and a missing reference is said before paying
    assert req("/api/picture", {"prompt": " "})[0] == 400 and req("/api/picture", {"prompt": "@image1 smiling"})[0] == 400
    pic = answer(req("/api/picture", {"prompt": "@image1 smiling", "shape": "tall", "images": [{"name": "image1", "url": up["url"]}]})[1]["id"])
    assert req("/api/pictures")[1]["pictures"] == [pic] and Image.open(app.file_of(pic["url"])).size == (864, 1536), pic
    assert req("/api/pictures/..%2Fusers", method="DELETE")[0] != 500 and req(f"/api/pictures/{pic['id']}", method="DELETE")[0] == 200 and not req("/api/pictures")[1]["pictures"]
    assert req("/api/clip", {"shot": " "})[0] == 400, "an empty clip is never paid for"
    assert len(answer(req("/api/script", {"idea": "He runs.", "seconds": 5, "sceneSeconds": 5})[1]["id"])["scenes"]) == 1

    # places: written into every prompt in the same words, and drawn once
    assert film["scenes"][0]["shot"].endswith("Setting: Lighthouse room, indoors. round white room, iron stairs") and "place" not in film["scenes"][0], film
    assert app.setting(film["places"][0], film["scenes"][0]["shot"]).startswith(" This is indoors"), "not told twice"
    assert film["scenes"][0]["who"] == ["Ada"], film
    s, pj = req("/api/place", {**film["places"][0], "filmLook": "Night"})
    assert s == 200 and req("/api/place", {"name": "Nave"})[0] == 400, pj
    while (st := req(f"/api/clip/{pj['id']}")[1])["state"] not in ("done", "error"):
        time.sleep(0.2)
    assert st["state"] == "done", st
    s, j = req("/api/clip", {"shot": "Ada waits.", "seconds": 30, "engine": "muse", "place": {**film["places"][0], "picture": st["url"]}, "who": ["Ada"], "cast": cast})
    while (st := req(f"/api/clip/{j['id']}")[1])["state"] not in ("done", "error"):
        time.sleep(0.3)
    assert st["state"] == "done", st

    s, m = req("/api/movie", {"scenes": [{"clipUrl": x["clipUrl"]} for x in film["scenes"]]})
    assert s == 200, m
    def joined(i):
        while (st := req(f"/api/clip/{i}")[1])["state"] not in ("done", "error"):
            time.sleep(0.2)
        return st
    m = joined(m["id"])
    s, mp4 = req(m["url"])
    made = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(app.file_of(m["url"]))], capture_output=True, text=True).stdout)
    parts = sum(float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(app.file_of(x["clipUrl"]))], capture_output=True, text=True).stdout) for x in film["scenes"])
    assert len(film["scenes"]) > 1 and abs(made - parts) < 0.5 * len(film["scenes"]), ("every clip is in the one movie", made, parts)
    assert s == 200 and mp4[4:8] == b"ftyp", "movie is an mp4"
    assert req("/files/..%2Fusers.json")[0] == 404, "no path traversal"
    assert joined(req("/api/movie", {"scenes": [{"clipUrl": "/files/../users.json"}]})[1]["id"])["state"] == "error"
    assert req(m["url"], opener=urllib.request.build_opener())[0] == 401, "files need a session"

    req("/api/logout", {})
    assert req("/api/me")[0] == 401
    print("selftest ok")
finally:
    srv.terminate()
