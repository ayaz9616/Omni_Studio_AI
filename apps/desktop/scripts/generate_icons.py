"""Generate valid OmniStudio AI desktop icon assets (SVG, PNG, tray PNG, multi-size ICO)."""

from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ASSETS_DIR = Path(__file__).resolve().parent.parent / "assets"

SVG_CONTENT = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#111118"/>
      <stop offset="100%" stop-color="#09090b"/>
    </linearGradient>
    <linearGradient id="ring" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#6366f1"/>
      <stop offset="50%" stop-color="#a855f7"/>
      <stop offset="100%" stop-color="#06b6d4"/>
    </linearGradient>
    <linearGradient id="spark" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="100%" stop-color="#e0e7ff"/>
    </linearGradient>
  </defs>
  <rect x="20" y="20" width="472" height="472" rx="108" fill="url(#bg)"/>
  <rect x="28" y="28" width="456" height="456" rx="100" fill="none" stroke="url(#ring)" stroke-width="14"/>
  <circle cx="256" cy="256" r="142" fill="none" stroke="url(#ring)" stroke-width="26"/>
  <path d="M256 140 C264 218, 294 248, 372 256 C294 264, 264 294, 256 372 C248 294, 218 264, 140 256 C218 248, 248 218, 256 140 Z" fill="url(#spark)"/>
  <circle cx="256" cy="256" r="24" fill="#09090b"/>
  <circle cx="256" cy="256" r="14" fill="#38bdf8"/>
</svg>
"""


def _lerp_color(c1: tuple[int, int, int], c2: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    t = max(0.0, min(1.0, t))
    return (
        int(c1[0] + (c2[0] - c1[0]) * t),
        int(c1[1] + (c2[1] - c1[1]) * t),
        int(c1[2] + (c2[2] - c1[2]) * t),
    )


def _gradient_color(t: float) -> tuple[int, int, int]:
    indigo = (99, 102, 241)   # #6366f1
    violet = (168, 85, 247)   # #a855f7
    cyan = (6, 182, 212)      # #06b6d4
    if t < 0.5:
        return _lerp_color(indigo, violet, t * 2.0)
    return _lerp_color(violet, cyan, (t - 0.5) * 2.0)


def _make_diagonal_gradient(size: int) -> Image.Image:
    grad = Image.new("RGBA", (size, size))
    pixels = grad.load()
    denom = max(1, (size - 1) * 2)
    for y in range(size):
        for x in range(size):
            r, g, b = _gradient_color((x + y) / denom)
            pixels[x, y] = (r, g, b, 255)
    return grad


def _star_polygon(cx: float, cy: float, outer: float, inner_ctrl: float, steps: int = 96) -> list[tuple[float, float]]:
    """Build a crisp 4-point AI spark using smooth superellipse-like polar curve."""
    pts: list[tuple[float, float]] = []
    for i in range(steps):
        theta = (2.0 * math.pi * i) / steps
        # 4-lobe superellipse astroid interpolation
        ax = abs(math.cos(theta))
        ay = abs(math.sin(theta))
        denom = (ax ** 0.62 + ay ** 0.62) ** (1.0 / 0.62)
        scale = 1.0 / max(denom, 1e-6)
        r = inner_ctrl + (outer - inner_ctrl) * (scale - 0.25) / 0.75
        pts.append((cx + math.cos(theta) * r, cy + math.sin(theta) * r))
    return pts


def render_icon(size: int = 1024) -> Image.Image:
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    grad = _make_diagonal_gradient(size)

    pad = int(size * 0.04)
    radius = int(size * 0.21)

    # Dark rounded square base
    bg = Image.new("RGBA", (size, size), (9, 9, 11, 255))
    bg_mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(bg_mask).rounded_rectangle(
        (pad, pad, size - pad, size - pad),
        radius=radius,
        fill=255,
    )
    canvas.paste(bg, (0, 0), bg_mask)

    # Subtle radial glow behind center emblem
    glow_mask = Image.new("L", (size, size), 0)
    glow_pad = int(size * 0.16)
    ImageDraw.Draw(glow_mask).ellipse(
        (glow_pad, glow_pad, size - glow_pad, size - glow_pad),
        fill=105,
    )
    glow_mask = glow_mask.filter(ImageFilter.GaussianBlur(radius=int(size * 0.08)))
    glow_layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    glow_layer.paste(grad, (0, 0), glow_mask)
    canvas = Image.alpha_composite(canvas, glow_layer)

    # Outer gradient border ring
    border_mask = Image.new("L", (size, size), 0)
    b_pad = int(size * 0.055)
    ImageDraw.Draw(border_mask).rounded_rectangle(
        (b_pad, b_pad, size - b_pad, size - b_pad),
        radius=int(size * 0.195),
        outline=255,
        width=max(2, int(size * 0.028)),
    )
    border_layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    border_layer.paste(grad, (0, 0), border_mask)
    canvas = Image.alpha_composite(canvas, border_layer)

    # Inner gradient orbital ring
    ring_mask = Image.new("L", (size, size), 0)
    r_pad = int(size * 0.215)
    ImageDraw.Draw(ring_mask).ellipse(
        (r_pad, r_pad, size - r_pad, size - r_pad),
        outline=255,
        width=max(3, int(size * 0.052)),
    )
    ring_layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ring_layer.paste(grad, (0, 0), ring_mask)
    canvas = Image.alpha_composite(canvas, ring_layer)

    # Crisp 4-point spark emblem
    cx = cy = size / 2.0
    spark_pts = _star_polygon(cx, cy, outer=size * 0.245, inner_ctrl=size * 0.045)
    spark_layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(spark_layer).polygon(spark_pts, fill=(248, 250, 252, 255))
    canvas = Image.alpha_composite(canvas, spark_layer)

    # Center neural core dot
    draw = ImageDraw.Draw(canvas)
    dark_r = size * 0.052
    draw.ellipse((cx - dark_r, cy - dark_r, cx + dark_r, cy + dark_r), fill=(9, 9, 11, 255))
    core_r = size * 0.030
    draw.ellipse((cx - core_r, cy - core_r, cx + core_r, cy + core_r), fill=(56, 189, 248, 255))

    return canvas


def main() -> None:
    ASSETS_DIR.mkdir(parents=True, exist_ok=True)

    (ASSETS_DIR / "icon.svg").write_text(SVG_CONTENT, encoding="utf-8")

    master = render_icon(1024)
    icon_png = master.resize((512, 512), Image.Resampling.LANCZOS)
    icon_png.save(ASSETS_DIR / "icon.png", format="PNG")

    tray_png = master.resize((32, 32), Image.Resampling.LANCZOS)
    tray_png.save(ASSETS_DIR / "tray-icon.png", format="PNG")

    ico_sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
    icon_png.save(ASSETS_DIR / "icon.ico", format="ICO", sizes=ico_sizes)

    print(f"Generated icons in {ASSETS_DIR}")


if __name__ == "__main__":
    main()
