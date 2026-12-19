# MovieGenAI

A private film studio. Describe a film in a sentence, and MovieGenAI writes the script, draws each scene, films it with the characters speaking their lines, then stitches the clips into one movie.

There's no GPU to rent and no subscription: every model runs on [fal.ai](https://fal.ai), paid per use with one key.

## How it works

| Step | Model | Cost (fal.ai, Dec 2026) |
| --- | --- | --- |
| Script and dialogue | A language model through fal's `any-llm` (Claude Haiku 5.5 by default) | $0.001 a script |
| Character faces and places, one picture each | Z-Image Turbo | $0.005 a megapixel |
| A still of each scene, for H3 only, drawn from those pictures | Nano Banana | $0.04 |
| Each scene's clip, with its voices and sound | MiniMax H3 Max Turbo, 5 to 15 s | $0.025 / $0.04 / $0.08 a second at 480p / 768p / 1080p |
| The same, at the best quality | Meta Muse Video 2, 5 to 30 s at 720p, straight from the pictures | $0.04 a second until 1 January 2027, then $0.08 |
| The movie | ffmpeg, on the server | free |

The server (`server/app.py`) runs on a small Runpod CPU pod with the films on a network volume. The fal key is a Runpod secret named `fal_key`, passed to the pod as `FAL_KEY`. The pod stops itself after 30 idle minutes (`MOVIEGEN_IDLE_STOP_MIN`, 0 keeps it on); start it again from runpod.io.

## Run it locally

No build step. Serve the folder with any static server, for example:

```bash
npx serve .
```

Then open `login.html`. Away from the server it runs in demo mode: any email and password sign in, and scripts and clips are placeholders.

The server's end-to-end test runs without fal.ai: `MOVIEGEN_FAKE=1 python server/selftest.py`.

## Files

| File | What it is |
| --- | --- |
| `login.html`, `login.css` | Landing page and sign-in |
| `index.html`, `app.css`, `app.js` | The studio: films, script, cast, scenes, timeline, movie player |
| `api.js` | The only link between the screen and the server; lists the server endpoints |
| `server/` | The server, its test, and the pod's start script |
| `tokens.css`, `base.css` | Colours, type and shared base styles |
| `assets/` | Landing page photos and footage |

## Security

The sign-in page only routes people. The real protection is the server: it checks the password and rejects every script, voice and clip request without a valid session. Never commit API keys; set them as Runpod secrets.

## Credits

Photographs and footage on the landing page are from [Pexels](https://www.pexels.com) under the Pexels License: video by cottonbro studio and dabatepatvideos; photographs by Min An, Nishant Ghosh, Andrea Prochilo, Johannes Plenio, Aleson Padilha and Alexey Demidov.
