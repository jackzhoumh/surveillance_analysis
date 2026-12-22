"""Specialize the shipped INT8 graph for WebGPU. Weights remain in the original ONNX."""

import hashlib
import json
import math
from pathlib import Path
import struct
import sys

import onnx
from onnx import helper, numpy_helper

ROOT = Path(__file__).resolve().parents[1]
source = ROOT / "components/analysis/detection/models/nanodet-int8.onnx"
target = ROOT / "components/analysis/detection/adapters/nanodet-int8-plan.json"
binary = source.read_bytes()
graph = onnx.load_from_string(binary).graph
raw = {t.name: t for t in graph.initializer}
values = {name: numpy_helper.to_array(t) for name, t in raw.items()}
sc = lambda name: float(values[name].item())


def bits(x):
    return struct.unpack("<I", struct.pack("<f", float(x)))[0]


def f32(x):
    return struct.unpack("<f", struct.pack("<f", x))[0]


def offset(name):
    data = raw[name].raw_data
    at = binary.find(data)
    if not data or at < 0:
        raise ValueError("Missing original tensor data: " + name)
    return at


def product(shape):
    return math.prod(shape)


def reshape(shape, target):
    dims = list(map(int, target))
    if -1 in dims:
        dims[dims.index(-1)] = product(shape) // -product(dims)
    assert product(dims) == product(shape)
    return dims


# (root allocation, element offset, logical shape). Batch-one channel splits and
# reshapes are views. Reuse intermediate allocations only after their last reader.
arrays = {"input.1": ("input.1", 0, [1, 3, 416, 416])}
birth = {"input.1": -1}
last = {"input.1": -1}
steps = []


def emit(node, kernel, outshape, srcs, args):
    name = node.output[0]
    for src in srcs:
        last[arrays[src][0]] = len(steps)
    arrays[name] = (name, 0, outshape)
    birth[name] = last[name] = len(steps)
    steps.append((kernel, name, srcs, args))


for node in graph.node:
    op = node.op_type
    ins = list(node.input)
    out = node.output[0]
    a = {t.name: helper.get_attribute_value(t) for t in node.attribute}
    src = ins[2] if op == "QLinearConcat" else ins[0]
    root, begin, shape = arrays[src]
    if op == "Reshape":
        arrays[out] = (root, begin, reshape(shape, values[ins[1]]))
    elif op == "Split":
        assert a["axis"] == 1 and shape[0] == 1
        for channels, name in zip(a["split"], node.output, strict=True):
            part = [1, channels, *shape[2:]]
            arrays[name] = (root, begin, part)
            begin += product(part)
    elif op == "Transpose":
        perm = a["perm"]
        assert perm in ([0, 2, 1], [0, 2, 1, 3, 4])
        inner = product(shape[3:])
        emit(
            node,
            "transpose",
            [shape[i] for i in perm],
            [src],
            [shape[1], shape[2], inner],
        )
    elif op in (
        "QuantizeLinear",
        "DequantizeLinear",
        "QLinearLeakyRelu",
        "QLinearSigmoid",
    ):
        args = [bits(sc(ins[1])), bits(sc(ins[2]))]
        if len(ins) > 3:
            args += [bits(sc(ins[3])), bits(sc(ins[4])), bits(a.get("alpha", 0))]
        emit(
            node,
            {
                "QuantizeLinear": "quantize",
                "DequantizeLinear": "dequantize",
                "QLinearLeakyRelu": "leaky",
                "QLinearSigmoid": "sigmoid",
            }[op],
            shape,
            [src],
            args,
        )
    elif op in ("QLinearConv", "MaxPool"):
        _, cin, h, w = shape
        k = a["kernel_shape"][0]
        stride = a["strides"][0]
        pad = a["pads"][0]
        assert (
            a["strides"] == [stride, stride]
            and a["pads"] == [pad] * 4
            and a["kernel_shape"] == [k, k]
        )
        assert a.get("dilations", [1, 1]) == [1, 1]
        cout = raw[ins[3]].dims[0] if op == "QLinearConv" else cin
        oh = (h + 2 * pad - k) // stride + 1
        ow = (w + 2 * pad - k) // stride + 1
        args = [w, h, cin, ow, oh, cout, k, stride, pad]
        kernel = "maxPool"
        if op == "QLinearConv":
            assert sc(ins[5]) == 0
            groups = a["group"]
            kernel = (
                "pointwise"
                if k == 1 and groups == 1
                else ("depthwise" if groups == cin else "convolution")
            )
            args += [
                groups,
                offset(ins[3]),
                offset(ins[8]),
                int(sc(ins[2])) & 0xFFFFFFFF,
                int(sc(ins[7])) & 0xFFFFFFFF,
                bits(f32(sc(ins[1]) * sc(ins[4])) / sc(ins[6])),
            ]
        emit(node, kernel, [1, cout, oh, ow], [src], args)
    elif op == "QLinearConcat":
        assert len(ins) == 8 and a["axis"] == 1 and shape[0] == 1
        other = arrays[ins[5]][2]
        emit(
            node,
            "concat",
            [1, shape[1] + other[1], *shape[2:]],
            [src, ins[5]],
            [
                product(shape),
                bits(sc(ins[3])),
                bits(sc(ins[4])),
                bits(sc(ins[6])),
                bits(sc(ins[7])),
                bits(sc(ins[0])),
                bits(sc(ins[1])),
            ],
        )
    elif op == "QLinearAdd":
        assert arrays[ins[3]][2] == shape
        emit(
            node,
            "addQuantized",
            shape,
            [src, ins[3]],
            [bits(sc(ins[i])) for i in [1, 2, 4, 5, 6, 7]],
        )
    elif op == "Resize":
        assert (
            a["mode"] == b"linear"
            and a["coordinate_transformation_mode"] == b"pytorch_half_pixel"
        )
        dims = list(map(int, values[ins[3]]))
        assert dims[:2] == shape[:2]
        emit(
            node,
            "resize",
            dims,
            [src],
            [
                shape[3],
                shape[2],
                dims[3],
                dims[2],
                bits(shape[3] / dims[3]),
                bits(shape[2] / dims[2]),
            ],
        )
    else:
        raise ValueError(op)
for v in graph.output:
    last[arrays[v.name][0]] = len(steps)
arena = 0
free = []
at = {}
active = {}
for name, when in birth.items():
    for old, end in list(active.items()):
        if end < when:
            free.append((at[old], product(arrays[old][2])))
            del active[old]
    free.sort()
    merged = []
    for pos, length in free:
        if merged and sum(merged[-1]) == pos:
            merged[-1] = (merged[-1][0], merged[-1][1] + length)
        else:
            merged.append((pos, length))
    free = merged
    needed = product(arrays[name][2])
    slot = next((i for i, (_, n) in enumerate(free) if n >= needed), None)
    if slot is None:
        at[name] = arena
        arena += needed
    else:
        pos, n = free.pop(slot)
        at[name] = pos
        if n > needed:
            free.append((pos + needed, n - needed))
    active[name] = last[name]


def addr(name):
    r, off, _ = arrays[name]
    return at[r] + off


rows = []
for kernel, name, srcs, args in steps:
    rows.append(
        [
            kernel,
            product(arrays[name][2]),
            addr(srcs[0]),
            addr(name),
            addr(srcs[1]) if len(srcs) > 1 else 0,
            *args,
        ]
    )
outputs = [[v.name, addr(v.name), arrays[v.name][2]] for v in graph.output]
identity = hashlib.sha256(binary).hexdigest()
text = (
    '{\n  "sha256": '
    + json.dumps(identity)
    + ',\n  "words": '
    + str(arena)
    + ',\n  "outputs": '
    + json.dumps(outputs, separators=(",", ":"))
    + ',\n  "steps": [\n'
)
text += (
    ",\n".join("    " + json.dumps(row, separators=(",", ":")) for row in rows)
    + "\n  ]\n}\n"
)
if "--check" in sys.argv:
    assert target.read_text() == text, (
        "GPU plan must be regenerated from the registered model"
    )
else:
    target.write_text(text)
print(
    len(rows),
    "dispatches,",
    4 * arena,
    "bytes of live activation storage, source SHA-256",
    identity,
)
