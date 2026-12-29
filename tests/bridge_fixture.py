"""Runs only in a disposable Blender/Angelo background process."""
import json
from pathlib import Path
import sys

import bpy


assert bpy.app.background and not bpy.context.preferences.filepaths.use_scripts_auto_execute
action, filename = sys.argv[sys.argv.index("--") + 1:]
target = Path(filename)

if action == "create":
    assert not target.exists()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    mesh = bpy.data.meshes.new("襟 元四角")
    mesh.from_pydata([(-1, 0, -1), (1, 0, -1), (1, 0, 1), (-1, 0, 1)], [], [(0, 1, 2, 3)])
    mesh.update()
    obj = bpy.data.objects.new("Collar", mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = (2, 4, 6)
    obj.scale = (1.5, 2, .5)
    uv = mesh.uv_layers.new()
    for loop, point in zip(uv.uv, [(0, 0), (1, 0), (1, 1), (0, 1)]):
        loop.vector = point
    for e in mesh.edges:
        e.use_seam = e.use_edge_sharp = False
    second = bpy.data.objects.new("Trim", mesh.copy())
    second.location = (5, 4, 6)
    bpy.context.scene.collection.objects.link(second)
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    assert bpy.ops.wm.save_as_mainfile(filepath=str(target), copy=True) == {"FINISHED"}
else:
    assert action == "check"
    bpy.ops.wm.open_mainfile(filepath=str(target), load_ui=False, use_scripts=False)
    result = {}
    for obj in bpy.context.scene.objects:
        mesh = obj.data
        result[obj.name] = {
            "selected": obj.select_get(),
            "vertices": [v.index for v in mesh.vertices if v.select],
            "faces": [f.index for f in mesh.polygons if f.select],
            "edges": [e.index for e in mesh.edges if e.select],
            "seams": [e.index for e in mesh.edges if e.use_seam],
            "sharp": [e.index for e in mesh.edges if e.use_edge_sharp],
        }
    print("BRIDGE_CHECK " + json.dumps(result), flush=True)
