import math
import re
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageColor, ImageDraw, ImageFont

from host import chinese_font

w, h = 1080, 1920
fps = 30
paper = "#ffffff"
black = "#111111"
blue = "#3656c8"
brand_panel = "#4057ae"
on_blue = "#f1f4ff"
cue_panel = "#344870"
on_cue = "#e2e9f7"
gray = "#545f73"
rule = "#dfe3eb"
slogan = "游感，AI 懂「好玩」吗？"
fontpath = chinese_font()
avenir = Path("/System/Library/Fonts/Avenir Next.ttc")
vocabulary = set()


def load_font(path, size, index):
    try:
        return ImageFont.truetype(path, size, index=index)
    except (OSError, ValueError) as error:
        raise SystemExit(12) from error


@lru_cache(48)
def face(sz, wt=11):
    index = wt if fontpath.name == "PingFang.ttc" else 2 if fontpath.name == "NotoSansCJK-Regular.ttc" else 0
    return load_font(fontpath, sz, index)


def words(im, txt, x, y, sz, c=black, wt=11, stroke=0):
    ft = face(sz, wt)
    ImageDraw.Draw(im).text((x, y), txt, anchor="lm", font=ft, fill=c, stroke_width=stroke)


def ramp(t):
    t = max(0, min(1, t))
    return t * t * t * (10 - 15 * t + 6 * t * t)


def tint(c, q):
    return tuple(int(a + (b - a) * q) for a, b in zip(ImageColor.getrgb(paper), ImageColor.getrgb(c)))


def segment(im, xy, c, size):
    ImageDraw.Draw(im).line(xy, fill=c, width=size, joint="curve")


def slide(im, elem, x, y, progress):
    if progress <= 0:
        return
    if progress >= 1:
        im.paste(elem, (x, y))
    else:
        im.paste(elem, (x, y + round((1 - progress) * 31)), Image.new("L", elem.size, round(255 * progress)))


def card(again):
    result = Image.new("RGB", (w, h), cue_panel)
    icon = Image.new("RGB", (840, 840), cue_panel)
    d = ImageDraw.Draw(icon)
    if again:
        d.arc((138, 139, 706, 707), -139, 182, fill=on_cue, width=59)
        d.polygon([(148, 360), (148, 152), (356, 360)], fill=on_cue)
    else:
        d.ellipse((132, 132, 708, 708), outline=on_cue, width=50)
    d.polygon([(357, 290), (357, 550), (555, 420)], fill=on_cue)
    result.paste(icon.resize((210, 210), Image.Resampling.LANCZOS), (435, 667))
    text = "再看一遍" if again else "请看原片"
    ImageDraw.Draw(result).text((540, 1055), text, anchor="mm", fill=on_cue, font=face(216), stroke_width=4)
    return result


def scroll(old, new, step, count):
    shift = round(h * ramp(step / (count + 1)))
    im = Image.new("RGB", (w, h), paper)
    im.paste(old, (0, -shift))
    im.paste(new, (0, h - shift))
    return im


@lru_cache(16)
def latin(n):
    return load_font(avenir, n, 0) if avenir.is_file() else face(n)


def ink(base, fg, q):
    return tuple(int(a + (b - a) * q) for a, b in zip(ImageColor.getrgb(base), ImageColor.getrgb(fg)))


def center(im, txt, y, ft, color, stroke=0):
    assert ft.getlength(txt) < 990, txt
    ImageDraw.Draw(im).text((540, y), txt, font=ft, fill=color, stroke_width=stroke, anchor="mm")


def intro(peek, game, t):
    im = Image.new("RGB", (w, h), paper)
    d = ImageDraw.Draw(im)
    d.rectangle((0, 1056, w, h), brand_panel)
    move = ramp(t / 0.43)
    x = 162
    y = 188
    edge = 174
    actor = peek.crop((edge, 0, peek.width, peek.height))
    im.paste(actor, (x + edge + round(42 * (1 - move)), y), actor)
    pixel = peek.crop((0, 0, edge, peek.height))
    im.paste(pixel, (x, y - round(58 * math.sin(math.pi * move))), pixel)
    anchor = 1308 + round(21 * (1 - move))
    name = face(132)
    english = latin(119)
    left = round((w - name.getlength("游感") - 34 - english.getlength("Playfeel")) / 2)
    words(im, "游感", left, anchor, 132, on_blue, stroke=2)
    d.text((left + name.getlength("游感") + 34, anchor + 6), "Playfeel", font=english, fill=on_blue, anchor="lm")
    lines = [game] if fitted(game, 78, 880) >= 56 else split_line(game)
    size = min(fitted(line, 78, 880) for line in lines)
    for index, line in enumerate(lines):
        center(im, line, round(1535 + (index - (len(lines) - 1) / 2) * size * 1.45), face(size), on_blue)
    return im


def outro(mark, t):
    im = Image.new("RGB", (w, h), brand_panel)
    p = ramp(t / 0.45)
    size = round(402 + 30 * p)
    mask = mark.getchannel("A").resize((size, size), Image.Resampling.LANCZOS)
    x = (w - size) // 2
    y = round(437 + 26 * (1 - p))
    im.paste(on_blue, (x, y, x + size, y + size), mask)
    center(im, "Playfeel", round(1024 + 23 * (1 - p)), latin(158), on_blue)
    tail = ramp((t - 0.17) / 0.45)
    center(im, slogan, round(1290 + 30 * (1 - tail)), face(84), ink(brand_panel, on_blue, tail), 1)
    return im


def fitted(text, maximum, width, weight=11):
    return min(maximum, int(width * 64 / max(1, face(64, weight).getlength(text))))


@lru_cache(512)
def split_line(text):
    if len(text) < 2:
        return [text]

    protected = set()
    for word in vocabulary:
        start = text.find(word)
        while start >= 0:
            protected.update(range(start + 1, start + len(word)))
            start = text.find(word, start + len(word))

    def penalty(i):
        before, after = text[i - 1], text[i]
        boundary = before in "，、：。；！？,.!? " or after in "「『“《"
        inside = after in "，。！？、」』”）》.!?," or before in "「『“（《"
        split_number = before in "一二三四五六七八九十两几" and after in "天个种项次张段条"
        dangling = before in "从把向被将与及到给按让在" or after in "了的着过"
        distance = abs(i - len(text) / 2)
        return (
            distance
            + 28 * inside
            + 6 * (i in protected or split_number)
            + 2 * dangling
            - 0.23 * len(text) * boundary
            + max(0, distance - len(text) * 0.24) * 4
        )

    i = min(range(1, len(text)), key=penalty)
    return [text[:i].strip(), text[i:].strip()]


def paragraphs(text):
    for raw in text.splitlines():
        line = raw.strip()
        while len(line) > 32:
            boundary = max(
                (m.end() for m in re.finditer("[，。、？！；：,.!? ]", line[:29]) if m.end() >= 14),
                default=26,
            )
            yield line[:boundary].strip()
            line = line[boundary:].strip()
        if line:
            yield line


@lru_cache(12)
def header(logo, label, headline):
    im = Image.new("RGB", (w, h), paper)
    logo = Image.open(logo).convert("RGBA").resize((84, 84), Image.Resampling.LANCZOS)
    im.paste(logo, (79, 117), logo)
    words(im, "游感", 182, 162, 51)
    ImageDraw.Draw(im).text((307, 165), "Playfeel", fill=black, font=latin(45), anchor="lm")
    words(im, "AI 录像速评", 765, 163, 41, gray, 7)
    segment(im, (90, 246, 983, 246), rule, 3)
    if fitted(headline, 132, 896) < 40:
        ImageDraw.Draw(im).rounded_rectangle((82, 304, 302, 399), 18, blue)
        words(im, label, 134, 351, 57, on_blue)
        lines = [line for half in split_line(headline) for line in split_line(half)]
        size = min(fitted(line, 70, 894) for line in lines)
        step = round(size * 1.37)
        for i, line in enumerate(lines):
            words(im, line, 82, 488 + i * step, size, black, 11, 1)
        return im, 580 + 3 * step
    ImageDraw.Draw(im).rounded_rectangle((765, 365, 985, 470), 18, blue)
    words(im, label, 817, 415, 57, on_blue)
    if fitted(headline, 132, 638) >= 88:
        words(im, headline, 82, 417, fitted(headline, 132, 638), black, 11, 2)
        return im, 576
    a, b = split_line(headline)
    size = min(fitted(a, 121, 638), fitted(b, 121, 896))
    words(im, a, 82, 420, size, black, 11, 2)
    words(im, b, 82, 420 + round(size * 1.34), size, blue, 11, 2)
    return im, 560 + round(size * 1.34)


@lru_cache(10)
def paragraph(line, final):
    row = Image.new("RGB", (w, 254), paper)
    lines = split_line(line) if len(line) > 12 else [line]
    ImageDraw.Draw(row).rectangle((92, 54, 117, 79), blue)
    for i, text in enumerate(lines):
        bold = i == len(lines) - 1
        color = blue if final else black
        weight = 11 if bold else 7
        x = 132 if text.startswith(("「", "『", "“")) else 159
        size = fitted(text, 68 if bold else 62, 994 - x, weight)
        words(row, text, x, 64 + 102 * i, size, color if bold else gray, weight, int(bold))
    return row


def page(logo, label, headline, rows, final, t):
    if label:
        base, top = header(logo, label, headline)
        im = base.copy()
        if len(rows) <= 2:
            top = max(top, 895 if len(rows) == 1 else 810)
    else:
        im = Image.new("RGB", (w, h), paper)
        top = round((h - 230 - 328 * (len(rows) - 1)) / 2)
    step = min(345, (h - 100 - top - 222) // max(1, len(rows) - 1))
    for k, (at, line) in enumerate(rows):
        p = ramp((t - at + 0.30) / 0.49)
        if not p:
            continue
        y = top + step * k
        if k:
            segment(im, (159, y - 39, 159 + round(p * 810), y - 39), tint(rule, p), 2)
        slide(im, paragraph(line, final and k == len(rows) - 1), 0, y, p)
    return im


@lru_cache(9)
def title_lines(text):
    if len(text) <= 6:
        return [text]
    if len(text) > 32:
        a, b = split_line(text)
        return split_line(a) + split_line(b)
    return split_line(text)


def topic(idx, title, category, ta, shift, t):
    im = Image.new("RGB", (w, h + 158), paper)
    p = ramp((t - ta + 0.48) / 0.60)
    y = round(957 - 421 * p)
    sz = round(159 - 85 * p)
    number = "问题 " + str(idx + 1)
    width = face(sz).getlength(number)
    x = round(540 - 450 * p - width * (1 - p) / 2)
    words(im, number, x, y, sz, blue, 11, round(2 - p))
    if p > 0.65:
        left = x + width + 40
        segment(im, (left, y, round(left + (985 - left) * (p - 0.65) / 0.35), y), rule, 3)
    show = ramp((t - ta + 0.13) / 0.35)
    if show:
        block = Image.new("RGB", (w, 544), paper)
        lines = title_lines(title)
        step = 115 if len(lines) > 2 else 212
        maximum = min(fitted(line, 80, 898) for line in lines) if len(lines) > 2 else 147
        for j, line in enumerate(lines):
            y = 248 + round(step * (j - (len(lines) - 1) / 2))
            size = fitted(line, maximum, 898)
            words(block, line, 84, y, size, black, 11, 2)
        span = round(face(size).getlength(lines[-1]))
        prog = ramp((t - ta - 0.72) / 0.65)
        if span and prog:
            y += round(size * 0.60) + 14
            segment(block, (84, y, 84 + int(span * prog), y), blue, 10)
        slide(im, block, 0, 650, show)
    q = ramp((t - shift + 0.26) / 0.42)
    if q:
        element = Image.new("RGB", (906, 178), paper)
        words(element, "问题类型", 4, 86, 57, gray, 7)
        reveal = ramp((t - shift - 0.74) / 0.4)
        if reveal:
            lines = split_line(category) if len(category) > 12 else [category]
            size = min(fitted(s, 66, 532) for s in lines)
            width = max(368, round(max(face(size).getlength(s) for s in lines)) + 96)
            ImageDraw.Draw(element).rounded_rectangle(
                (282, 17, 282 + width, 155), 22, ink(paper, blue, reveal)
            )
            for j, line in enumerate(lines):
                y = 86 + round((j - (len(lines) - 1) / 2) * size * 1.26)
                ImageDraw.Draw(element).text(
                    (282 + width // 2, y), line, font=face(size), fill=on_blue, anchor="mm"
                )
        slide(im, element, 87, 1238, q)
    delta = round(ramp((t - shift + 0.44) / 0.76) * 156)
    return im.crop((0, delta, w, h + delta))


def matte(logo, title, again, bounds):
    im = Image.new("RGB", (w, h), black)
    _, top, _, bottom = bounds
    if min(top, h - bottom) < 390:
        return im
    y = top - 134
    mask = Image.open(logo).getchannel("A").resize((100, 100), Image.Resampling.LANCZOS)
    im.paste(paper, (72, y - 50, 172, y + 50), mask)
    words(im, "游感", 185, y, 54, paper)
    d = ImageDraw.Draw(im)
    d.text((312, y + 3), "Playfeel", font=latin(50), fill=paper, anchor="lm")
    d.rounded_rectangle((798, y - 48, 994, y + 48), 17, blue)
    d.text((896, y), "重播" if again else "原片", font=face(49), fill=on_blue, anchor="mm")
    lines = title_lines(title)
    size = min(fitted(line, 66, 890) for line in lines)
    step = min(round(size * 1.37), 245 // len(lines))
    size = min(size, round(step * 0.82))
    for i, line in enumerate(lines):
        center(im, line, bottom + 108 + i * step, face(size), paper)
    return im
