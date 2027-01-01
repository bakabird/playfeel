from functools import partial
from pathlib import Path
import re

from PIL import Image

from cards import fps, intro, outro, page, paragraphs, slogan, topic, split_line
from soundtrack import rate, samples, speak

roll, hold, reveal = 8, 19, 9
gap = roll + hold + reveal


def timecode(sample):
    ms = round(sample * 1000 / rate)
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"


def escape(text):
    return re.sub(r"([=;#\\])", r"\\\1", text)


class Timeline:
    def __init__(self, request):
        self.draft = request["draft"]
        self.logo = request["logo"]
        self.mark = Image.open(self.logo).convert("RGBA")
        self.peek = Image.open(request["peek"]).convert("RGBA").resize((816, 816), Image.Resampling.LANCZOS)
        self.ffmpeg = request["ffmpeg"]
        self.frames = 0
        self.scenes = []
        self.chapters = []
        self.lines = []
        self.clips = []
        self.total_lines = (
            3
            + 3 * len(self.draft["problems"])
            + sum(
                len(list(paragraphs(text)))
                for text in [
                    self.draft["overview"],
                    self.draft["shortReview"],
                    *[item["description"] for item in self.draft["problems"]],
                ]
            )
        )
        if self.total_lines > 240:
            raise SystemExit(16)
        self.compose()

    def say(self, at, line):
        voice = speak(self.ffmpeg, line, len(self.lines))
        start = self.frames * samples + round(at * rate)
        self.lines.append((start, line, voice))
        print(round(2 + 24 * len(self.lines) / self.total_lines), flush=True)
        return at + len(voice) / rate

    def scene(self, duration, still, settle):
        size = round(fps * duration)
        self.scenes.append((self.frames, size, still, round(settle * fps)))
        self.frames += size

    def text(self, text, label=None):
        rows = list(paragraphs(text))
        game = self.draft["game"]
        title = game if label == "概述" else self.draft.get("headline", game)
        capacity = 3 if label and len(title) > 7 else 4
        for index in range(0, len(rows), capacity):
            self.frames += 15 if not label and not index else 18
            at = 0.31
            if label and not index:
                self.chapters.append((self.frames, "游戏概述" if label == "概述" else label))
                at = self.say(0.25, f"《{game}》" if label == "概述" else label) + 0.32
            cues = []
            for line in rows[index : index + capacity]:
                cues.append((at, line))
                at = self.say(at, line) + (0.32 if label else 0.36)
            final = not label and index + capacity >= len(rows)
            self.scene(at + 0.5, partial(page, self.logo, label, title, cues, final), cues[-1][0] + 0.21)

    def clip(self, problem, again):
        count = max(1, round((problem["endMs"] - problem["startMs"]) * fps / 1000))
        self.clips.append((self.frames + gap, problem["startMs"] / 1000, count, again))
        self.scenes.append((self.frames, count + gap, problem, again))
        self.frames += count + gap

    def compose(self):
        self.chapters.append((0, "游感速评 · 片头"))
        self.scene(1.5, partial(intro, self.peek, self.draft["game"]), 0.45)
        self.text(self.draft["overview"], "概述")
        self.text(self.draft["shortReview"], "短评")
        for i, item in enumerate(self.draft["problems"]):
            self.frames += 18
            number = "问题" + "一二三四五六七八九"[i]
            title, category = item["title"], item["type"]
            self.chapters.append((self.frames, " · ".join([number, category, title])))
            title_at = self.say(0.15, number) + 0.27
            type_at = self.say(title_at, title) + 0.33
            end = self.say(type_at, "问题类型，" + category + "。")
            self.scene(end + 0.50, partial(topic, i, title, category, title_at, type_at), type_at + 1.17)
            self.clip(item, False)
            self.text(item["description"])
            self.clip(item, True)
        self.frames += 18
        self.chapters.append((self.frames, "游感 Playfeel · 片尾"))
        self.scene(self.say(0.23, slogan) + 1.02, partial(outro, self.mark), 0.65)

    def write(self):
        metadata = [
            ";FFMETADATA1",
            "title=" + escape(self.draft["game"]) + " · 游感速评",
            "artist=游感 Playfeel",
        ]
        for i, (start, name) in enumerate(self.chapters):
            end = self.chapters[i + 1][0] if i + 1 < len(self.chapters) else self.frames
            metadata.extend(
                ["[CHAPTER]", f"TIMEBASE=1/{fps}", f"START={start}", f"END={end}", "title=" + escape(name)]
            )
        Path("chapters.txt").write_bytes(("\n".join(metadata) + "\n").encode())
        cues = []
        for i, (start, line, voice) in enumerate(self.lines):
            end = start + len(voice) + round(rate * 0.095)
            if len(line) > 16:
                line = "\n".join(split_line(line))
            cues.append(f"{i + 1}\n{timecode(start)} --> {timecode(end)}\n{line}\n")
        Path("subtitles.srt").write_bytes("\n".join(cues).encode())
