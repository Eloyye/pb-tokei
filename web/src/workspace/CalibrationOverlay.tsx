import { type PointerEvent, type RefObject, useState } from "react";
import type { Calibration, CalibrationOut, Landmark, Lens } from "../api/client";
import {
  COURT_LINES,
  landmarkHighlight,
  landmarkLabel,
  type Point,
  projectLine,
  visibleLandmarkMarkers,
} from "../lib/calibrations";
import { Loupe } from "./Loupe";
import { usePictureRect } from "./usePictureRect";

/**
 * Calibrate's layer over the Monitor: the fitted court template, the clicked Landmarks, and a 4×
 * magnifier while placing or dragging one. It covers exactly the picture inside the `<video>`
 * (which is letterboxed by `object-fit: contain`), so its fractions are image coordinates.
 */
export function CalibrationOverlay({
  videoRef,
  frame,
  calibration,
  fit,
  lastFit,
  frameMatrix,
  frameLens,
  unmapped,
  selected,
  expected,
  editable,
  onPlace,
  onSelect,
  onBlocked,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  /** The frame currently on screen. */
  frame: number;
  /** The Calibration in effect at the playhead, if any. */
  calibration: Calibration | undefined;
  /** Its fit, only when the server has fitted its current Landmarks. */
  fit: CalibrationOut | undefined;
  /**
   * The last fit returned for it, which lags an edit until it is saved. Its court template is
   * drawn dimmed meanwhile, so the lines don't flicker on every click; Landmark flags wait for
   * the current fit.
   */
  lastFit: CalibrationOut | undefined;
  /**
   * Per-frame Camera Motion `court_to_image` matrix when tracked: `number[][]` when mapped,
   * `null` when explicitly unmapped, `undefined` when not tracked yet (falls back to static fit).
   */
  frameMatrix?: number[][] | null;
  /**
   * The lens that bends `frameMatrix`'s image into the frame, so the template follows the bowed
   * painted lines (ADR 0011). Only used with `frameMatrix`; a static fit brings its own lens.
   */
  frameLens?: Lens | null;
  /** Whether Camera Motion failed to register this frame (positions are Unknown). */
  unmapped?: boolean;
  selected: Landmark | null;
  /** Where Auto-detect expects the selected Landmark on this frame, when it left it to click. */
  expected?: Point | null;
  /** Whether the playhead is on a Play Segment, so clicks calibrate its Camera View. */
  editable: boolean;
  onPlace: (landmark: Landmark, point: Point, how: "click" | "drag") => void;
  onSelect: (landmark: Landmark) => void;
  /** A click that can't place anything, with the reason. */
  onBlocked: (reason: string) => void;
}) {
  const rect = usePictureRect(videoRef);
  const [pointer, setPointer] = useState<Point | null>(null);
  const [drag, setDrag] = useState<{ landmark: Landmark; from: Point; at: Point } | null>(null);

  const showLoupe = editable && pointer !== null && (drag !== null || selected !== null);

  if (!rect) return null;

  const offRef = Boolean(calibration && frame !== calibration.reference_frame);
  const markers = visibleLandmarkMarkers(calibration, frame, fit, drag);

  const tracked = !unmapped && frameMatrix !== undefined;
  const staticFit = fit ?? lastFit;
  const matrix = unmapped ? null : tracked ? frameMatrix : staticFit?.court_to_image;
  const lens = (tracked ? frameLens : staticFit?.lens) ?? null;
  const staticOffRef = offRef && frameMatrix === undefined && !unmapped;
  const templateStale = !fit || staticOffRef;
  const highlight = landmarkHighlight({
    selected,
    calibration,
    frame,
    resolvedLandmarks: fit?.resolved_landmarks,
    drag,
    matrix,
    lens,
  });

  return (
    <div
      className={`calibration-layer ${editable ? "editable" : ""} ${selected ? "placing" : ""}`}
      style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
      onPointerMove={(event) => {
        const at = fraction(event);
        setPointer(at);
        if (drag && event.currentTarget.hasPointerCapture(event.pointerId)) {
          setDrag({ ...drag, at });
        }
      }}
      onPointerLeave={() => setPointer(null)}
      onPointerDown={(event) => {
        if (!editable)
          return onBlocked("Mark a Play Segment first: Calibration is per Camera View");
        if (!selected) return onBlocked("No remaining Landmarks: pick one in the list to move it");
        onPlace(selected, fraction(event), "click");
      }}
      onPointerUp={(event) => {
        if (!drag) return;
        event.currentTarget.releasePointerCapture(event.pointerId);
        // A press without a move only selects the Landmark.
        if (drag.at.x !== drag.from.x || drag.at.y !== drag.from.y)
          onPlace(drag.landmark, drag.at, "drag");
        setDrag(null);
      }}
      onPointerCancel={() => setDrag(null)}
    >
      {matrix && (
        <svg
          className={`court-template ${templateStale ? "stale" : ""}`}
          viewBox="0 0 1 1"
          preserveAspectRatio="none"
          aria-hidden
        >
          {COURT_LINES.flatMap((courtLine, i) =>
            projectLine(matrix, courtLine, lens).map((run, j) => (
              <polyline
                key={`${i}-${j}`}
                className={courtLine.dashed ? "zone" : "line"}
                points={run.map((p) => `${p.x},${p.y}`).join(" ")}
                vectorEffect="non-scaling-stroke"
              />
            )),
          )}
        </svg>
      )}
      {highlight.kind !== "none" && (
        <div
          className={`landmark-highlight ${highlight.kind === "ghost" && templateStale ? "stale" : ""}`}
          data-highlight={highlight.kind}
          style={{ left: `${highlight.at.x * 100}%`, top: `${highlight.at.y * 100}%` }}
          aria-hidden
        />
      )}
      {expected && (
        <div
          className="landmark-expected"
          style={{ left: `${expected.x * 100}%`, top: `${expected.y * 100}%` }}
          aria-hidden
        />
      )}
      {unmapped ? (
        <output className="unmapped-banner">
          UNMAPPED · Camera Motion lost (positions Unknown)
        </output>
      ) : (
        offRef &&
        calibration && (
          <output className="off-ref-banner">
            REF FRAME {calibration.reference_frame} ·{" "}
            {staticOffRef ? "static preview (not tracked yet)" : "clicks here map to ref"}
          </output>
        )
      )}
      {markers.map(({ landmark, index, at, otherFrame, clickedFrame, flagged }) => (
        <button
          key={landmark}
          type="button"
          className={`landmark-marker ${landmark === selected ? "selected" : ""} ${flagged ? "flagged" : ""} ${otherFrame ? "other-frame" : ""}`}
          style={{ left: `${at.x * 100}%`, top: `${at.y * 100}%` }}
          title={
            otherFrame
              ? `${index + 1}. ${landmarkLabel(landmark)} (clicked on frame ${clickedFrame}): drag to place on frame ${frame}`
              : `${index + 1}. ${landmarkLabel(landmark)}: drag to move`
          }
          aria-label={landmarkLabel(landmark)}
          onPointerDown={(event) => {
            event.stopPropagation();
            if (!editable) return;
            onSelect(landmark);
            // Capture on the layer, which tracks the drag across the picture.
            event.currentTarget.parentElement?.setPointerCapture(event.pointerId);
            setDrag({ landmark, from: at, at });
          }}
        >
          <span>{index + 1}</span>
        </button>
      ))}
      {showLoupe && pointer && (
        <Loupe
          videoRef={videoRef}
          rect={rect}
          pointer={pointer}
          label={drag ? landmarkLabel(drag.landmark) : selected && landmarkLabel(selected)}
        />
      )}
    </div>
  );
}

/** Where a pointer is across the picture, as image coordinates from 0 to 1. */
function fraction(event: PointerEvent<HTMLElement>): Point {
  const box = event.currentTarget.closest(".calibration-layer")!.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)),
    y: Math.min(1, Math.max(0, (event.clientY - box.top) / box.height)),
  };
}
