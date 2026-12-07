"""Generate the original xim3k geometric app mark; requires Pillow."""
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / "src-tauri" / "icons"
DEST.mkdir(parents=True, exist_ok=True)
SCALE = 4
image = Image.new("RGBA", (256 * SCALE, 256 * SCALE), (0, 0, 0, 0))
draw = ImageDraw.Draw(image)
draw.rounded_rectangle((0, 0, 256 * SCALE - 1, 256 * SCALE - 1), radius=57 * SCALE, fill="#191918")

def polygon(points, color):
    draw.polygon([(int(x * SCALE), int(y * SCALE)) for x, y in points], fill=color)

polygon([(55, 57), (100, 57), (201, 199), (156, 199)], "#fb642c")
polygon([(156, 57), (201, 57), (100, 199), (55, 199)], "#fb642c")
draw.ellipse((183 * SCALE, 34 * SCALE, 214 * SCALE, 65 * SCALE), fill="#f7f6ef")
base = image.resize((256, 256), Image.Resampling.LANCZOS)
base.save(DEST / "icon.png")
for name, size in (("32x32.png", 32), ("128x128.png", 128), ("128x128@2x.png", 256)):
    base.resize((size, size), Image.Resampling.LANCZOS).save(DEST / name)
base.save(DEST / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
(DEST / "icon.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect width="256" height="256" rx="57" fill="#191918"/><path d="M55 57h45l101 142h-45zM156 57h45L100 199H55z" fill="#fb642c"/><circle cx="198.5" cy="49.5" r="15.5" fill="#f7f6ef"/></svg>\n', encoding="utf-8")
print(f"Generated app icons in {DEST}")
