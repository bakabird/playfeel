import json
import shutil
import subprocess
import sys

try:
    from PIL import Image
    from cards import card, fps, h, matte, ramp, scroll, vocabulary, w
    from soundtrack import soundtrack, rate
    from timeline import Timeline, gap, hold, reveal, roll
except ImportError as error:
    raise SystemExit(10) from error


def video_filter(draft, item):
    if draft["framing"] == "crop":
        center = item.get("center", draft["center"]) / 100
        layout = (
            f"format=rgb24,crop='min(iw,ih*9/16)':'min(ih,iw*16/9)':'clip(iw*{center:.8f}-ow/2,0,iw-ow)':(ih-oh)/2,"
            f"scale={w}:{h}:flags=lanczos"
        )
    else:
        layout = (
            f"scale={w}:{h}:force_original_aspect_ratio=decrease:flags=lanczos,"
            f"format=rgba,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black@0"
        )
    return f"fps={fps}:start_time=0,{layout},setsar=1,tpad=stop_mode=clone:stop_duration=0.1"


def playback(request, item, count, again, previous):
    board = card(again)
    for step in range(1, roll + 1):
        yield scroll(previous, board, step, roll)
    for _ in range(hold):
        yield board
    fit = request["draft"]["framing"] == "fit"
    frame_bytes = w * h * (4 if fit else 3)
    args = [
        request["ffmpeg"],
        "-v",
        "error",
        "-nostdin",
        "-ss",
        str(item["startMs"] / 1000),
        "-i",
        request["video"],
        "-an",
        "-frames:v",
        str(count),
        "-vf",
        video_filter(request["draft"], item),
        "-pix_fmt",
        "rgba" if fit else "rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
    ]
    with subprocess.Popen(args, stdout=subprocess.PIPE) as proc:
        try:
            for frame in range(count):
                data = proc.stdout.read(frame_bytes)
                if len(data) != frame_bytes:
                    raise SystemExit(13)
                if fit:
                    image = Image.frombytes("RGBA", (w, h), data)
                    if frame == 0:
                        bounds = image.getchannel("A").getbbox() or (0, 0, w, h)
                        background = matte(request["logo"], item["title"], again, bounds)
                    current = background.copy()
                    current.paste(image.crop(bounds), bounds)
                else:
                    current = Image.frombytes("RGB", (w, h), data)
                if frame == 0:
                    for step in range(1, reveal + 1):
                        if again:
                            yield current if step >= 5 else board
                        else:
                            curtain = current.copy()
                            curtain.paste(board, (0, -round(h * ramp(step / (reveal + 1)))))
                            yield curtain
                yield current
            if proc.wait() != 0:
                raise SystemExit(13)
        finally:
            if proc.poll() is None:
                proc.kill()


def sequence(request, plan):
    previous = None
    position = 0
    for at, size, scene, state in plan.scenes:
        if at > position:
            after = scene(0)
            for step in range(1, at - position + 1):
                yield scroll(previous, after, step, at - position)
        if callable(scene):
            for i in range(size):
                if i <= state:
                    previous = scene(i / fps)
                yield previous
        else:
            for previous in playback(request, scene, size - gap, state, previous):
                yield previous
        position = at + size


def encode(request, plan):
    args = [
        request["ffmpeg"],
        "-v",
        "error",
        "-y",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{w}x{h}",
        "-r",
        str(fps),
        "-i",
        "pipe:0",
        "-f",
        "f32le",
        "-ar",
        str(rate),
        "-ac",
        "2",
        "-i",
        "sound.f32",
        "-f",
        "ffmetadata",
        "-i",
        "chapters.txt",
        "-map",
        "0:v",
        "-map",
        "1:a",
        "-map_metadata",
        "2",
        "-map_chapters",
        "2",
        "-vf",
        "scale=out_color_matrix=bt709:flags=lanczos,format=yuv420p",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-g",
        "60",
        "-crf",
        "15",
        "-color_primaries",
        "bt709",
        "-colorspace",
        "bt709",
        "-color_trc",
        "bt709",
        "-threads",
        "6",
        "-force_key_frames",
        ",".join(str(n / fps) for n, _ in plan.chapters),
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-movflags",
        "+faststart",
        "video.mp4",
    ]
    with subprocess.Popen(args, stdin=subprocess.PIPE) as proc:
        try:
            previous = None
            for i, frame in enumerate(sequence(request, plan)):
                if frame is not previous:
                    buf = frame.tobytes()
                    previous = frame
                proc.stdin.write(buf)
                if i % fps == 0:
                    print(30 + int(68 * i / plan.frames), flush=True)
            proc.stdin.close()
            if proc.wait() != 0 or i + 1 != plan.frames:
                raise SystemExit(15)
        except BrokenPipeError as error:
            raise SystemExit(15) from error
        finally:
            if proc.poll() is None:
                proc.kill()


def main(request):
    vocabulary.update(request["words"])
    if not all(shutil.which(request[key]) for key in ("ffmpeg", "ffprobe")):
        raise SystemExit(14)
    try:
        streams = subprocess.check_output(
            [
                request["ffprobe"],
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type",
                "-of",
                "json",
                request["video"],
            ]
        )
        types = {s["codec_type"] for s in json.loads(streams)["streams"]}
        if "video" not in types:
            raise SystemExit(13)
        request["audio"] = "audio" in types
        plan = Timeline(request)
        plan.write()
        soundtrack(request, plan)
    except subprocess.CalledProcessError as error:
        raise SystemExit(13) from error
    encode(request, plan)


if __name__ == "__main__":
    main(json.load(sys.stdin.buffer))
