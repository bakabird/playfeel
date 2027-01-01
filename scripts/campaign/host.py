import glob
import os
import sys
from pathlib import Path


def chinese_font():
    override = os.environ.get("TOTOLOOK_CAMPAIGN_FONT")
    if override:
        return Path(override)
    if sys.platform == "darwin":
        assets = "/System/Library/AssetsV2/com_apple_MobileAsset_Font*/*/AssetData/PingFang.ttc"
        candidates = [
            "/System/Library/Fonts/PingFang.ttc",
            *glob.glob(assets),
            "/System/Library/Fonts/STHeiti Medium.ttc",
        ]
    elif sys.platform == "win32":
        fonts = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts"
        candidates = [fonts / name for name in ("msyh.ttc", "simhei.ttf", "simsun.ttc")]
    else:
        candidates = [
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/google-noto-sans-cjk-fonts/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
        ]
    for file in candidates:
        path = Path(file)
        if path.is_file():
            return path
    raise SystemExit(12)


def narration(number, closing):
    espeak = os.environ.get("TOTOLOOK_ESPEAK")
    if sys.platform == "darwin" and not espeak:
        file = Path(f"speech-{number}.aiff")
        return file, ["/usr/bin/say", "-v", "Tingting", "-r", "187" if closing else "207", "-o", file]
    file = Path(f"speech-{number}.wav")
    return file, [espeak or "espeak-ng", "-v", "cmn", "-s", "150" if closing else "165", "-b", "1", "-w", file, "--stdin"]
