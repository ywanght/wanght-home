# -*- coding: utf-8 -*-
"""
逐字节回归测试：浏览器端 JS 移植版 vs 原版 Python 实现。

运行：python fit/test/compare.py
依赖：Python 3.11+（标准库）、Node.js（无 npm 依赖）
判定：每组参数生成的 FIT 二进制必须完全一致；摘要关键字段做软比对。
"""
import json
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import gpx2fit as pycore  # noqa: E402  原版 Python 参考实现

DEMO = ROOT / "samples" / "demo.gpx"


def build_variants(tmp: Path):
    """构造覆盖特殊分支的 GPX 变体。"""
    raw = DEMO.read_bytes()
    # 1) 去掉所有 <time>，触发「按速度推算时间」分支
    no_time = re.sub(rb"<time>[^<]*</time>\s*", b"", raw)
    p1 = tmp / "no_time.gpx"
    p1.write_bytes(no_time)
    # 2) 去掉 extensions（心率 / 踏频），触发 has_hr / has_cad = False 分支
    no_ext = re.sub(rb"<extensions>.*?</extensions>\s*", b"", raw, flags=re.S)
    p2 = tmp / "no_ext.gpx"
    p2.write_bytes(no_ext)
    # 3) 去掉 <ele>，触发 has_elevation = False 分支
    no_ele = re.sub(rb"<ele>[^<]*</ele>\s*", b"", raw)
    p3 = tmp / "no_ele.gpx"
    p3.write_bytes(no_ele)
    return p1, p2, p3


def py_convert(case):
    kwargs = dict(
        sport=case["sport"],
        fallback_speed_kmh=case.get("fallbackSpeedKmh", 20.0),
        thinning_meters=case.get("thinningMeters", 0.0),
        max_points=case.get("maxPoints", 50000),
    )
    st = case.get("startTime")
    if st:
        kwargs["start_time"] = datetime.fromisoformat(st).replace(tzinfo=timezone.utc)
    return pycore.convert_gpx_to_fit(Path(case["gpx"]).read_bytes(), **kwargs)


def js_convert(case, out_fit, out_summary):
    cmd = [
        "node", str(HERE / "compare.js"),
        json.dumps({k: v for k, v in case.items() if k != "name"}),
        str(out_fit), str(out_summary),
    ]
    r = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return r.stdout.strip()


def main():
    with tempfile.TemporaryDirectory(prefix="gpx2fit_cmp_") as td:
        tmp = Path(td)
        no_time, no_ext, no_ele = build_variants(tmp)
        demo = str(DEMO)
        cases = [
            {"name": "cycling_default", "gpx": demo, "sport": "cycling",
             "fallbackSpeedKmh": 20.0, "thinningMeters": 0.0, "maxPoints": 50000},
            {"name": "running_thin30", "gpx": demo, "sport": "running",
             "fallbackSpeedKmh": 10.0, "thinningMeters": 30.0, "maxPoints": 50000},
            {"name": "hiking_thin50", "gpx": demo, "sport": "hiking",
             "fallbackSpeedKmh": 4.5, "thinningMeters": 50.0, "maxPoints": 50000},
            {"name": "walking_thin10", "gpx": demo, "sport": "walking",
             "fallbackSpeedKmh": 4.5, "thinningMeters": 10.0, "maxPoints": 50000},
            {"name": "swimming_speed3", "gpx": demo, "sport": "swimming",
             "fallbackSpeedKmh": 2.5, "thinningMeters": 0.0, "maxPoints": 50000},
            {"name": "generic_maxpoints_500", "gpx": demo, "sport": "generic",
             "fallbackSpeedKmh": 12.0, "thinningMeters": 0.0, "maxPoints": 500},
            {"name": "no_time_fixed_start", "gpx": str(no_time), "sport": "cycling",
             "fallbackSpeedKmh": 20.0, "thinningMeters": 0.0, "maxPoints": 50000,
             "startTime": "2025-05-18T00:00:00"},
            {"name": "no_time_speed35_thin100", "gpx": str(no_time), "sport": "cycling",
             "fallbackSpeedKmh": 35.0, "thinningMeters": 100.0, "maxPoints": 50000,
             "startTime": "2024-01-02T03:04:05"},
            {"name": "no_extensions", "gpx": str(no_ext), "sport": "cycling",
             "fallbackSpeedKmh": 20.0, "thinningMeters": 0.0, "maxPoints": 50000},
            {"name": "no_elevation", "gpx": str(no_ele), "sport": "cycling",
             "fallbackSpeedKmh": 20.0, "thinningMeters": 0.0, "maxPoints": 50000},
        ]

        ok = 0
        failed = []
        for c in cases:
            name = c["name"]
            py_fit, py_sum = py_convert(c)
            js_fit = tmp / (name + ".js.fit")
            js_sum_path = tmp / (name + ".js.json")
            try:
                js_convert(c, js_fit, js_sum_path)
            except subprocess.CalledProcessError as e:
                failed.append((name, "Node 执行失败: " + e.stderr.strip()[:300]))
                continue
            got = js_fit.read_bytes()
            js_sum = json.loads(js_sum_path.read_text(encoding="utf-8"))

            if got == py_fit:
                diffs = [k for k in ("points", "distance_km", "duration_seconds",
                                     "start_time", "end_time", "elevation_gain",
                                     "avg_speed_kmh", "avg_hr", "avg_cadence",
                                     "file_size")
                         if py_sum.get(k) != js_sum.get(k)]
                tag = "OK" if not diffs else "OK(摘要差异: %s)" % ",".join(diffs)
                print(f"  [{tag:26}] {name:24} {len(py_fit):7} bytes / {py_sum['points']:5} 点")
                ok += 1
            else:
                first = next((i for i, (a, b) in enumerate(zip(got, py_fit)) if a != b),
                             min(len(got), len(py_fit)))
                failed.append((name, f"字节不一致：py={len(py_fit)} js={len(got)} "
                                      f"首个差异 offset={first} "
                                      f"py={py_fit[first:first+8].hex()} "
                                      f"js={got[first:first+8].hex()}"))

        print(f"\n结果：{ok}/{len(cases)} 组逐字节一致")
        for name, msg in failed:
            print(f"  FAIL {name}: {msg}")
        return 0 if ok == len(cases) else 1


if __name__ == "__main__":
    sys.exit(main())
