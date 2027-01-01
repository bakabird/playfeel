import math
import subprocess
from functools import lru_cache

import numpy as np

from cards import fps, slogan
from host import narration

rate = 48000
samples = rate // fps


def pcm(ffmpeg, inputs, channels, filters):
    return subprocess.check_output(
        [
            ffmpeg,
            "-v",
            "error",
            "-nostdin",
            *inputs,
            "-vn",
            "-af",
            filters,
            "-ar",
            str(rate),
            "-ac",
            str(channels),
            "-f",
            "f32le",
            "-",
        ]
    )


def speak(ffmpeg, text, number):
    file, command = narration(number, text == slogan)
    spoken = text.replace("AI ", "A-I，") if text == slogan else text
    spoken = spoken.translate(str.maketrans("", "", "《》「」『』[]")).strip()
    if not spoken.endswith(("！", "？", "。", ".", "!", "?")):
        spoken += "。"
    try:
        subprocess.run(command, input=spoken.encode(), check=True, timeout=30)
        raw = pcm(ffmpeg, ["-i", file], 1, "highpass=f=90")
    except (subprocess.SubprocessError, OSError) as error:
        raise SystemExit(11) from error
    voice = np.frombuffer(raw, dtype="<f4").copy()
    if len(voice) < 960 or np.max(np.abs(voice)) < 0.001:
        raise SystemExit(11)
    voice[:480] *= np.linspace(0, 1, 480)
    voice[-480:] *= np.linspace(1, 0, 480)
    voice *= 10 ** (-18.75 / 20) / np.sqrt(np.mean(voice**2))
    return voice


@lru_cache(32)
def tone(k):
    x = np.arange(4 * rate) / rate
    freq = 440 * (2 ** ((k - 69) / 12))
    phase = math.tau * freq * x
    y = (
        0.75 * np.sin(phase)
        + 0.25 * np.sin(phase * 1.0018)
        + 0.23 * np.sin(phase * 2.001) * np.exp(-2 * x)
        + 0.06 * np.sin(phase * 3.008) * np.exp(-4 * x)
    )
    y *= np.exp(-x / (1.36 * 2 ** ((60 - k) / 28))) * (1 - np.exp(-x / 0.013)) * np.clip((4 - x) * 1.5, 0, 1)
    return y.astype("float32")


def score(music, chapters, clips):
    def note(at, k, vol, pan):
        onset = round(at * rate)
        wave = tone(k)[: max(0, len(music) - onset)]
        music[onset : onset + len(wave)] += wave[:, None] * vol * np.sqrt([1 - pan, 1 + pan])

    chords = [
        ((38, 57, 61, 66), 69),
        ((42, 57, 62, 66), 64),
        ((43, 55, 62, 71), 69),
        ((45, 59, 64, 69), 73),
        ((35, 54, 62, 66), 69),
        ((43, 55, 62, 71), 74),
        ((42, 57, 62, 69), 66),
        ((40, 55, 59, 66), 71),
        ((45, 55, 61, 64), 69),
        ((38, 57, 62, 66), 74),
    ]

    def motif(at, ending):
        note(at + 0.015, 38, 0.53, 0)
        note(at + 0.035, 57, 0.38, -0.28)
        note(at + 0.070, 66, 0.37, 0.32)
        for t, pitch, volume in [(0.09, 62, 0.59), (0.25, 69, 0.50), (0.46, 74, 0.52)]:
            note(at + t, pitch, volume, -0.07)
        if not ending:
            return
        note(at + 1.10, 66, 0.32, -0.3)
        note(at + 1.18, 69, 0.30, 0.25)
        note(at + 1.73, 50, 0.42, 0)
        note(at + 1.83, 57, 0.30, -0.20)
        note(at + 1.92, 62, 0.40, 0.25)
        note(at + 2.08, 74, 0.28, 0.08)

    motif(0, False)
    motif(chapters[-1][0] / fps, True)
    sections = [chapters[1][0], *[at for at, _ in chapters[3:]]]
    progressions = [
        [0, 1, 2, 3, 4, 6, 7, 8, 9],
        [2, 6, 7, 3, 0, 1, 4, 5, 7, 8, 9],
        [4, 1, 2, 9, 7, 8, 4, 6, 2, 3, 9],
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 4, 5, 6, 7, 8, 9],
    ]
    for sec, (a, b) in enumerate(zip(sections, sections[1:])):
        sequence = progressions[sec % len(progressions)]
        count = max(2, round((b - a) / fps / 3.35))
        span = (b - a) / fps / count
        for j in range(count):
            onset = a / fps + j * span
            chord, melody = chords[sequence[j % len(sequence)] if j < count - 1 else 9]
            for dt, i, p, volume in [
                (0, 0, 0, 0.48),
                (0.08, 1, -0.42, 0.36),
                (0.56, 2, 0.26, 0.36),
                (0.62, 3, -0.22, 0.31),
            ]:
                note(onset + dt, chord[i], volume, p)
            note(onset + span * 0.51, melody, 0.23, 0.31)
            if (j + sec) % 3 == 1 and j < count - 1:
                note(onset + span * 0.84, chord[2], 0.21, -0.38)
    for at, _, _, repeat in clips:
        onset = (at - 29) / fps
        note(onset, 74, 0.20, -0.14)
        note(onset + 0.12, 78 if repeat else 81, 0.155, 0.14)
    energy = np.einsum("ij,ij->", music, music, dtype="float64") / music.size
    music *= 10 ** (-35 / 20) / math.sqrt(energy)
    music[-rate:] *= np.cos(np.linspace(0, np.pi / 2, rate))[:, None] ** 2
    music[:2400] *= np.linspace(0, 1, 2400)[:, None]


def soundtrack(request, plan):
    mix = np.zeros((plan.frames * samples, 2), dtype="float32")
    score(mix, plan.chapters, plan.clips)
    for start, _, voice in plan.lines:
        mix[start : start + len(voice)] += voice[:, None]
    if request["audio"]:
        for at, src, count, repeat in plan.clips:
            if not repeat:
                inputs = ["-ss", str(src), "-i", request["video"], "-t", str(count / fps)]
                raw = pcm(request["ffmpeg"], inputs, 2, "aresample=async=1:first_pts=0")
                original = np.frombuffer(raw, "<f4").reshape(-1, 2)[: count * samples].copy()
                fade = min(len(original) // 2, rate // 2)
                if fade:
                    original[:fade] *= np.linspace(0, 1, fade)[:, None]
                    original[-fade:] *= np.linspace(1, 0, fade)[:, None]
            mix[at * samples : at * samples + len(original)] += original
    with open("sound.f32", "wb") as file:
        for start in range(0, len(mix), rate):
            chunk = mix[start : start + rate]
            peak = np.abs(chunk) / 0.81
            limited = np.where(
                peak > 0.8, np.sign(chunk) * 0.81 * (0.8 + 0.2 * np.tanh((peak - 0.8) / 0.2)), chunk
            )
            limited.astype("<f4").tofile(file)
