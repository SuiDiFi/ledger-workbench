#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
kq-image.py — 考勤记录簿照片的版面定位与裁图工具（仅标准库 + Pillow，兼容 Python 3.8+）

命令（stdout 一行 UTF-8 JSON；退出码 0 成功 / 3 找不到表格结构 / 1 其它错误）：
  rectify  <原图> <输出整页图.jpg>
  crop     <整页图> <输出.jpg> <x> <y> <w> <h> [质量=85]
  cropmany <整页图> <spec.json> <输出目录>
  overlay  <整页图> <输出.jpg> <rectify的JSON文件或字符串>
  thumb    <原图> <输出.jpg> <宽>
  ink      <整页图> <rectify 的 JSON 文件>     → 20 行 × 31 天每格内部的墨点数
    cropmany 的条目还可以不给 x y w h、改给 cells=[[行, 日], …] + cw rh gx gy（+ 可选 s q m gap）：
    把这些格子单独裁出来、上方标上日期、留白缝拼成一张图（考勤扫描件识别用；rectify 的输出里另有 pw / ph = 整页图宽高）

定位办法概述（与任务书第 4 节的差异见报告）：
  1. EXIF 摆正；2. 自适应“墨迹图”（局部背景相减）代替固定阈值二值化；
  3. ÷4 墨迹图上搜整体纠斜角；4. ÷2 墨迹图上投影找横/竖线并认出 21 行 / 32 列；
  5. 分横带/竖条对每条线做全分辨率模拟量精测 + 直线拟合，构成“线格网”；
  6. 用 Image.transform(MESH) 按格网把每个格子双线性映射到名义坐标；
  7. 校正后整页图上重测所有名义格线的偏差 → conf.grid = 1 - 最大偏差/6。
"""
import sys
import os
import json
import re
import time

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

from PIL import Image, ImageOps, ImageChops, ImageDraw

Image.MAX_IMAGE_PIXELS = None

_RES = getattr(Image, "Resampling", Image)
BICUBIC = _RES.BICUBIC
BILINEAR = _RES.BILINEAR
LANCZOS = _RES.LANCZOS
NEAREST = _RES.NEAREST
BOX = _RES.BOX

SCALE = 2            # rectify 输出倍率（契约固定）
INK_T = 26           # 墨迹图阈值（相对局部背景的暗差）
H_THR = 0.30         # 整宽横线：行黑比例阈值
V_THR = 0.45         # 横带内竖线：列黑比例阈值
LOC_THR = 0.12       # ÷2 局部窗口重测的最小峰值
BANDS = 5            # 竖线分几条横带测 / 横线分几个竖条测
MERGE_DIST = 3       # 相邻检测合并距离（÷2 图像素）
REF_WIN = 7          # 全分辨率精测窗口半宽（原图像素）
REF_BIAS = 0.25      # 精测质心的系统补偿（原图像素）：抵消重采样/半像素约定偏移

DBG = os.environ.get("KQ_DEBUG", "")


# ---------------------------------------------------------------- 基础输出
def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.write("\n")


def fail3(error, note=""):
    emit({"ok": False, "error": error,
          "conf": {"grid": 0.0, "note": note or error}})
    sys.exit(3)


def die1(msg):
    try:
        sys.stderr.write("error: %s\n" % msg)
    except Exception:
        pass
    sys.exit(1)


def to_int(s, name):
    try:
        return int(round(float(s)))
    except Exception:
        die1("bad integer argument '%s': %r" % (name, s))


def to_float(s, name):
    try:
        return float(s)
    except Exception:
        die1("bad number argument '%s': %r" % (name, s))


def dbg_dump(name, im):
    if DBG:
        try:
            os.makedirs(DBG, exist_ok=True)
            im.save(os.path.join(DBG, name))
        except Exception:
            pass


def dbg_text(name, text):
    if DBG:
        try:
            os.makedirs(DBG, exist_ok=True)
            with open(os.path.join(DBG, name), "w", encoding="utf-8") as f:
                f.write(text)
        except Exception:
            pass


# ---------------------------------------------------------------- 图像预处理
def load_image(path):
    try:
        im = Image.open(path)
        im.load()
        return im
    except Exception as e:
        die1("cannot open image %r (%s)" % (path, e))


def exif_datetime_original(im):
    """EXIF DateTimeOriginal → 'YYYY-MM-DD HH:MM:SS'（原文本地时间）或 None。"""
    try:
        ex = im.getexif()
        v = ex.get(36867)
        if v is None:
            try:
                v = ex.get_ifd(0x8769).get(36867)
            except Exception:
                v = None
        if v is None:
            return None
        if isinstance(v, bytes):
            v = v.decode("ascii", "replace")
        v = str(v).strip()
        m = re.match(r"^(\d{4}):(\d{2}):(\d{2})\D+(\d{2}:\d{2}:\d{2})", v)
        if not m:
            return None
        return "%s-%s-%s %s" % (m.group(1), m.group(2), m.group(3), m.group(4))
    except Exception:
        return None


def ink_image(gray, k=10):
    """自适应墨迹图：0≈纸面，越大越墨。对光照不均/阴影稳健。"""
    w, h = gray.size
    sw = max(1, w // k)
    sh = max(1, h // k)
    bg = gray.resize((sw, sh), BILINEAR).resize((w, h), BILINEAR)
    return ImageChops.subtract(bg, gray)


def binarize(ink, thr=INK_T):
    return ink.point(lambda v: 255 if v >= thr else 0)


def row_ratio(bw):
    """每一行的黑像素比例 0..1。"""
    w, h = bw.size
    if h <= 0:
        return []
    p = bw.resize((1, h), BOX)
    return [p.getpixel((0, y)) / 255.0 for y in range(h)]


def col_ratio(bw):
    """每一列的黑像素比例 0..1。"""
    w, h = bw.size
    if w <= 0:
        return []
    p = bw.resize((w, 1), BOX)
    return [p.getpixel((x, 0)) / 255.0 for x in range(w)]


def line_centers(ratio, thr, merge_dist=MERGE_DIST):
    """超阈值的相邻下标并成线 → [(加权中心, 峰值), ...] 升序。"""
    idx = [i for i, v in enumerate(ratio) if v >= thr]
    if not idx:
        return []
    groups = []
    cur = [idx[0]]
    for i in idx[1:]:
        if i - cur[-1] <= merge_dist:
            cur.append(i)
        else:
            groups.append(cur)
            cur = [i]
    groups.append(cur)
    out = []
    for g in groups:
        den = sum(ratio[i] for i in g)
        if den <= 0:
            continue
        c = sum((i + 1) * ratio[i] for i in g) / den - 1.0
        out.append((c, max(ratio[i] for i in g)))
    return out


def refine_center(ratio, c, cap=1.0):
    """抛物线细分，把中心修到亚像素。"""
    i = int(round(c))
    if i <= 0 or i >= len(ratio) - 1:
        return c
    y0, y1, y2 = ratio[i - 1], ratio[i], ratio[i + 1]
    den = y0 - 2.0 * y1 + y2
    if den >= -1e-9:  # 需要是峰
        return c
    d = 0.5 * (y0 - y2) / den
    if d > cap or d < -cap:
        return c
    return i + d


def search_angle(ink4, lo=-3.0, hi=3.0, step=0.25):
    best, best_a = -1.0, 0.0
    n = int(round((hi - lo) / step))
    for t in range(n + 1):
        a = lo + t * step
        r = ink4.rotate(a, NEAREST, expand=False, fillcolor=0)
        prof = row_ratio(r)
        if not prof:
            continue
        m = max(prof)
        if m <= 0.05:
            continue
        sel = [v for v in prof if v > 0.3 * m]
        mean = sum(sel) / len(sel)
        var = sum((v - mean) ** 2 for v in sel) / len(sel)
        if var > best:
            best, best_a = var, a
    return best_a


def find_run(centers, n, lo, hi, tol, bonus_left=0.0, bonus_right=0.0):
    """在 centers（升序 [(pos,peak)]）里找连续 n 条线、n-1 个间隔均匀(±tol)的窗口。
    返回 (start_idx, mean_gap, quality)；找不到返回 None。"""
    best = None
    m = len(centers)
    if m < n:
        return None
    for i in range(0, m - n + 1):
        gaps = [centers[i + k + 1][0] - centers[i + k][0] for k in range(n - 1)]
        mean = sum(gaps) / (n - 1)
        if mean < lo or mean > hi:
            continue
        if any(abs(g - mean) > tol * mean for g in gaps):
            continue
        q = 1.0 - max(abs(g - mean) for g in gaps) / mean
        if i > 0 and (centers[i][0] - centers[i - 1][0]) > bonus_left * mean:
            q += 0.5
        if i + n < m and (centers[i + n][0] - centers[i + n - 1][0]) > bonus_right * mean:
            q += 0.5
        if best is None or q > best[2]:
            best = (i, mean, q)
    return best


def fit_line(points, tol=1.2):
    """最小二乘拟合 y = a + b*x，带粗差点剔除。points=[(x,y),...]；失败返回 None。"""
    pts = list(points)
    a = b = 0.0
    for _ in range(3):
        n = len(pts)
        if n < 2:
            return None
        sx = sum(p[0] for p in pts)
        sy = sum(p[1] for p in pts)
        sxx = sum(p[0] * p[0] for p in pts)
        sxy = sum(p[0] * p[1] for p in pts)
        den = n * sxx - sx * sx
        if abs(den) < 1e-9:
            return (sy / n, 0.0)
        b = (n * sxy - sx * sy) / den
        a = (sy - b * sx) / n
        res = [(p[1] - (a + b * p[0]), p) for p in pts]
        maxres = max(abs(r) for r, _ in res)
        if maxres <= tol or n <= 2:
            break
        keep = [p for r, p in res if abs(r) <= max(tol, maxres * 0.5)]
        if len(keep) == n:
            break
        pts = keep
    return (a, b)


def local_center(prof, x0, win=4, thr=LOC_THR):
    """在 ÷2 投影 prof 的 [x0-win, x0+win] 窗口里重测中心。
    返回 (中心, 峰值) 或 None。"""
    lo = max(0, int(round(x0)) - win)
    hi = min(len(prof) - 1, int(round(x0)) + win)
    if hi <= lo:
        return None
    seg = [(i, prof[i]) for i in range(lo, hi + 1) if prof[i] >= thr]
    if len(seg) < 2:
        return None
    den = sum(v for _, v in seg)
    c = sum((i + 1) * v for i, v in seg) / den - 1.0
    return (refine_center(prof, c), max(v for _, v in seg))


def _dark_centroid(gray, vertical, rough, lo, hi, win, base):
    """单次暗度质心：在 gray 的 rough±win 窗口内，以窗口内最亮值为纸面基线，
    按暗度加权求线的中心。返回 (中心, 总暗度) 或 None。
    注意窗口实际起点是 int(round(rough))-win，中心必须按它回算。"""
    W, H = gray.size
    if vertical:
        x0 = max(0, int(round(rough)) - win)
        x1 = min(W, int(round(rough)) + win + 1)
        y0, y1 = max(0, int(lo)), min(H, int(hi))
        if x1 - x0 < 3 or y1 - y0 < 3:
            return None
        crop = gray.crop((x0, y0, x1, y1))
        prof = crop.resize((x1 - x0, 1), BOX)
        vals = list(prof.getdata())
        base_pos = float(x0)
    else:
        y0 = max(0, int(round(rough)) - win)
        y1 = min(H, int(round(rough)) + win + 1)
        x0, x1 = max(0, int(lo)), min(W, int(hi))
        if x1 - x0 < 3 or y1 - y0 < 3:
            return None
        crop = gray.crop((x0, y0, x1, y1))
        prof = crop.resize((1, y1 - y0), BOX)
        vals = list(prof.getdata())
        base_pos = float(y0)
    paper = max(vals)
    w = [max(0.0, paper - v - base) for v in vals]
    tot = sum(w)
    if tot < 120.0 or max(w) < 40.0:
        return None
    c = (sum((i + 1) * v for i, v in enumerate(w)) / tot) - 1.0
    return (base_pos + c, tot)


def dark_center(gray, vertical, rough, lo, hi, win=REF_WIN, base=25.0, narrow=3):
    """全分辨率模拟量精测：先在 rough±win 找暗度质心，再收窄到 ±narrow
    只取线芯重算一遍，避免邻近手写笔画把质心拉偏。"""
    r = _dark_centroid(gray, vertical, rough, lo, hi, win, base)
    if r is None:
        return None
    c1, _ = r
    r2 = _dark_centroid(gray, vertical, c1, lo, hi, narrow, base)
    if r2 is None:
        return c1
    return r2[0]


# ---------------------------------------------------------------- 检测主体
class StructureError(Exception):
    pass


def find_table(rotated_rgb):
    """粗检测（÷2 图）：认出 21 行 / 32 列 / 左右边线，并给出每条线的粗拟合。
    坐标单位：÷2 图像素（1 单位 = 2 原图像素）。失败抛 StructureError。"""
    g = rotated_rgb.convert("L")
    w, h = g.size
    g2 = g.resize((max(1, w // 2), max(1, h // 2)), BOX)
    ink2 = ink_image(g2)
    bw2 = binarize(ink2)
    dbg_dump("dbg_ink2.png", ink2)
    dbg_dump("dbg_bw2.png", bw2)

    # ---- 横线（整宽投影），认 21 条数据行线
    hprof = row_ratio(bw2)
    hc = line_centers(hprof, H_THR)
    hc = [(refine_center(hprof, c), pk) for c, pk in hc]
    run = find_run(hc, 21, 8.0, 45.0, 0.15, 1.5, 1.4)
    if run is None:
        run = find_run(hc, 21, 8.0, 45.0, 0.25, 1.4, 1.3)
    if run is None:
        raise StructureError("21 data-row h-lines not found (%d candidates)" % len(hc))
    i0, rh2, q_h = run
    y_top = hc[i0][0]              # 第 1 行上边线
    y_bot = hc[i0 + 20][0]         # 第 20 行下边线

    # ---- 竖线：先在整条数据带投影上找线、认 32 列（抗局部遮挡），
    #      再分横带逐线精测做质量滤波与拟合
    nb = BANDS
    band_edges = [y_top + (y_bot - y_top) * k / nb for k in range(nb + 1)]
    band_edges[0] = max(0.0, band_edges[0] - 1.0)
    band_edges[-1] = min(float(bw2.height) - 0.001, band_edges[-1] + 1.0)
    band_profs = []
    band_mids = []
    for k in range(nb):
        cs, prof = measure_along_x(bw2, band_edges[k], band_edges[k + 1], V_THR)
        band_profs.append(prof)
        band_mids.append(0.5 * (band_edges[k] + band_edges[k + 1]))
    vband = bw2.crop((0, max(0, int(y_top) - 1), bw2.width,
                      min(bw2.height, int(y_bot) + 2)))
    vprof = col_ratio(vband)
    vf_full = [(refine_center(vprof, c), pk)
               for c, pk in line_centers(vprof, V_THR)]
    ref_y = 0.5 * (y_top + y_bot)
    run32 = find_run(vf_full, 32, 8.0, 34.0, 0.15, 1.45, 1.05)
    if run32 is None:
        run32 = find_run(vf_full, 32, 8.0, 34.0, 0.25, 1.35, 1.03)
    if run32 is None:
        raise StructureError("32 day-columns not found among %d band v-lines"
                             % len(vf_full))
    j0r, cw2, q_v = run32
    x_gx = vf_full[j0r][0]
    x_gxr = vf_full[j0r + 31][0]
    xref = 0.5 * (x_gx + x_gxr)

    def refine_v(cands, drop_weak):
        """对整带检出的候选竖线做分带精测。
        drop_weak=True（左右列）：分带强滤波不过就丢弃（抗手写幻影）；
        drop_weak=False（日期线）：拟合失败退化为平线（精测阶段窗口跟随）。"""
        out = []
        for x0, pk in cands:
            pts = []
            strong = 0
            for k in range(nb):
                lc = local_center(band_profs[k], x0)
                if lc is None:
                    continue
                c, p = lc
                if p < 0.5:      # 印刷线每条横带都应是实线；字迹只能撑起个别带
                    continue
                strong += 1
                pts.append((band_mids[k], c))
            f = fit_line(pts, 1.2) if (len(pts) >= 3 and strong >= nb - 1) else None
            if f is not None:
                out.append((f, f[0] + f[1] * ref_y))
            elif drop_weak:
                continue
            else:
                out.append(((x0, 0.0), x0))
        return out

    # 左边四列（编号/姓名/性别/岗位）：gx 左侧、与日期列不等宽的整带检出线
    left_c = [t for t in vf_full[:j0r] if (x_gx - t[0]) > 0.5 * cw2][-6:]
    left = refine_v(left_c, True)
    if not left:
        raise StructureError("left border line (ix) not found")
    # 右边多出来的列（病/产/事…），最多带 14 条
    right_c = [t for t in vf_full[j0r + 32:] if (t[0] - x_gxr) > 0.5 * cw2][:14]
    right = refine_v(right_c, True)
    days = refine_v(vf_full[j0r:j0r + 32], False)
    vlines = sorted(left + days + right, key=lambda t: t[1])
    j0 = len(left)   # 排序后：左列线 | 32 条日期线 | 右列线

    # ---- 横线逐竖条重测（表头线 + 21 条数据线 + 下方线）
    strip_edges = [x_gx + (x_gxr - x_gx) * k / nb for k in range(nb + 1)]
    strip_edges[0] -= 1.0
    strip_edges[-1] += 1.0
    strip_profs = []
    for k in range(nb):
        cs, prof = measure_along_y(bw2, strip_edges[k], strip_edges[k + 1], H_THR)
        strip_profs.append(prof)

    def strip_fit(cand_y):
        pts = []
        for k in range(nb):
            lc = local_center(strip_profs[k], cand_y)
            if lc is None:
                continue
            pts.append((0.5 * (strip_edges[k] + strip_edges[k + 1]), lc[0]))
        if len(pts) < 2:
            return None
        return fit_line(pts, 1.2)

    # 表头/下方候选：整宽检出、峰值 >= 0.5（排除文字行和半截线）
    header_c = [(c, pk) for c, pk in hc
                if pk >= 0.5 and 0.15 * rh2 < (y_top - c) < 4.0 * rh2]
    below_c = [(c, pk) for c, pk in hc
               if pk >= 0.5 and 0.15 * rh2 < (c - y_bot) < 3.6 * rh2]
    header_fits = []
    header_rough = []
    for c, pk in header_c:
        f = strip_fit(c)
        if f is not None:
            header_fits.append(f)
            header_rough.append(c)
    grid_fits = []
    grid_rough = []
    for k in range(21):
        c = hc[i0 + k][0]
        f = strip_fit(c)
        if f is None:
            # 局部太淡拟合不出来：平线兜底（全分辨率精测阶段会窗口跟随真实线）
            f = (c, 0.0)
        grid_fits.append(f)
        grid_rough.append(c)
    below_fits = []
    below_rough = []
    for c, pk in below_c:
        f = strip_fit(c)
        if f is not None:
            below_fits.append(f)
            below_rough.append(c)
    header_fits.sort(key=lambda f: f[0] + f[1] * xref)
    below_fits.sort(key=lambda f: f[0] + f[1] * xref)
    # 排序后保持 rough 与 fit 配对
    header_rough = [c for f, c in sorted(zip(header_fits, header_rough),
                    key=lambda t: t[0][0] + t[0][1] * xref)]
    below_rough = [c for f, c in sorted(zip(below_fits, below_rough),
                   key=lambda t: t[0][0] + t[0][1] * xref)]
    header_fits.sort(key=lambda f: f[0] + f[1] * xref)
    below_fits.sort(key=lambda f: f[0] + f[1] * xref)

    dbg_text("dbg_detect.txt", "\n".join(
        ["rh2=%.3f cw2=%.3f q_h=%.3f q_v=%.3f" % (rh2, cw2, q_h, q_v),
         "y_top=%.2f y_bot=%.2f x_gx=%.2f x_gxr=%.2f" % (y_top, y_bot, x_gx, x_gxr),
         "n_vlines=%d n_left=%d n_right=%d n_header=%d n_below=%d"
         % (len(vlines), len(left), len(right), len(header_fits), len(below_fits))]))

    return {
        "w": w, "h": h,
        "rh2": rh2, "cw2": cw2,
        "vlines": vlines, "j0": j0, "left": left, "right": right,
        "x_gx": x_gx, "x_gxr": x_gxr, "xref": xref, "ref_y": ref_y,
        "y_top": y_top, "y_bot": y_bot,
        "grid_rough": grid_rough, "header_rough": header_rough,
        "below_rough": below_rough,
        "grid_coarse": grid_fits, "header_coarse": header_fits,
        "below_coarse": below_fits,
        "hprof": hprof,
        "q_h": q_h, "q_v": q_v,
    }


def measure_along_x(bw, y0, y1, thr):
    """横带 [y0,y1) 内的竖线中心（全局 x）。"""
    band = bw.crop((0, int(y0), bw.width, int(y1)))
    prof = col_ratio(band)
    cs = line_centers(prof, thr)
    return [(refine_center(prof, c), pk) for c, pk in cs], prof


def measure_along_y(bw, x0, x1, thr):
    """竖条 [x0,x1) 内的横线中心（全局 y）。"""
    strip = bw.crop((int(x0), 0, int(x1), bw.height))
    prof = row_ratio(strip)
    cs = line_centers(prof, thr)
    return [(refine_center(prof, c), pk) for c, pk in cs], prof


def interp_func(pts):
    """pts: [(t, v)] → 分段线性插值函数（端点外按端段斜率线性外推）。"""
    pts = sorted(pts)

    def f(t):
        n = len(pts)
        if n == 1:
            return pts[0][1]
        if t <= pts[0][0]:
            k = 0
        elif t >= pts[n - 1][0]:
            k = n - 2
        else:
            k = 0
            for i in range(n - 1):
                if pts[i][0] <= t <= pts[i + 1][0]:
                    k = i
                    break
        a, b = pts[k], pts[k + 1]
        if b[0] == a[0]:
            return a[1]
        r = (t - a[0]) / (b[0] - a[0])
        return a[1] + r * (b[1] - a[1])

    return f


def line_func(a, b):
    return lambda x: a + b * x


def make_shifted(f, s):
    return lambda x: f(x) + s


def _median(vals):
    vs = sorted(vals)
    n = len(vs)
    if n == 0:
        return None
    return vs[n // 2] if n % 2 else 0.5 * (vs[n // 2 - 1] + vs[n // 2])


def refine_grid(rotated_gray, det):
    """全分辨率精测：对粗检出的每条线，在原图灰度图上分 11 段测暗度质心
    （每段取 3 个子位置的中位数，抗局部手写笔画干扰），
    得到每条线的分段线性函数 x(y) / y(x)（原图像素单位）。
    纸面弯曲会让线呈弓形，直线拟合不住，必须分段跟随。"""
    nb = 11
    y_top, y_bot = det["y_top"] * 2.0, det["y_bot"] * 2.0        # 原图像素
    x_gx, x_gxr = det["x_gx"] * 2.0, det["x_gxr"] * 2.0
    band_h = (y_bot - y_top) / nb
    strip_w = (x_gxr - x_gx) / nb

    # ---- 竖线：每条线在每个横带精测 → x(y) 分段线性
    band_edges = [y_top + band_h * k for k in range(nb + 1)]
    vfuncs = []
    for f, x0 in det["vlines"]:
        pts = []
        for k in range(nb):
            yc = 0.5 * (band_edges[k] + band_edges[k + 1])
            ms = []
            for dy in (-band_h / 4, 0.0, band_h / 4):
                yy = yc + dy
                rough = f[0] * 2.0 + f[1] * yy   # ÷2 拟合换算：x_full = 2a + b·y_full
                c = dark_center(rotated_gray, True, rough, yy - 9, yy + 9)
                if c is not None and abs(c - rough) <= 6.0:
                    ms.append(c + REF_BIAS)
            m = _median(ms)
            if m is not None:
                pts.append((yc, m))
        if len(pts) >= 6:
            vfuncs.append(interp_func(pts))
        else:
            vfuncs.append(line_func(f[0] * 2.0, f[1]))

    # ---- 横线：每条线在每个竖条精测 → y(x) 分段线性
    strip_edges = [x_gx + strip_w * k for k in range(nb + 1)]

    def refit_h(rough_list, coarse_list):
        funcs = []
        for cand, cf in zip(rough_list, coarse_list):
            pts = []
            for k in range(nb):
                xc = 0.5 * (strip_edges[k] + strip_edges[k + 1])
                ms = []
                for dx in (-strip_w / 4, 0.0, strip_w / 4):
                    xx = xc + dx
                    rough = cf[0] * 2.0 + cf[1] * xx
                    c = dark_center(rotated_gray, False, rough, xx - 9, xx + 9)
                    if c is not None and abs(c - rough) <= 6.0:
                        ms.append(c + REF_BIAS)
                m = _median(ms)
                if m is not None:
                    pts.append((xc, m))
            if len(pts) >= 6:
                funcs.append(interp_func(pts))
            else:
                funcs.append(line_func(cf[0] * 2.0, cf[1]))
        return funcs

    grid_hfuncs = refit_h(det["grid_rough"], det["grid_coarse"])
    header_hfuncs = refit_h(det["header_rough"], det["header_coarse"])
    below_hfuncs = refit_h(det["below_rough"], det["below_coarse"])
    return {
        "vfuncs": vfuncs,                   # 与 det["vlines"] 一一对应
        "grid_hfuncs": grid_hfuncs,
        "header_hfuncs": header_hfuncs,
        "below_hfuncs": below_hfuncs,
    }


# ---------------------------------------------------------------- rectify
def cmd_rectify(src, out):
    im0 = load_image(src)
    exif_time = exif_datetime_original(im0)
    im = ImageOps.exif_transpose(im0)
    w0, h0 = im.size

    # ---- 整体纠斜角（÷4 墨迹图上搜投影方差最大的角度）
    g = im.convert("L")
    g4 = g.resize((max(1, w0 // 4), max(1, h0 // 4)), BOX)
    ink4 = ink_image(g4)
    angle = search_angle(ink4, -3.0, 3.0, 0.25)
    angle = search_angle(ink4, angle - 0.3, angle + 0.3, 0.05)
    if abs(angle) < 0.15:
        angle = 0.0
    if angle != 0.0:
        rotated = im.rotate(angle, BICUBIC, expand=True, fillcolor=(255, 255, 255))
    else:
        rotated = im

    # ---- 粗检测（÷2 图）
    try:
        det = find_table(rotated)
    except StructureError as e:
        fail3(str(e), "structure not found: %s" % e)

    # ---- 全分辨率精测（每条线：分段线性函数，原图像素单位）
    gray_rot = rotated.convert("L")
    ref = refine_grid(gray_rot, det)

    # ---- 名义坐标系（整页图像素 = 2×原图像素）
    C = int(round(det["cw2"] * 4.0))
    R = int(round(det["rh2"] * 4.0))
    if C < 30 or R < 30:
        fail3("cell size implausible cw=%d rh=%d" % (C, R), "cell too small")

    j0 = det["j0"]
    ref_y2 = det["ref_y"] * 2.0
    xref2 = det["xref"] * 2.0
    vf = ref["vfuncs"]
    hg = ref["grid_hfuncs"]

    def vx(i):   # 第 i 条竖线在 ref_y2 处的 x（原图像素）
        return vf[i](ref_y2)

    def hgy(r):  # 第 r 条数据行线在 xref2 处的 y（原图像素）
        return hg[r](xref2)

    i_ix = 0                       # det["left"][0] 是表格左边框
    i_gx = j0                      # det["vlines"] 中 gx 线的下标
    x_ix = vx(i_ix)
    x_gx = vx(i_gx)
    x_gxr = vx(i_gx + 31)
    y_top_fit = hgy(0)
    y_bot_fit = hgy(20)

    offset_ix = x_gx - x_ix
    IX = max(8, int(round(0.30 * C)))
    GX = IX + int(round(offset_ix * 2.0))

    # 表头上方最上面有墨的行（尽量把标题带进画面）；hprof 是 ÷2 单位
    hprof = det["hprof"]
    hh = ref["header_hfuncs"]
    y_topline_f = hh[0](xref2) if hh else y_top_fit
    y_topline_u = y_topline_f / 2.0
    scan_lo = max(0, int(y_topline_u - 8.0 * det["rh2"]))
    content_top_u = None
    for yy in range(scan_lo, int(y_topline_u)):
        if hprof[yy] > 0.004:
            content_top_u = yy
            break
    if content_top_u is None:
        content_top_u = y_topline_u - 0.6 * det["rh2"]
    offset_top = y_top_fit - y_topline_f
    headroom = int(round((y_topline_f - content_top_u * 2.0) * 2.0 + 0.25 * R))
    headroom = max(int(0.5 * R), min(headroom, int(6.0 * R)))
    GY = int(round(offset_top * 2.0)) + headroom

    right_idx = [i for i in range(i_gx + 32, len(vf))
                 if vx(i) - x_gxr > 0.5 * det["cw2"]]
    if right_idx:
        x_last = max(vx(i) for i in right_idx)
        right_ext = int(round((x_last - x_gxr) * 2.0)) + int(round(0.30 * C))
    else:
        right_ext = C
    right_ext = max(C, min(right_ext, 22 * C))
    hb = ref["below_hfuncs"]
    if hb:
        yb_last = hb[-1](xref2)
        bottom_ext = int(round((yb_last - y_bot_fit) * 2.0)) + int(round(0.35 * R))
    else:
        bottom_ext = int(round(1.5 * R))
    bottom_ext = max(int(round(1.5 * R)), min(bottom_ext, 4 * R))
    W = GX + 31 * C + right_ext
    H = GY + 20 * R + bottom_ext

    # ---- vlines / hlines（名义整数坐标）
    vout = [IX]
    for i in range(i_ix + 1, i_gx):
        if (x_gx - vx(i)) > 0.5 * det["cw2"]:
            vout.append(GX - int(round((x_gx - vx(i)) * 2.0)))
    vout += [GX + d * C for d in range(32)]
    for i in right_idx:
        vout.append(GX + 31 * C + int(round((vx(i) - x_gxr) * 2.0)))
    vout = sorted(set(v for v in vout if IX <= v <= GX + 31 * C))

    hout = []
    for f in hh:
        hout.append(GY - int(round((y_top_fit - f(xref2)) * 2.0)))
    hout += [GY + r * R for r in range(21)]
    for f in hb:
        hout.append(GY + 20 * R + int(round((f(xref2) - y_bot_fit) * 2.0)))
    hout = sorted(set(v for v in hout if 0 <= v <= H))

    # ---- 建 MESH：格网线交点 → 名义矩形网格（每格双线性）
    xs_fit = [(float(IX), vf[i_ix])]
    for i in range(i_ix + 1, i_gx):
        if (x_gx - vx(i)) > 0.5 * det["cw2"]:
            xs_fit.append((GX - (x_gx - vx(i)) * 2.0, vf[i]))
    xs_fit += [(GX + d * C + 0.0, vf[i_gx + d]) for d in range(32)]
    for i in right_idx:
        xs_fit.append((GX + 31 * C + (vx(i) - x_gxr) * 2.0, vf[i]))
    ys_fit = []
    for f in hh:
        ys_fit.append((GY - (y_top_fit - f(xref2)) * 2.0, f))
    ys_fit += [(GY + r * R + 0.0, hg[r]) for r in range(21)]
    for f in hb:
        ys_fit.append((GY + 20 * R + (f(xref2) - y_bot_fit) * 2.0, f))
    xs_fit.sort(key=lambda t: t[0])
    ys_fit.sort(key=lambda t: t[0])

    def dedupe_close(lst, min_gap):
        """去掉与前一格网线名义距离过近的线，避免退化四边形。"""
        out = [lst[0]]
        for t in lst[1:]:
            if t[0] - out[-1][0] >= min_gap:
                out.append(t)
        return out

    xs_fit = dedupe_close(xs_fit, 6.0)
    ys_fit = dedupe_close(ys_fit, 6.0)
    # 哨兵：画布四边按最外侧线平移外推（页面像素差 / 2 = 原图像素差）
    xs_fit.insert(0, (0.0, make_shifted(xs_fit[0][1], -xs_fit[0][0] / 2.0)))
    xs_fit.append((float(W), make_shifted(xs_fit[-1][1], (W - xs_fit[-1][0]) / 2.0)))
    ys_fit.insert(0, (0.0, make_shifted(ys_fit[0][1], -ys_fit[0][0] / 2.0)))
    ys_fit.append((float(H), make_shifted(ys_fit[-1][1], (H - ys_fit[-1][0]) / 2.0)))

    def node(xf, yf, x_hint, y_hint):
        """竖线 x(y) 与横线 y(x) 的交点（不动点迭代）。"""
        x, y = x_hint, y_hint
        for _ in range(4):
            y = yf(x)
            x = xf(y)
        return (x, y)

    mesh = []
    bad_quads = 0
    nxf = [t[1] for t in xs_fit]
    nyf = [t[1] for t in ys_fit]
    xsn = [t[0] for t in xs_fit]
    ysn = [t[0] for t in ys_fit]
    for j in range(len(ys_fit) - 1):
        ym = 0.5 * (ysn[j] + ysn[j + 1])
        for i in range(len(xs_fit) - 1):
            xm = 0.5 * (xsn[i] + xsn[i + 1])
            ul = node(nxf[i], nyf[j], xm, ym)
            ll = node(nxf[i], nyf[j + 1], xm, ysn[j + 1])
            lr = node(nxf[i + 1], nyf[j + 1], xsn[i + 1], ysn[j + 1])
            ur = node(nxf[i + 1], nyf[j], xsn[i + 1], ym)
            box = (int(round(xsn[i])), int(round(ysn[j])),
                   int(round(xsn[i + 1])), int(round(ysn[j + 1])))
            quad = (ul[0], ul[1], ll[0], ll[1], lr[0], lr[1], ur[0], ur[1])
            # 退化防护：四边形面积过小（两函数交叉/重叠）时改用轴对齐包围四边形
            a = (ul[0] * ll[1] - ll[0] * ul[1] + ll[0] * lr[1] - lr[0] * ll[1]
                 + lr[0] * ur[1] - ur[0] * lr[1] + ur[0] * ul[1] - ul[0] * ur[1])
            if abs(a) < 40.0:
                bad_quads += 1
                xl = 0.5 * (ul[0] + ll[0])
                xr = 0.5 * (lr[0] + ur[0])
                yt = 0.5 * (ul[1] + ur[1])
                yb = 0.5 * (ll[1] + lr[1])
                quad = (xl, yt, xl, yb, xr, yb, xr, yt)
            mesh.append((box, quad))
    if bad_quads > max(20, len(mesh) // 30):
        fail3("mesh degenerate (%d/%d bad quads)" % (bad_quads, len(mesh)),
              "grid functions inconsistent")

    page = rotated.transform((W, H), Image.MESH, mesh, BICUBIC, fillcolor=(255, 255, 255))
    d = os.path.dirname(os.path.abspath(out))
    if d and not os.path.isdir(d):
        os.makedirs(d, exist_ok=True)
    page.save(out, "JPEG", quality=88)

    # ---- 自检：整页图上重测 32+21 条名义格线的偏差
    conf, note = self_check(page, GX, GY, C, R)

    payload = {
        "ok": True,
        "w": w0, "h": h0,
        "pw": W, "ph": H,             # 输出整页图的尺寸（格子坐标都在它上面）
        "angle": round(angle, 2),
        "scale": SCALE,
        "cw": C, "rh": R,
        "gx": GX, "gy": GY,
        "ix": IX, "hy": 0,
        "vlines": vout,
        "hlines": hout,
        "conf": {"grid": round(conf, 3), "note": note},
        "exif_time": exif_time,
    }
    dbg_text("dbg_rectify.txt", json.dumps(
        {k: v for k, v in payload.items() if k not in ("vlines", "hlines")},
        ensure_ascii=False, indent=1))
    emit(payload)
    sys.exit(0)


def self_check(page, GX, GY, C, R):
    """对整页图（全分辨率灰度）重测 32 条竖线 / 21 条横线与名义位置的
    偏差（整页图像素）。每条线把测量范围分 5 段各测一次，取中位数作为
    该线的偏差（局部手写笔画只会污染个别段）。conf.grid = 1 - 最大偏差/6。"""
    gray = page.convert("L")
    maxdev = 0.0
    where = ""

    def line_dev(vertical, nominal, lo, hi):
        n = 5
        devs = []
        step = (hi - lo) / n
        for k in range(n):
            mid = lo + step * (k + 0.5)
            if vertical:
                c = dark_center(gray, True, nominal, mid - step / 2 + 4,
                                mid + step / 2 - 4, win=9)
            else:
                c = dark_center(gray, False, nominal, mid - step / 2 + 4,
                                mid + step / 2 - 4, win=9)
            if c is not None:
                devs.append(c - nominal)
        return _median(devs)

    y0, y1 = GY + R, GY + 19 * R
    if y1 - y0 > 20:
        for dcol in range(32):
            x = GX + dcol * C
            d = line_dev(True, x, y0 + 4, y1 - 4)
            if d is None:
                continue
            if abs(d) > maxdev:
                maxdev, where = abs(d), "v%d" % (dcol + 1)
    x0, x1 = GX + C, GX + 30 * C
    if x1 - x0 > 20:
        for rrow in range(21):
            y = GY + rrow * R
            d = line_dev(False, y, x0 + 4, x1 - 4)
            if d is None:
                continue
            if abs(d) > maxdev:
                maxdev, where = abs(d), "r%d" % (rrow + 1)
    conf = max(0.0, min(1.0, 1.0 - maxdev / 6.0))
    note = ("max_dev=%.2fpx@%s; grid 21x32" % (maxdev, where)) if where \
        else "grid lines not measurable"
    return conf, note


# ---------------------------------------------------------------- crop 系列
def crop_rect(im, x, y, w, h):
    """裁矩形，越界白底补齐。"""
    W, H = im.size
    canvas = Image.new("RGB", (w, h), (255, 255, 255))
    sx0, sy0 = max(x, 0), max(y, 0)
    sx1, sy1 = min(x + w, W), min(y + h, H)
    if sx1 > sx0 and sy1 > sy0:
        part = im.crop((sx0, sy0, sx1, sy1))
        if part.mode != "RGB":
            part = part.convert("RGB")
        canvas.paste(part, (sx0 - x, sy0 - y))
    return canvas


def scale_image(im, s):
    if abs(s - 1.0) < 1e-3:
        return im
    w = max(1, int(round(im.width * s)))
    h = max(1, int(round(im.height * s)))
    return im.resize((w, h), LANCZOS if s < 1.0 else BICUBIC)


def cmd_crop(args):
    if len(args) not in (6, 7):
        die1("usage: crop <page> <out> <x> <y> <w> <h> [quality]")
    page = load_image(args[0])
    x, y, w, h = (to_int(v, "xywh") for v in args[2:6])
    if w < 1 or h < 1:
        die1("w/h must be >= 1")
    q = to_int(args[6], "quality") if len(args) == 7 else 85
    q = max(40, min(98, q))
    part = crop_rect(page, x, y, w, h)
    d = os.path.dirname(os.path.abspath(args[1]))
    if d and not os.path.isdir(d):
        os.makedirs(d, exist_ok=True)
    part.save(args[1], "JPEG", quality=q)
    emit({"ok": True, "w": part.width, "h": part.height})
    sys.exit(0)


def cmd_cropmany(args):
    if len(args) != 3:
        die1("usage: cropmany <page> <spec.json> <outdir>")
    page = load_image(args[0])
    try:
        with open(args[1], "r", encoding="utf-8-sig") as f:
            spec = json.load(f)
    except Exception as e:
        die1("cannot read spec %r (%s)" % (args[1], e))
    if not isinstance(spec, list):
        die1("spec must be a JSON array")
    outdir = args[2]
    os.makedirs(outdir, exist_ok=True)
    items = []
    for k, it in enumerate(spec):
        if not isinstance(it, dict):
            die1("spec[%d] is not an object" % k)
        if "name" not in it:
            die1("spec[%d] missing 'name'" % k)
        strip = bool(it.get("cells"))
        for key in (() if strip else ("x", "y", "w", "h")):
            if key not in it:
                die1("spec[%d] missing '%s'" % (k, key))
        name = os.path.basename(str(it["name"]))
        if not name:
            die1("spec[%d] bad name" % k)
        x = to_int(it.get("x", 0), "x")
        y = to_int(it.get("y", 0), "y")
        w = to_int(it.get("w", 1), "w")
        h = to_int(it.get("h", 1), "h")
        if w < 1 or h < 1:
            die1("spec[%d] w/h must be >= 1" % k)
        q = max(40, min(98, to_int(it.get("q", 85), "q")))
        s = to_float(it.get("s", 1.0), "s")
        if s <= 0.01 or s > 8.0:
            die1("spec[%d] s out of range" % k)
        part = cell_strip(page, it) if strip else crop_rect(page, x, y, w, h)
        part = scale_image(part, s)
        part.save(os.path.join(outdir, name + ".jpg"), "JPEG", quality=q)
        items.append({"name": name, "w": part.width, "h": part.height, "x": x, "y": y})
    emit({"ok": True, "items": items})
    sys.exit(0)


# ---- 主会话加的（考勤扫描件识别用）-------------------------------------------------
# 把一行里挑出来的几个格子（cells = [[行, 日], …]，都从 1 数）单独裁出来，每个上方标上日期，
# 中间留白缝，从左到右拼成一张图。格子之间互不相连，识别模型不用数格子、也不会串位。
# 数字用这里自带的 5×7 点阵放大两倍画（不依赖字体文件）。
_GL = {
    "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
    "3": ["11111", "00010", "00100", "00010", "00001", "10001", "01110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
    "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
    "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
}
LABEL_H = 22      # 日期那条白边的高度（未缩放的像素）
LABEL_K = 2       # 点阵放大倍数


def cell_strip(page, it):
    """cw rh gx gy 是整页图上的格子尺寸和第 1 行第 1 格左上角；m = 每格外多带的边；gap = 白缝。"""
    cells = it.get("cells") or []
    cw, rh = int(it.get("cw", 0) or 0), int(it.get("rh", 0) or 0)
    gx, gy = float(it.get("gx", 0) or 0), float(it.get("gy", 0) or 0)
    m, gap = int(it.get("m", 3) or 0), int(it.get("gap", 14) or 0)
    if not cells or cw < 8 or rh < 8:
        return Image.new("RGB", (10, 10), (255, 255, 255))
    cw_s, rh_s = cw + 2 * m, rh + 2 * m
    W = len(cells) * cw_s + (len(cells) - 1) * gap
    canvas = Image.new("RGB", (W, rh_s + LABEL_H), (255, 255, 255))
    px = canvas.load()
    for i, (row, day) in enumerate(cells):
        row, day = int(row), int(day)
        x0 = int(round(gx + (day - 1) * cw)) - m
        y0 = int(round(gy + (row - 1) * rh)) - m
        canvas.paste(crop_rect(page, x0, y0, cw_s, rh_s), (i * (cw_s + gap), LABEL_H))
        text = str(day)
        gw = 5 * LABEL_K
        tw = len(text) * gw + (len(text) - 1) * LABEL_K
        left = int(round(i * (cw_s + gap) + cw_s / 2.0 - tw / 2.0))
        for ch in text:
            rows = _GL.get(ch)
            if rows:
                for ry, rw in enumerate(rows):
                    for rx, c in enumerate(rw):
                        if c == "1":
                            for yy in range(LABEL_K):
                                for xx in range(LABEL_K):
                                    px[left + rx * LABEL_K + xx, 4 + ry * LABEL_K + yy] = (40, 40, 40)
            left += gw + LABEL_K
    return canvas


def cmd_ink(args):
    """ink <整页图> <rectify 的 JSON 文件> → 20 行 × 31 天每格内部的墨点数（判断这一格有没有笔迹）。
    只看格子中间那一块（四边各让出 12%），印刷表格线、格子边上的小污点都不算。"""
    if len(args) != 2:
        die1("usage: ink <page> <rectify.json>")
    page = load_image(args[0]).convert("L")
    try:
        with open(args[1], "r", encoding="utf-8-sig") as f:
            g = json.load(f)
    except Exception as e:
        die1("cannot read json %r (%s)" % (args[1], e))
    gx, gy, cw, rh = to_float(g.get("gx", 0), "gx"), to_float(g.get("gy", 0), "gy"), to_float(g.get("cw", 0), "cw"), to_float(g.get("rh", 0), "rh")
    if cw < 8 or rh < 8:
        die1("bad cell size")
    mx, my = 0.12 * cw, 0.12 * rh
    table = []
    for r in range(20):
        row = []
        for d in range(31):
            x0 = gx + d * cw + mx
            y0 = gy + r * rh + my
            box = (int(round(x0)), int(round(y0)), int(round(x0 + cw - 2 * mx)), int(round(y0 + rh - 2 * my)))
            if box[2] <= box[0] or box[3] <= box[1]:
                row.append(0)
                continue
            part = page.crop(box)
            # 数明显比纸暗的像素（灰度 < 140）：印刷表格线已经让到外面，纸纹、淡影子够不着这个深度
            row.append(int(part.point(lambda v: 255 if v < 140 else 0).histogram()[255]))
        table.append(row)
    emit({"ok": True, "ink": table})
    sys.exit(0)


def cmd_overlay(args):
    if len(args) != 3:
        die1("usage: overlay <page> <out> <json file or string>")
    page = load_image(args[0])
    spec = args[2].strip()
    if spec.startswith("{"):
        try:
            data = json.loads(spec)
        except Exception as e:
            die1("bad json string (%s)" % e)
    else:
        try:
            with open(args[2], "r", encoding="utf-8-sig") as f:
                data = json.load(f)
        except Exception as e:
            die1("cannot read json %r (%s)" % (args[2], e))
    for key in ("gx", "gy", "cw", "rh"):
        if key not in data:
            die1("json missing '%s'" % key)
    gx, gy, cw, rh = data["gx"], data["gy"], data["cw"], data["rh"]
    page = page.convert("RGB")
    dr = ImageDraw.Draw(page)
    x1, y1 = gx + 31 * cw, gy + 20 * rh
    for dcol in range(32):
        x = gx + dcol * cw
        dr.line([(x, gy), (x, y1)], fill=(255, 0, 0), width=2)
    for rrow in range(21):
        y = gy + rrow * rh
        dr.line([(gx, y), (x1, y)], fill=(255, 0, 0), width=2)
    for x in data.get("vlines", []):
        dr.line([(x, gy - rh), (x, y1 + rh)], fill=(0, 0, 255), width=1)
    for y in data.get("hlines", []):
        dr.line([(gx - cw, y), (x1 + cw, y)], fill=(0, 0, 255), width=1)
    tw = 1600
    th = max(1, int(round(page.height * tw / page.width)))
    page = page.resize((tw, th), LANCZOS)
    d = os.path.dirname(os.path.abspath(args[1]))
    if d and not os.path.isdir(d):
        os.makedirs(d, exist_ok=True)
    page.save(args[1], "JPEG", quality=85)
    emit({"ok": True, "w": tw, "h": th})
    sys.exit(0)


def cmd_thumb(args):
    if len(args) != 3:
        die1("usage: thumb <src> <out> <width>")
    im = ImageOps.exif_transpose(load_image(args[0]))
    tw = to_int(args[2], "width")
    if tw < 1:
        die1("width must be >= 1")
    th = max(1, int(round(im.height * tw / im.width)))
    if (tw, th) != im.size:
        im = im.resize((tw, th), LANCZOS)
    if im.mode not in ("RGB", "L"):
        im = im.convert("RGB")
    d = os.path.dirname(os.path.abspath(args[1]))
    if d and not os.path.isdir(d):
        os.makedirs(d, exist_ok=True)
    im.save(args[1], "JPEG", quality=82)
    emit({"ok": True, "w": tw, "h": th})
    sys.exit(0)


def main(argv):
    if len(argv) < 2:
        die1("usage: kq-image.py rectify|crop|cropmany|overlay|thumb ...")
    cmd, rest = argv[1], argv[2:]
    if cmd == "rectify":
        if len(rest) != 2:
            die1("usage: rectify <src> <out-page.jpg>")
        cmd_rectify(rest[0], rest[1])
    elif cmd == "crop":
        cmd_crop(rest)
    elif cmd == "cropmany":
        cmd_cropmany(rest)
    elif cmd == "overlay":
        cmd_overlay(rest)
    elif cmd == "thumb":
        cmd_thumb(rest)
    elif cmd == "ink":
        cmd_ink(rest)
    else:
        die1("unknown command %r" % cmd)


if __name__ == "__main__":
    main(sys.argv)
