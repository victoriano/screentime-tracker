# /// script
# requires-python = ">=3.11"
# dependencies = ["pillow"]
# ///
"""Make every icon of the project from assets/icon.png (square PNG with transparency, 512 px or more).

    uv run scripts/make_icons.py

Writes the Chrome extension icons, the dashboard favicon, app icon and header logo, the menu bar
image and assets/AppIcon.icns for the Mac app. Commit the results; installers only copy them.
"""
import shutil
import subprocess
import tempfile
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "assets" / "icon.png"


def square(im: Image.Image, pad: float) -> Image.Image:
    """Crop to the visible pixels and center them on a transparent square with `pad` margin per side."""
    im = im.crop(im.getchannel("A").getbbox())
    side = round(max(im.size) * (1 + 2 * pad))
    out = Image.new("RGBA", (side, side))
    out.paste(im, ((side - im.width) // 2, (side - im.height) // 2))
    return out


def save(im: Image.Image, size: int, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    im.resize((size, size), Image.LANCZOS).save(path, optimize=True)


def main() -> None:
    src = Image.open(SRC).convert("RGBA")
    tight = square(src, 0.02)   # small sizes: use every pixel
    roomy = square(src, 0.10)   # app icons: a little air around the watch

    for s in (16, 32, 48, 128):
        save(tight if s <= 32 else roomy, s, ROOT / "extension" / "icons" / f"icon{s}.png")

    app = ROOT / "dashboard" / "app"
    save(roomy, 512, app / "icon.png")
    save(roomy, 180, app / "apple-icon.png")
    tight.resize((256, 256), Image.LANCZOS).save(app / "favicon.ico", sizes=[(16, 16), (32, 32), (48, 48)])
    save(tight, 64, ROOT / "dashboard" / "public" / "logo.png")

    save(tight, 36, ROOT / "assets" / "menubar.png")   # 18 pt at 2x

    with tempfile.TemporaryDirectory() as tmp:
        iconset = Path(tmp) / "AppIcon.iconset"
        for s in (16, 32, 128, 256, 512):
            save(tight if s <= 32 else roomy, s, iconset / f"icon_{s}x{s}.png")
            save(tight if s * 2 <= 32 else roomy, s * 2, iconset / f"icon_{s}x{s}@2x.png")
        if shutil.which("iconutil"):
            subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(ROOT / "assets" / "AppIcon.icns")], check=True)
    print("icons written")


if __name__ == "__main__":
    main()
