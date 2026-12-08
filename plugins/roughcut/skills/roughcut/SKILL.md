---
name: roughcut
description: Rough-cutting a talking-head (voice-over) video on the timeline from its own transcript in OpenFilm. Read it when the person asks to rough-cut, tighten or clean up a talking-head take, drop retakes, filler words ("um", "uh") or on-set chatter, or shorten the breath gaps and pauses between sentences of a spoken clip.
---

# Rough cut

Rough cut takes one talking-head video already on the timeline and cuts it down by what was said: it drops the
retakes, the filler words, the on-set chatter and the off-script talk, and shortens the breath gaps between
sentences. It transcribes the clip offline (word-level timing), works out which stretches to keep, and applies the
cut in one edit — the kept clip becomes the first piece, the rest become copies of it (same file, each its own `#t=`),
and clips after it on the same track slide up to fill the removed time. This is for spoken takes, not for music, B-roll
or montage.

`openfilm roughcut` cuts the one talking-head video on the timeline; with more than one, name its clip id:
`openfilm roughcut <clip-id>`. `openfilm roughcut --help` lists the options. The common ones:

- `--script <file>` — the script the person read (a `.txt`). It proofreads misheard words and spots off-script talk,
  so give it whenever the person has the script.
- `--pause <seconds>` — how long a gap to leave between sentences: `0.1`, `0.2` (default) or `0.3`. Shorter is
  snappier. If the person says it still feels too loose or too choppy, change this and run it again.
- `--dry-run` — work out the plan and print the cuts without changing the film. Use it to show the person what would
  go before committing, when they ask to see first.
- `--all` — take every cut suggestion, not just the confident ones. Breath gaps and pauses are always tightened
  regardless; `--all` only widens which retakes/fillers/chatter get dropped.

Say what it did (how much shorter, what kinds of things it dropped) and point at any warning it printed. The cut is
one edit, so the person's undo puts the clip back whole.

## The transcription environment

Rough cut transcribes with an offline FunASR model through Python, which is **not** found on PATH. Two environment
variables must be set when the command runs (the desktop app sets them; from a shell, set them yourself):

- `ROUGHCUT_PYTHON` — the `python.exe` of the virtualenv that has `funasr` and `torch` installed.
- `MODELSCOPE_CACHE` — the folder the ASR model was downloaded to (without it the model re-downloads).

`ffmpeg` must be on PATH (it extracts the audio). The transcript is cached under `<project>/.film/roughcut/`, so the
same clip is only transcribed once — changing `--pause`, `--script` or `--all` and running again is fast.
