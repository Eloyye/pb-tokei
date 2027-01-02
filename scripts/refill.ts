import { refill, type FrameLabel } from "../web/src/lib/ballLabels";

type Keyframe = { frame: number; x: number; y: number };
type Clip = { keyframes: Keyframe[]; repeats: number[] };
const batch: Clip[] = JSON.parse(await Bun.stdin.text());
const output = batch.map(({ keyframes, repeats }) => {
  const labels = new Map<number, FrameLabel>();
  for (const { frame, x, y } of keyframes) {
    labels.set(frame, { state: "visible", point: { x, y }, source: "changed", mark: null });
  }
  const start_frame = keyframes[0].frame;
  const end_frame = keyframes[keyframes.length - 1].frame;
  const filled = refill(
    { labels, clips: [], repeats: new Set(repeats) },
    { start_frame, end_frame },
  );
  return Array.from({ length: end_frame - start_frame + 1 }, (_, i) => {
    const label = filled.labels.get(start_frame + i);
    if (!label?.point) throw new Error(`Missing frame ${start_frame + i}`);
    return [label.point.x, label.point.y, label.source];
  });
});
console.log(JSON.stringify(output));
