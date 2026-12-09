"""Regenerates assets/cover.png (1600x1000) with original geometric artwork. Requires Pillow."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
FONTS = Path("C:/Windows/Fonts")


def font(name, size):
    return ImageFont.truetype(str(FONTS / name), size)


W, H = 1600, 1000
img = Image.new("RGB", (W, H))
d = ImageDraw.Draw(img)
for y in range(H):
    t = y / H
    d.line([(0, y), (W, y)], fill=(int(10 + 8 * t), int(18 + 30 * t), int(42 + 50 * t)))

CYAN = (80, 200, 255)
PANEL = (16, 30, 58)
LINE = (40, 120, 200)

d.rounded_rectangle((96, 88, 520, 144), 28, fill=PANEL, outline=CYAN, width=2)
d.text((120, 98), "ORCA COMMUNITY PLUGIN", font=font("segoeuib.ttf", 26), fill=CYAN)

d.text((96, 185), "Foundry", font=font("segoeuib.ttf", 100), fill="white")
d.text((96, 280), "Hosted Agents", font=font("segoeuib.ttf", 100), fill=CYAN)
d.text((96, 440), "Unofficial community plugin for Microsoft Foundry", font=font("segoeuil.ttf", 38), fill=(200, 215, 235))
d.text((96, 495), "Native ACP (invocations_ws)  \u2022  HTTP/SSE  \u2022  Entra ID auth  \u2022  Zero runtime deps",
       font=font("segoeui.ttf", 26), fill=(130, 155, 190))

# geometric emblem panel (original artwork)
d.rounded_rectangle((1090, 96, 1504, 540), 28, fill=PANEL, outline=LINE, width=2)
cx, cy = 1297, 240
pts = [(cx, cy - 55), (cx - 55, cy + 40), (cx + 55, cy + 40)]
d.polygon(pts, outline=CYAN)
d.line(pts + [pts[0]], fill=CYAN, width=5)
for p in pts:
    d.ellipse((p[0] - 16, p[1] - 16, p[0] + 16, p[1] + 16), fill=PANEL, outline=CYAN, width=5)
d.polygon([(cx, cy - 12), (cx + 14, cy + 6), (cx, cy + 24), (cx - 14, cy + 6)], fill=(60, 160, 255))
for i, label in enumerate(["ACP invocations_ws", "HTTP invocations / SSE", "remote-only default"]):
    y = 365 + i * 52
    d.rounded_rectangle((1136, y, 1458, y + 44), 22, fill=(20, 45, 90), outline=LINE, width=2)
    d.text((1166, y + 5), label, font=font("consolab.ttf", 24), fill="white")

cards = [
    ("Level 0 \u00b7 Control Plane", ["Entra ID cross-tenant auth, dynamic", "/agents discovery, sticky sessions,", "and native Orca Components UI."]),
    ("Level 1 \u00b7 Standalone MCP", ["Optional stdio MCP server to", "register yourself and delegate", "tasks from existing agents."]),
    ("Level 2 \u00b7 Native ACP Bridge", ["Zero-dep RFC 6455 invocations_ws", "& HTTP/SSE stdio proxy defaulting", "to a remote-only sandbox policy."]),
]
for i, (title, lines) in enumerate(cards):
    x = 96 + i * 482
    d.rounded_rectangle((x, 628, x + 444, 876), 24, fill=PANEL, outline=LINE, width=2)
    d.rounded_rectangle((x + 24, 652, x + 38, 686), 6, fill=CYAN)
    d.text((x + 54, 648), title, font=font("segoeuib.ttf", 28), fill="white")
    for j, ln in enumerate(lines):
        d.text((x + 26, 708 + j * 35), ln, font=font("segoeui.ttf", 24), fill=(170, 190, 220))

d.text((96, 920), "Independent, unofficial plugin by haxudev. Not affiliated with, endorsed by, or sponsored by Microsoft Corporation.",
       font=font("segoeui.ttf", 22), fill=(150, 170, 200))
d.text((96, 952), "Microsoft and Microsoft Foundry are trademarks of Microsoft Corporation, used for descriptive compatibility only.",
       font=font("segoeui.ttf", 22), fill=(150, 170, 200))

img.save(ROOT / "assets" / "cover.png", optimize=True)
