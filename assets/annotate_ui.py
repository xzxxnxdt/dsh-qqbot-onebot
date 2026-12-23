#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 uiautomator 的控件元素按编号叠在截图上。

为什么要这一步：让模型直接猜像素坐标是最不靠谱的环节（差几十像素就点歪）。
AppAgent 的做法是「给每个可交互元素编个号、把编号半透明画在截图上」，
模型只要说「点 7 号」，定位问题就没了。

用法：
    python annotate_ui.py <截图.png> <输出.png> <元素.json>

元素.json 是一个数组：
    [{"n": 1, "bounds": [x1, y1, x2, y2], "text": "微信", "cls": "..."}]

只用 Pillow，不碰别的依赖。字体用 PIL 自带的位图字体，编号是纯数字，
不需要中文字体文件。
"""

import json
import sys

from PIL import Image, ImageDraw, ImageFont

# 一圈颜色轮换，相邻元素不容易看混
PALETTE = [
    (255, 64, 64), (255, 170, 0), (255, 214, 0), (120, 200, 0),
    (0, 200, 120), (0, 190, 220), (40, 120, 255), (150, 80, 255),
    (255, 70, 180), (255, 120, 60),
]

MAX_ELEMENTS = 120  # 太多画上去就糊了，画不下就只画前 N 个


def main() -> int:
    if len(sys.argv) != 4:
        sys.stderr.write("usage: annotate_ui.py <in.png> <out.png> <elements.json>\n")
        return 2

    in_png, out_png, in_json = sys.argv[1], sys.argv[2], sys.argv[3]

    with open(in_json, "r", encoding="utf-8") as fh:
        elements = json.load(fh)
    if not isinstance(elements, list):
        elements = []

    img = Image.open(in_png).convert("RGBA")
    draw = ImageDraw.Draw(img, "RGBA")

    # 覆盖层：整体压一层暗的，编号和框才看得清
    overlay = Image.new("RGBA", img.size, (0, 0, 0, 70))
    mask = Image.new("RGBA", img.size, (0, 0, 0, 0))
    mask_draw = ImageDraw.Draw(mask, "RGBA")

    # 元素区域挖透明，等于只给元素周围压暗
    for el in elements:
        b = el.get("bounds") or []
        if len(b) != 4:
            continue
        x1, y1, x2, y2 = (int(v) for v in b)
        if x2 <= x1 or y2 <= y1:
            continue
        mask_draw.rectangle([x1, y1, x2, y2], fill=(0, 0, 0, 255))

    dark = Image.composite(Image.new("RGBA", img.size, (0, 0, 0, 0)), overlay, mask)
    img = Image.alpha_composite(img, dark)
    draw = ImageDraw.Draw(img, "RGBA")

    try:
        font = ImageFont.load_default(size=34)
    except TypeError:  # 老 Pillow 没有 size 参数
        font = ImageFont.load_default()

    for i, el in enumerate(elements[:MAX_ELEMENTS]):
        b = el.get("bounds") or []
        if len(b) != 4:
            continue
        x1, y1, x2, y2 = (int(v) for v in b)
        if x2 <= x1 or y2 <= y1:
            continue
        color = PALETTE[i % len(PALETTE)]
        n = el.get("n", i + 1)

        draw.rectangle([x1, y1, x2, y2], outline=color + (255,), width=4)

        # 编号贴在框的左上角，往里偏一点，别被屏幕边切掉
        label = str(n)
        pad = 4
        try:
            box = draw.textbbox((0, 0), label, font=font)
            tw, th = box[2] - box[0], box[3] - box[1]
        except Exception:
            tw, th = 22, 30
        lx = x1 + 2
        ly = y1 + 2
        if lx + tw + pad * 2 > img.size[0]:
            lx = max(0, x2 - tw - pad * 2)
        if ly + th + pad * 2 > img.size[1]:
            ly = max(0, y2 - th - pad * 2)

        draw.rectangle([lx, ly, lx + tw + pad * 2, ly + th + pad * 2], fill=color + (235,))
        draw.text((lx + pad, ly + pad), label, fill=(255, 255, 255, 255), font=font)

    img.convert("RGB").save(out_png, "PNG")
    return 0


if __name__ == "__main__":
    sys.exit(main())
