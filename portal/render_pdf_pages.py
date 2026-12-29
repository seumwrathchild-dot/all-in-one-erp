import hashlib
import json
import os
import re
import ssl
import sys
import urllib.request
import pymupdf
from PIL import Image, ImageDraw

CACHE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "pdf_cache")
CACHE_VERSION = 3


def is_top_table_page(text: str) -> bool:
    t = re.sub(r"\s+", " ", (text or "")).strip().lower()
    if "software generated top page" in t:
        return True
    if "global approval system" in t and "approver information" in t:
        return True
    if "global approval details" in t and "approver details" in t:
        return True
    if "approver information:" in t and "approved date" in t and "remarks" in t:
        return True
    if "approver details" in t and "seen status" in t and "approve status" in t:
        return True
    # Continuation/overflow page of Approver Information table (no title header)
    if t.startswith("name role status approved date remarks"):
        return True
    if "name role status approved date remarks" in t and len(t) < 1200:
        return True
    return False


def find_camscanner_rects(page: pymupdf.Page):
    """Find exact bounding boxes of bottom-edge CamScanner text and its adjacent CS icon."""
    ph = page.rect.height
    blocks = page.get_text("dict").get("blocks", [])
    text_rects = []
    small_img_rects = []

    for b in blocks:
        btype = b.get("type")
        x0, y0, x1, y1 = b["bbox"]
        # Safety: only consider elements in the bottom 12% of the page
        if y0 < ph * 0.88:
            continue
        if btype == 0:
            bt = " ".join(
                s.get("text", "")
                for line in b.get("lines", [])
                for s in line.get("spans", [])
            )
            norm = re.sub(r"\s+", " ", bt).strip().lower()
            if len(norm) <= 25 and ("camscanner" in norm or "canscanner" in norm):
                text_rects.append((x0, y0, x1, y1))
        elif btype == 1:
            bw, bh = x1 - x0, y1 - y0
            # CamScanner CS badge is a tiny square icon (~22x22 pt)
            if 12 <= bw <= 40 and 12 <= bh <= 40:
                small_img_rects.append((x0, y0, x1, y1))

    mask_rects = []
    for (tx0, ty0, tx1, ty1) in text_rects:
        mask_rects.append((tx0, ty0, tx1, ty1))
        # Also include a tiny square CS icon immediately to the left of the text
        for (ix0, iy0, ix1, iy1) in small_img_rects:
            gap = tx0 - ix1
            vert_overlap = min(ty1, iy1) - max(ty0, iy0)
            if -2 <= gap <= 15 and vert_overlap > 6:
                mask_rects.append((ix0, iy0, ix1, iy1))
    return mask_rects


def mask_camscanner_badge(pil_img: Image.Image, page: pymupdf.Page, scale: float, pad: int = 3) -> Image.Image:
    rects = find_camscanner_rects(page)
    if not rects:
        return pil_img
    draw = ImageDraw.Draw(pil_img)
    w, h = pil_img.size
    for (x0, y0, x1, y1) in rects:
        px0 = max(0, int(x0 * scale) - pad)
        py0 = max(0, int(y0 * scale) - pad)
        px1 = min(w, int(x1 * scale) + pad)
        py1 = min(h, int(y1 * scale) + pad)
        draw.rectangle([px0, py0, px1, py1], fill=(255, 255, 255))
    return pil_img


def crop_whitespace(pil_img: Image.Image, pad: int = 18, threshold: int = 245, min_crop_ratio: float = 0.96) -> Image.Image:
    gray = pil_img.convert("L")
    # Pixels darker than threshold are treated as real content (ignores near-white paper grain)
    mask = gray.point(lambda px: 255 if px < threshold else 0, mode="1")
    bbox = mask.getbbox()
    if not bbox:
        return pil_img
    w, h = pil_img.size
    left = max(0, bbox[0] - pad)
    top = max(0, bbox[1] - pad)
    right = min(w, bbox[2] + pad)
    bottom = min(h, bbox[3] + pad)
    cw, ch = right - left, bottom - top
    if cw < w * min_crop_ratio or ch < h * min_crop_ratio:
        return pil_img.crop((left, top, right, bottom))
    return pil_img


def render_local_pdf(pdf_path: str, out_dir: str, key: str, skip_leading_tables: bool = True, auto_crop: bool = True):
    os.makedirs(out_dir, exist_ok=True)
    # Remove old rendered PNGs so page numbering stays clean
    for fname in os.listdir(out_dir):
        if re.match(r"^page_\d+\.png$", fname):
            try:
                os.remove(os.path.join(out_dir, fname))
            except OSError:
                pass

    doc = pymupdf.open(pdf_path)
    total = len(doc)
    keep_indices = []
    skipped = []

    still_leading = skip_leading_tables
    for idx in range(total):
        page = doc[idx]
        if still_leading and is_top_table_page(page.get_text("text")):
            skipped.append(idx + 1)
            continue
        still_leading = False
        keep_indices.append(idx)

    # Safety fallback: never return 0 pages
    if not keep_indices:
        keep_indices = list(range(total))
        skipped = []

    pages = []
    scale = 1.6
    matrix = pymupdf.Matrix(scale, scale)
    for out_num, idx in enumerate(keep_indices, start=1):
        page = doc[idx]
        pix = page.get_pixmap(matrix=matrix, alpha=False)
        img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
        if auto_crop:
            img = mask_camscanner_badge(img, page, scale)
            img = crop_whitespace(img)
        fname = f"page_{out_num}.png"
        img.save(os.path.join(out_dir, fname), optimize=True)
        pages.append({
            "pageNum": idx + 1,
            "url": f"/api/pdf-page/{key}/{fname}",
            "width": img.width,
            "height": img.height,
        })

    doc.close()
    result = {
        "ok": True,
        "version": CACHE_VERSION,
        "key": key,
        "totalPages": total,
        "skippedPages": skipped,
        "pages": pages,
    }
    meta_path = os.path.join(out_dir, "meta.json")
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(result, f)
    return result


def render_pdf(url: str, skip_leading_tables: bool = True):
    os.makedirs(CACHE_DIR, exist_ok=True)
    key = hashlib.sha256(f"{url}|{int(skip_leading_tables)}".encode("utf-8")).hexdigest()[:16]
    out_dir = os.path.join(CACHE_DIR, key)
    meta_path = os.path.join(out_dir, "meta.json")

    if os.path.exists(meta_path):
        with open(meta_path, "r", encoding="utf-8") as f:
            cached = json.load(f)
        if cached.get("version") == CACHE_VERSION:
            return cached

    os.makedirs(out_dir, exist_ok=True)
    pdf_path = os.path.join(out_dir, "source.pdf")
    if not os.path.exists(pdf_path):
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=25, context=ctx) as resp:
            data = resp.read()
        with open(pdf_path, "wb") as f:
            f.write(data)

    return render_local_pdf(pdf_path, out_dir, key, skip_leading_tables=skip_leading_tables, auto_crop=True)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Missing arguments"}))
        sys.exit(1)
    try:
        if sys.argv[1] == "--local" and len(sys.argv) >= 5:
            local_pdf, out_dir, key = sys.argv[2], sys.argv[3], sys.argv[4]
            skip = "--keep-all" not in sys.argv[5:]
            res = render_local_pdf(local_pdf, out_dir, key, skip_leading_tables=skip, auto_crop=True)
            print(json.dumps(res))
        else:
            url = sys.argv[1]
            skip = "--keep-all" not in sys.argv[2:]
            res = render_pdf(url, skip_leading_tables=skip)
            print(json.dumps(res))
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        sys.exit(1)
