"""Register numerically equivalent pairs only after a complete browser evaluation of the catalog."""

import argparse
import hashlib
import json
from pathlib import Path
import shutil

from model_git import DIRECTORY, ROOT, companion_url, sync


def write(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def assessment(stage, model):
    conversion = json.loads((stage / "conversion.json").read_bytes())
    if conversion["onnx"] != model["digest"]:
        raise ValueError("Stale conversion: " + model["id"])
    result = {"recipe": conversion["recipe"]}
    if conversion.get("error"):
        log = stage / "converter.log"
        lines = log.read_text(errors="replace").splitlines() if log.exists() else []
        reason = next(
            (
                l.split(". op=")[0]
                for l in reversed(lines)
                if l.startswith(
                    ("NotImplementedError:", "ValueError:", "RuntimeError:")
                )
            ),
            conversion["error"],
        )
        return {**result, "status": "conversion_failed", "reason": reason[:220]}
    test = json.loads((stage / "browser.json").read_bytes())
    if (test["onnx"], test["digest"]) != (model["digest"], conversion["tflite"]):
        raise ValueError("Stale GPU result: " + model["id"])
    result.update(tflite=test["digest"], bytes=conversion["bytes"])
    if not test["ok"]:
        return {
            **result,
            "status": "ort",
            "reason": test["reason"].splitlines()[-1].strip("└ "),
        }
    if (
        not test["vendor"]
        or not test["submissions"]
        or not any(test["counts"])
        or test.get("minIoU", 0) <= 0.98
        or test.get("maxConfidenceDelta", 1) >= 0.015
    ):
        raise ValueError("Insufficient GPU or detection evidence: " + model["id"])
    with (stage / (model["id"] + ".tflite")).open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != test["digest"]:
            raise ValueError("Changed TFLite: " + model["id"])
    evidence = {
        k: test[k]
        for k in (
            "counts",
            "minIoU",
            "maxConfidenceDelta",
            "submissions",
            "firstMs",
            "inferenceMs",
            "vendor",
            "architecture",
        )
    }
    return {**result, "status": "litert", "evidence": evidence}


def write_table(models, report):
    lines = [
        "# LiteRT 与 ORT Web 模型兼容性表",
        "",
        "每行对应一份 ONNX 权重及其精度。LiteRT 行已在物理 WebGPU 上完成整图推理，并在三个正样本帧上与 ORT 对照。ORT 行在当前构建中直接使用原 ONNX。摘要、首次及后续推理耗时见[逐项数值记录](litert.json)。",
        "",
        "| 模型 | 权重精度 | 自动模式的识别引擎 | 结果与配套文件 |",
        "| --- | --- | --- | --- |",
    ]
    for model, result in zip(models, report, strict=True):
        status = result["status"]
        runtime = "ORT Web"
        reason = result.get("reason", "")
        if status == "litert":
            runtime = "LiteRT / WebGPU"
            file = model["id"] + ".tflite"
            e = result["evidence"]
            reason = f"[{file}](../../components/analysis/detection/models/{file})，最小 IoU {e['minIoU']:.6f}，最大置信度差 {e['maxConfidenceDelta']:.6f}"
        elif status == "conversion_failed" and "Resize(cubic)" in reason:
            reason = (
                "转换器需要静态输出高宽才能转换三次插值"
                if "output" in reason
                else "转换器需要静态输入通道和高宽才能转换三次插值"
            )
        elif reason == "Failed to modify graph with delegate":
            reason = "该导出图在本机 WebGPU 委派阶段失败"
        elif reason == "LiteRT graph requires CPU operators":
            reason = "整图仍有算子需要 CPU 执行"
        lines.append(
            f"| {model['groupName']} | {model['quantization'].upper()} | {runtime} | {reason.replace('|', '／')} |"
        )
    (ROOT / "docs/validation/litert-models.md").write_text("\n".join(lines) + "\n")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--candidates", type=Path, default=ROOT / "out/litert-repaired")
    p.add_argument("--alternate", type=Path, action="append", default=[])
    args = p.parse_args()
    rows = json.loads((DIRECTORY / "catalog.json").read_bytes())
    report = []
    pairs = []
    installs = []
    for m in rows:
        stage = args.candidates / m["id"]
        record = assessment(stage, m)
        prior = []
        for folder in args.alternate:
            other = folder / m["id"]
            if not (other / "browser.json").exists():
                continue
            alternative = assessment(other, m)
            if record["status"] != "litert":
                prior.append(record)
                record = alternative
                stage = other
            else:
                prior.append(alternative)
        report.append(
            {
                "id": m["id"],
                "precision": m["quantization"],
                "onnx": m["digest"],
                **record,
                **({"otherAttempts": prior} if prior else {}),
            }
        )
        if record["status"] != "litert":
            continue
        filename = m["id"] + ".tflite"
        installs.append((stage / filename, DIRECTORY / filename))
        pairs.append(
            {
                "id": m["id"],
                "onnx": m["digest"],
                "filename": filename,
                "digest": record["tflite"],
                "bytes": record["bytes"],
                "license": m["license"],
                "revision": m["revision"],
                "recipe": record["recipe"],
            }
        )
    if not pairs:
        raise ValueError("No real detector passed the hardware comparison")
    previous = (
        json.loads((DIRECTORY / "litert.json").read_bytes())
        if (DIRECTORY / "litert.json").exists()
        else []
    )
    # Never carry a stale commit URL across a catalog refresh.
    registered = {item["id"]: item for item in rows}
    for pair in pairs:
        old = next((item for item in previous if item["id"] == pair["id"]), None)
        if not old or not old.get("source"):
            continue
        if any(old.get(key) != pair[key] for key in
               ("onnx", "digest", "filename", "bytes", "license", "revision")):
            raise ValueError("Publish changed conversions under a new path: " + pair["id"])
        url = companion_url(registered[pair["id"]], pair)
        if not url:
            raise ValueError("Unapproved conversion: " + pair["id"])
        pair["source"] = url
    for old in previous:
        current = next((r for r in report if r["onnx"] == old["onnx"]), None)
        if (
            current
            and current["status"] != "litert"
            and not any(
                x.get("recipe") == old.get("recipe")
                for x in [current, *current.get("otherAttempts", [])]
            )
        ):
            raise ValueError(
                "Missing evaluation of previously verified recipe for " + old["id"]
            )
    for src, dst in installs:
        shutil.copyfile(src, dst)
    write(DIRECTORY / "litert.json", pairs)
    write(
        ROOT / "docs/validation/litert.json",
        {
            "runtime": "LiteRT.js 2.6.0",
            "reference": "ORT Web 1.32.0 CPU/WASM",
            "converter": "onnx2tf 2.6.9",
            "threshold": 0.35,
            "framesSeconds": [0.6, 1.6, 2.3],
            "models": report,
        },
    )
    write_table(rows, report)
    sync()
    print(f"{len(pairs)} LiteRT pairs registered across {len(rows)} ONNX variants")


if __name__ == "__main__":
    main()
