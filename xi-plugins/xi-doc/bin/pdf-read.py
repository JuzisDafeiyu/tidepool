#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""pdf-read.py —— `pdf_read` 的实干部分：抽文字层 + 把没有文字层的页渲染成 PNG。

为什么 Python 而不是 node（20261110 实测）：这台机器上 `pdf-parse`（pdfjs）抽不出
**子集字体 / 内置 CJK 字体**的中文 PDF，抽出来是空的；同样一份文件 pymupdf 正常。
一份 PDF 到底有没有文字层、抽出来对不对，交给同一个引擎判断才不会自相矛盾。

pymupdf 自带二进制、不用编译、不需要 LibreOffice / poppler，所以这台「环境不多」的机器
也能用；库放 `~/.dsh/pdf/libs`，脚本自己 sys.path 插进去。

跑法（由 `xi-doc/lib/pdf.js` spawn，不给人手动调）：
  python pdf-read.py <pdf> --pages 1-5 --default-pages 20 --dpi 140 --max-images 8 \
      --out <临时目录> [--libs <pymupdf 目录>]

标准输出**只有一行 JSON**（ensure_ascii=True，Windows 控制台不会炸）：
  {"ok": true, "total": 313,
   "pages": [{"num": 2, "chars": 120, "text": "..."}],
   "image_pages": [3], "images": [{"page": 3, "png": "...", "w": 1157, "h": 1638}],
   "omitted_images": 0}
  {"ok": false, "error": "missing pymupdf" | "password" | "cannot open" | "render failed"}
"""

import argparse
import json
import os
import re
import sys

MIN_TEXT_CHARS = 30  # 一页抽出来少于这么多字，就当它是图页


def parse_pages(spec, total, default_pages):
    """页码：1-5 / 3 / 1,4,9；非法或全越界 → 前 default_pages 页（与 node 侧 parsePageRange 同语义）"""
    if total <= 0:
        return []
    fallback = list(range(1, min(total, max(1, default_pages)) + 1))
    if not spec or not str(spec).strip():
        return fallback

    picked = set()
    for raw in str(spec).split(","):
        part = raw.strip()
        if not part:
            continue
        found = re.match(r"^(\d+)\s*[-~～]\s*(\d+)$", part)
        if found:
            start, end = int(found.group(1)), int(found.group(2))
            for page in range(min(start, end), max(start, end) + 1):
                if 1 <= page <= total:
                    picked.add(page)
            continue
        if part.isdigit():
            page = int(part)
            if 1 <= page <= total:
                picked.add(page)

    return sorted(picked) if picked else fallback


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pdf")
    ap.add_argument("--pages", default="")
    ap.add_argument("--default-pages", type=int, default=20)
    ap.add_argument("--dpi", type=int, default=140)
    ap.add_argument("--max-images", type=int, default=8)
    ap.add_argument("--out", required=True)
    ap.add_argument("--libs", default="")
    args = ap.parse_args()

    lib_dirs = [args.libs, os.environ.get("XI_PDF_LIBS", ""),
                os.path.join(os.path.expanduser("~"), ".dsh", "pdf", "libs")]
    for lib_dir in lib_dirs:
        if lib_dir and os.path.isdir(lib_dir) and lib_dir not in sys.path:
            sys.path.insert(0, lib_dir)

    try:
        import pymupdf
    except Exception as exc:
        print(json.dumps({"ok": False, "error": "missing pymupdf", "detail": str(exc)}))
        return 0

    try:
        doc = pymupdf.open(args.pdf)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": "cannot open", "detail": str(exc)}))
        return 0

    if doc.needs_pass:
        print(json.dumps({"ok": False, "error": "password"}))
        return 0

    total = doc.page_count
    wanted = parse_pages(args.pages, total, args.default_pages)
    zoom = max(0.5, args.dpi / 72.0)
    max_images = max(0, args.max_images)

    pages = []
    image_pages = []
    images = []
    omitted = 0
    try:
        for num in wanted:
            page = doc[num - 1]
            text = (page.get_text("text") or "").strip()
            chars = len(re.sub(r"\s+", "", text))
            if chars >= MIN_TEXT_CHARS:
                pages.append({"num": num, "chars": chars, "text": text})
                continue
            image_pages.append(num)
            if len(images) >= max_images:
                omitted += 1
                continue
            pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
            os.makedirs(args.out, exist_ok=True)
            png = os.path.join(args.out, "page-%03d.png" % num)
            pix.save(png)
            images.append({"page": num, "png": png, "w": pix.width, "h": pix.height})
    except Exception as exc:
        doc.close()
        print(json.dumps({"ok": False, "error": "render failed", "detail": str(exc)}))
        return 0

    doc.close()
    print(json.dumps({
        "ok": True,
        "total": total,
        "pages": pages,
        "image_pages": image_pages,
        "images": images,
        "omitted_images": omitted,
        "requested": wanted[0] if wanted else 0,
        "requested_last": wanted[-1] if wanted else 0,
        "requested_count": len(wanted),
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())