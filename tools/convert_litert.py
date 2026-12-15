"""Convert pinned ONNX weights to candidate LiteRT graphs. Acceptance requires browser checks."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor

ROOT = Path(__file__).resolve().parents[1]
MODELS = ROOT / "components/analysis/detection/models"


def prepare_graph(row, source, destination, fp16_storage):
    # LiteRT Web accepts fp32 image I/O. Cast only the graph boundary, preserving stored weights.
    import onnx
    from onnx import TensorProto, helper

    graph_model = onnx.load(source)
    graph = graph_model.graph
    constants = {x.name for x in graph.initializer}
    inputs = [v for v in graph.input if v.name not in constants]
    if len(inputs) != 1 or len(inputs[0].type.tensor_type.shape.dim) != 4:
        raise ValueError("unsupported_image_inputs")
    value = inputs[0]
    shape = value.type.tensor_type.shape.dim
    for dim, size in zip(shape, (1, 3, row["size"], row["size"])):
        if not dim.dim_value:
            dim.dim_value = size
    if value.type.tensor_type.elem_type == TensorProto.FLOAT16:
        internal = value.name + "__source_fp16"
        for node in graph.node:
            for i, name in enumerate(node.input):
                if name == value.name:
                    node.input[i] = internal
        graph.node.insert(
            0,
            helper.make_node("Cast", [value.name], [internal], to=TensorProto.FLOAT16),
        )
        value.type.tensor_type.elem_type = TensorProto.FLOAT
    for value in graph.output:
        if value.type.tensor_type.elem_type != TensorProto.FLOAT16:
            continue
        internal = value.name + "__source_fp16"
        for node in graph.node:
            for args in (node.input, node.output):
                for i, name in enumerate(args):
                    if name == value.name:
                        args[i] = internal
        graph.node.append(
            helper.make_node("Cast", [internal], [value.name], to=TensorProto.FLOAT)
        )
        value.type.tensor_type.elem_type = TensorProto.FLOAT
    if fp16_storage:
        # LiteRT stores the original binary16 constants, while its portable image kernels take fp32.
        # Promote exactly representable constants for the exporter, then select its fp16-weight file.
        import numpy as np
        from onnx import numpy_helper

        def promote(tensor):
            if tensor.data_type == TensorProto.FLOAT16:
                tensor.CopyFrom(
                    numpy_helper.from_array(
                        numpy_helper.to_array(tensor).astype(np.float32), tensor.name
                    )
                )

        for tensor in graph.initializer:
            promote(tensor)
        for vi in [*graph.value_info, *graph.input, *graph.output]:
            if vi.type.tensor_type.elem_type == TensorProto.FLOAT16:
                vi.type.tensor_type.elem_type = TensorProto.FLOAT
        for node in graph.node:
            for attr in node.attribute:
                if attr.type == onnx.AttributeProto.TENSOR:
                    promote(attr.t)
                if (
                    node.op_type == "Cast"
                    and attr.name == "to"
                    and attr.i == TensorProto.FLOAT16
                ):
                    attr.i = TensorProto.FLOAT
    onnx.save(graph_model, destination)


def convert(row, destination, executable, fp16_storage):
    name = row["id"]
    stage = destination / name
    stage.mkdir(parents=True, exist_ok=True)
    result = stage / "conversion.json"
    if result.exists():
        prior = json.loads(result.read_text())
        if (
            (not fp16_storage or (stage / "shape-reference.tflite").exists())
            and prior.get("recipe") == (5 if fp16_storage else 2)
            and prior.get("onnx") == row["digest"]
            and prior.get("tflite")
            and (stage / (name + ".tflite")).is_file()
        ):
            return
    source = MODELS / row["filename"]
    with source.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != row["digest"]:
            raise ValueError("ONNX checksum mismatch: " + name)
    record = {
        "id": name,
        "onnx": row["digest"],
        "converter": "onnx2tf 2.6.9",
        "recipe": 5 if fp16_storage else 2,
    }
    with tempfile.TemporaryDirectory(dir=stage) as tmp:
        output = Path(tmp) / "output"
        local = Path(tmp) / source.name
        try:
            prepare_graph(row, source, local, fp16_storage)
        except (ValueError, RuntimeError) as error:
            record["error"] = str(error)[:140]
            result.write_text(json.dumps(record, indent=2) + "\n")
            print(name, record["error"], flush=True)
            return
        with (stage / "converter.log").open("w") as log:
            command = [executable, "-i", str(local), "-o", str(output), "-nuo", "-n"]
            proc = subprocess.run(
                command,
                cwd=tmp,
                stdout=log,
                stderr=subprocess.STDOUT,
                env={**os.environ, "OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1"},
            )
        files = sorted(output.glob("*.tflite"))
        suffix = (
            "_float16.tflite"
            if row.get("quantization") == "fp16"
            else "_float32.tflite"
        )
        candidate = next((f for f in files if f.name.endswith(suffix)), None)
        if fp16_storage and proc.returncode == 0:
            ref = next((f for f in files if f.name.endswith("_float32.tflite")), None)
            if ref:
                shutil.copyfile(ref, stage / "shape-reference.tflite")
        if proc.returncode == 0 and candidate:
            dest = stage / (name + ".tflite")
            shutil.copyfile(candidate, dest)
            with dest.open("rb") as stream:
                record.update(
                    tflite=hashlib.file_digest(stream, "sha256").hexdigest(),
                    bytes=dest.stat().st_size,
                )
        else:
            record["error"] = "conversion_failed"
    result.write_text(json.dumps(record, indent=2) + "\n")
    print(name, record.get("bytes", record.get("error")), flush=True)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--converter", default="onnx2tf")
    p.add_argument("--out", type=Path, default=ROOT / "out/litert-repaired")
    p.add_argument(
        "--fp16-storage",
        action="store_true",
        help="Export binary16 weights with FP32 kernel boundaries",
    )
    p.add_argument("--jobs", type=int, default=1)
    p.add_argument("models", nargs="*")
    args = p.parse_args()
    rows = json.loads((MODELS / "catalog.json").read_bytes())
    selected = set(args.models)
    if selected - {r["id"] for r in rows} or args.jobs < 1:
        p.error("Unknown model or invalid job count")
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        list(
            pool.map(
                lambda row: convert(
                    row, args.out.resolve(), args.converter, args.fp16_storage
                ),
                sorted(
                    (
                        r
                        for r in rows
                        if (not selected or r["id"] in selected)
                        and (not args.fp16_storage or r.get("quantization") == "fp16")
                    ),
                    key=lambda r: r["bytes"],
                ),
            )
        )


if __name__ == "__main__":
    main()
