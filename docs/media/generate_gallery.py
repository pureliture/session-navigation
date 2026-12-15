#!/usr/bin/env python3
"""Generate Session Navigation editorial promo and Paseo gallery images.

Uses Chrome headless 2x rendering + Pillow LANCZOS downscaling on an original
"Archival Editorial Paper & Ink" visual system (#F4F1EA dot-grid paper,
Charter serif display typography, Avenir Next sans copy, SF Mono specs,
cobalt/vermilion accents, and flat spec-plate frames).

Usage:
    uv run --no-project --with pillow python docs/media/generate_gallery.py
"""

from __future__ import annotations

import base64
import html
import io
import os
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[2]
ICON_PATH = REPO_ROOT / "paseo-plugin/assets/icon.png"
HERO_CAPTURE_PATH = REPO_ROOT / "docs/media/session-navigation-hero.en.jpg"
PROMO_DIR = REPO_ROOT / "docs/media/promo"
PASEO_COVER_PATH = REPO_ROOT / "paseo-plugin/assets/session-navigation-cover.jpg"
PASEO_COMPARE_PATH = REPO_ROOT / "paseo-plugin/assets/compare-hidden-output.jpg"

# Verified clean dark-mode Paseo chat + Session Navigation Outline + Preview interior crop.
HERO_CROP_BOX = (236, 348, 1364, 1090)

CHROME_CANDIDATES = (
    os.environ.get("CHROME_BIN"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    shutil.which("google-chrome"),
    shutil.which("chromium"),
    shutil.which("chromium-browser"),
)

BASE_CSS = """
* {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
}
html, body {
  width: __W__px;
  height: __H__px;
  overflow: hidden;
  background: #F4F1EA;
  color: #11161C;
  font-family: "Avenir Next", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
.sheet {
  position: relative;
  width: __W__px;
  height: __H__px;
  background-color: #F4F1EA;
  background-image: radial-gradient(#D9D2C4 1.15px, transparent 1.15px);
  background-size: 24px 24px;
  overflow: hidden;
}
.masthead {
  position: absolute;
  top: 34px;
  left: 72px;
  right: 72px;
  height: 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 12px;
  border-bottom: 1px solid #D5CEC0;
}
.brand-lockup {
  display: flex;
  align-items: center;
  gap: 13px;
}
.brand-lockup img {
  width: 36px;
  height: 36px;
  border-radius: 9px;
  box-shadow: 0 3px 10px rgba(17, 22, 28, 0.16);
}
.brand-title {
  font-size: 19px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: #11161C;
}
.index-stamp {
  font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: #4B5563;
  background: #FFFFFF;
  border: 1px solid #D5CEC0;
  border-radius: 6px;
  padding: 5px 12px;
}
.serif {
  font-family: Charter, Georgia, "Times New Roman", serif;
}
.mono {
  font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
}
.display-headline {
  font-family: Charter, Georgia, "Times New Roman", serif;
  font-weight: 700;
  letter-spacing: -0.025em;
  line-height: 1.07;
  color: #11161C;
}
.paper-card {
  background: #FFFFFF;
  border: 1px solid #D5CEC0;
  border-radius: 12px;
  box-shadow: 0 12px 32px rgba(17, 22, 28, 0.07);
}
.spec-bezel {
  background: #14181E;
  border: 1px solid #1E242C;
  border-radius: 12px;
  box-shadow: 0 22px 48px rgba(17, 22, 28, 0.18);
  overflow: hidden;
}
.spec-bar {
  height: 34px;
  background: #1B2028;
  border-bottom: 1px solid #2A313D;
  padding: 0 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.spec-left {
  display: flex;
  align-items: center;
  gap: 10px;
}
.spec-square {
  width: 8px;
  height: 8px;
  border-radius: 2px;
}
.spec-label {
  font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: #CBD5E1;
  text-transform: uppercase;
}
.spec-tag {
  font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: #93C5FD;
  background: rgba(37, 99, 235, 0.16);
  border: 1px solid rgba(59, 130, 246, 0.35);
  border-radius: 4px;
  padding: 2px 8px;
  text-transform: uppercase;
}
.index-rail {
  background: #FFFFFF;
  border: 1px solid #D5CEC0;
  border-radius: 12px;
  box-shadow: 0 12px 32px rgba(17, 22, 28, 0.07);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 24px 28px;
}
.rail-items {
  display: flex;
  flex-direction: column;
}
.rail-row {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  padding: 18px 0;
  border-bottom: 1px solid #E8E2D5;
}
.rail-row:first-child {
  padding-top: 2px;
}
.rail-row:last-child {
  border-bottom: none;
  padding-bottom: 2px;
}
.rail-num {
  font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
  font-size: 13px;
  font-weight: 700;
  padding: 3px 8px;
  border-radius: 5px;
  flex-shrink: 0;
  margin-top: 2px;
}
.rail-title {
  font-size: 18.5px;
  font-weight: 700;
  letter-spacing: -0.015em;
  color: #11161C;
  margin-bottom: 5px;
}
.rail-desc {
  font-size: 15px;
  line-height: 1.46;
  color: #4B5563;
}
"""


@dataclass(frozen=True)
class SlideSpec:
    width: int
    height: int
    stamp_text: str
    body_html: str
    extra_css: str
    outputs: tuple[Path, ...]


def find_chrome() -> str:
    for candidate in CHROME_CANDIDATES:
        if candidate and Path(candidate).is_file():
            return candidate
    raise RuntimeError(
        "Chrome/Chromium binary not found. Set CHROME_BIN or install Google Chrome."
    )


def image_to_data_uri(img: Image.Image, fmt: str = "PNG") -> str:
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    encoded = base64.b64encode(buf.getvalue()).decode("ascii")
    mime = "image/png" if fmt.upper() == "PNG" else "image/jpeg"
    return f"data:{mime};base64,{encoded}"


def load_embedded_assets() -> tuple[str, str]:
    if not ICON_PATH.is_file():
        raise FileNotFoundError(f"Missing icon asset: {ICON_PATH}")
    if not HERO_CAPTURE_PATH.is_file():
        raise FileNotFoundError(f"Missing hero capture: {HERO_CAPTURE_PATH}")

    with Image.open(ICON_PATH) as icon_im:
        icon_uri = image_to_data_uri(icon_im.convert("RGBA"), fmt="PNG")

    with Image.open(HERO_CAPTURE_PATH) as capture_im:
        cropped = capture_im.crop(HERO_CROP_BOX).convert("RGB")
        capture_uri = image_to_data_uri(cropped, fmt="PNG")

    return icon_uri, capture_uri


def make_rail_row(
    num: str,
    title: str,
    desc: str,
    fg_color: str,
    bg_tint: str,
) -> str:
    return (
        '<div class="rail-row">'
        f'<span class="rail-num" style="color:{fg_color};background:{bg_tint};">{html.escape(num)}</span>'
        "<div>"
        f'<div class="rail-title">{html.escape(title)}</div>'
        f'<div class="rail-desc">{html.escape(desc)}</div>'
        "</div>"
        "</div>"
    )


def make_spec_bar(color: str, label: str, tag: str) -> str:
    return (
        '<div class="spec-bar">'
        '<div class="spec-left">'
        f'<span class="spec-square" style="background:{color};"></span>'
        f'<span class="spec-label">{html.escape(label)}</span>'
        "</div>"
        f'<span class="spec-tag">{html.escape(tag)}</span>'
        "</div>"
    )


def build_html_doc(slide: SlideSpec, icon_uri: str) -> str:
    css = (
        BASE_CSS.replace("__W__", str(slide.width))
        .replace("__H__", str(slide.height))
        + "\n"
        + slide.extra_css
    )
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>{css}</style>
</head>
<body>
  <div class="sheet">
    <div class="masthead">
      <div class="brand-lockup">
        <img src="{icon_uri}" alt="Session Navigation icon" />
        <span class="brand-title">Session Navigation</span>
      </div>
      <div class="index-stamp">{html.escape(slide.stamp_text)}</div>
    </div>
    {slide.body_html}
  </div>
</body>
</html>
"""


def render_slide(
    chrome_bin: str,
    slide: SlideSpec,
    icon_uri: str,
    tmp_dir: Path,
    idx: int,
) -> None:
    html_path = tmp_dir / f"slide_{idx}.html"
    shot_path = tmp_dir / f"shot_{idx}.png"
    html_path.write_text(build_html_doc(slide, icon_uri), encoding="utf-8")

    cmd = [
        chrome_bin,
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--hide-scrollbars",
        "--force-device-scale-factor=2",
        f"--window-size={slide.width},{slide.height}",
        f"--screenshot={shot_path}",
        html_path.as_uri(),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0 or not shot_path.is_file():
        raise RuntimeError(
            f"Chrome screenshot failed (code {res.returncode}): {res.stderr.strip()}"
        )

    with Image.open(shot_path) as raw_im:
        resized = raw_im.convert("RGB").resize(
            (slide.width, slide.height), Image.Resampling.LANCZOS
        )
        for out_path in slide.outputs:
            out_path.parent.mkdir(parents=True, exist_ok=True)
            if out_path.suffix.lower() in {".jpg", ".jpeg"}:
                resized.save(
                    out_path,
                    format="JPEG",
                    quality=94,
                    subsampling=0,
                    optimize=True,
                )
            else:
                resized.save(out_path, format="PNG", optimize=True)
            print(
                f"Wrote {out_path.relative_to(REPO_ROOT)} ({resized.width}x{resized.height})"
            )


def build_slides(capture_uri: str) -> list[SlideSpec]:
    # 1. Hero banner (1600x900)
    hero_rail = "\n".join(
        [
            make_rail_row(
                "01",
                "Outline & Preview",
                "Browse replies and grouped tool runs beside your Paseo chat without an adapter.",
                "#1D4ED8",
                "#DBEAFE",
            ),
            make_rail_row(
                "02",
                "Reversible Hide & Unhide",
                "Shorten verbose outputs on the next model request while preserving every byte.",
                "#C2410C",
                "#FFEDD5",
            ),
            make_rail_row(
                "03",
                "OMP & Hermes manage_context",
                "Unlock five context tools, /manage-context TUI, and /nav session commands.",
                "#15803D",
                "#DCFCE7",
            ),
        ]
    )
    slide_hero = SlideSpec(
        width=1600,
        height=900,
        stamp_text="01 / 05 · PASEO · OMP · HERMES",
        extra_css="""
        .hero-band {
          position: absolute;
          top: 112px;
          left: 72px;
          right: 72px;
          display: flex;
          align-items: flex-end;
          justify-content: space-between;
          gap: 32px;
        }
        .hero-pitch {
          width: 440px;
          font-size: 17.5px;
          line-height: 1.48;
          color: #4B5563;
          padding-bottom: 4px;
        }
        .hero-stage {
          position: absolute;
          top: 262px;
          left: 72px;
          right: 72px;
          height: 584px;
          display: flex;
          gap: 28px;
          align-items: stretch;
        }
        .hero-capture {
          width: 824px;
          flex-shrink: 0;
        }
        .hero-capture img {
          display: block;
          width: 824px;
          height: auto;
        }
        .hero-cmd {
          background: #F4F1EA;
          border: 1px solid #D5CEC0;
          border-radius: 8px;
          padding: 11px 14px;
          font-size: 13px;
          font-weight: 600;
          color: #11161C;
        }
        """,
        body_html=f"""
        <div class="hero-band">
          <div class="display-headline" style="font-size:46px;">
            Navigate long chats.<br/>Trim output <span style="font-style:italic;color:#2563EB;">without losing history.</span>
          </div>
          <div class="hero-pitch">
            Live sidebar outline and read-only Preview inside Paseo, paired with optional OMP and Hermes adapters for reversible context compaction.
          </div>
        </div>
        <div class="hero-stage">
          <div class="spec-bezel hero-capture">
            {make_spec_bar("#3B82F6", "PASEO EXPLORER · STOREFRONT DEMO", "LIVE CAPTURE")}
            <img src="{capture_uri}" alt="Paseo chat beside Session Navigation list" />
          </div>
          <div class="index-rail" style="flex:1;">
            <div class="rail-items">{hero_rail}</div>
            <div class="hero-cmd mono">$ paseo plugin add pureliture/session-navigation</div>
          </div>
        </div>
        """,
        outputs=(PROMO_DIR / "01-hero.png",),
    )

    # 2. Asymmetric 2-over-4 Editorial Bento Grid (1600x1000)
    bento_bottom = [
        (
            "03 · TOOLS",
            "manage_context suite",
            "Registers manage_context, hide_context, summarize_context, list_context_items, and unhide_context.",
        ),
        (
            "04 · OMP",
            "/manage-context TUI",
            "Interactive overlay in OMP to hide, summarize, unhide, re-hide, and batch-manage tool runs.",
        ),
        (
            "05 · HERMES",
            "/nav chat commands",
            "Inspect and restore items right in conversation with /nav list, /nav messages, and /nav unhide.",
        ),
        (
            "06 · STORAGE",
            "Local SQLite engine",
            "Bundled Node and Bun workers for Paseo and OMP (no Python), plus vendored Python for Hermes.",
        ),
    ]
    bento_bottom_html = "\n".join(
        f"""
        <div class="paper-card bcard-small">
          <div class="beyebrow">{html.escape(eyebrow)}</div>
          <div class="btitle-sm">{html.escape(title)}</div>
          <div class="bdesc-sm">{html.escape(desc)}</div>
        </div>
        """
        for eyebrow, title, desc in bento_bottom
    )
    slide_features = SlideSpec(
        width=1600,
        height=1000,
        stamp_text="02 / 05 · CAPABILITIES",
        extra_css="""
        .feat-head {
          position: absolute;
          top: 118px;
          left: 72px;
          right: 72px;
          display: flex;
          align-items: flex-end;
          justify-content: space-between;
        }
        .feat-sub {
          font-size: 18px;
          color: #4B5563;
          padding-bottom: 6px;
        }
        .bento-wrap {
          position: absolute;
          top: 266px;
          left: 72px;
          right: 72px;
          bottom: 58px;
          display: flex;
          flex-direction: column;
          gap: 24px;
        }
        .bento-top {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 24px;
          height: 320px;
        }
        .bcard-lead {
          padding: 30px 32px;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
        }
        .bento-bottom {
          display: grid;
          grid-template-columns: repeat(4, 1fr);
          gap: 20px;
          flex: 1;
        }
        .bcard-small {
          padding: 26px 24px;
          display: flex;
          flex-direction: column;
        }
        .beyebrow {
          font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
          font-size: 12px;
          font-weight: 700;
          letter-spacing: 0.08em;
          color: #6B7280;
          margin-bottom: 14px;
        }
        .btitle-lg {
          font-family: Charter, Georgia, "Times New Roman", serif;
          font-size: 30px;
          font-weight: 700;
          letter-spacing: -0.02em;
          color: #11161C;
          margin-bottom: 12px;
        }
        .bdesc-lg {
          font-size: 17px;
          line-height: 1.5;
          color: #374151;
        }
        .bfoot-chip {
          align-self: flex-start;
          font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
          font-size: 12px;
          font-weight: 600;
          padding: 5px 11px;
          border-radius: 6px;
        }
        .btitle-sm {
          font-size: 21px;
          font-weight: 700;
          letter-spacing: -0.015em;
          color: #11161C;
          margin-bottom: 10px;
        }
        .bdesc-sm {
          font-size: 15.5px;
          line-height: 1.5;
          color: #4B5563;
        }
        """,
        body_html=f"""
        <div class="feat-head">
          <div class="display-headline" style="font-size:50px;">
            Six controls across<br/>Paseo, OMP, and Hermes.
          </div>
          <div class="feat-sub">One local SQLite store. No standalone daemon.</div>
        </div>
        <div class="bento-wrap">
          <div class="bento-top">
            <div class="paper-card bcard-lead" style="border-top:4px solid #2563EB;">
              <div>
                <div class="beyebrow" style="color:#1D4ED8;">01 · PASEO PANEL</div>
                <div class="btitle-lg">Session outline &amp; read-only Preview</div>
                <div class="bdesc-lg">Open a synchronized list of prompts, replies, and grouped tool runs beside your Paseo chat. Click any row to read command inputs and outputs cleanly without scrolling back.</div>
              </div>
              <div class="bfoot-chip" style="color:#1D4ED8;background:#DBEAFE;">Works out of the box · Zero adapter needed</div>
            </div>
            <div class="paper-card bcard-lead" style="border-top:4px solid #C2410C;">
              <div>
                <div class="beyebrow" style="color:#C2410C;">02 · REVERSIBLE COMPACTION</div>
                <div class="btitle-lg">Hide, Summarize &amp; instant Unhide</div>
                <div class="bdesc-lg">Trim verbose outputs on the outgoing model copy using deterministic Hide rules (with keep_lines) or session-model Summarize. Host history and original bytes stay intact.</div>
              </div>
              <div class="bfoot-chip" style="color:#15803D;background:#DCFCE7;">Originals preserved · Restore without rerunning</div>
            </div>
          </div>
          <div class="bento-bottom">{bento_bottom_html}</div>
        </div>
        """,
        outputs=(PROMO_DIR / "02-features.png",),
    )

    # 3. Outline & Preview showcase + Paseo Gallery #1 (1600x1000)
    outline_rail = "\n".join(
        [
            make_rail_row(
                "01",
                "Grouped tool runs",
                "Expand tool groups right beside the conversation to locate failing commands fast.",
                "#1D4ED8",
                "#DBEAFE",
            ),
            make_rail_row(
                "02",
                "Inspect in Preview",
                "Read full inputs and test outputs cleanly at the bottom without scrolling back.",
                "#C2410C",
                "#FFEDD5",
            ),
            make_rail_row(
                "03",
                "Optional adapters",
                "Add OMP or Hermes to unlock Hide, Summarize, Unhide, and agent manage_context.",
                "#15803D",
                "#DCFCE7",
            ),
        ]
    )
    slide_outline = SlideSpec(
        width=1600,
        height=1000,
        stamp_text="03 / 05 · PASEO OUTLINE & PREVIEW",
        extra_css="""
        .outline-band {
          position: absolute;
          top: 114px;
          left: 72px;
          right: 72px;
          display: flex;
          align-items: flex-end;
          justify-content: space-between;
          gap: 36px;
        }
        .outline-note {
          width: 496px;
          background: #FFFFFF;
          border: 1px solid #D5CEC0;
          border-radius: 10px;
          padding: 16px 20px;
          font-size: 16px;
          line-height: 1.48;
          color: #374151;
        }
        .outline-stage {
          position: absolute;
          top: 282px;
          left: 72px;
          right: 72px;
          height: 642px;
          display: flex;
          gap: 28px;
          align-items: stretch;
        }
        .outline-capture {
          width: 924px;
          flex-shrink: 0;
        }
        .outline-capture img {
          display: block;
          width: 924px;
          height: auto;
        }
        .outline-foot {
          font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
          font-size: 12px;
          color: #4B5563;
          background: #F4F1EA;
          border: 1px solid #D5CEC0;
          border-radius: 7px;
          padding: 10px 12px;
        }
        """,
        body_html=f"""
        <div class="outline-band">
          <div class="display-headline" style="font-size:50px;">
            Find past replies and tool results<br/>
            <span style="font-style:italic;color:#2563EB;">right beside your Paseo chat.</span>
          </div>
          <div class="outline-note">
            Open <strong style="color:#11161C;">+ &rarr; Session navigation</strong> in Explorer and click any row to inspect its Output in Preview.
          </div>
        </div>
        <div class="outline-stage">
          <div class="spec-bezel outline-capture">
            {make_spec_bar("#3B82F6", "PASEO EXPLORER · STOREFRONT DEMO", "LIVE CAPTURE")}
            <img src="{capture_uri}" alt="Paseo chat and Session Navigation panel" />
          </div>
          <div class="index-rail" style="flex:1;">
            <div class="rail-items">{outline_rail}</div>
            <div class="outline-foot">Cmd/Ctrl+K &rarr; Open session navigation &middot; /nav</div>
          </div>
        </div>
        """,
        outputs=(PROMO_DIR / "03-outline-preview.png", PASEO_COVER_PATH),
    )

    # 4. Side-by-side Hide & Restore comparison + Paseo Gallery #3 (1600x1000)
    slide_hide_restore = SlideSpec(
        width=1600,
        height=1000,
        stamp_text="04 / 05 · HIDE & RESTORE",
        extra_css="""
        .diff-band {
          position: absolute;
          top: 112px;
          left: 72px;
          right: 72px;
          display: flex;
          align-items: flex-end;
          justify-content: space-between;
          gap: 36px;
        }
        .kpi-ledger {
          width: 520px;
          display: grid;
          grid-template-columns: 1fr 1fr;
          overflow: hidden;
        }
        .kpi-cell {
          padding: 14px 20px;
        }
        .kpi-label {
          font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
          font-size: 11px;
          font-weight: 700;
          letter-spacing: 0.08em;
          color: #6B7280;
          text-transform: uppercase;
        }
        .kpi-val {
          font-size: 30px;
          font-weight: 700;
          letter-spacing: -0.025em;
          margin-top: 2px;
        }
        .kpi-sub {
          font-size: 13px;
          color: #4B5563;
        }
        .diff-grid {
          position: absolute;
          top: 268px;
          left: 72px;
          right: 72px;
          bottom: 56px;
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 28px;
        }
        .plate-left {
          background: #FFFFFF;
          border: 1px solid #D5CEC0;
          border-top: 4px solid #2563EB;
          border-radius: 12px;
          box-shadow: 0 12px 32px rgba(17, 22, 28, 0.07);
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          overflow: hidden;
        }
        .plate-right {
          background: #14181E;
          border: 1px solid #1E242C;
          border-top: 4px solid #15803D;
          border-radius: 12px;
          box-shadow: 0 20px 44px rgba(17, 22, 28, 0.16);
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          overflow: hidden;
          color: #E2E8F0;
        }
        .plate-hdr {
          padding: 16px 24px;
          display: flex;
          align-items: center;
          justify-content: space-between;
        }
        .plate-title {
          font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
          font-size: 12.5px;
          font-weight: 700;
          letter-spacing: 0.08em;
        }
        .pill-saved {
          font-size: 12px;
          font-weight: 700;
          color: #15803D;
          background: #DCFCE7;
          border: 1px solid #86EFAC;
          border-radius: 6px;
          padding: 4px 10px;
        }
        .btn-unhide {
          font-size: 12.5px;
          font-weight: 700;
          color: #11161C;
          background: #F4F1EA;
          border: 1px solid #C8C0B0;
          border-radius: 6px;
          padding: 4px 12px;
        }
        .left-body {
          padding: 20px 24px;
          display: flex;
          flex-direction: column;
          gap: 18px;
          flex: 1;
        }
        .file-meta {
          display: flex;
          justify-content: space-between;
          font-size: 13.5px;
          color: #4B5563;
          font-weight: 600;
        }
        .parchment-box {
          background: #F7F5F0;
          border: 1px solid #E5DFD3;
          border-radius: 10px;
          padding: 18px 20px;
          font-size: 13.5px;
          line-height: 1.62;
          color: #1E293B;
        }
        .kept-highlight {
          margin-top: 12px;
          padding: 8px 12px;
          background: #DCFCE7;
          border: 1px solid #86EFAC;
          border-radius: 7px;
          color: #166534;
          font-weight: 700;
        }
        .left-notes {
          display: flex;
          flex-direction: column;
          gap: 10px;
          padding-top: 4px;
        }
        .note-item {
          display: flex;
          align-items: center;
          gap: 12px;
          font-size: 14.5px;
          color: #374151;
          padding: 10px 14px;
          background: #FBF9F5;
          border: 1px solid #E8E2D5;
          border-radius: 8px;
        }
        .note-mark {
          font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
          font-size: 11.5px;
          font-weight: 700;
          color: #1D4ED8;
        }
        .dark-code {
          margin: 20px 24px;
          background: #0D1117;
          border: 1px solid #262E3A;
          border-radius: 10px;
          padding: 20px 22px;
          font-size: 13px;
          line-height: 1.68;
          color: #CBD5E1;
          flex: 1;
        }
        .plate-foot {
          padding: 13px 24px;
          font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
          font-size: 12px;
          display: flex;
          justify-content: space-between;
        }
        """,
        body_html="""
        <div class="diff-band">
          <div class="display-headline" style="font-size:48px;">
            Shorten what goes to the model.<br/>
            <span style="font-style:italic;color:#15803D;">Keep every byte of the original.</span>
          </div>
          <div class="paper-card kpi-ledger">
            <div class="kpi-cell" style="border-right:1px solid #E5DFD3;">
              <div class="kpi-label">Next request copy</div>
              <div class="kpi-val" style="color:#2563EB;">142 B</div>
              <div class="kpi-sub">saved 3.8K tok via Hide</div>
            </div>
            <div class="kpi-cell">
              <div class="kpi-label">Chat history</div>
              <div class="kpi-val" style="color:#15803D;">19.6 KiB</div>
              <div class="kpi-sub">Original preserved intact</div>
            </div>
          </div>
        </div>
        <div class="diff-grid">
          <div class="plate-left">
            <div>
              <div class="plate-hdr" style="border-bottom:1px solid #E5DFD3;">
                <span class="plate-title" style="color:#1D4ED8;">01 · SENT TO MODEL</span>
                <div style="display:flex;align-items:center;gap:8px;">
                  <span class="pill-saved">Hidden · saved 3.8K tok</span>
                  <span class="btn-unhide">Unhide</span>
                </div>
              </div>
              <div class="left-body">
                <div class="file-meta mono">
                  <span>read · inventory-details.txt</span>
                  <span>142 B replacement</span>
                </div>
                <div class="parchment-box mono">
                  <div>[hidden] Original excerpt: Inventory detail: sample entries are available in the workspace; routine diagnostic detail retained for review.</div>
                  <div class="kept-highlight">keep_lines: &quot;160 checks passed; zero failures; release gate satisfied.&quot;</div>
                </div>
                <div class="left-notes">
                  <div class="note-item"><span class="note-mark">UI / TOOL</span><span>Triggered from Paseo Preview, /manage-context, /nav, or manage_context.</span></div>
                  <div class="note-item"><span class="note-mark">RESTORE</span><span>Press Unhide or call unhide_context to resend the original without re-running.</span></div>
                </div>
              </div>
            </div>
            <div class="plate-foot" style="border-top:1px solid #E5DFD3;color:#6B7280;background:#FBF9F5;">
              <span>Outgoing model copy only</span>
              <span>Rule Hide or session Summarize</span>
            </div>
          </div>
          <div class="plate-right">
            <div style="display:flex;flex-direction:column;flex:1;">
              <div class="plate-hdr" style="border-bottom:1px solid #262E3A;">
                <span class="plate-title" style="color:#6EE7B7;">02 · PRESERVED ORIGINAL</span>
                <span class="mono" style="font-size:12px;color:#6EE7B7;font-weight:700;">19.6 KiB · UNTOUCHED</span>
              </div>
              <div class="dark-code mono">
                <div style="color:#F8FAFC;font-weight:700;">Northstar API &mdash; Release Diagnostic Report (inventory-details.txt)</div>
                <div style="color:#475569;margin-bottom:10px;">------------------------------------------------------------------</div>
                <div>Owner: Maya Chen (README.md, service.py) &nbsp;&nbsp;&nbsp;Port: 8088</div>
                <div>Check 001..080: schema, auth middleware, health() &nbsp;<span style="color:#6EE7B7;">PASS (80/80)</span></div>
                <div>Check 081..159: inventory ledger &amp; rollback tests &nbsp;<span style="color:#6EE7B7;">PASS (79/79)</span></div>
                <div>Check 160: &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;release gate readiness check &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;<span style="color:#6EE7B7;">PASS (1/1)</span></div>
                <div style="margin-top:14px;color:#94A3B8;">[... 154 routine diagnostic lines preserved verbatim in SQLite ...]</div>
                <div style="margin-top:14px;color:#F8FAFC;font-weight:700;">Final verdict: 160 checks passed; zero failures; release gate satisfied.</div>
              </div>
            </div>
            <div class="plate-foot" style="border-top:1px solid #262E3A;color:#94A3B8;background:#101419;">
              <span>item_e85324269d18cddd &middot; v7</span>
              <span>Original intact in host history</span>
            </div>
          </div>
        </div>
        """,
        outputs=(PROMO_DIR / "04-hide-restore.png", PASEO_COMPARE_PATH),
    )

    # 5. Dual Host Workbench + Shared Tool Bridge (1600x1000)
    slide_omp_hermes = SlideSpec(
        width=1600,
        height=1000,
        stamp_text="05 / 05 · OMP & HERMES ADAPTERS",
        extra_css="""
        .adapters-head {
          position: absolute;
          top: 112px;
          left: 72px;
          right: 72px;
        }
        .adapters-sub {
          font-size: 18.5px;
          color: #4B5563;
          margin-top: 10px;
        }
        .host-grid {
          position: absolute;
          top: 244px;
          left: 72px;
          right: 72px;
          height: 468px;
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 24px;
        }
        .host-card {
          padding: 22px 24px;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
        }
        .host-top {
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin-bottom: 12px;
        }
        .host-label {
          font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
          font-size: 12px;
          font-weight: 700;
          letter-spacing: 0.08em;
        }
        .install-bar {
          background: #F4F1EA;
          border: 1px solid #D5CEC0;
          border-radius: 7px;
          padding: 9px 12px;
          font-size: 12.5px;
          font-weight: 600;
          color: #11161C;
          margin-bottom: 14px;
          white-space: nowrap;
        }
        .term-box {
          background: #14181E;
          border: 1px solid #1E242C;
          border-radius: 10px;
          padding: 16px 18px;
          flex: 1;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
        }
        .term-cap {
          font-size: 12px;
          font-weight: 700;
          padding-bottom: 8px;
          margin-bottom: 10px;
          border-bottom: 1px solid #262E3A;
        }
        .trow {
          font-size: 12.5px;
          line-height: 1.65;
          color: #CBD5E1;
          white-space: pre;
          padding: 3px 8px;
          border-radius: 5px;
        }
        .trow-active {
          background: rgba(59, 130, 246, 0.22);
          color: #F8FAFC;
          font-weight: 600;
        }
        .tkeys {
          margin-top: 12px;
          padding-top: 10px;
          border-top: 1px solid #262E3A;
          font-size: 11px;
          line-height: 1.5;
          color: #94A3B8;
          white-space: pre;
        }
        .bridge-card {
          position: absolute;
          top: 736px;
          left: 72px;
          right: 72px;
          bottom: 56px;
          padding: 20px 26px;
          display: grid;
          grid-template-columns: 1.45fr 1fr;
          gap: 24px;
          align-items: center;
        }
        .bridge-label {
          font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
          font-size: 11.5px;
          font-weight: 700;
          letter-spacing: 0.08em;
          color: #4B5563;
          margin-bottom: 10px;
        }
        .bridge-code {
          background: #14181E;
          border-radius: 9px;
          padding: 14px 18px;
          font-size: 13px;
          line-height: 1.62;
          color: #E2E8F0;
        }
        """,
        body_html="""
        <div class="adapters-head">
          <div class="display-headline" style="font-size:48px;">Same five tools in OMP and Hermes.</div>
          <div class="adapters-sub">Install either plugin to unlock <span class="mono" style="color:#11161C;font-weight:600;">manage_context</span>, <span class="mono" style="color:#11161C;font-weight:600;">hide_context</span>, <span class="mono" style="color:#11161C;font-weight:600;">summarize_context</span>, <span class="mono" style="color:#11161C;font-weight:600;">list_context_items</span>, and <span class="mono" style="color:#11161C;font-weight:600;">unhide_context</span>.</div>
        </div>
        <div class="host-grid">
          <div class="paper-card host-card" style="border-top:4px solid #2563EB;">
            <div>
              <div class="host-top">
                <span class="host-label" style="color:#1D4ED8;">OMP EXTENSION · INTERACTIVE TUI</span>
                <span class="mono" style="font-size:11.5px;color:#4B5563;">Bun worker</span>
              </div>
              <div class="install-bar mono">$ omp plugin install @pureliterature/manage-context-omp</div>
            </div>
            <div class="term-box mono">
              <div>
                <div class="term-cap" style="color:#93C5FD;">OMP &middot; /manage-context overlay (omp:default)</div>
                <div class="trow trow-active">&gt; 1 [hidden]     read  inventory-details.txt  19.6 KiB -&gt; 142 B</div>
                <div class="trow">  2 [summarized] bash  pytest tests/ -q       14.2 KiB -&gt; 310 B</div>
                <div class="trow">  3 [visible]    read  package.json            1.1 KiB</div>
              </div>
              <div class="tkeys">Keys: [h] hide  [s] summarize  [u] unhide  [r] re-hide  [m] manage selected  [Esc] close</div>
            </div>
          </div>
          <div class="paper-card host-card" style="border-top:4px solid #C2410C;">
            <div>
              <div class="host-top">
                <span class="host-label" style="color:#C2410C;">HERMES PLUGIN · CHAT COMMANDS</span>
                <span class="mono" style="font-size:11.5px;color:#4B5563;">Managed Python</span>
              </div>
              <div class="install-bar mono">$ hermes plugins install session-navigation</div>
            </div>
            <div class="term-box mono">
              <div>
                <div class="term-cap" style="color:#FDBA74;">Hermes &middot; /nav session commands</div>
                <div class="trow" style="color:#F8FAFC;font-weight:600;">User&gt; /nav list</div>
                <div class="trow">  1 [summarized] call_02  item_71c49022  3.8K tok  v1</div>
                <div class="trow">  2 [hidden]     call_01  item_e8532426  2.9K tok  v1</div>
                <div class="trow" style="color:#F8FAFC;font-weight:600;margin-top:6px;">User&gt; /nav unhide 1</div>
                <div class="trow" style="color:#6EE7B7;">  Unhidden item_71c49022 (v2) &mdash; original restored</div>
              </div>
              <div class="tkeys">Profile-isolated state.sqlite3 &middot; safe /nav hide &amp; /nav unhide</div>
            </div>
          </div>
        </div>
        <div class="paper-card bridge-card">
          <div>
            <div class="bridge-label">SHARED AGENT TOOL CALL &middot; BATCH CLEANUP</div>
            <div class="bridge-code mono">
              <div style="color:#93C5FD;">manage_context(&#123; tool_call_ids: [&quot;call_01&quot;, &quot;call_02&quot;], action: &quot;auto&quot; &#125;)</div>
              <div style="color:#6EE7B7;">-&gt; &#123; ok: true, applied: 2, skipped: 0, failed: 0 &#125;</div>
            </div>
          </div>
          <div>
            <div class="bridge-label">REVERSIBLE RESTORE &middot; ZERO RE-RUN</div>
            <div class="bridge-code mono">
              <div style="color:#FDBA74;">unhide_context(&#123; item_id: &quot;item_71c49022&quot; &#125;)</div>
              <div style="color:#6EE7B7;">-&gt; Original restored in next prompt</div>
            </div>
          </div>
        </div>
        """,
        outputs=(PROMO_DIR / "05-omp-hermes.png",),
    )

    return [
        slide_hero,
        slide_features,
        slide_outline,
        slide_hide_restore,
        slide_omp_hermes,
    ]


def main() -> None:
    chrome_bin = find_chrome()
    icon_uri, capture_uri = load_embedded_assets()
    slides = build_slides(capture_uri)

    with tempfile.TemporaryDirectory(prefix="session-nav-gallery-") as tmp:
        tmp_dir = Path(tmp)
        for idx, slide in enumerate(slides, start=1):
            render_slide(chrome_bin, slide, icon_uri, tmp_dir, idx)


if __name__ == "__main__":
    main()
