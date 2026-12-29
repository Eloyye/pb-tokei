const RAYS = Array.from({ length: 8 }, (_, i) => ({
  x: Math.cos((i * Math.PI) / 4),
  y: Math.sin((i * Math.PI) / 4),
  length: i % 2 === 0 ? 6.5 : 4,
}));

/** SVG path of the rays that mark a contact around `(x, y)`, on the Court and in the Monitor. */
export function burstPath(x: number, y: number, radius: number): string {
  return RAYS.map((ray) => {
    const end = radius + ray.length;
    return `M${x + ray.x * radius} ${y + ray.y * radius}L${x + ray.x * end} ${y + ray.y * end}`;
  }).join("");
}
