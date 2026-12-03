# -*- coding: utf-8 -*-
"""解析月度考勤 xlsx → JSON（stdout）。
用法: python kaoqin-parse.py <xlsx路径> <月份YYYY-MM>
输出: {"month":"2026-11","teams":[{"grp":"坛丰劳务","people":[...]}],"warnings":[...]}
"""
import sys, json, datetime, io

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
import openpyxl

XLSX, MONTH = sys.argv[1], sys.argv[2]
# 代码 → (出勤天, 工时h, 类别)  类别: work/leave/absent/unknown
CODEMAP = {
    "Y1": (1, 12, "work"), "Y": (1, 12, "work"), "Y11": (1, 12, "work"),
    "Y2": (1, 12, "work"), "Y3": (1, 12, "work"), "3": (1, 12, "work"),
    "Y3Y": (1, 12, "work"), "3Y": (1, 12, "work"),
    "1": (1, 8, "work"), "H/2": (0.5, 4, "work"),
    "E": (0, 0, "shi"), "+": (0, 0, "bing"), "M": (0, 0, "nian"),
    "0": (0, 0, "kuang"),
    "？": (0, 0, "unknown"), "?": (0, 0, "unknown"),
}
EXTRA = {"离职", "调岗", "调走", "开除", "旷离"}
ALIAS = {"YI": "Y1", "y1": "Y1", "y3": "Y3", "Y3Y": "Y3", "3Y": "Y3", "y": "Y", "Y2": "Y2",
        "Y.3": "Y3", "Y1Y": "Y1", "Y3.": "Y3"}
# 非出勤但有效代码（不进 WORK，不告警）：休/公=休息，开除/旷离=缺勤
NONWORK = {"休": (0, 0, "leave"), "公": (0, 0, "leave"), "开除": (0, 0, "absent"), "旷离": (0, 0, "absent")}

wb = openpyxl.load_workbook(XLSX, data_only=True)
out = {"month": MONTH, "teams": [], "warnings": []}
total_days_in_month = int(MONTH.split("-")[0]) , 0  # placeholder

y, m = int(MONTH[:4]), int(MONTH[5:7])
ndays = (datetime.date(y + (m == 12), (m % 12) + 1, 1) - datetime.date(y, m, 1)).days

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
    hdr = {}
    # 表头行：优先日期行往上找含「姓名」的行（兼容表头与日期同行、或表头在第2/4行的文件）
    hdr_row = None
    for r in range(date_row, 0, -1):
        texts = [str(ws.cell(r, c + 1).value or "") for c in range(ws.max_column)]
        if any(t.replace("\n", "").strip() == "姓名" for t in texts):
            hdr_row = r
            break
    if hdr_row is None:
        hdr_row = date_row
    for c in range(ws.max_column):
        v = ws.cell(hdr_row, c + 1).value
        if v is not None and not isinstance(v, (int, float)):
            hdr[str(v).replace("\n", "").strip()] = c
    people = []
    for r in range(date_row + 1, ws.max_row + 1):
        name = ws.cell(r, hdr.get("姓名", 2) + 1).value
        if not name or not str(name).strip():
            continue
        name = str(name).strip()
        if name in EXTRA or "审核" in name or "签名" in name or len(name) > 12:
            continue
        def gv(col0):
            v = ws.cell(r, col0 + 1).value
            return "" if v is None else str(v).strip()
        person = {
            "name": name,
            "bh": gv(hdr.get("编号", 0)),
            "banzu": gv(hdr.get("班组", 2)),
            "gongcheng": gv(hdr.get("工程", 4)),
            "gangwei": gv(hdr.get("岗位", 5)),
            "xl_days": gv(hdr.get("在岗天数", hdr.get("出勤天数", 6))),  # Excel 自带在岗天数（校验用）
            "days": {},
        }
        for d, c in sorted(day_cols.items()):
            raw = gv(c)
            if not raw:
                continue
            code = ALIAS.get(raw, raw)
            if code in CODEMAP or code in NONWORK:
                person["days"][str(d)] = code
            elif code in EXTRA:
                person["days"][str(d)] = code
            else:
                out["warnings"].append(f"{grp}/{name} {d}日: 未知代码[{raw}]，按？处理")
                person["days"][str(d)] = "？"
        people.append(person)
    # 同队伍重名去重：第2人起加班组后缀（如 方晨(B)），数据库唯一键需要姓名不重复
    seen = {}
    for p in people:
        if p["name"] in seen:
            orig = p["name"]
            k = orig + "(" + (p["banzu"] or "?") + ")"
            n = 2
            while k in seen:
                n += 1
                k = orig + "(" + p["banzu"] + str(n) + ")"
            seen[k] = p
            p["name"] = k
            out["warnings"].append(f"{grp}: 重名 {orig} 已区分为 {k}")
        else:
            seen[p["name"]] = p
    out["teams"].append({"grp": grp, "people": people})
    # 校验：与 Excel 出勤天数列比对
    for p in people:
        try:
            xl = float(p["xl_days"])
        except (ValueError, TypeError):
            continue
        calc = sum(CODEMAP.get(c, (0, 0, ""))[0] for c in p["days"].values() if c not in EXTRA)
        if abs(calc - xl) > 0.51:
            out["warnings"].append(f"{grp}/{p['name']}: Excel出勤{xl:g}天 vs 系统计算{calc:g}天")

json.dump(out, sys.stdout, ensure_ascii=False)
