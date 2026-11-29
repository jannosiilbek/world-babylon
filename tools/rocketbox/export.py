# Builds GLBs for the world from Microsoft Rocketbox (MIT) FBX sources:
#   apps/world/public/models/<avatar>.glb          skinned avatar, no animations
#   apps/world/public/models/anims/<clip>.glb      one mocap clip on its own skeleton
# Clips keep their own rest pose (static vs xy Rocketbox sets differ), so they are
# retargeted at runtime by bone name instead of copying Blender actions across rigs.
# Run: blender -b -P tools/rocketbox/export.py -- Male_Adult_01
import bpy, sys, os

ROOT = os.path.dirname(os.path.abspath(__file__))
avatar = sys.argv[sys.argv.index("--") + 1] if "--" in sys.argv else "Male_Adult_01"
src = os.path.join(ROOT, "src")
out_dir = os.path.join(ROOT, "..", "..", "apps", "world", "public", "models")

# name in the app -> Rocketbox clip
CLIPS = {
    "idle": "m_idle_neutral_01",
    "idle_b": "m_idle_neutral_03",
    "idle_c": "m_idle_neutral_05",
    "look_around": "m_idle_look_around_01",
    "walk": "m_walk_neutral_01",
    "run": "m_run_neutral_01",
    "walk_start": "m_walk_start",
    "walk_stop": "m_walk_stop",
    "run_start": "m_run_start",
    "run_stop": "m_run_stop",
    "walk_to_run": "m_walk_to_run",
    "run_to_walk": "m_run_to_walk",
    "turn_left_90": "m_turn_left_90",
    "turn_right_90": "m_turn_right_90",
    "turn_left_180": "m_turn_left_180",
    "turn_right_180": "m_turn_right_180",
    "wave": "m_wave_01",
}
OPTS = dict(use_anim=True, ignore_leaf_bones=True, automatic_bone_orientation=False, global_scale=1.0)
GLTF = dict(export_format="GLB", export_apply=False, export_yup=True)


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


# avatar
reset()
bpy.ops.import_scene.fbx(filepath=os.path.join(src, avatar, f"{avatar}.fbx"), **{**OPTS, "use_anim": False})
for img in bpy.data.images:  # 4K TGA -> 2K WebP
    if img.size[0] > 2048:
        img.scale(2048, 2048)
os.makedirs(os.path.join(out_dir, "anims"), exist_ok=True)
path = os.path.join(out_dir, f"{avatar}.glb")
bpy.ops.export_scene.gltf(filepath=path, export_animations=False, export_image_format="WEBP", export_image_quality=85, **GLTF)
print("WROTE", path, os.path.getsize(path))

# clips
meta = {}
for name, clip in CLIPS.items():
    reset()
    bpy.ops.import_scene.fbx(filepath=os.path.join(src, "anims", f"{clip}.fbx"), **OPTS)
    for o in list(bpy.data.objects):
        if o.type not in ("ARMATURE",):
            bpy.data.objects.remove(o, do_unlink=True)
    arm = next(o for o in bpy.data.objects if o.type == "ARMATURE")
    action = arm.animation_data.action
    action.name = name
    # gait phase (0..1) where the left foot is furthest ahead of the right; glTF +Z = Blender -Y
    f0, f1 = int(action.frame_range[0]), int(action.frame_range[1])
    best, best_f = -1e9, f0
    for f in range(f0, f1 + 1):
        bpy.context.scene.frame_set(f)
        l = arm.matrix_world @ arm.pose.bones["Bip01 L Foot"].head
        r = arm.matrix_world @ arm.pose.bones["Bip01 R Foot"].head
        if -(l.y - r.y) > best:
            best, best_f = -(l.y - r.y), f
    meta[name] = {"leftForwardPhase": (best_f - f0) / max(1, f1 - f0)}
    path = os.path.join(out_dir, "anims", f"{name}.glb")
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_animations=True,
        export_animation_mode="ACTIVE_ACTIONS",
        export_force_sampling=True,
        export_optimize_animation_size=True,
        **GLTF,
    )
    print("WROTE", path, os.path.getsize(path))

import json
with open(os.path.join(out_dir, "anims", "meta.json"), "w") as fh:
    json.dump(meta, fh, indent=1)
print("META", meta)
