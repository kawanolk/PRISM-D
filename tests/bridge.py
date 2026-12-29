"""Run python tests/bridge.py /path/to/blender [path/to/Angelo.exe]."""
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile


BASE = Path(__file__).resolve().parents[1]
FIXTURE = BASE / "tests" / "bridge_fixture.py"
BRIDGE = BASE / "scripts" / "prism_bridge.py"


def test(engine, root):
    def run(script, *args, data=None, error=None):
        proc = subprocess.run(
            [engine, "--background", "--factory-startup", "--disable-autoexec",
             "--python-exit-code", "2", "--python", str(script), "--", *args],
            input=json.dumps(data).encode(), cwd=root, capture_output=True, timeout=90,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        log = (proc.stdout + proc.stderr).decode("utf-8", errors="replace")
        if error:
            assert proc.returncode != 0 and error in log, log
            return None
        assert proc.returncode == 0, log
        for line in log.splitlines():
            if line.startswith(("PRISM_BRIDGE ", "BRIDGE_CHECK ")):
                return json.loads(line.split(" ", 1)[1])
        assert args[0] == "create", log

    def bridge(action, *args, **opts):
        return run(BRIDGE, action, "--project", str(root), "--source", "original.blend",
                   "--glb", "Models/test.glb", *args, **opts)

    (root / "Models").mkdir()
    source = root / "original.blend"
    run(FIXTURE, "create", str(source))
    original = sha256(source.read_bytes()).hexdigest()
    meta = bridge("export")
    assert meta["coordinates"]["sourceToGlb"] == ["x", "z", "-y"]
    glb = root / "Models/test.glb"
    raw = glb.read_bytes()
    assert meta["sourceSha256"] == original and meta["sha256"] == sha256(raw).hexdigest()
    size, = struct.unpack_from("<I", raw, 12)
    header = json.loads(raw[20:20+size])
    primitive = header["meshes"][0]["primitives"][0]
    assert primitive["extras"]["prism"]["objectId"] == "m1"
    assert header["nodes"][0]["matrix"][12:15] == [2, 6, -4]

    def values(name, width=1):
        index = primitive["indices"] if name == "indices" else primitive["attributes"][name]
        accessor = header["accessors"][index]
        start = header["bufferViews"][accessor["bufferView"]]["byteOffset"]
        code = "I" if name == "indices" else "f"
        return list(struct.unpack_from("<" + code * width * accessor["count"], raw, 28 + size + start))

    assert values("_PRISM_FACE") == [0, 0, 0, 0] and values("_PRISM_CORNERS") == [4]*4
    assert values("_PRISM_VERTEX") == [0, 1, 2, 3] and values("_PRISM_NEXT") == [1, 2, 3, 0]
    edges = list(map(int, values("_PRISM_EDGE")))
    positions = values("POSITION", 3)
    assert values("indices") == [0, 1, 2, 0, 2, 3]
    common = {"id": "test.glb", "sha256": meta["sha256"]}
    face = dict(common, slot="A", face={"meshId": "m1", "triangle": 1, "indices": [0, 2, 3]})
    resolved = bridge("resolve", "--input", "-", data=face)["actions"][0]
    assert resolved["index"] == 0 and resolved["quad"] and resolved["vertices"] == [0, 1, 2, 3]
    assert resolved["world"][0] == [0.5, 4, 5.5] and resolved["glbWorld"][0] == [0.5, 5.5, -4]

    def mark(a, b, sharp):
        edge = {"action": "markSharp" if sharp else "markSeam", "mesh": "Collar", "path": [0, 0],
                "triangle": 0, "vertices": [a, b], "positions": [positions[i*3:i*3+3] for i in (a, b)],
                "source": {"objectId": "m1", "sourceSha256": original, "vertices": [a, b],
                           "face": 0, "edge": edges[a] if b == a + 1 else None}}
        return {"tool": "sharp" if sharp else "seam", "anchor": {"panel": "B"}, "edge": edge}

    note = {"panels": [dict(common, letter="B", type="model")], "marks": [mark(0, 1, True), mark(1, 2, False)]}
    (root / "Note.json").write_text(json.dumps(note), encoding="utf8")
    saved = bridge("apply", "--input", "Note.json", "--slot", "B", "--out", "new.blend")
    state = run(FIXTURE, "check", str(root / saved["saved"]))
    assert state["Collar"]["selected"] and not state["Trim"]["selected"], state
    assert state["Collar"]["sharp"] == [edges[0]] and state["Collar"]["seams"] == [edges[1]], state
    assert not state["Trim"]["seams"] and not state["Trim"]["sharp"]

    selected = dict(common, sourceSelection=[{"meshId": "m1", "kind": "face", "index": 0},
                                             {"meshId": "m2", "kind": "vertex", "index": 3}])
    reverse = bridge("apply", "--out", "selected.blend", data=selected)
    assert [item["triangle"] for item in reverse["actions"]] == [0, 1]
    state = run(FIXTURE, "check", str(root / "selected.blend"))
    assert state["Collar"]["faces"] == [0] and state["Trim"]["vertices"] == [3], state
    invalid = deepcopy(note)
    invalid["marks"][0]["edge"]["source"]["edge"] = 999
    bridge("apply", "--out", "invalid.blend", data=invalid, error="Contradictory source IDs")
    assert not (root / "invalid.blend").exists()
    bridge("resolve", data=dict(note, marks=[mark(0, 2, True)]), error="Triangulation diagonal")
    bridge("resolve", data=dict(note, marks=note["marks"] * 2), error="Duplicate selection")
    bridge("resolve", data=dict(note, panels=note["panels"] * 2), error="ambiguous matching panel")
    bridge("resolve", data=dict(face, sha256="0"*64), error="SHA-256 mismatch")
    bridge("apply", "--out", "original.blend", data=face, error="already exists")
    bridge("apply", "--out", "../escape.blend", data=face, error="project-relative")
    bridge("export", error="already exists")
    assert sha256(source.read_bytes()).hexdigest() == original and glb.read_bytes() == raw
    print("Bridge OK:", engine, flush=True)


if __name__ == "__main__":
    if not sys.argv[1:]:
        raise SystemExit(__doc__)
    for binary in sys.argv[1:]:
        with tempfile.TemporaryDirectory(prefix="prism-bridge-") as folder:
            test(str(Path(binary).resolve(strict=True)), Path(folder))
