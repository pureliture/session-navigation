#!/usr/bin/env python3
"""Generate Session Navigation editorial promo and Paseo gallery images.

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
  background: #0C1014;
  color: #F8FAFC;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
.canvas {
  position: relative;
  width: __W__px;
  height: __H__px;
  background: __BG__;
  overflow: hidden;
}
.frame-top {
  position: absolute;
  top: 108px;
  left: 96px;
  right: 96px;
  height: 1px;
  background: rgba(248, 250, 252, 0.09);
}
.frame-left, .frame-right {
  position: absolute;
  top: 84px;
  bottom: 44px;
  width: 1px;
  background: rgba(248, 250, 252, 0.045);
}
.frame-left { left: 96px; }
.frame-right { right: 96px; }
.frame-tick {
  position: absolute;
  top: 107px;
  left: 96px;
  width: 28px;
  height: 2.5px;
  background: #F8FAFC;
}
.frame-cross {
  position: absolute;
  top: 98px;
  right: 90px;
  font-size: 16px;
  line-height: 16px;
  color: rgba(248, 250, 252, 0.25);
  font-weight: 300;
}
.brand {
  position: absolute;
  top: 44px;
  left: 96px;
  display: flex;
  align-items: center;
  gap: 14px;
}
.brand img {
  width: 38px;
  height: 38px;
  border-radius: 9px;
}
.brand-name {
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: #F8FAFC;
}
.kicker {
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.18em;
  text-transform: uppercase;
}
.headline {
  font-size: 56px;
  font-weight: 700;
  line-height: 1.07;
  letter-spacing: -0.03em;
  color: #F8FAFC;
}
.punchline {
  font-size: 38px;
  font-weight: 600;
  line-height: 1.15;
  letter-spacing: -0.025em;
  margin-top: 18px;
}
.window {
  background: #14181D;
  border: 1px solid rgba(248, 250, 252, 0.11);
  border-radius: 16px;
  box-shadow: 0 36px 90px rgba(0, 0, 0, 0.72), 0 8px 24px rgba(0, 0, 0, 0.45);
  overflow: hidden;
}
.titlebar {
  height: 38px;
  background: #1A1F26;
  border-bottom: 1px solid rgba(248, 250, 252, 0.08);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 16px;
  position: relative;
}
.dots {
  display: flex;
  gap: 8px;
  align-items: center;
}
.dot {
  width: 11px;
  height: 11px;
  border-radius: 50%;
}
.dot-r { background: #FF5F56; }
.dot-y { background: #FFBD2E; }
.dot-g { background: #27C93F; }
.title-pill {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  padding: 3px 14px;
  border-radius: 999px;
  background: rgba(248, 250, 252, 0.05);
  border: 1px solid rgba(248, 250, 252, 0.08);
  font-size: 12.5px;
  font-weight: 500;
  color: #CBD5E1;
  letter-spacing: -0.01em;
}
.callout-pill {
  display: inline-flex;
  align-items: center;
  gap: 11px;
  background: #F8FAFC;
  color: #0F172A;
  border-radius: 999px;
  padding: 11px 22px;
  font-size: 16.5px;
  font-weight: 700;
  letter-spacing: -0.015em;
  box-shadow: 0 18px 42px rgba(0, 0, 0, 0.65);
  white-space: nowrap;
}
.pill-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
}
.mono {
  font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
}
"""


@dataclass(frozen=True)
class SlideSpec:
    width: int
    height: int
    bg_css: str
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


def file_to_data_uri(img: Image.Image, fmt: str = "PNG") -> str:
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
        icon_uri = file_to_data_uri(icon_im.convert("RGBA"), fmt="PNG")

    with Image.open(HERO_CAPTURE_PATH) as capture_im:
        cropped = capture_im.crop(HERO_CROP_BOX).convert("RGB")
        capture_uri = file_to_data_uri(cropped, fmt="PNG")

    return icon_uri, capture_uri


def build_html_doc(slide: SlideSpec, icon_uri: str) -> str:
    css = (
        BASE_CSS.replace("__W__", str(slide.width))
        .replace("__H__", str(slide.height))
        .replace("__BG__", slide.bg_css)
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
  <div class="canvas">
    <div class="frame-left"></div>
    <div class="frame-right"></div>
    <div class="frame-top"></div>
    <div class="frame-tick"></div>
    <div class="frame-cross">+</div>
    <div class="brand">
      <img src="{icon_uri}" alt="Session Navigation icon" />
      <span class="brand-name">Session Navigation</span>
    </div>
    {slide.body_html}
  </div>
</body>
</html>
"""


def render_slide(chrome_bin: str, slide: SlideSpec, icon_uri: str, tmp_dir: Path, idx: int) -> None:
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
            print(f"Wrote {out_path.relative_to(REPO_ROOT)} ({resized.width}x{resized.height})")


def make_callout(dot_color: str, label: str, extra_style: str = "") -> str:
    style_attr = f' style="{extra_style}"' if extra_style else ""
    return (
        f'<div class="callout-pill"{style_attr}>'
        f'<span class="pill-dot" style="background:{dot_color};"></span>'
        f"<span>{html.escape(label)}</span>"
        f"</div>"
    )


def make_window_header(title: str, right_html: str = "") -> str:
    return f"""
    <div class="titlebar">
      <div class="dots">
        <span class="dot dot-r"></span>
        <span class="dot dot-y"></span>
        <span class="dot dot-g"></span>
      </div>
      <div class="title-pill">{html.escape(title)}</div>
      <div style="display:flex;align-items:center;gap:10px;">{right_html}</div>
    </div>
    """


def build_slides(capture_uri: str) -> list[SlideSpec]:
    # 1. Hero banner (1600x900)
    slide_hero = SlideSpec(
        width=1600,
        height=900,
        bg_css=(
            "radial-gradient(ellipse 68% 58% at 50% 62%, rgba(148, 197, 183, 0.13), transparent 70%), "
            "radial-gradient(circle at 18% 22%, rgba(99, 102, 241, 0.08), transparent 45%), "
            "#0C1014"
        ),
        extra_css="""
        .hero-header {
          position: absolute;
          top: 132px;
          left: 160px;
          right: 160px;
          text-align: center;
        }
        .hero-title {
          font-size: 48px;
          font-weight: 700;
          letter-spacing: -0.03em;
          line-height: 1.08;
          color: #F8FAFC;
          margin-top: 10px;
        }
        .hero-sub {
          font-size: 30px;
          font-weight: 600;
          letter-spacing: -0.02em;
          color: #94C5B7;
          margin-top: 8px;
        }
        .hero-win {
          position: absolute;
          top: 294px;
          left: 50%;
          transform: translateX(-50%);
          width: 774px;
        }
        .hero-win img {
          display: block;
          width: 774px;
          height: auto;
        }
        """,
        body_html=f"""
        <div class="hero-header">
          <div class="kicker" style="color:#94C5B7;">PASEO · OMP · HERMES</div>
          <div class="hero-title">Navigate long chats. Keep context lean.</div>
          <div class="hero-sub">Without deleting history.</div>
        </div>
        <div class="window hero-win">
          {make_window_header("Paseo · Session navigation")}
          <img src="{capture_uri}" alt="Paseo chat beside Session Navigation list" />
        </div>
        {make_callout("#94C5B7", "Outline & Preview", "position:absolute; left:116px; top:484px;")}
        {make_callout("#10B981", "Hide & Unhide", "position:absolute; right:124px; top:418px;")}
        {make_callout("#8B5CF6", "manage_context tools", "position:absolute; right:112px; top:568px;")}
        """,
        outputs=(PROMO_DIR / "01-hero.png",),
    )

    # 2. Core features 3x2 grid (1600x1000)
    feature_cards = [
        ("#94C5B7", "Session outline", "Browse replies and grouped tool runs right beside your Paseo chat."),
        ("#7DD3FC", "Read-only Preview", "Inspect full command inputs and outputs without scrolling back."),
        ("#6EE7B7", "Hide & Summarize", "Trim outgoing prompt copies via keep_lines rules or your session model."),
        ("#F2B880", "Reversible Unhide", "Originals stay intact in chat history. Restore anytime without rerunning."),
        ("#A78BFA", "manage_context tools", "Let agents batch-clean finished tool outputs in OMP and Hermes."),
        ("#5EEAD4", "/manage-context & /nav", "Interactive TUI overlay in OMP and fast commands inside Hermes."),
    ]
    cards_html = "\n".join(
        f"""
        <div class="fcard">
          <div class="fbar" style="background:{accent};"></div>
          <div class="ftitle">{html.escape(title)}</div>
          <div class="fdesc">{html.escape(desc)}</div>
        </div>
        """
        for accent, title, desc in feature_cards
    )
    slide_features = SlideSpec(
        width=1600,
        height=1000,
        bg_css=(
            "radial-gradient(ellipse 64% 58% at 62% 72%, rgba(167, 139, 250, 0.11), transparent 70%), "
            "radial-gradient(circle at 20% 28%, rgba(148, 197, 183, 0.08), transparent 48%), "
            "#0C1014"
        ),
        extra_css="""
        .feat-header {
          position: absolute;
          top: 144px;
          left: 96px;
          right: 96px;
        }
        .feat-grid {
          position: absolute;
          top: 416px;
          left: 96px;
          right: 96px;
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 24px;
        }
        .fcard {
          position: relative;
          background: #14191F;
          border: 1px solid rgba(248, 250, 252, 0.09);
          border-radius: 16px;
          padding: 32px 30px 32px 36px;
          min-height: 224px;
          display: flex;
          flex-direction: column;
          justify-content: center;
          box-shadow: 0 18px 40px rgba(0, 0, 0, 0.35);
        }
        .fbar {
          position: absolute;
          left: 0;
          top: 24px;
          bottom: 24px;
          width: 4px;
          border-radius: 0 4px 4px 0;
        }
        .ftitle {
          font-size: 27px;
          font-weight: 700;
          letter-spacing: -0.02em;
          color: #F8FAFC;
          margin-bottom: 12px;
        }
        .fdesc {
          font-size: 19px;
          line-height: 1.45;
          color: #94A3B8;
          letter-spacing: -0.005em;
        }
        """,
        body_html=f"""
        <div class="feat-header">
          <div class="kicker" style="color:#94C5B7;">EVERYTHING INCLUDED</div>
          <div class="headline" style="margin-top:16px;">Everything you need to navigate<br/>and trim long sessions.</div>
          <div class="punchline" style="color:#A78BFA;">Three hosts. One engine.</div>
        </div>
        <div class="feat-grid">{cards_html}</div>
        """,
        outputs=(PROMO_DIR / "02-features.png",),
    )

    # 3. Outline & Preview showcase + Paseo Gallery #1 (1600x1000)
    slide_outline = SlideSpec(
        width=1600,
        height=1000,
        bg_css=(
            "radial-gradient(ellipse 62% 66% at 68% 55%, rgba(148, 197, 183, 0.13), transparent 70%), "
            "radial-gradient(circle at 18% 82%, rgba(56, 189, 248, 0.06), transparent 45%), "
            "#0C1014"
        ),
        extra_css="""
        .split-left {
          position: absolute;
          top: 200px;
          left: 96px;
          width: 486px;
        }
        .bullet-stack {
          margin-top: 44px;
          display: flex;
          flex-direction: column;
          gap: 14px;
        }
        .dark-pill {
          display: inline-flex;
          align-items: center;
          gap: 12px;
          background: rgba(20, 25, 31, 0.9);
          border: 1px solid rgba(248, 250, 252, 0.10);
          border-radius: 12px;
          padding: 13px 18px;
          font-size: 17px;
          color: #E2E8F0;
          letter-spacing: -0.01em;
        }
        .split-win {
          position: absolute;
          top: 186px;
          right: 96px;
          width: 874px;
        }
        .split-win img {
          display: block;
          width: 874px;
          height: auto;
        }
        """,
        body_html=f"""
        <div class="split-left">
          <div class="kicker" style="color:#94C5B7;">PASEO PLUGIN</div>
          <div class="headline" style="margin-top:16px;">Find past replies<br/>and tool results<br/>beside your chat.</div>
          <div class="punchline" style="color:#94C5B7;">No scrolling back.</div>
          <div class="bullet-stack">
            <div class="dark-pill"><span class="pill-dot" style="background:#94C5B7;"></span>Zero adapter needed for Outline &amp; Preview</div>
            <div class="dark-pill"><span class="pill-dot" style="background:#7DD3FC;"></span>Expand grouped tool calls and read Output</div>
            <div class="dark-pill"><span class="pill-dot" style="background:#A78BFA;"></span>Add OMP or Hermes for Hide &amp; manage_context</div>
          </div>
        </div>
        <div class="window split-win">
          {make_window_header("Paseo · Session navigation")}
          <img src="{capture_uri}" alt="Paseo chat and Session Navigation panel" />
        </div>
        {make_callout("#94C5B7", "Inspect in Preview", "position:absolute; right:126px; top:828px;")}
        """,
        outputs=(PROMO_DIR / "03-outline-preview.png", PASEO_COVER_PATH),
    )

    # 4. Hide & Restore comparison + Paseo Gallery #3 (1600x1000)
    slide_hide_restore = SlideSpec(
        width=1600,
        height=1000,
        bg_css=(
            "radial-gradient(ellipse 62% 68% at 70% 56%, rgba(110, 231, 183, 0.11), transparent 70%), "
            "radial-gradient(circle at 22% 76%, rgba(125, 211, 252, 0.07), transparent 45%), "
            "#0C1014"
        ),
        extra_css="""
        .compare-left {
          position: absolute;
          top: 196px;
          left: 96px;
          width: 468px;
        }
        .pill-list {
          margin-top: 46px;
          display: flex;
          flex-direction: column;
          align-items: flex-start;
          gap: 16px;
        }
        .compare-win {
          position: absolute;
          top: 164px;
          right: 96px;
          width: 896px;
          padding-bottom: 18px;
        }
        .saved-badge {
          background: rgba(16, 185, 129, 0.16);
          border: 1px solid rgba(110, 231, 183, 0.36);
          color: #6EE7B7;
          font-size: 12.5px;
          font-weight: 700;
          padding: 4px 12px;
          border-radius: 999px;
        }
        .unhide-btn {
          background: #1E293B;
          border: 1px solid rgba(248, 250, 252, 0.22);
          color: #F8FAFC;
          font-size: 12.5px;
          font-weight: 700;
          padding: 4px 13px;
          border-radius: 7px;
        }
        .panel-body {
          padding: 20px 24px 6px 24px;
          display: flex;
          flex-direction: column;
          gap: 16px;
        }
        .sec-label {
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: 13.5px;
          font-weight: 600;
          color: #CBD5E1;
          margin-bottom: 8px;
        }
        .sec-tag {
          font-size: 12px;
          color: #94A3B8;
          font-weight: 500;
        }
        .code-box {
          background: #0D1117;
          border: 1px solid rgba(248, 250, 252, 0.08);
          border-radius: 10px;
          padding: 15px 18px;
          font-size: 13.5px;
          line-height: 1.58;
          color: #CBD5E1;
        }
        .kept-line {
          display: inline-block;
          margin-top: 8px;
          padding: 4px 9px;
          border-radius: 6px;
          background: rgba(16, 185, 129, 0.14);
          border: 1px solid rgba(110, 231, 183, 0.25);
          color: #6EE7B7;
          font-weight: 600;
        }
        .win-footer {
          padding: 10px 24px 0 24px;
          font-size: 12px;
          color: #64748B;
          display: flex;
          justify-content: space-between;
        }
        """,
        body_html=f"""
        <div class="compare-left">
          <div class="kicker" style="color:#6EE7B7;">HIDE &amp; RESTORE</div>
          <div class="headline" style="margin-top:16px;">Hide verbose<br/>tool output.<br/>Keep every byte.</div>
          <div class="punchline" style="color:#6EE7B7;">Originals stay untouched.</div>
          <div class="pill-list">
            {make_callout("#10B981", "Shorter copy sent to model")}
            {make_callout("#0EA5E9", "One-click Unhide anytime")}
            {make_callout("#8B5CF6", "Works via UI or manage_context")}
          </div>
        </div>
        <div class="window compare-win">
          {make_window_header(
              "Preview · read · inventory-details.txt",
              '<span class="saved-badge">Hidden · saved 3.8K tok</span><span class="unhide-btn">Unhide</span>',
          )}
          <div class="panel-body">
            <div>
              <div class="sec-label">
                <span>Sent to model · 142 B</span>
                <span class="sec-tag">Next request copy only</span>
              </div>
              <div class="code-box mono">
                <div>[hidden] Original excerpt: Inventory detail: sample entries are available in the workspace; routine diagnostic detail retained for review.</div>
                <div class="kept-line">Kept lines: &quot;160 checks passed; zero failures; release gate satisfied.&quot;</div>
              </div>
            </div>
            <div>
              <div class="sec-label">
                <span>Original output · 19.6 KiB</span>
                <span class="sec-tag">Preserved in chat history</span>
              </div>
              <div class="code-box mono">
                <div style="color:#F8FAFC;font-weight:600;">Northstar API — Release Diagnostic Report (inventory-details.txt)</div>
                <div style="color:#475569;margin-bottom:6px;">──────────────────────────────────────────────────────────────────</div>
                <div>Owner: Maya Chen (README.md, service.py) &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;Port: 8088</div>
                <div>Check 001..080: schema, auth middleware, health() &nbsp;&nbsp;<span style="color:#6EE7B7;">PASS (80/80)</span></div>
                <div>Check 081..159: inventory ledger &amp; rollback tests &nbsp;&nbsp;&nbsp;<span style="color:#6EE7B7;">PASS (79/79)</span></div>
                <div>Check 160: &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;release gate readiness verification &nbsp;<span style="color:#6EE7B7;">PASS (1/1)</span></div>
                <div style="margin-top:10px;color:#F8FAFC;font-weight:600;">Final verdict: 160 checks passed; zero failures; release gate satisfied.</div>
              </div>
            </div>
          </div>
          <div class="win-footer mono">
            <span>item_e85324269d18cddd · v7 · manage_context / unhide_context</span>
            <span>Original untouched</span>
          </div>
        </div>
        """,
        outputs=(PROMO_DIR / "04-hide-restore.png", PASEO_COMPARE_PATH),
    )

    # 5. OMP & Hermes manage_context, /manage-context, /nav (1600x1000)
    slide_omp_hermes = SlideSpec(
        width=1600,
        height=1000,
        bg_css=(
            "radial-gradient(ellipse 62% 66% at 70% 56%, rgba(125, 211, 252, 0.11), transparent 70%), "
            "radial-gradient(circle at 20% 78%, rgba(242, 184, 128, 0.08), transparent 46%), "
            "#0C1014"
        ),
        extra_css="""
        .term-left {
          position: absolute;
          top: 178px;
          left: 96px;
          width: 492px;
        }
        .install-card {
          margin-top: 32px;
          background: #14191F;
          border: 1px solid rgba(248, 250, 252, 0.11);
          border-radius: 14px;
          padding: 18px 20px;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .install-label {
          font-size: 11.5px;
          font-weight: 700;
          letter-spacing: 0.14em;
          color: #94A3B8;
          text-transform: uppercase;
        }
        .install-cmd {
          font-size: 12px;
          color: #E2E8F0;
          background: #0C1014;
          border: 1px solid rgba(248, 250, 252, 0.08);
          border-radius: 8px;
          padding: 10px 12px;
          white-space: nowrap;
        }
        .term-win {
          position: absolute;
          top: 158px;
          right: 96px;
          width: 874px;
          padding-bottom: 20px;
        }
        .term-body {
          padding: 20px 24px 4px 24px;
          display: flex;
          flex-direction: column;
          gap: 16px;
        }
        .tui-frame {
          background: #0D1117;
          border: 1px solid rgba(148, 197, 183, 0.25);
          border-radius: 10px;
          padding: 14px 16px;
          font-size: 13.5px;
          line-height: 1.65;
        }
        .tui-head {
          color: #94C5B7;
          font-weight: 700;
          padding-bottom: 8px;
          margin-bottom: 8px;
          border-bottom: 1px solid rgba(248, 250, 252, 0.08);
        }
        .tui-row {
          padding: 3px 10px;
          border-radius: 6px;
          color: #CBD5E1;
          white-space: pre;
        }
        .tui-row-sel {
          background: rgba(148, 197, 183, 0.16);
          color: #F8FAFC;
          font-weight: 600;
        }
        .tui-keys {
          margin-top: 10px;
          padding-top: 8px;
          border-top: 1px solid rgba(248, 250, 252, 0.08);
          color: #94A3B8;
          font-size: 12.5px;
        }
        .hermes-frame {
          background: #0D1117;
          border: 1px solid rgba(248, 250, 252, 0.09);
          border-radius: 10px;
          padding: 15px 16px;
          font-size: 13.5px;
          line-height: 1.62;
          color: #CBD5E1;
        }
        .hermes-head {
          color: #7DD3FC;
          font-weight: 700;
          padding-bottom: 8px;
          margin-bottom: 8px;
          border-bottom: 1px solid rgba(248, 250, 252, 0.08);
        }
        """,
        body_html=f"""
        <div class="term-left">
          <div class="kicker" style="color:#7DD3FC;">OMP &amp; HERMES ADAPTERS</div>
          <div class="headline" style="margin-top:16px;">Let agents clean<br/>context. Stay<br/>in control.</div>
          <div class="punchline" style="color:#7DD3FC;font-size:28px;line-height:1.25;">manage_context tool<br/>/manage-context &amp; /nav</div>
          <div class="install-card">
            <div class="install-label">Install in OMP or Hermes</div>
            <div class="install-cmd mono">$ omp plugin install @pureliterature/manage-context-omp</div>
            <div class="install-cmd mono">$ hermes plugins install session-navigation</div>
          </div>
          <div style="margin-top:26px;">
            {make_callout("#0EA5E9", "Registers 5 context tools")}
          </div>
        </div>
        <div class="window term-win">
          {make_window_header("OMP /manage-context & Hermes /nav")}
          <div class="term-body">
            <div class="tui-frame mono">
              <div class="tui-head">OMP · /manage-context overlay (omp:default)</div>
              <div class="tui-row tui-row-sel">&gt; 1 [hidden]     read  inventory-details.txt  19.6 KiB -&gt; 142 B  (keep_lines: 1)</div>
              <div class="tui-row">  2 [summarized] bash  pytest tests/ -q       14.2 KiB -&gt; 310 B  (session LLM)</div>
              <div class="tui-row">  3 [visible]    read  package.json            1.1 KiB           (eligible)</div>
              <div class="tui-keys">Keys: [h] hide &nbsp; [s] summarize &nbsp; [u] unhide &nbsp; [r] re-hide &nbsp; [m] manage selected &nbsp; [Esc] close</div>
            </div>
            <div class="hermes-frame mono">
              <div class="hermes-head">Agent manage_context &amp; Hermes /nav commands</div>
              <div style="color:#7DD3FC;">Tool: manage_context(&#123; tool_call_ids: [&quot;call_01&quot;, &quot;call_02&quot;], action: &quot;auto&quot; &#125;)</div>
              <div style="color:#6EE7B7;margin-bottom:10px;">-&gt; &#123; ok: true, applied: 2, skipped: 0, failed: 0 &#125;</div>
              <div style="color:#F8FAFC;font-weight:600;">User&gt; /nav list</div>
              <div style="color:#CBD5E1;">  1 [summarized] call_02 &nbsp;item_71c49022 &nbsp;3.8K tok &nbsp;v1</div>
              <div style="color:#F8FAFC;font-weight:600;margin-top:6px;">User&gt; /nav unhide 1</div>
              <div style="color:#6EE7B7;">  Unhidden item_71c49022 (v2) — original restored without re-running</div>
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
