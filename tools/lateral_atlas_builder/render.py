from bisect import bisect_right
from html import escape
from math import hypot
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from shapely.geometry import LineString, box, shape

from common import BODY, HERE, LABELS, OUTPUT, SOURCE, parts, read


FONT = Path("/System/Library/Fonts/STHeiti Medium.ttc")
INK = "#23384a"
BLUE = "#5584ab"
GUIDE = "#85a9c0"
BACK_GUIDE = "#a1818f"
BACKGROUND = "#f7f9fb"
SUPERSAMPLING = 2


class Board:
    def __init__(self, width, height):
        self.size = (width, height)
        self.image = Image.new("RGB", (width * SUPERSAMPLING, height * SUPERSAMPLING), BACKGROUND)
        self.draw = ImageDraw.Draw(self.image)
        self.commands = [
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + f'{width} {height}">',
            f'<rect width="{width}" height="{height}" fill="{BACKGROUND}"/>',
        ]

    def text(self, x, y, value, size=19, color=INK, center=False):
        font = ImageFont.truetype(str(FONT), size * SUPERSAMPLING)
        self.draw.text((x * SUPERSAMPLING, y * SUPERSAMPLING), value,
                       anchor="mt" if center else "lt", font=font, fill=color)
        anchor = "middle" if center else "start"
        self.commands.append(f'<text x="{x:.3f}" y="{y+size*.86:.3f}" font-size="{size}" fill="{color}" '
                             f'text-anchor="{anchor}" font-family="Heiti SC, PingFang SC, Noto Sans CJK SC, sans-serif">'
                             f'{escape(value)}</text>')

    def line(self, points, color, width=1, dash=False):
        def draw(segment):
            self.draw.line([(x * SUPERSAMPLING, y * SUPERSAMPLING) for x, y in segment],
                           fill=color, width=width * SUPERSAMPLING, joint="curve")

        if dash:
            phase = 0.
            for (x0, y0), (x1, y1) in zip(points, points[1:]):
                length = hypot(x1-x0, y1-y0)
                offset = 0.
                while offset < length:
                    step = min(length-offset, 5-phase if phase < 5 else 10-phase)
                    if phase < 5:
                        draw([(x0+(x1-x0)*t/length, y0+(y1-y0)*t/length)
                              for t in (offset, offset+step)])
                    offset += step
                    phase = (phase+step) % 10
        else:
            draw(points)
        style = ' stroke-dasharray="5 5"' if dash else ""
        vertices = " ".join(f"{x:.5f},{y:.5f}" for x, y in points)
        self.commands.append(f'<polyline points="{vertices}" fill="none" stroke="{color}" stroke-width="{width}"{style}/>')

    def dot(self, x, y, radius, color):
        self.draw.ellipse(tuple(value * SUPERSAMPLING for value in (x-radius, y-radius, x+radius, y+radius)),
                          fill=color)
        self.commands.append(f'<circle cx="{x:.5f}" cy="{y:.5f}" r="{radius}" fill="{color}"/>')

    def geometry(self, geom, project, fill, outline=None):
        for polygon in parts(geom, "Polygon"):
            rings = [[project(x, y) for x, y in ring.coords] for ring in (polygon.exterior, *polygon.interiors)]
            raster = [[(x * SUPERSAMPLING, y * SUPERSAMPLING) for x, y in ring] for ring in rings]
            if fill is not None:
                if len(raster) == 1:
                    self.draw.polygon(raster[0], fill=fill)
                else:
                    mask = Image.new("1", self.image.size)
                    paint = ImageDraw.Draw(mask)
                    paint.polygon(raster[0], fill=1)
                    for hole in raster[1:]:
                        paint.polygon(hole, fill=0)
                    self.image.paste(fill, (0, 0, *self.image.size), mask)
            if outline:
                for ring in raster:
                    self.draw.line(ring, fill=outline, width=2 * SUPERSAMPLING, joint="curve")
            path = " ".join("M " + " L ".join(f"{x:.5f},{y:.5f}" for x, y in ring) + " Z" for ring in rings)
            self.commands.append(f'<path d="{path}" fill="{fill or "none"}" fill-rule="evenodd" '
                                 f'stroke="{outline or "none"}" stroke-width="2"/>')

    def save(self, name):
        self.image.resize(self.size, Image.Resampling.LANCZOS).save(OUTPUT / f"{name}.png")
        (OUTPUT / f"{name}.svg").write_text("\n".join([*self.commands, "</svg>", ""]), encoding="utf-8")


def draw_side(board, draft, project, label_size=18, guides=(), guide_range=None):
    for region in draft["regions"]:
        board.geometry(shape(region["geometry"]), project, region["color"], "#5e7385")
    for y in guides:
        center_x = project(.5, 0)[0]
        for start, stop in ((guide_range[0], center_x-30), (center_x+30, guide_range[1])):
            board.line([(start, y), (stop, y)], GUIDE, 1, dash=True)
    board.geometry(shape(draft["geometry"]), project, None, INK)
    for region in draft["regions"]:
        band = shape(region["geometry"]).intersection(LineString([(.5, 0), (.5, 1)]))
        _, top, _, bottom = band.bounds
        x, center = project(.5, (top + bottom) / 2)
        board.text(x, center - label_size / 2, region["labelId"], label_size, center=True)


def trace_x(points, y):
    index = min(len(points)-2, max(0, bisect_right([p[1] for p in points], y) - 1))
    (x0, y0), (x1, y1) = points[index:index+2]
    return x0 + (x1-x0) * (y-y0) / (y1-y0)


def draw_guides(board, marks, project):
    for mark in marks:
        points = [project(x, y) for x, y in mark["points"]]
        if mark["style"] == "landmark":
            board.line(points, "#628897", 2)
            board.dot(*points[0], 3, "#628897")
        else:
            board.line(points, "#a2b3ba", 2, dash=True)


def triple(draft, audit, registration, marks):
    board = Board(2260, 1160)
    board.text(54, 32, "侧面皮节 v2.1 ｜ 三视图校准", 42)
    board.text(55, 94, "T2–L2 示意草案 · 待医学审核", 23, BLUE)
    for x, title in ((451, "背面 Back"), (1100, "右侧腰腹 Right lateral"), (1800, "正面 Front")):
        board.text(x, 153, title, 27, center=True)
    low, high = draft["body_y_range"]
    pixels_per_unit = 690 / draft["logicalHeight"]

    def body_y(y):
        return 282 + 690 * (y-low) / (high-low)

    def side(x, y):
        return 851 + draft["logicalWidth"]*pixels_per_unit*x, 282 + 690*y

    view_projection = {"back": lambda x, y: (40 + (x-.18)*400*pixels_per_unit, body_y(y)),
                       "front": lambda x, y: (1420 + (x-.18)*400*pixels_per_unit, body_y(y))}
    bodies = read(BODY)["views"]
    crop = box(.18, low-.017, .82, high+.014)
    colors = {region["labelId"]: region["color"] for region in draft["regions"]}
    for view, project in view_projection.items():
        outline = shape(bodies[view]["geometry"]).intersection(crop)
        board.geometry(outline, project, "#e7e9ed", "#aabbc8")
        for region in read(SOURCE / f"{view}.json")["regions"]:
            label = region["labelId"]
            if region["side"] == "right" and label in colors:
                board.geometry(shape(region["geometry"]).intersection(crop), project, colors[label], "#8a9aa9")
    trace = audit["raw_goran_outer_anchors"]["views"]["front"]["right"]["projection_trace"]
    clipped_trace = [(trace_x(trace, low), low), *(point for point in trace if low < point[1] < high),
                     (trace_x(trace, high), high)]
    board.line([view_projection["front"](*point) for point in clipped_trace], BLUE, 2)
    medial = audit["raw_goran_back_medial_anchors"]["sides"]["right"]
    board.line([view_projection["back"](medial["x"], y) for y in (medial["seams"][0], medial["seams"][-1])],
               BACK_GUIDE, 2)
    for seam, back_y in zip(registration["seams"], medial["seams"]):
        back_x, original_y = view_projection["back"](medial["x"], back_y)
        edge_x, estimated_y = side(*seam["local_right_curve"][0])
        curve = []
        for index in range(33):
            u = index / 32
            curve.append((back_x + (edge_x-back_x)*u,
                          original_y + (estimated_y-original_y)*(u*u*(3-2*u))))
        board.line(curve, BACK_GUIDE)
        board.dot(back_x, original_y, 3, BACK_GUIDE)

        front_y = seam["front_y"]
        source_x, _ = view_projection["front"](trace_x(trace, front_y), front_y)
        end_x, sy = side(*seam["local_right_curve"][-1])
        board.line([(end_x, sy), (source_x, sy)], GUIDE, dash=True)
        board.dot(source_x, sy, 3, BLUE)
        if seam["above"] and seam["below"]:
            board.text(1392, sy - 18, f"{seam['above']}/{seam['below']}", 13, BLUE)
    draw_side(board, draft, side, 20)
    draw_guides(board, marks, side)
    for seam in registration["seams"]:
        board.dot(*side(*seam["local_right_curve"][0]), 3, BACK_GUIDE)
        board.dot(*side(*seam["local_right_curve"][-1]), 3, BLUE)
    board.text(53, 1040, "紫灰引导线连接背面近脊柱参考及对应侧面节段。修正源图背面外缘的 2D 下坠后，侧面分界向前下倾。", 19, "#785966")
    board.text(53, 1074, "蓝色虚线连接侧面前缘与正面的同一模板 Y 高度。参考线和皮节分界仍待医学审核。", 19, BLUE)
    board.text(53, 1108, "源图 Goran_tek-en / Wikimedia Commons / CC BY-SA 4.0", 16)
    board.save("preview_tri_view_alignment")


def clinical(view, draft, landmarks, marks):
    board = Board(1120, 1190)
    right = draft["side"] == "right"
    board.text(58, 38, ("右侧" if right else "左侧") + "腰腹神经皮节草案 v2.1", 40)
    board.text(59, 96, "待医学审核 ｜ 抬臂侧躯干示意 ｜ T2–L2", 23, BLUE)
    directions = ("← 后背", "前胸 →") if right else ("← 前胸", "后背 →")
    board.text(340, 167, directions[0], 34, center=True)
    board.text(700, 167, directions[1], 34, center=True)
    pixels_per_unit = 738 / draft["logicalHeight"]

    def project(x, y):
        return 520 + (x-.5)*draft["logicalWidth"]*pixels_per_unit, 302 + 738*y

    low, high = draft["body_y_range"]
    guides = [(project(0, (item["body_y"]-low)/(high-low))[1], item["label"]) for item in landmarks.values()]
    draw_side(board, draft, project, 22, [y for y, _ in guides], (234, 812))
    draw_guides(board, marks, project)
    for height, label in guides:
        board.text(827 if right else 62, height - 10, label, 21, BLUE)
    board.text(59, 1086, "轮廓外虚线提示抬臂和上臀，前缘短标尺指示地标水平。", 21)
    board.text(59, 1119, "地标线使用模板参考位置。图谱仅供审核，暂不用于诊断或临床定位。", 19, BLUE)
    board.text(59, 1153, "源图 Goran_tek-en / Wikimedia Commons / CC BY-SA 4.0", 16)
    board.save(f"preview_clinical_review_{draft['side']}")
    image = Image.new("RGBA", (640, round(640*draft["logicalHeight"]/draft["logicalWidth"])))
    painter = ImageDraw.Draw(image)
    outline = shape(draft["geometry"]).geoms[0]
    painter.polygon([(x*(image.width-1), y*(image.height-1)) for x, y in outline.exterior.coords],
                    fill="#f5e6d9", outline=INK, width=4)
    image.save(OUTPUT / f"{view}.png")


def contour_comparison(draft):
    old = shape(read(HERE / "baseline_v2/contours_and_anchors.json")["outlines"][draft["view"]])
    new = shape(draft["geometry"])
    board = Board(1420, 900)
    board.text(56, 36, "右侧腰腹轮廓精修", 42)
    board.text(58, 98, "同一比例与高度 ｜ 后背朝左，前胸朝右", 23, BLUE)

    def panel(center):
        def project(x, y):
            return center + (x-.5)*650*draft["logicalWidth"]/draft["logicalHeight"], 177+650*y
        return project

    left, right = panel(333), panel(925)
    board.text(333, 142, "v2", 24, center=True)
    board.text(925, 142, "v2.1", 24, center=True)
    board.geometry(old, left, "#eae3df", "#976952")
    board.geometry(new, right, "#dae9e6", "#286b69")
    board.line([right(x, y) for x, y in old.geoms[0].exterior.coords], "#ae7659", 2, dash=True)
    for y, title, anterior in ((.085, "上胸过渡", True), (.68, "腰窝", False),
                               (.76, "侧腹", True), (.985, "下缘收口", True)):
        line = new.intersection(LineString([(0,y), (1,y)]))
        x = line.bounds[2 if anterior else 0]
        start, end = right(x, y), (1166 if anterior else 696, right(x, y)[1])
        board.line([start, end], BLUE)
        board.dot(*start, 3, BLUE)
        board.text(end[0]+8 if anterior else end[0]-55, end[1]-9, title, 19)
    board.text(58, 852, "棕色虚线为 v2 快照，绿色实线为 v2.1。", 22)
    board.image.resize(board.size, Image.Resampling.LANCZOS).save(OUTPUT / "preview_v2_vs_v21_contour_diff.png")


def render(drafts, audit, registration):
    guides = read(OUTPUT / "visual_guides.json")["views"]
    right = drafts["right_lateral_torso"]
    triple(right, audit, registration, guides[right["view"]])
    for view, draft in drafts.items():
        clinical(view, draft, audit["landmarks"], guides[view])
    contour_comparison(right)
