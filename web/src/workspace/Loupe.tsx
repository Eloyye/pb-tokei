import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import type { PictureRect } from "./usePictureRect";

/** How much the magnifier enlarges, and its size on screen in CSS pixels. */
const ZOOM = 4;
const SIZE = 132;
/** The gap between the pointer and the magnifier's nearest corner. */
const GAP = 18;

/**
 * A 4× magnifier beside the pointer, with a crosshair at the point a click places. It copies the
 * video's own pixels, so nothing drawn over the Monitor hides what is under the pointer. It
 * redraws when the pointer moves and when the video finishes a seek, as stepping a frame does.
 */
export function Loupe({
  videoRef,
  rect,
  pointer,
  label,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  rect: PictureRect;
  /** The pointer as image coordinates from 0 to 1. */
  pointer: { x: number; y: number };
  label?: ReactNode;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { x, y } = pointer;

  useEffect(() => {
    const video = videoRef.current;
    const draw = () => {
      const canvas = canvasRef.current;
      if (!canvas || !video || video.videoWidth === 0) return;
      const context = canvas.getContext("2d");
      if (!context) return;
      const scale = window.devicePixelRatio || 1;
      canvas.width = SIZE * scale;
      canvas.height = SIZE * scale;
      // The source square spans SIZE / ZOOM CSS pixels of the picture, in video pixels.
      const span = (SIZE / ZOOM) * (video.videoWidth / (rect.width || video.videoWidth));
      context.imageSmoothingEnabled = false;
      context.drawImage(
        video,
        x * video.videoWidth - span / 2,
        y * video.videoHeight - span / 2,
        span,
        span,
        0,
        0,
        canvas.width,
        canvas.height,
      );
    };
    draw();
    video?.addEventListener("seeked", draw);
    return () => video?.removeEventListener("seeked", draw);
  }, [videoRef, rect.width, x, y]);

  return (
    <div
      className="loupe"
      style={{
        // Beside the pointer, flipped to stay inside the picture.
        left: x * rect.width + (x > 0.75 ? -SIZE - GAP : GAP),
        top: y * rect.height + (y > 0.7 ? -SIZE - GAP : GAP),
        width: SIZE,
        height: SIZE,
      }}
    >
      <canvas ref={canvasRef} />
      {label && <span className="loupe-label">{label}</span>}
    </div>
  );
}
