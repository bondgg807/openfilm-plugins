"""粗剪的转写:一条视频 → 逐字时间戳 + 句子 + 音量包络,写成一个 JSON 文件。

只做转写,不做任何删减判断(那在 src/roughcut-plan.mjs,改档位、改勾选不用重新转写)。用的是混剪装好的同一个
Python 运行环境(src/remix-runtime.mjs),但和混剪的代码、数据库都没有关系。

用法:python -X utf8 transcribe.py --input <视频> --output <json> [--device auto]
stdout 每行一个 JSON:进度 `{"progress": true, "stage": "..."}`,最后一行 `{"ok": true}` 或 `{"ok": false, "error": "..."}`。

输出:
  duration   音频时长(秒)
  words      [{"t": "字", "s": 起, "e": 止}],按时间顺序;标点不是字,挂在前一个字的 "p" 上
  sentences  [{"s": 起, "e": 止, "w": [第一个字的序号, 最后一个字的序号 + 1]}],按标点切的句子(逗号也切)
  energy     每 10 毫秒一个音量(dB,取整),给停顿边界找最安静的落点
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

# 应用装的运行环境在 python.exe 旁边留一个 remix-runtime.json,写着模型放哪;必须在 import funasr 之前设好
_runtime_marker = Path(sys.executable).resolve().parent / "remix-runtime.json"
if _runtime_marker.is_file() and "MODELSCOPE_CACHE" not in os.environ:
    try:
        os.environ["MODELSCOPE_CACHE"] = json.loads(_runtime_marker.read_text(encoding="utf-8"))["models"]
    except (OSError, ValueError, KeyError):
        pass

PUNCT = set("，。？！、；：,.!?;:…—-“”\"'‘’（）()《》【】[] ")
FRAME = 0.01  # 音量包络的帧长(秒)
RATE = 16000


def say(obj: dict) -> None:
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def extract_audio(video: str, out: Path) -> None:
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-nostdin", "-i", video, "-vn", "-ac", "1", "-ar", str(RATE), "-f", "wav", str(out)],
        check=True, capture_output=True,
    )


def energy_of(wav: Path) -> tuple[float, list[int]]:
    import numpy as np
    import wave

    with wave.open(str(wav), "rb") as f:
        frames = f.readframes(f.getnframes())
    samples = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    hop = int(RATE * FRAME)
    n = len(samples) // hop
    if n == 0:
        return len(samples) / RATE, []
    blocks = samples[: n * hop].reshape(n, hop)
    rms = np.sqrt(np.mean(blocks * blocks, axis=1)) + 1e-9
    return len(samples) / RATE, [int(round(v)) for v in (20 * np.log10(rms)).tolist()]


def resolve_device(device: str) -> str:
    if device != "auto":
        return device
    try:
        import torch
        return "cuda:0" if torch.cuda.is_available() else "cpu"
    except ImportError:
        return "cpu"


def units_of(text: str) -> list[tuple[str, str]]:
    """一句的文字切成和时间戳一一对应的单位:汉字一个一个,连续的字母数字算一个。返回 [(单位, 紧跟的标点)]。"""
    out: list[list[str]] = []
    i = 0
    while i < len(text):
        c = text[i]
        if c in PUNCT or c.isspace():
            if out:
                out[-1][1] += c.strip()
            i += 1
            continue
        if c.isascii() and c.isalnum():
            j = i
            while j < len(text) and text[j].isascii() and (text[j].isalnum() or text[j] in "'"):
                j += 1
            out.append([text[i:j], ""])
            i = j
            continue
        out.append([c, ""])
        i += 1
    return [(u, p) for u, p in out]


def words_of(item: dict) -> tuple[list[dict], list[dict]]:
    """整段的 text 和 timestamp 一一对应(sentence_info 里每句的 timestamp 会错开一两个字,不用它)。
    句子按标点自己切:每个标点结束一句(逗号也算,重读常常就是半句)。"""
    units = units_of(str(item.get("text", "")))
    stamps = item.get("timestamp") or []
    if len(units) != len(stamps):
        raise RuntimeError(f"FunASR 的文字和逐字时间对不上:{len(units)} 个字,{len(stamps)} 个时间")
    words = [{"t": u, "s": round(s / 1000, 3), "e": round(e / 1000, 3), **({"p": p} if p else {})}
             for (u, p), (s, e) in zip(units, stamps)]
    sentences: list[dict] = []
    first = 0
    for i, w in enumerate(words):
        if w.get("p") or i == len(words) - 1:
            sentences.append({"s": words[first]["s"], "e": w["e"], "w": [first, i + 1]})
            first = i + 1
    return words, sentences


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--device", default="auto")
    args = parser.parse_args()
    try:
        with tempfile.TemporaryDirectory(prefix="roughcut_") as tmp:
            say({"progress": True, "stage": "audio"})
            wav = Path(tmp) / "a.wav"
            extract_audio(args.input, wav)
            duration, energy = energy_of(wav)
            say({"progress": True, "stage": "model"})
            from funasr import AutoModel
            model = AutoModel(model="paraformer-zh", vad_model="fsmn-vad", punc_model="ct-punc",
                              device=resolve_device(args.device), disable_update=True)
            say({"progress": True, "stage": "transcribe"})
            result = model.generate(input=str(wav), batch_size_s=300)
            words, sentences = words_of(result[0]) if result else ([], [])
        out = {"duration": round(duration, 3), "frame": FRAME, "words": words, "sentences": sentences, "energy": energy}
        Path(args.output).write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        say({"ok": True})
        return 0
    except subprocess.CalledProcessError as e:
        say({"ok": False, "error": f"抽取音频失败:{(e.stderr or b'').decode('utf-8', 'replace').strip()[-300:]}"})
        return 1
    except Exception as e:  # noqa: BLE001 给界面的是一句能读的错误
        say({"ok": False, "error": f"{type(e).__name__}: {e}"})
        return 1


if __name__ == "__main__":
    sys.exit(main())
