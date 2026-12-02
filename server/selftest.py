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
    assert s == 200 and up["url"].endswith(".png"), up
    s, film = req("/api/script", {"idea": "A keeper finds a letter.", "seconds": 30, "sceneSeconds": 10, "look": "Night"})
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
    # faces: the speaker's face first, then anyone named in the shot; characters without a face are skipped
    fc = [{"name": "Ada", "face": "a.png"}, {"name": "Bo", "face": "b.png"}, {"name": "Cy"}]
    assert [c["name"] for c in app.faces_in("Bo waves at Cy.", [{"who": "Ada", "text": "hi"}], fc)] == ["Ada", "Bo"]

    s, m = req("/api/movie", {"scenes": [{"clipUrl": x["clipUrl"]} for x in film["scenes"]]})
    assert s == 200, m
    s, mp4 = req(m["url"])
    assert s == 200 and mp4[4:8] == b"ftyp", "movie is an mp4"
    assert req("/files/..%2Fusers.json")[0] == 404, "no path traversal"
    assert req("/api/movie", {"scenes": [{"clipUrl": "/files/../users.json"}]})[0] == 500
    assert req(m["url"], opener=urllib.request.build_opener())[0] == 401, "files need a session"

    req("/api/logout", {})
    assert req("/api/me")[0] == 401
    print("selftest ok")
finally:
    srv.terminate()
