"""Generate vibrant low-poly 3D .glb assets for Penguin Grenade Blitz.

Models exported to assets/models/:
  - penguin.glb   (articulated tough goggled penguin with HeadPivot, LeftFlipperPivot, RightFlipperPivot)
  - orca.glb      (articulated marauding low-poly orca with TailPivot)
  - grenade.glb   (chunky cartoon snow-grenade with frosty facets, red stripes, glowing fuse)
  - ice_props.glb (glacier icebergs, chunky floating ice floes, snow-grenade crate)
"""
import math
import os
import bpy
import bmesh
from mathutils import Vector, Matrix, Euler

OUT_DIR = "/workspace/assets/models"
os.makedirs(OUT_DIR, exist_ok=True)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def make_mat(name, base_color, roughness=0.45, metallic=0.0, emission=None, emission_strength=0.0):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (*base_color, 1.0)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if emission is not None and emission_strength > 0.0:
        bsdf.inputs["Emission Color"].default_value = (*emission, 1.0)
        bsdf.inputs["Emission Strength"].default_value = emission_strength

    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def bake_ao_vertex_colors(obj, bottom_dark=0.68, top_light=1.08):
    """Bake height + normal-based ambient occlusion into COLOR_0 and generate UVs."""
    mesh = obj.data
    if not mesh.polygons:
        return
    # Ensure UV layer exists
    if not mesh.uv_layers:
        mesh.uv_layers.new(name="UVMap")
    uv_layer = mesh.uv_layers.active.data

    # Compute local bounds
    zs = [v.co.z for v in mesh.vertices]
    min_z = min(zs)
    max_z = max(zs)
    span_z = max(max_z - min_z, 1e-4)

    # Box-project simple clean UVs so TEXCOORD_0 is always present
    for poly in mesh.polygons:
        n = poly.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop_idx in poly.loop_indices:
            v = mesh.vertices[mesh.loops[loop_idx].vertex_index].co
            if az >= ax and az >= ay:
                uv_layer[loop_idx].uv = (v.x * 0.5 + 0.5, v.y * 0.5 + 0.5)
            elif ax >= ay:
                uv_layer[loop_idx].uv = (v.y * 0.5 + 0.5, v.z * 0.5 + 0.5)
            else:
                uv_layer[loop_idx].uv = (v.x * 0.5 + 0.5, v.z * 0.5 + 0.5)

    # Vertex color AO
    if not mesh.color_attributes:
        mesh.color_attributes.new(name="Col", type="BYTE_COLOR", domain="CORNER")
    col_attr = mesh.color_attributes["Col"]
    for poly in mesh.polygons:
        up_factor = 0.5 + 0.5 * poly.normal.z  # 0 facing down, 1 facing up
        for loop_idx in poly.loop_indices:
            v = mesh.vertices[mesh.loops[loop_idx].vertex_index].co
            h_factor = (v.co.z - min_z) / span_z if hasattr(v, "co") else (v.z - min_z) / span_z
            shade = bottom_dark + (top_light - bottom_dark) * (0.55 * h_factor + 0.45 * up_factor)
            shade = max(0.45, min(1.15, shade))
            # Slight cool tint in shadows
            col_attr.data[loop_idx].color = (shade * 0.96, shade * 0.99, min(1.0, shade * 1.03), 1.0)


def set_flat_shading(obj):
    for poly in obj.data.polygons:
        poly.use_smooth = False


def create_mesh_from_bmesh(name, bm, mat):
    mesh = bpy.data.meshes.new(name)
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(mat)
    set_flat_shading(obj)
    bake_ao_vertex_colors(obj)
    return obj


def join_objects(objs, name):
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.join()
    res = bpy.context.view_layer.objects.active
    res.name = name
    return res


def add_icosphere(bm, radius, subdivisions=2, scale=(1, 1, 1), offset=(0, 0, 0)):
    ret = bmesh.ops.create_icosphere(bm, subdivisions=subdivisions, radius=radius)
    verts = ret["verts"]
    mat = Matrix.Translation(offset) @ Matrix.Diagonal((scale[0], scale[1], scale[2], 1.0))
    bmesh.ops.transform(bm, matrix=mat, verts=verts)
    return verts


def add_cone(bm, radius1, radius2, depth, segments=8, offset=(0, 0, 0), rot=(0, 0, 0), scale=(1, 1, 1)):
    ret = bmesh.ops.create_cone(
        bm, cap_ends=True, cap_tris=False, segments=segments,
        radius1=radius1, radius2=radius2, depth=depth
    )
    verts = ret["verts"]
    mat = (
        Matrix.Translation(offset)
        @ Euler(rot, "XYZ").to_matrix().to_4x4()
        @ Matrix.Diagonal((scale[0], scale[1], scale[2], 1.0))
    )
    bmesh.ops.transform(bm, matrix=mat, verts=verts)
    return verts


def add_cube(bm, size=1.0, scale=(1, 1, 1), offset=(0, 0, 0), rot=(0, 0, 0)):
    ret = bmesh.ops.create_cube(bm, size=size)
    verts = ret["verts"]
    mat = (
        Matrix.Translation(offset)
        @ Euler(rot, "XYZ").to_matrix().to_4x4()
        @ Matrix.Diagonal((scale[0], scale[1], scale[2], 1.0))
    )
    bmesh.ops.transform(bm, matrix=mat, verts=verts)
    return verts


def export_glb(filepath):
    bpy.ops.export_scene.gltf(
        filepath=filepath,
        export_format="GLB",
        export_lights=False,
        export_cameras=False,
        export_materials="EXPORT",
        export_vertex_color="ACTIVE",
        export_texcoords=True,
        export_normals=True,
        export_apply=True,
    )
    print(f"Exported {filepath}")


# ==============================================================================
# 1. PENGUIN (Articulated tough goggled cartoon penguin, facing +Y in Blender -> -Z/+Z in glTF)
# Note: Blender +Y maps to -Z in Three.js glTF! So facing -Z (away from camera, looking over water)
# means building the penguin facing +Y in Blender!
# ==============================================================================
def build_penguin():
    clear_scene()

    m_navy = make_mat("PenguinNavy", (0.06, 0.09, 0.16), roughness=0.52)
    m_white = make_mat("PenguinWhite", (0.94, 0.96, 0.99), roughness=0.45)
    m_orange = make_mat("PenguinOrange", (0.96, 0.48, 0.05), roughness=0.38)
    m_bandana = make_mat("PenguinScarf", (0.92, 0.14, 0.18), roughness=0.55)
    m_brass = make_mat("GoggleBrass", (0.85, 0.62, 0.18), roughness=0.28, metallic=0.75)
    m_lens = make_mat("GoggleLens", (0.12, 0.88, 0.98), roughness=0.12, metallic=0.1,
                      emission=(0.15, 0.9, 1.0), emission_strength=0.85)
    m_strap = make_mat("GoggleStrap", (0.22, 0.14, 0.1), roughness=0.65)
    m_eye = make_mat("EyeDark", (0.03, 0.03, 0.05), roughness=0.15)

    root = bpy.data.objects.new("PenguinRoot", None)
    bpy.context.collection.objects.link(root)

    # --- BODY PARTS ---
    body_parts = []

    # Main chunky torso (pebble/pear shaped low-poly)
    bm = bmesh.new()
    verts = add_icosphere(bm, 0.56, subdivisions=2, scale=(1.0, 0.92, 1.18), offset=(0, 0, 0.72))
    for v in verts:
        # Slightly broader hips, tapered shoulders
        if v.co.z < 0.72:
            v.co.x *= 1.08
            v.co.y *= 1.05
        else:
            v.co.x *= 0.92
    body_parts.append(create_mesh_from_bmesh("Torso", bm, m_navy))

    # Crisp white belly patch (protruding slightly toward +Y front)
    bm = bmesh.new()
    add_icosphere(bm, 0.46, subdivisions=2, scale=(0.86, 0.62, 1.12), offset=(0, 0.24, 0.68))
    body_parts.append(create_mesh_from_bmesh("Belly", bm, m_white))

    # Cute stubby tail sticking out -Y (back, visible to third-person camera!)
    bm = bmesh.new()
    add_cone(bm, 0.18, 0.04, 0.34, segments=6, offset=(0, -0.52, 0.34), rot=(math.radians(-62), 0, 0))
    body_parts.append(create_mesh_from_bmesh("Tail", bm, m_navy))

    # Tough red scarf / collar around neck
    bm = bmesh.new()
    add_cone(bm, 0.44, 0.40, 0.18, segments=10, offset=(0, 0.02, 1.24))
    # Scarf tails fluttering behind (-Y) so they look awesome from third-person!
    add_cube(bm, size=1.0, scale=(0.14, 0.36, 0.05), offset=(-0.12, -0.44, 1.16), rot=(math.radians(-24), 0, math.radians(16)))
    add_cube(bm, size=1.0, scale=(0.12, 0.28, 0.05), offset=(0.06, -0.42, 1.13), rot=(math.radians(-30), 0, math.radians(-12)))
    body_parts.append(create_mesh_from_bmesh("Scarf", bm, m_bandana))

    # Chunky orange webbed feet grounded strictly at z = 0
    for side in (-1, 1):
        bm = bmesh.new()
        add_cube(bm, size=1.0, scale=(0.26, 0.42, 0.11), offset=(side * 0.23, 0.10, 0.055), rot=(0, 0, side * math.radians(-10)))
        # Toes
        for t in (-1, 0, 1):
            add_cone(bm, 0.055, 0.02, 0.16, segments=5,
                     offset=(side * 0.23 + t * 0.08, 0.32, 0.045),
                     rot=(math.radians(90), 0, side * math.radians(-10) + t * 0.15))
        body_parts.append(create_mesh_from_bmesh(f"Foot_{side}", bm, m_orange))

    body_mesh = join_objects(body_parts, "PenguinBody")
    body_mesh.parent = root

    # --- HEAD PIVOT (at neck joint z = 1.28) ---
    head_pivot = bpy.data.objects.new("HeadPivot", None)
    bpy.context.collection.objects.link(head_pivot)
    head_pivot.location = (0, 0.02, 1.28)
    head_pivot.parent = root

    head_parts = []
    # Chunky head
    bm = bmesh.new()
    add_icosphere(bm, 0.39, subdivisions=2, scale=(1.04, 0.98, 0.95), offset=(0, 0, 0.26))
    # Feather tuft on top
    add_cone(bm, 0.08, 0.01, 0.22, segments=5, offset=(0, -0.02, 0.66), rot=(math.radians(-22), 0, 0))
    add_cone(bm, 0.06, 0.01, 0.16, segments=5, offset=(0.06, -0.05, 0.63), rot=(math.radians(-30), math.radians(15), 0))
    head_parts.append(create_mesh_from_bmesh("HeadMain", bm, m_navy))

    # White cheek mask
    bm = bmesh.new()
    add_icosphere(bm, 0.28, subdivisions=2, scale=(1.08, 0.6, 0.78), offset=(0, 0.18, 0.18))
    head_parts.append(create_mesh_from_bmesh("Cheeks", bm, m_white))

    # Strong orange beak pointing +Y
    bm = bmesh.new()
    add_cone(bm, 0.14, 0.02, 0.30, segments=6, offset=(0, 0.44, 0.16), rot=(math.radians(-84), 0, 0), scale=(1.2, 0.8, 1.0))
    head_parts.append(create_mesh_from_bmesh("Beak", bm, m_orange))

    # Aviator Goggle strap around head
    bm = bmesh.new()
    add_cone(bm, 0.42, 0.42, 0.11, segments=12, offset=(0, -0.01, 0.34))
    head_parts.append(create_mesh_from_bmesh("Strap", bm, m_strap))

    # Brass goggle rims + glowing cyan lenses
    for side in (-1, 1):
        bm = bmesh.new()
        add_cone(bm, 0.15, 0.15, 0.12, segments=10, offset=(side * 0.16, 0.36, 0.34), rot=(math.radians(90), 0, side * math.radians(-12)))
        head_parts.append(create_mesh_from_bmesh(f"GoggleRim_{side}", bm, m_brass))

        bm = bmesh.new()
        add_icosphere(bm, 0.115, subdivisions=1, scale=(1.0, 0.55, 1.0), offset=(side * 0.16, 0.40, 0.34))
        head_parts.append(create_mesh_from_bmesh(f"GoggleLens_{side}", bm, m_lens))

    # Determined brow ridge
    bm = bmesh.new()
    add_cube(bm, size=1.0, scale=(0.46, 0.12, 0.06), offset=(0, 0.38, 0.47), rot=(math.radians(12), 0, 0))
    head_parts.append(create_mesh_from_bmesh("Brow", bm, m_eye))

    head_mesh = join_objects(head_parts, "PenguinHead")
    head_mesh.parent = head_pivot

    # --- LEFT FLIPPER PIVOT (shoulder at x = -0.43, z = 1.04) ---
    left_pivot = bpy.data.objects.new("LeftFlipperPivot", None)
    bpy.context.collection.objects.link(left_pivot)
    left_pivot.location = (-0.43, 0.0, 1.04)
    left_pivot.parent = root

    bm = bmesh.new()
    add_icosphere(bm, 0.16, subdivisions=2, scale=(0.58, 1.15, 2.55), offset=(-0.05, 0.02, -0.30))
    left_flipper = create_mesh_from_bmesh("LeftFlipper", bm, m_navy)
    left_flipper.parent = left_pivot

    # --- RIGHT FLIPPER PIVOT (throwing arm, shoulder at x = 0.43, z = 1.04) ---
    right_pivot = bpy.data.objects.new("RightFlipperPivot", None)
    bpy.context.collection.objects.link(right_pivot)
    right_pivot.location = (0.43, 0.0, 1.04)
    right_pivot.parent = root

    bm = bmesh.new()
    add_icosphere(bm, 0.16, subdivisions=2, scale=(0.58, 1.15, 2.55), offset=(0.05, 0.02, -0.30))
    right_flipper = create_mesh_from_bmesh("RightFlipper", bm, m_navy)
    right_flipper.parent = right_pivot

    # Hand mount empty at tip of right flipper
    hand_mount = bpy.data.objects.new("GrenadeMount", None)
    bpy.context.collection.objects.link(hand_mount)
    hand_mount.location = (0.10, 0.12, -0.64)
    hand_mount.parent = right_pivot

    export_glb(os.path.join(OUT_DIR, "penguin.glb"))


# ==============================================================================
# 2. ORCA (Marauding low-poly killer whale with TailPivot, facing +Y in Blender -> -Z in Three.js)
# ==============================================================================
def build_orca():
    clear_scene()

    m_black = make_mat("OrcaBlack", (0.05, 0.06, 0.09), roughness=0.22, metallic=0.05)
    m_white = make_mat("OrcaWhite", (0.95, 0.97, 1.0), roughness=0.26)
    m_saddle = make_mat("OrcaSaddle", (0.58, 0.66, 0.74), roughness=0.30)
    m_mouth = make_mat("OrcaMouth", (0.85, 0.22, 0.28), roughness=0.45)

    root = bpy.data.objects.new("OrcaRoot", None)
    bpy.context.collection.objects.link(root)

    body_parts = []
    # Main sleek torpedo body (centered around z = 0.65 so min_z >= 0)
    bm = bmesh.new()
    verts = add_icosphere(bm, 0.72, subdivisions=2, scale=(0.82, 2.25, 0.88), offset=(0, 0.2, 0.66))
    for v in verts:
        # Taper snout (+Y) and tail base (-Y)
        if v.co.y > 0.4:
            t = min(1.0, (v.co.y - 0.4) / 1.4)
            v.co.x *= (1.0 - 0.32 * t)
            v.co.z = 0.66 + (v.co.z - 0.66) * (1.0 - 0.28 * t)
        elif v.co.y < -0.4:
            t = min(1.0, (-0.4 - v.co.y) / 1.3)
            v.co.x *= (1.0 - 0.52 * t)
            v.co.z = 0.66 + (v.co.z - 0.66) * (1.0 - 0.42 * t)
    body_parts.append(create_mesh_from_bmesh("OrcaTorso", bm, m_black))

    # White underbelly
    bm = bmesh.new()
    add_icosphere(bm, 0.56, subdivisions=2, scale=(0.78, 1.95, 0.52), offset=(0, 0.30, 0.34))
    body_parts.append(create_mesh_from_bmesh("OrcaBelly", bm, m_white))

    # Iconic white eye patches (both sides)
    for side in (-1, 1):
        bm = bmesh.new()
        add_icosphere(bm, 0.16, subdivisions=1, scale=(0.45, 1.65, 0.75),
                      offset=(side * 0.44, 0.98, 0.80))
        body_parts.append(create_mesh_from_bmesh(f"EyePatch_{side}", bm, m_white))

    # Grey saddle patch behind dorsal fin
    bm = bmesh.new()
    add_icosphere(bm, 0.36, subdivisions=1, scale=(0.95, 0.9, 0.55), offset=(0, -0.35, 1.06))
    body_parts.append(create_mesh_from_bmesh("SaddlePatch", bm, m_saddle))

    # Tall iconic low-poly dorsal fin!
    bm = bmesh.new()
    add_cone(bm, 0.36, 0.04, 1.15, segments=5, offset=(0, -0.05, 1.56),
             rot=(math.radians(-18), 0, 0), scale=(0.24, 1.0, 1.0))
    body_parts.append(create_mesh_from_bmesh("DorsalFin", bm, m_black))

    # Broad paddle pectoral fins
    for side in (-1, 1):
        bm = bmesh.new()
        add_icosphere(bm, 0.24, subdivisions=1, scale=(2.1, 1.15, 0.22),
                      offset=(side * 0.78, 0.45, 0.44))
        body_parts.append(create_mesh_from_bmesh(f"PecFin_{side}", bm, m_black))

    # Mischievous grin accent under snout
    bm = bmesh.new()
    add_cube(bm, size=1.0, scale=(0.48, 0.32, 0.08), offset=(0, 1.46, 0.44), rot=(math.radians(10), 0, 0))
    body_parts.append(create_mesh_from_bmesh("Grin", bm, m_mouth))

    body_mesh = join_objects(body_parts, "OrcaBody")
    body_mesh.parent = root

    # --- TAIL PIVOT (at y = -1.25, z = 0.62) ---
    tail_pivot = bpy.data.objects.new("TailPivot", None)
    bpy.context.collection.objects.link(tail_pivot)
    tail_pivot.location = (0, -1.25, 0.62)
    tail_pivot.parent = root

    tail_parts = []
    # Tail stalk
    bm = bmesh.new()
    add_cone(bm, 0.32, 0.14, 0.85, segments=6, offset=(0, -0.38, 0.0), rot=(math.radians(90), 0, 0))
    tail_parts.append(create_mesh_from_bmesh("TailStalk", bm, m_black))

    # Broad horizontal tail flukes
    for side in (-1, 1):
        bm = bmesh.new()
        add_icosphere(bm, 0.26, subdivisions=1, scale=(2.35, 1.05, 0.18),
                      offset=(side * 0.44, -0.82, 0.0))
        tail_parts.append(create_mesh_from_bmesh(f"Fluke_{side}", bm, m_black))

    tail_mesh = join_objects(tail_parts, "OrcaTail")
    tail_mesh.parent = tail_pivot

    export_glb(os.path.join(OUT_DIR, "orca.glb"))


# ==============================================================================
# 3. SNOW-GRENADE (Chunky low-poly explosive snow-grenade)
# ==============================================================================
def build_grenade():
    clear_scene()

    m_ice = make_mat("SnowShell", (0.82, 0.95, 1.0), roughness=0.25)
    m_stripe = make_mat("BlastRed", (0.98, 0.20, 0.12), roughness=0.35,
                        emission=(1.0, 0.25, 0.08), emission_strength=0.45)
    m_metal = make_mat("CapMetal", (0.28, 0.33, 0.42), roughness=0.32, metallic=0.8)
    m_glow = make_mat("FuseGlow", (1.0, 0.78, 0.15), roughness=0.2,
                      emission=(1.0, 0.72, 0.1), emission_strength=2.2)

    parts = []
    # Chunky faceted snowball-grenade core (grounded at z = 0, radius 0.32 -> center z = 0.32)
    bm = bmesh.new()
    add_icosphere(bm, 0.32, subdivisions=1, scale=(1.0, 1.0, 1.06), offset=(0, 0, 0.34))
    parts.append(create_mesh_from_bmesh("GrenadeShell", bm, m_ice))

    # Equatorial red danger band
    bm = bmesh.new()
    add_cone(bm, 0.345, 0.345, 0.11, segments=8, offset=(0, 0, 0.34))
    parts.append(create_mesh_from_bmesh("DangerBand", bm, m_stripe))

    # Metallic top fuse collar & lever
    bm = bmesh.new()
    add_cone(bm, 0.14, 0.12, 0.14, segments=8, offset=(0, 0, 0.68))
    add_cube(bm, size=1.0, scale=(0.06, 0.24, 0.26), offset=(0, -0.18, 0.56), rot=(math.radians(24), 0, 0))
    parts.append(create_mesh_from_bmesh("Cap", bm, m_metal))

    # Glowing fuse spark tip
    bm = bmesh.new()
    add_icosphere(bm, 0.09, subdivisions=1, offset=(0, 0, 0.79))
    parts.append(create_mesh_from_bmesh("SparkTip", bm, m_glow))

    join_objects(parts, "SnowGrenade")
    export_glb(os.path.join(OUT_DIR, "grenade.glb"))


# ==============================================================================
# 4. ICE PROPS PACK (Iceberg, IceFloe, GrenadeCrate)
# ==============================================================================
def build_ice_props():
    clear_scene()

    m_snow = make_mat("SnowCap", (0.94, 0.98, 1.0), roughness=0.55)
    m_ice_light = make_mat("IceLight", (0.58, 0.88, 0.98), roughness=0.22)
    m_ice_deep = make_mat("IceDeep", (0.24, 0.64, 0.86), roughness=0.26)
    m_wood = make_mat("CrateWood", (0.62, 0.38, 0.18), roughness=0.72)
    m_band = make_mat("CrateBand", (0.26, 0.30, 0.36), roughness=0.40, metallic=0.6)

    # --- Prop 1: Jagged Low-Poly Iceberg (grounded at z = 0) ---
    berg_parts = []
    bm = bmesh.new()
    verts = add_cone(bm, 4.2, 0.6, 5.2, segments=7, offset=(0, 0, 2.6))
    for v in verts:
        if v.co.z > 0.2:
            v.co.x += math.sin(v.co.y * 0.9 + v.co.z) * 0.45
            v.co.y += math.cos(v.co.x * 0.8) * 0.35
    berg_parts.append(create_mesh_from_bmesh("BergMain", bm, m_ice_light))

    bm = bmesh.new()
    add_cone(bm, 2.8, 0.3, 3.6, segments=6, offset=(2.2, 0.8, 1.8), rot=(0, math.radians(8), 0.4))
    berg_parts.append(create_mesh_from_bmesh("BergSide", bm, m_ice_deep))

    bm = bmesh.new()
    add_cone(bm, 2.2, 0.2, 2.4, segments=6, offset=(-1.9, -0.9, 1.2), rot=(0, math.radians(-10), -0.3))
    berg_parts.append(create_mesh_from_bmesh("BergSnow", bm, m_snow))

    berg = join_objects(berg_parts, "Iceberg")
    berg.location = (0, 0, 0)

    # --- Prop 2: Chunky Floating Ice Floe (grounded at z = 0) ---
    floe_parts = []
    bm = bmesh.new()
    verts = add_cone(bm, 2.2, 2.4, 0.55, segments=7, offset=(0, 0, 0.275))
    for i, v in enumerate(verts):
        ang = math.atan2(v.co.y, v.co.x)
        r_mod = 1.0 + 0.16 * math.sin(ang * 3.0 + 0.7)
        v.co.x *= r_mod
        v.co.y *= r_mod
    floe_parts.append(create_mesh_from_bmesh("FloeBase", bm, m_ice_light))

    bm = bmesh.new()
    verts = add_cone(bm, 2.15, 2.05, 0.16, segments=7, offset=(0, 0, 0.62))
    for v in verts:
        ang = math.atan2(v.co.y, v.co.x)
        r_mod = 1.0 + 0.15 * math.sin(ang * 3.0 + 0.7)
        v.co.x *= r_mod
        v.co.y *= r_mod
    floe_parts.append(create_mesh_from_bmesh("FloeSnow", bm, m_snow))

    floe = join_objects(floe_parts, "IceFloe")
    floe.location = (0, 0, 0)

    # --- Prop 3: Wooden Snow-Grenade Ammo Crate (grounded at z = 0) ---
    crate_parts = []
    bm = bmesh.new()
    add_cube(bm, size=1.0, scale=(1.1, 0.85, 0.78), offset=(0, 0, 0.39))
    crate_parts.append(create_mesh_from_bmesh("CrateBox", bm, m_wood))

    bm = bmesh.new()
    add_cube(bm, size=1.0, scale=(1.15, 0.90, 0.08), offset=(0, 0, 0.12))
    add_cube(bm, size=1.0, scale=(1.15, 0.90, 0.08), offset=(0, 0, 0.66))
    crate_parts.append(create_mesh_from_bmesh("CrateStraps", bm, m_band))

    crate = join_objects(crate_parts, "GrenadeCrate")
    crate.location = (0, 0, 0)

    export_glb(os.path.join(OUT_DIR, "ice_props.glb"))


if __name__ == "__main__":
    build_penguin()
    build_orca()
    build_grenade()
    build_ice_props()
    print("All models built successfully.")
