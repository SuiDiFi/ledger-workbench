# -*- coding: utf-8 -*-
"""解析月度考勤 xlsx → JSON（stdout）。
用法: python kaoqin-parse.py <xlsx路径> <月份YYYY-MM>
输出: {"month":"2026-11","teams":[{"grp":"坛丰劳务","people":[{"name","bh","banzu","gongcheng","gangwei","xl_days","days":{...}}]}]}

这个脚本只负责把表格读成结构化数据：考勤代码原样输出，同名的人也不改名。
同名区分、代码规范化、未知代码和出勤天数的核对都在服务端（server.js「考勤月表」一节），
与 AI 导入接口 /api/import/kaoqin 共用同一段代码——两条导入路径对同一份表必须得到同样的结果。
"""
import sys, json, io, datetime

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
import openpyxl

XLSX, MONTH = sys.argv[1], sys.argv[2]

y, m = int(MONTH[:4]), int(MONTH[5:7])
ndays = (datetime.date(y + (m == 12), (m % 12) + 1, 1) - datetime.date(y, m, 1)).days

# 姓名列里不是人的内容：人员状态标记、落款
SKIP_NAME = {"离职", "调岗", "调走", "开除", "旷离"}


def text(v):
    """单元格 → 文本：空 → ""；存成数值的编号 / 代码不带 .0 的小数尾巴"""
    if v is None:
        return ""
    if isinstance(v, float) and v == int(v):
        return str(int(v))
    return str(v).strip()


wb = openpyxl.load_workbook(XLSX, data_only=True)
out = {"month": MONTH, "teams": [], "warnings": []}

for ws in wb.worksheets:
    grp = ws.title
    date_row, day_cols = None, {}
    for r in range(1, 10):
        nums = []
        for c in range(ws.max_column):
            v = ws.cell(r, c + 1).value
            if isinstance(v, (int, float)) and 1 <= v <= 31:
                nums.append((c, int(v)))
        if len(nums) >= 25:
            date_row = r
            day_cols = {d: c for c, d in nums if d <= ndays}
            break
    if date_row is None:
        out["warnings"].append(f"{grp}: 未找到日期行，跳过")
        continue
    # 表头行：优先日期行往上找含「姓名」的行（兼容表头与日期同行、或表头在第2/4行的文件）
    hdr_row = None
    for r in range(date_row, 0, -1):
        texts = [str(ws.cell(r, c + 1).value or "") for c in range(ws.max_column)]
        if any(t.replace("\n", "").strip() == "姓名" for t in texts):
            hdr_row = r
            break
    if hdr_row is None:
        hdr_row = date_row
    hdr = {}
    for c in range(ws.max_column):
        v = ws.cell(hdr_row, c + 1).value
        if v is not None and not isinstance(v, (int, float)):
            hdr[str(v).replace("\n", "").strip()] = c
    people = []
    for r in range(date_row + 1, ws.max_row + 1):
        name = text(ws.cell(r, hdr.get("姓名", 2) + 1).value)
        if not name:
            continue
        if name in SKIP_NAME or "审核" in name or "签名" in name or len(name) > 12:
            continue

        def col(col0):
            return text(ws.cell(r, col0 + 1).value)

        person = {
            "name": name,
            "bh": col(hdr.get("编号", 0)),
            "banzu": col(hdr.get("班组", 2)),
            "gongcheng": col(hdr.get("工程", 4)),
            "gangwei": col(hdr.get("岗位", 5)),
            "xl_days": col(hdr.get("在岗天数", hdr.get("出勤天数", 6))),  # Excel 自带在岗天数（服务端拿来和代码实算比对）
            "days": {str(d): text(ws.cell(r, c + 1).value) for d, c in sorted(day_cols.items()) if text(ws.cell(r, c + 1).value)},
        }
        people.append(person)
    out["teams"].append({"grp": grp, "people": people})

json.dump(out, sys.stdout, ensure_ascii=False)
