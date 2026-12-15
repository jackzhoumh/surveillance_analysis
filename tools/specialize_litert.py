"""Fix tensor extents only for single-image CNN graphs whose shape operands are constants."""

import argparse
import hashlib
import json
from collections import Counter
from pathlib import Path

import numpy as np
from ai_edge_litert import schema_py_generated as schema
from ai_edge_litert.interpreter import Interpreter, OpResolverType

# Each listed operator's output extents depend only on input extents and these constant operands.
SHAPE_OPERANDS = {
    **dict.fromkeys(
        "ADD BATCH_MATMUL GATHER GATHER_ND SHAPE CAST CONCATENATION CONV_2D DEPTHWISE_CONV_2D DEQUANTIZE DIV GELU LOGISTIC MAXIMUM MAX_POOL_2D MINIMUM MUL PRELU QUANTIZE ROUND SOFTMAX SUB".split(),
        (),
    ),
    "PAD": (1,),
    "PADV2": (1,),
    "RESHAPE": (1,),
    "RESIZE_BILINEAR": (1,),
    "RESIZE_NEAREST_NEIGHBOR": (1,),
    "SLICE": (1, 2),
    "SPLIT": (0,),
    "SPLIT_V": (1, 2),
    "STRIDED_SLICE": (1, 2, 3),
    "TRANSPOSE": (1,),
}


def specialize(raw, reference=None):
    model = schema.Model.GetRootAsModel(raw, 0)
    if model.SubgraphsLength() != 1:
        raise ValueError("multiple subgraphs")
    graph = model.Subgraphs(0)
    it = Interpreter(
        model_content=bytes(raw),
        num_threads=1,
        experimental_op_resolver_type=OpResolverType.BUILTIN_WITHOUT_DEFAULT_DELEGATES,
    )
    ops = it._get_ops_details()
    for op in ops:
        name = op["op_name"]
        if name not in SHAPE_OPERANDS:
            raise ValueError("shape specialization unavailable for " + name)
        for pos in SHAPE_OPERANDS[name]:
            if (
                pos >= len(op["inputs"])
                or not model.Buffers(
                    graph.Tensors(op["inputs"][pos]).Buffer()
                ).DataLength()
            ):
                raise ValueError(name + " has a computed shape operand")
    # No data-dependent extents remain. The interpreter resolves exact shapes for the fixed image.
    shape_model = (
        it
        if reference is None
        else Interpreter(
            model_content=reference,
            num_threads=1,
            experimental_op_resolver_type=OpResolverType.BUILTIN_WITHOUT_DEFAULT_DELEGATES,
        )
    )
    shape_model.allocate_tensors()
    for item in shape_model.get_input_details():
        shape_model.set_tensor(
            item["index"], np.zeros(item["shape"], dtype=item["dtype"])
        )
    shape_model.invoke()
    by_name = {v["name"]: v["shape"] for v in shape_model.get_tensor_details()}
    cast_inputs = {
        int(op["outputs"][0]): int(op["inputs"][0])
        for op in ops
        if op["op_name"] == "CAST"
    }
    shapes = {}
    for i in range(graph.TensorsLength()):
        tensor = graph.Tensors(i)
        sig = tensor.ShapeSignatureAsNumpy()
        name = tensor.Name().decode()
        shape = by_name.get(name)
        if shape is None and i in cast_inputs:
            source = cast_inputs[i]
            shape = by_name.get(
                graph.Tensors(source).Name().decode(), shapes.get(source)
            )
        if shape is None:
            if isinstance(sig, np.ndarray) and np.any(sig < 0):
                raise ValueError("Missing fixed extent for " + name)
            shape = tensor.ShapeAsNumpy()
        if isinstance(sig, np.ndarray) and (
            len(sig) != len(shape) or np.any((sig >= 0) & (sig != shape))
        ):
            raise ValueError("Inconsistent fixed extent for " + name)
        shapes[i] = shape
    for i in range(graph.TensorsLength()):
        if i not in shapes:
            continue
        shape = shapes[i]
        tensor = graph.Tensors(i)
        signature = tensor.ShapeSignatureAsNumpy()
        if isinstance(signature, np.ndarray) and np.any(signature < 0):
            original = tensor.ShapeAsNumpy()
            if (
                not isinstance(original, np.ndarray)
                or len(signature) != len(shape)
                or len(original) != len(shape)
            ):
                raise ValueError("dynamic rank")
            signature[:] = shape
            original[:] = shape
    # Replace a slice-to-end (-1) by the exact extent only for privately owned size constants.
    uses = Counter(
        graph.Tensors(int(i)).Buffer() for op in ops for i in op["inputs"] if i >= 0
    )
    for op in ops:
        if op["op_name"] != "SLICE":
            continue
        x, b, s = map(int, op["inputs"])
        idx = graph.Tensors(s).Buffer()
        if (
            uses[idx] != 1
            or graph.Tensors(s).Type() != schema.TensorType.INT32
            or graph.Tensors(b).Type() != schema.TensorType.INT32
        ):
            continue
        size = model.Buffers(idx).DataAsNumpy().view("<i4")
        begin = model.Buffers(graph.Tensors(b).Buffer()).DataAsNumpy().view("<i4")
        shape = shapes[x]
        negative = size == -1
        if (
            len(size) == len(shape)
            and np.any(negative)
            and np.all(begin >= 0)
            and np.all(begin <= shape)
        ):
            size[negative] = shape[negative] - begin[negative]
    return raw


def store_half_weights(raw):
    """Use the standard TFLite FLOAT16 constant + DEQUANTIZE representation for exact binary16 weights."""
    import copy
    import flatbuffers

    model = schema.ModelT.InitFromObj(schema.Model.GetRootAsModel(raw, 0))
    graph = model.subgraphs[0]
    weight_operators = {
        schema.BuiltinOperator.CONV_2D,
        schema.BuiltinOperator.DEPTHWISE_CONV_2D,
        schema.BuiltinOperator.FULLY_CONNECTED,
    }
    dequant = next(
        (
            i
            for i, c in enumerate(model.operatorCodes)
            if c.builtinCode == schema.BuiltinOperator.DEQUANTIZE
        ),
        None,
    )
    if dequant is None:
        code = schema.OperatorCodeT()
        code.builtinCode = code.deprecatedBuiltinCode = (
            schema.BuiltinOperator.DEQUANTIZE
        )
        code.version = 3
        dequant = len(model.operatorCodes)
        model.operatorCodes.append(code)
    weights = {
        int(op.inputs[1])
        for op in graph.operators
        if model.operatorCodes[op.opcodeIndex].builtinCode in weight_operators
    }
    refs = Counter(t.buffer for t in graph.tensors)
    decoders = []
    stored = 0
    for i in sorted(weights):
        t = graph.tensors[i]
        buf = model.buffers[t.buffer]
        if (
            t.type != schema.TensorType.FLOAT32
            or buf.data is None
            or refs[t.buffer] != 1
        ):
            raise ValueError("Weight storage is not a private float32 constant")
        values = np.asarray(buf.data).view("<f4")
        half = values.astype("<f2")
        if not np.array_equal(values, half.astype("<f4")):
            raise ValueError("Source weight is not exactly representable in binary16")
        packed = copy.copy(t)
        packed.name = t.name + b"_storage16"
        packed.type = schema.TensorType.FLOAT16
        idx = len(graph.tensors)
        graph.tensors.append(packed)
        buf.data = half.view("u1")
        t.buffer = 0
        op = schema.OperatorT()
        op.opcodeIndex = dequant
        op.inputs = [idx]
        op.outputs = [i]
        decoders.append(op)
        stored += half.nbytes
    if not stored:
        raise ValueError("No binary16 convolution weights")
    graph.operators = decoders + graph.operators
    builder = flatbuffers.Builder(1024)
    root = model.Pack(builder)
    builder.Finish(root, b"TFL3")
    return bytearray(builder.Output())


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--input", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--fp16-weights", action="store_true")
    p.add_argument("models", nargs="+")
    args = p.parse_args()
    for name in args.models:
        src = args.input / name
        dest = args.out / name
        meta = json.loads((src / "conversion.json").read_bytes())
        f = name + ".tflite"
        if meta.get("error"):
            continue
        raw = bytearray((src / f).read_bytes())
        assert hashlib.sha256(raw).hexdigest() == meta["tflite"]
        reference = src / "shape-reference.tflite"
        try:
            if args.fp16_weights:
                if meta.get("recipe") != 5 or not reference.is_file():
                    raise ValueError(
                        "Missing float32 boundary reference from the same FP16 checkpoint"
                    )
                raw = store_half_weights(specialize(bytearray(reference.read_bytes())))
            else:
                specialize(raw, reference.read_bytes() if reference.is_file() else None)
        except (ValueError, RuntimeError) as e:
            print(name, str(e), flush=True)
            continue
        dest.mkdir(parents=True, exist_ok=True)
        (dest / f).write_bytes(raw)
        meta["baseRecipe"] = meta.get("recipe")
        meta.update(
            tflite=hashlib.sha256(raw).hexdigest(),
            recipe=6 if args.fp16_weights else 4,
            bytes=len(raw),
        )
        (dest / "conversion.json").write_text(json.dumps(meta, indent=2) + "\n")
        print(name, "static", flush=True)


if __name__ == "__main__":
    main()
