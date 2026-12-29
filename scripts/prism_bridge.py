"""PRISM-D source topology bridge. Run only inside a disposable background process."""

import argparse
from contextlib import contextmanager, nullcontext
import hashlib
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import unicodedata

import bpy
from mathutils import Matrix
import numpy as np


def require(ok, message):
    if not ok:
        raise ValueError(message)


def project_file(root, name, suffix, *, output=False):
    parts = name.replace("\\", "/").split("/")
    require(name.lower().endswith(suffix), f"Expected {suffix}")
    path = root
    for part in parts:
        require(part and part not in (".", "..") and ":" not in part
                and not part.endswith((" ", ".")), "Expected a project-relative path")
        path /= part
        require(not path.is_symlink() and not path.is_junction(), "Links are not allowed")
    require(path.parent.is_dir() and path.resolve().is_relative_to(root), "Invalid project folder")
    if output:
        require(not path.exists(), "Output already exists")
    else:
        require(path.is_file(), "Input file not found")
    return path


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read_json(stream):
    def unique(items):
        result = dict(items)
        require(len(result) == len(items), "Duplicate JSON field")
        return result

    data = stream.read(8 * 1024 * 1024 + 1)
    require(len(data) <= 8 * 1024 * 1024, "Input exceeds 8 MiB")
    result = json.loads(data.decode("utf-8-sig"), object_pairs_hook=unique)
    require(isinstance(result, dict), "Expected a JSON object")
    return result


@contextmanager
def new_file(path):
    """Publish in the destination directory without overwriting a raced-in file."""
    suffix = ".blend" if path.suffix.lower() == ".blend" else ".tmp"
    with tempfile.NamedTemporaryFile(dir=path.parent, suffix=suffix, delete=False) as temp:
        tmp = Path(temp.name)
    try:
        yield tmp
        os.link(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def values(collection, attr, count=1, dtype=np.float32):
    data = np.empty(len(collection) * count, dtype=dtype)
    collection.foreach_get(attr, data)
    return data.reshape((-1, count)) if count > 1 else data


# Map Blender's Z-up coordinates to PRISM-D's Y-up coordinates.
AXES = Matrix(((1, 0, 0, 0), (0, 0, 1, 0), (0, -1, 0, 0), (0, 0, 0, 1)))


def y_up(coords):
    converted = coords[:, [0, 2, 1]].copy()
    converted[:, 2] *= -1
    return converted


def build_glb(objects, source_hash, binary):
    """Encode one primitive per object. Each GLB vertex is an original face corner."""
    document = {
        "asset": {"version": "2.0", "generator": "PRISM-D topology bridge 1"},
        "scene": 0, "scenes": [{"nodes": list(range(len(objects)))}],
        "nodes": [], "meshes": [], "bufferViews": [], "accessors": [],
        "materials": [{"name": "PRISM-D", "doubleSided": True,
                       "pbrMetallicRoughness": {"metallicFactor": 0, "roughnessFactor": 0.8}}],
    }

    def accessor(data, kind="SCALAR", *, indices=False, bounds=False):
        array = np.ascontiguousarray(data, dtype="<u4" if indices else "<f4")
        require(indices or np.isfinite(array).all(), "Invalid vertex or UV coordinates")
        require(binary.tell() + array.nbytes <= 1 << 30, "GLB exceeds 1 GiB")
        number = len(document["accessors"])
        document["bufferViews"].append({"buffer": 0, "byteOffset": binary.tell(),
                                        "byteLength": array.nbytes, "target": 34963 if indices else 34962})
        entry = {"bufferView": number, "count": len(array), "type": kind,
                 "componentType": 5125 if indices else 5126}
        if bounds:
            entry.update(min=array.min(axis=0).tolist(), max=array.max(axis=0).tolist())
        document["accessors"].append(entry)
        binary.write(memoryview(array).cast("B"))
        return number

    for i, obj in enumerate(objects):
        mesh = obj.data
        # Float32 IDs are exact up to 2**24. Never round an index silently.
        require(max(len(mesh.loops), len(mesh.vertices), len(mesh.edges)) <= 2**24,
                "Mesh exceeds exact index range")
        mesh.calc_loop_triangles()
        vertices = values(mesh.loops, "vertex_index", dtype=np.int32)
        edges = values(mesh.loops, "edge_index", dtype=np.int32)
        count = values(mesh.polygons, "loop_total", dtype=np.int32)
        faces = np.repeat(np.arange(len(count), dtype=np.int32), count)
        following = np.arange(1, len(mesh.loops) + 1, dtype=np.int32)
        ends = np.cumsum(count)
        following[ends - 1] = ends - count
        attributes = {
            "POSITION": accessor(y_up(values(mesh.vertices, "co", 3)[vertices]), "VEC3", bounds=True),
            "NORMAL": accessor(y_up(values(mesh.corner_normals, "vector", 3)), "VEC3"),
            "_PRISM_VERTEX": accessor(vertices), "_PRISM_FACE": accessor(faces),
            "_PRISM_EDGE": accessor(edges), "_PRISM_CORNERS": accessor(count[faces]),
            "_PRISM_NEXT": accessor(following),
        }
        for channel, layer in enumerate(list(mesh.uv_layers)[:4]):
            attributes[f"TEXCOORD_{channel}"] = accessor(values(layer.uv, "vector", 2), "VEC2")
        triangles = values(mesh.loop_triangles, "loops", 3, np.int32)
        index = accessor(triangles.ravel(), indices=True)
        extras = {"prism": {"version": 1, "objectId": f"m{i+1}", "objectName": obj.name,
                            "meshName": mesh.name, "sourceSha256": source_hash}}
        primitive = {"attributes": attributes, "indices": index, "material": 0, "extras": extras}
        document["meshes"].append({"name": mesh.name, "primitives": [primitive], "extras": extras})
        matrix = AXES @ obj.matrix_world @ AXES.transposed()
        rebuilt = Matrix.LocRotScale(*matrix.decompose())
        require(abs(matrix.determinant()) > 1e-12 and
                all(abs(matrix[r][c]-rebuilt[r][c]) < 1e-5 for r in range(4) for c in range(4)),
                "Singular or sheared transform is not supported")
        document["nodes"].append({"name": obj.name, "mesh": i, "extras": extras,
                                  "matrix": [v for col in matrix.col for v in col]})
    length = binary.tell()
    document["buffers"] = [{"byteLength": length}]
    chunk = json.dumps(document, separators=(",", ":"), allow_nan=False).encode("ascii")
    chunk += b" " * (-len(chunk) % 4)
    require(len(chunk) <= 8 * 1024 * 1024, "GLB metadata exceeds 8 MiB")
    yield struct.pack("<4sIII4s", b"glTF", 2, 28 + len(chunk) + length, len(chunk), b"JSON")
    yield chunk
    yield struct.pack("<I4s", length, b"BIN\0")
    binary.seek(0)
    while block := binary.read(1024 * 1024):
        yield block


def transfer(objects, source_hash, glb, export):
    # Recreate the exact expected bytes on resolve/apply. Never trust a model's
    # claimed IDs or follow a URI supplied in an arbitrary GLB.
    digest = hashlib.sha256()
    with tempfile.TemporaryFile() as binary, (new_file(glb) if export else nullcontext()) as tmp:
        with tmp.open("wb") if tmp else nullcontext() as output:
            for block in build_glb(objects, source_hash, binary):
                digest.update(block)
                if output:
                    output.write(block)
    if not export:
        require(sha256(glb) == digest.hexdigest(), "GLB does not match this source and exporter")
    return digest.hexdigest()


def integer(value, upper):
    require(type(value) is int and 0 <= value < upper, "Index out of range")
    return value


def selection(obj, kind, index, action="select"):
    mesh = obj.data
    if kind == "vertex":
        vertex_ids = [integer(index, len(mesh.vertices))]
    elif kind == "edge":
        vertex_ids = list(mesh.edges[integer(index, len(mesh.edges))].vertices)
    elif kind == "face":
        vertex_ids = list(mesh.polygons[integer(index, len(mesh.polygons))].vertices)
    else:
        require(kind == "object" and index is None, "Unsupported selection")
        vertex_ids = []
    require(action == "select" or (kind == "edge" and action in ("markSharp", "markSeam")),
            "Unsupported operation")
    coords = [mesh.vertices[i].co for i in vertex_ids]
    worlds = [obj.matrix_world @ p for p in coords]
    return {"objectName": obj.name, "meshName": mesh.name, "action": action, "kind": kind,
            "index": index, "vertices": vertex_ids, "quad": kind == "face" and len(vertex_ids) == 4,
            "local": [list(p) for p in coords], "world": [list(p) for p in worlds],
            "glbLocal": [[p.x, p.z, -p.y] for p in coords], "glbWorld": [[p.x, p.z, -p.y] for p in worlds]}


def resolve(objects, data, slot, model_id, digest, source_hash):
    actions = []
    seen = set()

    def add(key, kind, index, action="select"):
        require(key in objects, "Unknown mesh ID")
        item = selection(objects[key], kind, index, action)
        signature = key, kind, index, action
        require(signature not in seen, "Duplicate selection or edge instruction")
        seen.add(signature)
        item["objectId"] = key
        actions.append(item)
        return item

    def check_model(panel):
        return panel.get("id") == model_id and panel.get("sha256") == digest

    def triangle(key, index):
        require(key in objects, "Unknown mesh ID")
        tris = objects[key].data.loop_triangles
        return tris[integer(index, len(tris))]

    def check_source(record, key, face, vertices, edge=None):
        if "source" not in record:
            return
        source = record["source"]
        require(isinstance(source, dict) and source.get("objectId") == key
                and source.get("sourceSha256") == source_hash and source.get("face") == face
                and source.get("vertices") == vertices and source.get("edge") == edge,
                "Contradictory source IDs")

    require(sum(key in data for key in ("marks", "face", "sourceSelection")) <= 1,
            "Ambiguous request type")
    if "marks" in data:
        matches = [p for p in data["panels"] if p.get("type", "model") == "model"
                   and check_model(p) and (not slot or slot == p.get("letter"))]
        require(len(matches) == 1, "Missing or ambiguous matching panel. Verify --slot, ID and SHA-256")
        letter = matches[0]["letter"]
        require(letter in list("ABCDEF") and sum(p["letter"] == letter for p in data["panels"]) == 1,
                "Duplicate or missing panel letter")
        for mark in data["marks"]:
            if "edge" not in mark or mark.get("anchor", {}).get("panel") != letter:
                continue
            edge = mark["edge"]
            action = {"sharp": "markSharp", "seam": "markSeam"}.get(mark["tool"])
            require(action and edge["action"] == action, "Inconsistent edge instruction")
            # PRISM-D adds one wrapper group around the single exported glTF scene.
            path = edge["path"]
            require(type(path) is list and len(path) == 2 and path[0] == 0, "Unknown node path")
            key = f"m{integer(path[1], len(objects))+1}"
            require(edge.get("meshId", key) == key and edge.get("instanceId") is None, "Ambiguous mesh")
            mesh = objects[key].data
            tri = triangle(key, edge["triangle"])
            a, b = (integer(v, len(mesh.loops)) for v in edge["vertices"])
            require(a != b and {a, b} <= set(tri.loops), "Edge outside recorded triangle")
            v1, v2 = mesh.loops[a].vertex_index, mesh.loops[b].vertex_index
            coords = y_up(np.array([mesh.vertices[v1].co, mesh.vertices[v2].co]))
            positions = np.asarray(edge["positions"], dtype=float)
            require(positions.shape == (2, 3) and np.allclose(positions, coords, rtol=1e-6, atol=1e-6),
                    "Recorded edge positions differ from source")
            candidates = [loop.edge_index for loop in (mesh.loops[a], mesh.loops[b])
                          if set(mesh.edges[loop.edge_index].vertices) == {v1, v2}]
            require(len(candidates) == 1, "Triangulation diagonal or ambiguous source edge")
            check_source(edge, key, tri.polygon_index, [v1, v2], candidates[0])
            item = add(key, "edge", candidates[0], action)
            item.update(triangle=tri.index, face=tri.polygon_index)
    else:
        require(check_model(data) and (not slot or slot == data.get("slot")), "Model ID, slot or SHA-256 mismatch")
        if "sourceSelection" in data:
            for target in data["sourceSelection"]:
                require(set(target) <= {"meshId", "kind", "index", "action"}, "Unknown action field")
                add(target["meshId"], target["kind"], target["index"], target.get("action", "select"))
            # Map source selections back to a triangle usable by prism_select_parts.
            # Scan each requested object once, even for a list of many vertex IDs.
            for key in {item["objectId"] for item in actions}:
                pending = {}
                for item in actions:
                    if item["objectId"] == key and item["kind"] != "object":
                        pending.setdefault((item["kind"], item["index"]), []).append(item)
                mesh = objects[key].data
                for tri in mesh.loop_triangles:
                    if not pending:
                        break
                    ids = [("face", tri.polygon_index)]
                    ids.extend(("vertex", i) for i in tri.vertices)
                    for loop in tri.loops:
                        edge = mesh.loops[loop].edge_index
                        if ("edge", edge) in pending and set(mesh.edges[edge].vertices) <= set(tri.vertices):
                            ids.append(("edge", edge))
                    for ident in ids:
                        for item in pending.pop(ident, []):
                            item["triangle"] = tri.index
                require(not pending, "Selection contains loose vertices or edges absent from the GLB")
        elif data.get("face") is not None:
            face = data["face"]
            key = face["meshId"]
            tri = triangle(key, face["triangle"])
            require(list(tri.loops) == face["indices"], "Triangle indices mismatch")
            check_source(face, key, tri.polygon_index, list(tri.vertices))
            item = add(key, "face", tri.polygon_index)
            item["triangle"] = tri.index
        else:
            for part in data["selected"]:
                require(part["kind"] == "mesh", "A bundle needs an explicitly picked face")
                add(part["meshId"], "object", None)
    require(actions, "No matching selections or edge instructions")
    return actions


def apply(objects, actions, out):
    targets = {item["objectId"] for item in actions}
    for key in targets:
        obj = objects[key]
        require(obj.data.users == 1 and obj.is_editable and obj.data.is_editable,
                "Shared or read-only meshes cannot be edited")
    for obj in bpy.context.view_layer.objects:
        if obj.select_get():
            obj.select_set(False)
    for key in targets:
        obj = objects[key]
        obj.select_set(True)
        require(obj.select_get(), "Object cannot be selected")
        for collection in (obj.data.vertices, obj.data.edges, obj.data.polygons):
            collection.foreach_set("select", np.zeros(len(collection), dtype=bool))
    for item in actions:
        mesh = objects[item["objectId"]].data
        for i in item["vertices"]:
            mesh.vertices[i].select = True
        if item["kind"] == "face":
            face = mesh.polygons[item["index"]]
            face.select = True
            for i in face.loop_indices:
                mesh.edges[mesh.loops[i].edge_index].select = True
        if item["kind"] == "edge":
            edge = mesh.edges[item["index"]]
            edge.select = True
            if item["action"] == "markSharp":
                edge.use_edge_sharp = True
            elif item["action"] == "markSeam":
                edge.use_seam = True
    bpy.context.view_layer.objects.active = objects[actions[0]["objectId"]]
    for key in targets:
        objects[key].data.update()
    # Remap relative references against the destination's actual directory.
    bpy.context.preferences.filepaths.save_version = 0
    with new_file(out) as tmp:
        result = bpy.ops.wm.save_as_mainfile(filepath=str(tmp), copy=True, check_existing=False, relative_remap=True)
        require(result == {"FINISHED"} and tmp.stat().st_size, "Could not save the new project")


def run(argv):
    require(bpy.app.background and not bpy.context.preferences.filepaths.use_scripts_auto_execute,
            "Use --background --factory-startup --disable-autoexec")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("export", "resolve", "apply"))
    for name in ("project", "source", "glb"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--slot", choices=list("ABCDEF"))
    parser.add_argument("--input", default="-")
    parser.add_argument("--out")
    args = parser.parse_args(argv)
    root = Path(args.project).resolve(strict=True)
    require(root.is_dir(), "Expected an existing project directory")
    source = project_file(root, args.source, ".blend")
    export = args.operation == "export"
    glb = project_file(root, args.glb, ".glb", output=export)
    direct = False
    if (root / "Project.json").exists():
        with project_file(root, "Project.json", ".json").open("rb") as stream:
            direct = read_json(stream).get("direct") is True
    model_id = unicodedata.normalize("NFC", glb.relative_to(root if direct else root / "Models").as_posix())
    require(bool(args.out) == (args.operation == "apply"), "Only apply requires --out")
    if args.out:
        out = project_file(root, args.out, ".blend", output=True)
    if not export:
        if args.input == "-":
            data = read_json(sys.stdin.buffer)
        else:
            with project_file(root, args.input, ".json").open("rb") as stream:
                data = read_json(stream)
    source_hash = sha256(source)
    opened = bpy.ops.wm.open_mainfile(filepath=str(source), load_ui=False, use_scripts=False)
    require(opened == {"FINISHED"} and sha256(source) == source_hash, "Source changed while opening")
    require(not bpy.data.libraries, "Linked libraries are not supported")
    models = sorted((o for o in bpy.context.view_layer.objects
                     if o.type == "MESH" and o.visible_get() and o.data.polygons), key=lambda o: o.name)
    require(models and bpy.context.mode == "OBJECT", "Save in object mode with visible meshes")
    objects = {f"m{i+1}": obj for i, obj in enumerate(models)}
    digest = transfer(models, source_hash, glb, export)
    units = bpy.context.scene.unit_settings
    response = {
        "id": model_id, "sha256": digest, "sourceSha256": source_hash,
        "coordinates": {
            "local": "Blender/Angelo mesh local, Z up",
            "world": "Blender/Angelo scene world, Z up",
            "glbLocal": "PRISM-D mesh local, Y up",
            "glbWorld": "PRISM-D model world before viewer normalization, Y up",
            "sourceToGlb": ["x", "z", "-y"],
            "units": "source scene units", "unitSystem": units.system, "scaleLength": units.scale_length,
        },
    }
    if export:
        response["objects"] = [{"objectId": key, "objectName": obj.name, "meshName": obj.data.name}
                               for key, obj in objects.items()]
    else:
        response["actions"] = resolve(objects, data, args.slot, model_id, digest, source_hash)
        if args.out:
            apply(objects, response["actions"], out)
            response["saved"] = args.out
    return response


if __name__ == "__main__":
    print("PRISM_BRIDGE " + json.dumps(run(sys.argv[sys.argv.index("--") + 1:]), allow_nan=False), flush=True)
