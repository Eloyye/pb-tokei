"""Synthetic pickleball courts from any camera, with exact Landmarks.

Real broadcasts show two or three camera positions. These frames cover the rest: every bearing,
height, zoom and lens, with colours, logos, nets, people and lookalike lines varied at random.
Landmarks are returned in `Landmark` order as normalised frame points, NaN behind the camera.
"""

from __future__ import annotations

import math

import cv2
import numpy as np

COURT = np.array([[x, y] for y in (-22.0, -7.0, 7.0, 22.0) for x in (-10.0, 0.0, 10.0)])
SEGMENTS = [(0, 2), (3, 5), (6, 8), (9, 11), (0, 9), (2, 11), (1, 4), (7, 10)]
PPF = 20.0
"""Canvas pixels per foot; the canvas covers x in [-32, 32] and y in [-44, 44]."""
HALF = (32.0, 44.0)


def _colour(rng: np.random.Generator) -> np.ndarray:
    """A court paint: mostly the blues, greens, greys, reds and purples that courts use."""
    hue = rng.choice([105, 112, 120, 60, 75, 90, 5, 12, 172, 140, rng.integers(0, 180)])
    pixel = [(hue + rng.integers(-6, 7)) % 180, rng.integers(20, 230), rng.integers(50, 220)]
    hsv = np.array([[pixel]], np.uint8)
    return cv2.cvtColor(hsv, cv2.COLOR_HSV2BGR)[0, 0].astype(float)


def _px(x: float, y: float) -> tuple[int, int]:
    return int((x + HALF[0]) * PPF), int((y + HALF[1]) * PPF)


def _text(rng: np.random.Generator, canvas: np.ndarray, x: float, y: float, size: float) -> None:
    """A white or coloured word painted on the court, facing one of the four sides."""
    word = "".join(rng.choice(list("ABCDEFGHILMNOPRSTUVaeinorst"), rng.integers(3, 10)))
    scale = size * PPF / 22
    thick = max(1, int(scale * rng.uniform(1.5, 5)))
    (w, h), _ = cv2.getTextSize(word, 0, scale, thick)
    patch = np.zeros((h + 2 * thick + 6, w + 6), np.uint8)
    cv2.putText(patch, word, (3, h + thick), 0, scale, 255, thick, cv2.LINE_AA)
    if rng.random() < 0.2:
        cv2.rectangle(patch, (0, 0), (patch.shape[1] - 1, patch.shape[0] - 1), 255, thick)
    # The canvas's y runs away from the Main camera, so it shows the court mirrored.
    patch = np.rot90(patch[::-1], rng.integers(0, 4))
    u, v = _px(x, y)
    u, v = u - patch.shape[1] // 2, v - patch.shape[0] // 2
    if (
        u < 0
        or v < 0
        or u + patch.shape[1] > canvas.shape[1]
        or v + patch.shape[0] > canvas.shape[0]
    ):
        return
    a = patch[..., None] / 255.0
    ink = np.full(3, 245.0) if rng.random() < 0.8 else _colour(rng)
    area = canvas[v : v + patch.shape[0], u : u + patch.shape[1]]
    area[:] = area * (1 - a) + ink * a


def _canvas(rng: np.random.Generator) -> np.ndarray:
    canvas = np.empty((int(2 * HALF[1] * PPF), int(2 * HALF[0] * PPF), 3))
    outside, court = _colour(rng), _colour(rng)
    if rng.random() < 0.25:
        court = outside.copy()
    kitchen = [court, outside, _colour(rng)][rng.integers(0, 3)]
    canvas[:] = outside
    for (x0, y0, x1, y1), c in (((-10, -22, 10, 22), court), ((-10, -7, 10, 7), kitchen)):
        cv2.rectangle(canvas, _px(x0, y0), _px(x1, y1), c.tolist(), -1)
    if rng.random() < 0.3:  # a tennis court or another sport's lines underneath
        c = (_colour(rng) if rng.random() < 0.6 else np.full(3, 235.0)).tolist()
        for _ in range(rng.integers(1, 5)):
            if rng.random() < 0.5:
                y = rng.uniform(-40, 40)
                cv2.line(canvas, _px(-32, y), _px(32, y), c, 3)
            else:
                x = rng.uniform(-30, 30)
                cv2.line(canvas, _px(x, -44), _px(x, 44), c, 3)
    for _ in range(rng.integers(0, 5)):
        _text(
            rng,
            canvas,
            rng.uniform(-24, 24),
            float(rng.choice([-1, 1])) * rng.uniform(25, 38),
            rng.uniform(1, 4),
        )
    for _ in range(rng.integers(0, 4)):
        _text(
            rng,
            canvas,
            float(rng.choice([-1, 1])) * rng.uniform(13, 25),
            rng.uniform(-20, 20),
            rng.uniform(1, 3),
        )
    if rng.random() < 0.7:
        for y in (-3.6, 3.6):
            _text(rng, canvas, 0, y, rng.uniform(1.5, 4))
    paint = np.clip(np.full(3, rng.uniform(190, 255)) + rng.normal(0, 6, 3), 0, 255).tolist()
    width = max(2, round(rng.uniform(1.6, 2.8) / 12 * PPF))
    for a, b in SEGMENTS:
        cv2.line(canvas, _px(*COURT[a]), _px(*COURT[b]), paint, width)
    shade = cv2.resize(
        rng.normal(1, 0.06, (12, 9)), canvas.shape[1::-1], interpolation=cv2.INTER_CUBIC
    )
    if rng.random() < 0.3:  # a hard shadow across the court
        mask = np.ones(canvas.shape[:2])
        pts = np.column_stack(
            [rng.uniform(0, canvas.shape[1], 4), rng.uniform(0, canvas.shape[0], 4)]
        )
        cv2.fillConvexPoly(mask, cv2.convexHull(pts.astype(np.int32)), rng.uniform(0.35, 0.75))
        shade = shade * cv2.GaussianBlur(mask, (0, 0), rng.uniform(1, 8))
    return np.clip(canvas * shade[..., None], 0, 255)


def _camera(rng: np.random.Generator, aspect: float) -> np.ndarray:
    """A `(3, 4)` court-feet to normalised-image projection looking at the court."""
    kind = rng.random()
    if kind < 0.3:  # behind a baseline
        azimuth, distance, height = rng.normal(-90, 6), rng.uniform(38, 85), rng.uniform(8, 38)
    elif kind < 0.6:  # beside the net
        azimuth, distance, height = rng.normal(180, 12), rng.uniform(18, 50), rng.uniform(5, 25)
    else:
        azimuth, distance, height = rng.uniform(0, 360), rng.uniform(22, 80), rng.uniform(6, 50)
    a = math.radians(azimuth)
    eye = np.array([distance * math.cos(a), distance * math.sin(a), height])
    target = np.array([rng.normal(0, 3), rng.normal(0, 5), rng.uniform(-1, 4)])
    forward = (target - eye) / np.linalg.norm(target - eye)
    right = np.cross(forward, [0, 0, 1.0])
    right /= np.linalg.norm(right)
    down = np.cross(forward, right)
    roll = math.radians(rng.normal(0, 1.5))
    right, down = (
        right * math.cos(roll) + down * math.sin(roll),
        down * math.cos(roll) - right * math.sin(roll),
    )
    rot = np.stack([right, down, forward])
    # Zoom so that the court spans between a bit less and a good deal more than the frame.
    corners = np.column_stack([COURT[[0, 2, 9, 11]], np.zeros(4)]) - eye
    cam = corners @ rot.T
    spread = np.ptp(cam[:, 0] / np.maximum(cam[:, 2], 4))
    focal = rng.uniform(0.55, 1.35) / max(spread, 0.2)
    centre = np.array([0.5 + rng.normal(0, 0.04), 0.5 + rng.normal(0.06, 0.06)])
    k = np.array([[focal, 0, centre[0]], [0, focal * aspect, centre[1]], [0, 0, 1]])
    return k @ np.column_stack([rot, -rot @ eye])


def _project(p: np.ndarray, pts: np.ndarray) -> np.ndarray:
    q = np.column_stack([pts, np.ones(len(pts))]) @ p.T
    out = np.full((len(pts), 2), np.nan)
    front = q[:, 2] > 0.5
    out[front] = q[front, :2] / q[front, 2:]
    return out


def _distort(pts: np.ndarray, k1: float, aspect: float) -> np.ndarray:
    """The frame points whose undistortion (`Lens.undistort`) gives `pts`."""
    d = pts - 0.5
    ru2 = ((d * [aspect, 1]) ** 2).sum(1) / (0.25 * (aspect**2 + 1))
    s = np.ones(len(pts))
    for _ in range(12):
        s = np.clip(1 / np.maximum(1 + k1 * ru2 * s * s, 1e-3), 0.2, 5)
    return 0.5 + d * s[:, None]


def _background(rng: np.random.Generator, w: int, h: int, real: np.ndarray | None) -> np.ndarray:
    """Crowd-like clutter, or a crop of real stands."""
    if real is not None and rng.random() < 0.6:
        return cv2.resize(real, (w, h)).astype(float)
    small = rng.uniform(0, 255, (h // rng.integers(3, 14), w // rng.integers(3, 14), 3))
    image = cv2.resize(small, (w, h), interpolation=cv2.INTER_LINEAR) * rng.uniform(0.3, 0.9)
    for _ in range(rng.integers(0, 6)):  # boards and banners, with straight pale edges
        x, y = int(rng.integers(0, w)), int(rng.integers(0, h))
        x1, y1 = x + int(rng.integers(40, 400)), y + int(rng.integers(10, 70))
        cv2.rectangle(image, (x, y), (x1, y1), _colour(rng).tolist(), -1)
        if rng.random() < 0.5:
            cv2.rectangle(image, (x, y), (x1, y1), (235, 235, 235), 2)
    return image


def _net(rng: np.random.Generator, image: np.ndarray, p: np.ndarray, size: np.ndarray) -> None:
    xs = np.linspace(-11, 11, 23)
    top = np.column_stack([xs, np.zeros(23), 34 / 12 + (np.abs(xs) / 11) * 2 / 12])
    foot = np.column_stack([xs, np.zeros(23), np.full(23, 0.15)])
    t, f = _project(p, top) * size, _project(p, foot) * size
    if not (np.isfinite(t).all() and np.isfinite(f).all()) or np.abs([t, f]).max() > 1e4:
        return
    poly = np.vstack([t, f[::-1]]).astype(np.int32)
    layer = image.copy()
    cv2.fillPoly(layer, [poly], rng.uniform(5, 50, 3).tolist())
    alpha = rng.uniform(0.35, 0.75)
    image[:] = image * (1 - alpha) + layer * alpha
    scale = float(np.hypot(*(t[11] - f[11]))) / 2.8  # pixels per foot
    tape = max(1, round(scale / 6))
    cv2.polylines(image, [t.astype(np.int32)], False, (235, 235, 235), tape, cv2.LINE_AA)
    for i in (0, 22):
        cv2.line(
            image,
            tuple(t[i].astype(int)),
            tuple(f[i].astype(int)),
            (30, 30, 30),
            max(2, round(scale / 4)),
        )


def _person(rng: np.random.Generator, image: np.ndarray, p: np.ndarray, size: np.ndarray) -> None:
    x, y = rng.uniform(-13, 13), rng.uniform(-26, 26)
    tall = rng.uniform(5.2, 6.4)
    pts = _project(p, np.array([[x, y, 0], [x, y, tall]])) * size
    if not np.isfinite(pts).all() or np.abs(pts).max() > 5000:
        return
    (u, v), (_, head) = pts
    h = v - head
    if h < 8:
        return
    skin = rng.uniform(0.3, 1) * np.array([150, 180, 225])
    shirt, short = _colour(rng), (np.full(3, 235.0) if rng.random() < 0.4 else _colour(rng))
    lean = rng.normal(0, 0.08) * h

    def limb(
        a: tuple[float, float], b: tuple[float, float], width: float, colour: np.ndarray
    ) -> None:
        q = [(int(u + lean * (1 - c[1]) + c[0] * h), int(head + c[1] * h)) for c in (a, b)]
        cv2.line(image, q[0], q[1], colour.tolist(), max(1, int(width * h)), cv2.LINE_AA)

    s = rng.uniform(0.05, 0.16)
    for side in (-1, 1):
        limb((side * 0.05, 0.52), (side * s, 0.95), 0.07, skin)
        limb((side * s, 0.96), (side * s * 1.15, 0.99), 0.05, np.full(3, 235.0))
        limb(
            (side * 0.1, 0.22), (side * rng.uniform(0.12, 0.3), rng.uniform(0.3, 0.55)), 0.05, skin
        )
    limb((0, 0.45), (0, 0.6), 0.2, short)
    limb((0, 0.22), (0, 0.45), 0.2, shirt)
    cv2.circle(
        image, (int(u + lean), int(head + 0.08 * h)), max(1, int(0.07 * h)), skin.tolist(), -1
    )


def render(
    rng: np.random.Generator, width: int = 960, height: int = 540, real: np.ndarray | None = None
) -> tuple[np.ndarray, np.ndarray, float, np.ndarray]:
    """A BGR frame, its 12 Landmarks, `k1`, and the `court -> undistorted image` matrix.

    Cameras that show fewer than five Landmarks are redrawn.
    """
    aspect = width / height
    size = np.array([width, height], float)
    while True:
        p = _camera(rng, aspect)
        k1 = float(rng.choice([0.0, rng.uniform(-0.02, 0.16)]))
        flat = _project(p, np.column_stack([COURT, np.zeros(12)]))
        points = np.full((12, 2), np.nan)
        ok = np.isfinite(flat).all(1)
        points[ok] = _distort(flat[ok], k1, aspect)
        if ((points > 0) & (points < 1)).all(1).sum() >= 5:
            break
    ground = p[:, [0, 1, 3]]
    u, v = np.meshgrid((np.arange(width) + 0.5) / width, (np.arange(height) + 0.5) / height)
    q = np.stack([u, v, np.ones_like(u)], -1) @ np.linalg.inv(ground).T
    # The ground is where the ray runs forward: the same sign as at a Landmark in shot.
    at = np.append(flat[ok][0], 1.0) @ np.linalg.inv(ground).T
    front = q[..., 2] * np.sign(at[2]) > 1e-6
    court = q[..., :2] / np.where(np.abs(q[..., 2:]) > 1e-9, q[..., 2:], 1e-9)
    canvas = _canvas(rng).astype(np.float32)
    maps = ((court + HALF) * PPF).astype(np.float32)
    ahead = np.abs(np.gradient(maps[..., 1], axis=0))
    inside = front & (np.abs(court[..., 0]) < HALF[0]) & (np.abs(court[..., 1]) < HALF[1])
    # Shrinking the canvas first keeps far lines thin and faint instead of aliased.
    squash = float(np.clip(np.median(ahead[inside]) if inside.any() else 1, 1, 4))
    soft = cv2.GaussianBlur(canvas, (0, 0), 0.35 * squash) if squash > 1.3 else canvas
    image = _background(rng, width, height, real)
    ground_px = cv2.remap(soft, maps[..., 0], maps[..., 1], cv2.INTER_LINEAR)
    image[inside] = ground_px[inside]
    for _ in range(rng.integers(0, 3)):
        _person(rng, image, p, size)
    _net(rng, image, p, size)
    for _ in range(rng.integers(1, 5)):
        _person(rng, image, p, size)
    if k1:
        # The frame shows, at each pixel, the flat image where that pixel undistorts to.
        d = np.stack([u, v], -1) - 0.5
        r2 = ((d * [aspect, 1]) ** 2).sum(-1) / (0.25 * (aspect**2 + 1))
        src = ((0.5 + d * (1 + k1 * r2)[..., None]) * size - 0.5).astype(np.float32)
        image = cv2.remap(
            image.astype(np.float32),
            src[..., 0],
            src[..., 1],
            cv2.INTER_LINEAR,
            borderMode=cv2.BORDER_REFLECT,
        )
    if rng.random() < 0.7:  # a scorebug
        x, y = int(rng.choice([20, width - 260])), int(rng.choice([15, height - 80]))
        cv2.rectangle(image, (x, y), (x + 230, y + 60), _colour(rng).tolist(), -1)
        cv2.rectangle(image, (x, y), (x + 230, y + 60), (240, 240, 240), int(rng.integers(1, 3)))
    return np.clip(image, 0, 255).astype(np.uint8), points, k1, ground
