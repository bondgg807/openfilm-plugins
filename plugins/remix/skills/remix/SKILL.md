---
name: remix
description: Splicing several talking-head takes into one short video in OpenFilm, by fixed narrative role (opening, teacher intro, product intro, ending). Read it when the person asks to remix, mix together, or splice several raw takes into one promo clip.
---

# Remix

Remix picks one continuous run of sentences from each of four different raw talking-head takes — opening, teacher
intro, product intro, ending — and splices the four into one new clip on the timeline, in that order. Each of the
four comes from a different source video; a video is never used for two of the four in the same remix. This keeps
the result from feeling choppy: instead of jumping between many short snippets from several takes, each of the four
parts stays one unbroken piece of one take.

This is a panel feature (the "混剪"/Remix tab), not a chat command: pick a folder of raw takes, click "生成文案" to
have the model propose and validate the four picks (it retries once if its first proposal breaks a rule), review the
preview, then click "铺到时间线" to commit it to the project's timeline.

The four roles are fixed and not configurable:

- **开头 (opening)** — grabs attention, poses the problem.
- **介绍老师 (teacher intro)** — who the teacher is, their background.
- **介绍产品 (product intro)** — what the product/course/book is, what it covers.
- **结尾 (ending)** — call to action, wrap-up.

Hard rules the model's proposal is checked against (it is asked to retry once with the violations listed if it
breaks any of these):

1. Each role's pick must be a single continuous run of sentences within one source video — not sentences stitched
   together from different videos, and not a skip-around within one video.
2. The four roles must come from four different source videos.
3. The first sentence of each role can't open with a word that only makes sense as a continuation of something said
   earlier in that take (e.g. "这", "所以", "然后") — it has to stand on its own once spliced in.
4. Total duration defaults to 50–80 seconds (±10%); pass a target in the panel to override it.

## The transcription environment

Remix transcribes each raw take with an offline FunASR model through Python, which is **not** found on PATH. Same
requirement as the 粗剪 (rough cut) plugin, but its own separate environment variables (the two plugins don't share a
transcription process or cache):

- `REMIX_PYTHON` — the `python.exe` of the virtualenv that has `funasr` and `torch` installed.
- `MODELSCOPE_CACHE` — the folder the ASR model was downloaded to (without it the model re-downloads).

`ffmpeg` must be on PATH. Transcripts are cached under `<project>/.film/remix/`, so the same take is only transcribed
once. Which model/agent does the picking is read from the plugin's own `runtime.json` (`agent`/`model` fields,
git-ignored, machine-specific).
