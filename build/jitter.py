"""Build the CPU reference for the WGSL integer kernels with KISS FFT Q31."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "buildtools"))
from toolchain import prepare

CORE = ROOT / "components/analysis/motion/jitter-core"
KISS = ROOT / "third_party/kissfft"
PARTS = ("fixed", "measure", "spatial", "flow", "phase", "events")


def declaration(match):
    name, parameters, result = match.groups()
    args = []
    for parameter in filter(None, parameters.split(",")):
        arg, kind = (v.strip() for v in parameter.split(":"))
        args.append(f"{kind} {arg}")
    return f'static inline {result or "void"} {name}({", ".join(args)}) {{'


def translate(source):
    """Only declaration syntax changes. Both targets execute the same integer statements."""
    code = re.sub(r"fn\s+(\w+)\s*\(([^)]*)\)\s*(?:->\s*(\w+)\s*)?\{", declaration, source)
    code = re.sub(r"const (\w+)\s*:\s*(\w+)\s*=", r"constexpr \2 \1 =", code)
    code = re.sub(r"var\s+(\w+)\s*:\s*array<(\w+),\s*(\d+)>;", r"\2 \1[\3]{};", code)
    code = re.sub(r"\blet\s+(\w+)\s*=", r"const auto \1 =", code)
    return re.sub(r"\bvar\s+(\w+)\s*=", r"auto \1 =", code)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def compile_module(work):
    layout = json.loads((CORE / "layout.json").read_text())
    names = [v for k, values in layout.items() if k != "stages" for v in values]
    constants = "".join(f"constexpr int {name} = {i};\n" for i, name in enumerate(names))
    kernels = "\n".join(translate((CORE / f"{name}.wgsl").read_text()) for name in PARTS)
    (work / "shared.inc").write_text(constants + kernels)
    stages = [*layout["stages"], "findTurns", "sumTurns", "finishState"]
    (work / "dispatch.inc").write_text("\n".join(
        f"case {i}: for (int j = 0; j < count; j++) {name}(j); break;"
        for i, name in enumerate(stages)
    ))
    env = prepare()
    common = ["-O3", "-DFIXED_POINT=32", "-fwrapv", f"-ffile-prefix-map={ROOT}=src"]
    obj = str(work / "kiss.o")
    subprocess.run(["emcc", *common, "-c", str(KISS / "kiss_fft.c"), "-o", obj], env=env, check=True)
    subprocess.run([
        "em++", *common, "-std=c++20", f"-I{work}", f"-I{KISS}", str(CORE / "native.cpp"), obj,
        "--no-entry", "-sSTANDALONE_WASM=1", "-sALLOW_MEMORY_GROWTH=1",
        "-sSTACK_SIZE=131072", "-sINITIAL_MEMORY=1048576",
        "-sEXPORTED_FUNCTIONS=_malloc,_free,_create_plan,_free_plan,_run_stage",
        "-o", str(work / "jitter.wasm"),
    ], env=env, check=True)


def main():
    binary = CORE / "jitter.wasm"
    receipt = KISS / "build.json"
    sources = sorted([
        Path(__file__).resolve(), CORE / "layout.json", CORE / "native.cpp",
        ROOT / "buildtools/emscripten.json", *CORE.glob("*.wgsl"),
        KISS / "kiss_fft.c", *KISS.glob("*.h"),
    ])
    inputs = {p.relative_to(ROOT).as_posix(): digest(p) for p in sources}
    if "--ensure" in sys.argv and receipt.exists() and binary.exists():
        previous = json.loads(receipt.read_text())
        if previous.get("inputs") == inputs and previous.get("sha256") == digest(binary):
            return
    build = ROOT / "out/jitter-build"
    build.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=build) as temporary:
        work = Path(temporary)
        compile_module(work)
        output = work / "jitter.wasm"
        output.chmod(0o644)
        manifest = {"recipe": "python3 build/jitter.py", "inputs": inputs,
                    "bytes": output.stat().st_size, "sha256": digest(output)}
        metadata = work / "build.json"
        metadata.write_text(json.dumps(manifest, indent=2) + "\n")
        output.replace(binary)
        metadata.replace(receipt)


if __name__ == "__main__":
    main()

