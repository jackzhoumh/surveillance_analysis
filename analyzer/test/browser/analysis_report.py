"""Summarize paired measurements without recording local filenames, frames, or browser profiles."""

import argparse
import hashlib
import json
import math
from pathlib import Path
from statistics import median


def load(p):
    return json.loads(p.read_text())


def public_shard_results(shards):
    """Compare locally and keep only aggregate metrics in published reports."""
    counts = ("1", "2", "4")
    metrics = (
        "wall_seconds",
        "realtime_factor",
        "rss_peak_mib",
        "events",
        "cpuPermits",
        "lanes",
    )
    summary = {
        key: {name: shards[key][name] for name in metrics if name in shards[key]}
        for key in counts
    }
    summary["results_identical"] = (
        len({shards[key]["result_sha256"] for key in counts}) == 1
    )
    summary["filtered_export_cross_file_and_scrub"] = shards[
        "filtered_export_cross_file_and_scrub"
    ]
    return summary


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--results", type=Path, required=True)
    ap.add_argument("--before", type=Path, required=True)
    ap.add_argument("--after", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--prior-input", type=Path)
    args = ap.parse_args()
    base = args.results
    status = load(base / "status.json")
    data = {
        "testExitCodes": status,
        "jitterInputs": [],
        "foreground": {},
        "isolatedCompute": [],
    }
    for name in ("dense", "sparse"):
        rows = load(base / (name + ".json"))
        for count, side in sorted({(r["regions"], r["side"]) for r in rows}):
            pair = {
                r["requested"]: r
                for r in rows
                if r["regions"] == count and r["side"] == side
            }
            a, b = pair["仅 CPU 模式"], pair["仅 GPU 模式"]
            assert len(a["samples_s"]) >= 5 and len(a["samples_s"]) == len(
                b["samples_s"]
            )
            assert a["releaseSha256"] == b["releaseSha256"]
            assert all(route["backend"] == "webgpu" for route in b["routes"])
            assert all(
                route["verifiedFrames"] + route["grayMismatchFrames"] == b["frames"]
                for route in b["routes"]
            )
            assert data.get("releaseSha256", a["releaseSha256"]) == a["releaseSha256"]
            assert (base / "release.sha256").read_text().strip() == a["releaseSha256"]
            data["releaseSha256"] = a["releaseSha256"]
            data["browser"] = a["browser"]
            data["jitterInputs"].append(
                {
                    "input": name,
                    "frames": a["frames"],
                    "regions": count,
                    "sidePixels": side,
                    "events": {"cpu": a["events"], "gpu": b["events"]},
                    "firstSeconds": {"cpu": a["first_s"], "gpu": b["first_s"]},
                    "cpuSeconds": a["samples_s"],
                    "gpuSeconds": b["samples_s"],
                    "cpuMedianSeconds": median(a["samples_s"]),
                    "gpuMedianSeconds": median(b["samples_s"]),
                    "passed": median(b["samples_s"]) <= median(a["samples_s"]),
                    "device": b["devices"],
                    "gray": [
                        (r["verifiedFrames"], r["grayMismatchFrames"])
                        for r in b["routes"]
                    ],
                }
            )
    for name in ("foreground", "input-stress", "saturation", "single-core"):
        p = base / (name + ".json")
        if not p.exists():
            continue
        raw = load(p)
        assert raw["releaseSha256"] == data["releaseSha256"]
        modes = {}
        for mode, row in raw["modes"].items():
            ratios = {
                key: val["ratio"] for key, val in row["rates"].items() if "ratio" in val
            }
            feedback = row.get("byPhase", [])
            windows = {
                kind: sorted(v[3] for v in feedback if v[0] == kind)
                for kind in ("pointerdown", "keydown")
            }
            observed = {
                kind: values[math.ceil(0.95 * len(values)) - 1]
                for kind, values in windows.items()
                if values
            }
            modes[mode] = {
                "clickP95Ms": observed.get("pointerdown", row["clickP95Ms"]),
                "keyP95Ms": observed.get("keydown", row["keyP95Ms"]),
                "gestures": row.get("gestures", {}),
                "inputCounts": row.get("inputCounts", {}),
                "inputMaxMs": row.get("inputMaxMs", {}),
                "load": row.get("load", {}),
                "startAndCancelMs": {
                    v[1]: v[3] for v in feedback if v[1] in ("start", "cancel")
                },
                "fps": {k: v["fps"] for k, v in row["rates"].items()},
                "relativeFps": ratios,
            }
            if ratios:
                modes[mode]["passed"] = (
                    modes[mode]["clickP95Ms"] <= 100
                    and modes[mode]["keyP95Ms"] <= 100
                    and min(ratios.values()) >= 0.95
                )
        data["foreground"][name] = {
            "visibleCores": raw["logicalCores"],
            "osCores": raw["osCpuCount"],
            "recordingEntries": raw["copies"],
            "firstFrameMs": raw["firstFrameMs"],
            "indexMs": raw["indexMs"],
            "modes": modes,
        }
    for old, new in zip(load(args.before), load(args.after), strict=True):
        assert (old["side"], old["frames"]) == (new["side"], new["frames"])
        data["isolatedCompute"].append(
            {
                "sidePixels": old["side"],
                "frames": old["frames"],
                "device": new["adapter"],
                "beforeGpuMs": old["stageMs"],
                "afterGpuMs": new["stageMs"],
                "referenceCpuMs": new["cpuMs"],
            }
        )
    transfer = load(base / "transfer.json")[0]["transfers"]
    data["transferMedianMs"] = [
        {
            "bytes": size,
            **{
                k: median(v[k] for v in transfer if v["bytes"] == size)
                for k in (
                    "uploadAndFenceMs",
                    "readbackAndFenceMs",
                    "roundTripMs",
                    "gpuCpuGpuMs",
                    "deviceCopyMs",
                )
            },
        }
        for size in sorted({v["bytes"] for v in transfer})
    ]
    data["kernelComparison"] = load(base / "kernels.json")
    data["jitterParity"] = load(base / "numerical.json")
    quantized = load(base / "quantized.json")[0]["quantized"]
    data["bundledModel"] = [
        {
            "input": "recording-frame"
            if row["seed"] == 3
            else "controlled-" + str(row["seed"]),
            "outputs": len(row["heads"]),
            "values": sum(h["n"] for h in row["heads"]),
            "different": sum(h["different"] for h in row["heads"]),
            "cpuMs": row["cpuMs"],
            "gpuMs": row["gpuMs"],
        }
        for row in quantized
    ]
    flow = load(base / "workflows.json")
    assert flow["releaseSha256"] == data["releaseSha256"]
    data["offlineWorkflow"] = {
        k: flow[k]
        for k in (
            "openMs",
            "catalogVisibleMs",
            "importIndexMs",
            "errors",
            "requests",
            "stages",
        )
    }
    data["workflowResults"] = {
        k: {
            field: r[field]
            for field in (
                "status",
                "elapsedMs",
                "events",
                "intervals",
                "backends",
                "reason",
                "work",
                "stageMs",
                "jsonMs",
                "csvMs",
                "htmlMs",
                "resultImportMs",
            )
            if field in r
        }
        for k, r in flow["modes"].items()
    }
    data["constantFrames"] = flow["constantFrames"]
    if "pairedModel" in flow:
        data["pairedModel"] = flow["pairedModel"]
    data["activeStandardGpu"] = flow["modes"]["仅 GPU 模式"]["status"]
    balance = load(base / "balance.json")
    assert balance["releaseSha256"] == data["releaseSha256"]
    data["batchCompletion"] = balance["modes"]
    ordinary = load(base / "ordinary.json")
    assert ordinary["releaseSha256"] == data["releaseSha256"]
    data["ordinaryByDecoder"] = {
        k: {field: v[field] for field in ("backends", "errors", "events", "durationMs")}
        for k, v in ordinary["runs"].items()
    }
    data["timingUnits"] = {
        "jitterInput": "seconds",
        "kernelAndTransfer": "milliseconds",
        "inputToPaint": "milliseconds",
        "relativeFps": "actual unique frames divided by matched idle FPS",
    }
    data["schedulerFixture"] = {
        "description": "1000 video seconds, 4:1 measured devices",
        "verification": "testing/cpu-budget.test.ts",
    }
    root = Path(__file__).resolve().parents[3]
    catalog = load(root / "deploy/pages/manifest.json")
    files = [
        "index.html",
        "dist/index.html",
        "dist/surveillance_analysis.html",
        "out/pages/index.html",
    ]
    assert catalog["htmlSha256"] == data["releaseSha256"]
    for name in files:
        p = root / name
        with p.open("rb") as f:
            assert (
                hashlib.file_digest(f, "sha256").hexdigest() == data["releaseSha256"]
                and p.stat().st_size == catalog["bytes"]
            )
    data["offlineRelease"] = {
        "bytes": catalog["bytes"],
        "sha512": catalog["htmlSha512"],
        "sourceSha256": catalog["sourceSha256"],
        "copies": files,
    }
    if args.prior_input:
        prior = load(args.prior_input)
        replicate = load(base / "input-stress.json")
        rows = {}
        for key, raw in (("before", prior), ("after", replicate)):
            sample = raw["modes"]["仅 GPU 模式"]
            row = [x for x in sample["byPhase"] if x[0] == "pointerdown"]
            slow = max(row, key=lambda x: x[3])
            rows[key] = {
                "htmlSha256": raw["releaseSha256"],
                "clicks": len(row),
                "clickP95Ms": sample["clickP95Ms"],
                "slowestAction": slow[1],
                "slowestMs": slow[3],
                "samplesMs": [x[3] for x in row],
            }
        assert rows["before"]["clicks"] == rows["after"]["clicks"]
        data["fourFileInputRegression"] = rows
    shard_result = base / "shards.json"
    resources = load(base / "resources.json")
    assert resources["releaseSha256"] == data["releaseSha256"]
    data["cpuBudgetMatrix"] = resources["cpuBudgetMatrix"]
    if shard_result.is_file():
        shards = load(shard_result)
        if shards.get("releaseSha256") == data["releaseSha256"]:
            data["cpuShardRegression"] = public_shard_results(shards)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
