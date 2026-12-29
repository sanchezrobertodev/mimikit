"""Mimikit's fixed preview driver. Invoked only in a private staging folder."""
from pathlib import Path

import bpy
from mathutils import Vector

base = Path(__file__).resolve().parent


def stop(reason):
    (base / "reason.txt").write_text(reason, encoding="ascii")
    raise RuntimeError(reason)


if not (4, 2) <= bpy.app.version[:2] < (6, 0):
    stop("unsupported")

# Keep the loaded scene's own camera, compositor, render settings, scripts
# and paths out of the new scene. Never save changes to the input.
bpy.ops.wm.open_mainfile(
    filepath=str(base / "input.blend"), load_ui=False, use_scripts=False
)
source = bpy.context.scene
# A collection or mesh can be linked along several paths. One renderable
# path from this scene suffices, even if another parent is hidden.
pending = [source.collection]
visited = set()
visible = set()
while pending:
    group = pending.pop()
    if group in visited or group.hide_render:
        continue
    visited.add(group)
    visible.update(group.objects)
    pending.extend(group.children)

scene = bpy.data.scenes.new("Mimikit preview")
lo = Vector((float("inf"),) * 3)
hi = Vector((-float("inf"),) * 3)
vertices = objects = 0
for obj in source.objects:
    if obj not in visible or obj.type != "MESH" or obj.hide_render or not obj.data.vertices:
        continue
    objects += 1
    vertices += len(obj.data.vertices)
    if objects > 5000 or vertices > 5000000:
        stop("large")
    item = bpy.data.objects.new("Geometry", obj.data)
    scene.collection.objects.link(item)
    item.matrix_world = obj.matrix_world
    for corner in obj.bound_box:
        point = item.matrix_world @ Vector(corner)
        for axis in range(3):
            lo[axis] = min(lo[axis], point[axis])
            hi[axis] = max(hi[axis], point[axis])
if not objects:
    stop("empty")

center = (lo + hi) * 0.5
span = max((hi - lo).length, 0.01)
camera = bpy.data.cameras.new("Preview camera")
camera.type = "ORTHO"
camera.ortho_scale = span * 1.1
camera.clip_start = span * 0.001
camera.clip_end = span * 10
scene.camera = bpy.data.objects.new("Preview camera", camera)
scene.collection.objects.link(scene.camera)
scene.camera.location = center + Vector((1.6, -2.3, 1.4)) * span
scene.camera.rotation_euler = (center - scene.camera.location).to_track_quat("-Z", "Y").to_euler()

render = scene.render
render.engine = "BLENDER_WORKBENCH"
render.resolution_x = render.resolution_y = 768
render.resolution_percentage = 100
render.film_transparent = True
render.use_compositing = False
render.use_sequencer = False
render.image_settings.file_format = "PNG"
render.image_settings.color_mode = "RGBA"
render.filepath = str(base / "preview.png")
scene.display.shading.color_type = "SINGLE"
scene.display.shading.single_color = (0.62, 0.68, 0.65)
scene.display.shading.light = "STUDIO"
scene.display.shading.show_cavity = True
bpy.ops.render.render(write_still=True, scene=scene.name)
