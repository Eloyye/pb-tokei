import { describe, expect, it } from "vitest";
import type { Calibration, CalibrationOut, CameraView, PlaySegment } from "../api/client";
import {
  calibrationAt,
  calibrationKeyFor,
  clearLandmark,
  confirmAllLandmarks,
  confirmLandmark,
  autoDetectSummary,
  COURT_LINES,
  courtPoint,
  currentFit,
  deleteCalibration,
  distort,
  fillDetectedLandmarks,
  fitKey,
  isCarriedOver,
  landmarkCounts,
  landmarkHighlight,
  LANDMARKS,
  landmarkLabel,
  markNotVisible,
  newCalibration,
  nextLandmark,
  placeLandmark,
  project,
  projectLine,
  reanchorCalibration,
  restoreCalibration,
  reuseBlocker,
  reuseCalibration,
  skipLandmark,
  undistort,
  unmappedRangeAt,
  unproject,
} from "./calibrations";
import LENS_GOLDEN from "./lens-golden.json";

function cal(
  view: CameraView,
  from: number,
  landmarks: Calibration["landmarks"] = {},
  not_visible: Calibration["not_visible"] = [],
): Calibration {
  return {
    camera_view: view,
    effective_from_frame: from,
    reference_frame: from + 5,
    landmarks,
    not_visible,
  };
}

const SEGMENT: PlaySegment = { start_frame: 1000, end_frame: 1999, camera_view: "main" };
const IDENTITY = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];

describe("Landmarks", () => {
  it("sit on the court as the server has them", () => {
    expect(courtPoint("near_baseline_left")).toEqual({ x: -10, y: -22 });
    expect(courtPoint("far_kitchen_centre")).toEqual({ x: 0, y: 7 });
    expect(new Set(LANDMARKS.map((l) => JSON.stringify(courtPoint(l)))).size).toBe(12);
  });

  it("are named from the Main View camera", () => {
    expect(landmarkLabel("near_kitchen_right")).toBe("Near kitchen line, right");
    expect(landmarkLabel("far_baseline_centre")).toBe("Far baseline, centreline");
  });
});

describe("calibrationAt", () => {
  const list = [cal("main", 5000), cal("sideline", 0), cal("main", 100)];

  it("is the latest of the view started at or before the frame, else the earliest", () => {
    expect(calibrationAt(list, "main", 4999)?.effective_from_frame).toBe(100);
    expect(calibrationAt(list, "main", 5000)?.effective_from_frame).toBe(5000);
    expect(calibrationAt(list, "main", 50)?.effective_from_frame).toBe(100);
    expect(calibrationAt([], "main", 50)).toBeUndefined();
  });
});

describe("placeLandmark", () => {
  it("creates a Calibration from the segment's start on the first click, recording the frame", () => {
    const edit = placeLandmark([], SEGMENT, 1234, "near_kitchen_left", { x: 0.2, y: 0.7 });

    expect(edit.calibrations).toEqual([
      {
        camera_view: "main",
        effective_from_frame: 1000,
        reference_frame: 1234,
        landmarks: { near_kitchen_left: { x: 0.2, y: 0.7, frame: 1234 } },
        not_visible: [],
      },
    ]);
  });

  it("places a Landmark on the reference frame without mentioning mapping", () => {
    const existing = cal("main", 1000, { near_kitchen_left: { x: 0.1, y: 0.1, frame: 1005 } });

    const edit = placeLandmark([existing], SEGMENT, 1005, "near_kitchen_right", { x: 0.8, y: 0.6 });

    expect(edit.calibrations[0]?.landmarks.near_kitchen_right).toEqual({
      x: 0.8,
      y: 0.6,
      frame: 1005,
    });
    expect(edit.message).toBe("Near kitchen line, right placed");
  });

  it("records the click frame when placing off the reference frame, keeping reference_frame", () => {
    const existing = cal("main", 400, { near_kitchen_left: { x: 0.1, y: 0.1, frame: 405 } });
    const other = cal("sideline", 400);

    const edit = placeLandmark([existing, other], SEGMENT, 1234, "near_kitchen_left", {
      x: 0.3,
      y: 1.4,
    });

    expect(edit.calibrations).toEqual([
      { ...existing, landmarks: { near_kitchen_left: { x: 0.3, y: 1, frame: 1234 } } },
      other,
    ]);
    expect(edit.message).toMatch(/frame 1234.*ref frame 405/);
  });

  it("clears a not-visible mark when the Landmark is placed", () => {
    const existing = cal("main", 1000, {}, ["near_kitchen_left"]);

    const edit = placeLandmark([existing], SEGMENT, 1005, "near_kitchen_left", { x: 0.2, y: 0.6 });

    expect(edit.edited?.not_visible).toEqual([]);
    expect(edit.edited?.landmarks.near_kitchen_left).toEqual({ x: 0.2, y: 0.6, frame: 1005 });
  });
});

describe("markNotVisible and clearLandmark", () => {
  it("marks a Landmark not visible and removes any placed point", () => {
    const existing = cal("main", 1000, { near_kitchen_left: { x: 0.1, y: 0.2, frame: 1005 } });

    const edit = markNotVisible([existing], SEGMENT, 1005, "near_kitchen_left");

    expect(edit.edited?.landmarks).toEqual({});
    expect(edit.edited?.not_visible).toEqual(["near_kitchen_left"]);
    // Marking the same Landmark again is a no-op.
    expect(markNotVisible(edit.calibrations, SEGMENT, 1005, "near_kitchen_left").calibrations).toBe(
      edit.calibrations,
    );
  });

  it("creates a Calibration if marking not visible before any clicks", () => {
    const edit = markNotVisible([], SEGMENT, 1100, "near_baseline_left");

    expect(edit.edited).toEqual({
      camera_view: "main",
      effective_from_frame: 1000,
      reference_frame: 1100,
      landmarks: {},
      not_visible: ["near_baseline_left"],
    });
  });

  it("clears a placed Landmark or a not-visible Landmark back to remaining", () => {
    const existing = cal("main", 0, { near_kitchen_left: { x: 0.1, y: 0.1, frame: 5 } }, [
      "far_kitchen_left",
    ]);

    const clearedPlaced = clearLandmark([existing], "main", 10, "near_kitchen_left");
    expect(clearedPlaced.calibrations[0]?.landmarks).toEqual({});
    expect(clearedPlaced.calibrations[0]?.not_visible).toEqual(["far_kitchen_left"]);

    const clearedNotVisible = clearLandmark(
      clearedPlaced.calibrations,
      "main",
      10,
      "far_kitchen_left",
    );
    expect(clearedNotVisible.calibrations[0]?.not_visible).toEqual([]);
  });

  it("changes nothing for a remaining Landmark", () => {
    const list = [cal("main", 0)];

    expect(clearLandmark(list, "main", 10, "far_kitchen_left").calibrations).toBe(list);
  });
});

describe("newCalibration", () => {
  it("carries over Landmarks with their original frames and not_visible marks", () => {
    const earlier = cal("main", 0, { near_kitchen_left: { x: 0.1, y: 0.2, frame: 5 } }, [
      "near_baseline_left",
    ]);

    const edit = newCalibration([earlier], SEGMENT, 1500);

    expect(edit.calibrations[1]).toEqual({
      camera_view: "main",
      effective_from_frame: 1000,
      reference_frame: 1500,
      landmarks: { near_kitchen_left: { x: 0.1, y: 0.2, frame: 5 } },
      not_visible: ["near_baseline_left"],
    });
    expect(edit.calibrations[1]!.landmarks).not.toBe(earlier.landmarks);
    expect(edit.calibrations[1]!.landmarks.near_kitchen_left).not.toBe(
      earlier.landmarks.near_kitchen_left,
    );
    expect(isCarriedOver(5, 1500, SEGMENT)).toBe(true);
    expect(isCarriedOver(1200, 1500, SEGMENT)).toBe(false);
    expect(landmarkCounts(edit.calibrations[1])).toEqual({
      placed: 1,
      notVisible: 1,
      remaining: 10,
      confirmedOnRef: 0,
      otherFrame: 1,
    });
  });

  it("does nothing when one already starts with the segment", () => {
    const list = [cal("main", 1000)];

    const edit = newCalibration(list, SEGMENT, 1500);

    expect(edit.calibrations).toBe(list);
    expect(edit.message).toMatch(/already starts/);
  });

  it("isn't blocked by the other view's Calibration at that frame", () => {
    expect(newCalibration([cal("sideline", 1000)], SEGMENT, 1500).calibrations).toHaveLength(2);
  });
});

describe("confirmLandmark and confirmAllLandmarks", () => {
  it("confirms a mapped carried-over Landmark on reference_frame using its resolved coords", () => {
    const carried = cal("main", 1000, {
      near_kitchen_left: { x: 0.1, y: 0.2, frame: 50 },
      near_kitchen_right: { x: 0.8, y: 0.2, frame: 1005 },
    });

    const one = confirmLandmark([carried], "main", 1005, "near_kitchen_left", { x: 0.12, y: 0.21 });
    expect(one.edited?.landmarks.near_kitchen_left).toEqual({ x: 0.12, y: 0.21, frame: 1005 });

    // Confirming an already-confirmed Landmark is a no-op.
    expect(confirmLandmark(one.calibrations, "main", 1005, "near_kitchen_left").calibrations).toBe(
      one.calibrations,
    );
  });

  it("refuses to confirm a Landmark off reference_frame", () => {
    const list = [
      cal("main", 1000, {
        near_kitchen_left: { x: 0.1, y: 0.2, frame: 50 },
      }),
    ];

    const edit = confirmLandmark(list, "main", 1050, "near_kitchen_left", { x: 0.12, y: 0.21 });

    expect(edit.calibrations).toBe(list);
    expect(edit.message).toMatch(/reference frame 1005/);
  });

  it("refuses to confirm an unmapped or out-of-range Landmark instead of stamping stale coords", () => {
    const list = [
      cal("main", 1000, {
        near_kitchen_left: { x: 0.1, y: 0.2, frame: 50 },
      }),
    ];

    const missing = confirmLandmark(list, "main", 1005, "near_kitchen_left");
    expect(missing.calibrations).toBe(list);
    expect(missing.message).toMatch(/re-click/i);

    const outOfRange = confirmLandmark(list, "main", 1005, "near_kitchen_left", {
      x: -0.05,
      y: 0.2,
    });
    expect(outOfRange.calibrations).toBe(list);
    expect(outOfRange.message).toMatch(/re-click/i);
  });

  it("confirmAllLandmarks only confirms mapped in-frame Landmarks on reference_frame and skips others", () => {
    const list = [
      cal("main", 1000, {
        near_kitchen_left: { x: 0.1, y: 0.2, frame: 50 },
        far_kitchen_left: { x: 0.3, y: 0.4, frame: 50 },
        far_kitchen_right: { x: 0.7, y: 0.4, frame: 50 },
      }),
    ];

    // Refused off reference_frame.
    const offRef = confirmAllLandmarks(list, "main", 1050, {
      near_kitchen_left: { x: 0.11, y: 0.22 },
    });
    expect(offRef.calibrations).toBe(list);
    expect(offRef.message).toMatch(/reference frame 1005/);

    // On reference_frame: confirms mapped in-frame point, leaves out-of-range & unmapped untouched.
    const edit = confirmAllLandmarks(list, "main", 1005, {
      near_kitchen_left: { x: 0.11, y: 0.22 },
      far_kitchen_left: { x: -0.2, y: 0.4 },
    });

    expect(edit.edited?.landmarks).toEqual({
      near_kitchen_left: { x: 0.11, y: 0.22, frame: 1005 },
      far_kitchen_left: { x: 0.3, y: 0.4, frame: 50 },
      far_kitchen_right: { x: 0.7, y: 0.4, frame: 50 },
    });
    expect(edit.message).toMatch(/Confirmed 1 Landmark on frame 1005 \(2 still need re-clicking\)/);
    expect(landmarkCounts(edit.edited)).toEqual({
      placed: 3,
      notVisible: 0,
      remaining: 9,
      confirmedOnRef: 1,
      otherFrame: 2,
    });

    // Calling again when only unmapped/out-of-range Landmarks remain is a no-op.
    const second = confirmAllLandmarks(edit.calibrations, "main", 1005, {
      far_kitchen_left: { x: -0.2, y: 0.4 },
    });
    expect(second.calibrations).toBe(edit.calibrations);
    expect(second.message).toMatch(/re-click/i);
  });
});

describe("fillDetectedLandmarks and restoreCalibration", () => {
  const DETECTED = {
    landmarks: {
      near_baseline_left: { x: 0.1, y: 0.9 },
      near_baseline_centre: { x: 0.5, y: 0.9 },
      near_kitchen_left: { x: 0.2, y: 0.7 },
      far_kitchen_left: { x: 0.3, y: 0.4 },
    },
    not_visible: ["near_baseline_right", "far_baseline_right"] as Calibration["not_visible"],
    expected: { far_kitchen_centre: { x: 0.5, y: 0.4 } },
  };

  it("fills only the remaining Landmarks, on the frame it detected them", () => {
    const clicked = { x: 0.11, y: 0.88, frame: 1200 };
    const active = cal("main", 1000, { near_baseline_left: clicked }, ["near_kitchen_left"]);
    const edit = fillDetectedLandmarks([active], SEGMENT, 1300, DETECTED);

    const edited = edit.calibrations[0]!;
    expect(edited.effective_from_frame).toBe(1000);
    expect(edited.reference_frame).toBe(1005);
    // The click and the not-visible mark stay as the operator left them.
    expect(edited.landmarks.near_baseline_left).toEqual(clicked);
    expect(edited.landmarks.near_kitchen_left).toBeUndefined();
    expect(edited.landmarks.near_baseline_centre).toEqual({ x: 0.5, y: 0.9, frame: 1300 });
    expect(edited.landmarks.far_kitchen_left).toEqual({ x: 0.3, y: 0.4, frame: 1300 });
    expect(edited.not_visible).toEqual([
      "near_baseline_right",
      "near_kitchen_left",
      "far_baseline_right",
    ]);
    expect(edit.placed).toEqual(["near_baseline_centre", "far_kitchen_left"]);
    expect(edit.notVisible).toEqual(["near_baseline_right", "far_baseline_right"]);
    expect(edit.left).toEqual([
      "near_kitchen_centre",
      "near_kitchen_right",
      "far_kitchen_centre",
      "far_kitchen_right",
      "far_baseline_left",
      "far_baseline_centre",
    ]);
    expect(edit.message).toBe(
      "Auto-detect on frame 1300: Placed 2 · 2 out of shot, marked not visible · 6 left for you",
    );

    // Undo puts the Calibration back as it was.
    const undone = restoreCalibration(edit.calibrations, edited, active);
    expect(undone.calibrations).toEqual([active]);
  });

  it("starts a Calibration as N would when the view has none, and Undo removes it", () => {
    const other = cal("sideline", 0);
    const edit = fillDetectedLandmarks([other], SEGMENT, 1300, DETECTED);

    const created = edit.calibrations[1]!;
    expect(created.camera_view).toBe("main");
    expect(created.effective_from_frame).toBe(1000);
    expect(created.reference_frame).toBe(1300);
    expect(Object.keys(created.landmarks)).toHaveLength(4);
    expect(restoreCalibration(edit.calibrations, created, null).calibrations).toEqual([other]);
  });

  it("changes nothing when it fills nothing", () => {
    const list = [cal("main", 1000)];
    const edit = fillDetectedLandmarks(list, SEGMENT, 1300, {
      landmarks: {},
      not_visible: [],
      expected: {},
    });
    expect(edit.calibrations).toBe(list);
    expect(edit.edited).toBeUndefined();
    expect(edit.left).toEqual(LANDMARKS);
  });

  it("clamps detected points into the frame", () => {
    const edit = fillDetectedLandmarks([cal("main", 1000)], SEGMENT, 1300, {
      landmarks: {
        near_baseline_left: { x: -0.02, y: 1.03 },
        far_baseline_right: { x: 1.4, y: -0.5 },
      },
      not_visible: [],
      expected: {},
    });

    expect(edit.edited?.landmarks).toEqual({
      near_baseline_left: { x: 0, y: 1, frame: 1300 },
      far_baseline_right: { x: 1, y: 0, frame: 1300 },
    });
  });

  it("places a Landmark the response also lists as not visible", () => {
    const edit = fillDetectedLandmarks([cal("main", 1000)], SEGMENT, 1300, {
      landmarks: { near_baseline_left: { x: 0.1, y: 0.9 } },
      not_visible: ["near_baseline_left"],
      expected: {},
    });

    expect(edit.edited?.landmarks.near_baseline_left).toEqual({ x: 0.1, y: 0.9, frame: 1300 });
    expect(edit.edited?.not_visible).toEqual([]);
    expect(edit.placed).toEqual(["near_baseline_left"]);
    expect(edit.notVisible).toEqual([]);
  });

  it("summarises, leaving out zero parts", () => {
    expect(autoDetectSummary(7, 3, 2)).toBe(
      "Placed 7 · 3 out of shot, marked not visible · 2 left for you",
    );
    expect(autoDetectSummary(12, 0, 0)).toBe("Placed 12");
    expect(autoDetectSummary(0, 3, 0)).toBe("3 out of shot, marked not visible");
  });
});

describe("deleteCalibration", () => {
  it("deletes only that view's Calibration from that frame", () => {
    const list = [cal("main", 0), cal("sideline", 0)];

    expect(deleteCalibration(list, "main", 0).calibrations).toEqual([cal("sideline", 0)]);
  });
});

describe("nextLandmark and skipLandmark", () => {
  it("moves to the next remaining Landmark (skipping placed and not visible), wrapping round", () => {
    const placed = { near_baseline_left: {}, near_baseline_centre: {} };

    expect(nextLandmark(placed, null)).toBe("near_baseline_right");
    expect(nextLandmark(placed, null, ["near_baseline_right"])).toBe("near_kitchen_left");
    expect(nextLandmark({ ...placed, far_baseline_right: {} }, "far_baseline_right")).toBe(
      "near_baseline_right",
    );
    expect(nextLandmark(Object.fromEntries(LANDMARKS.map((l) => [l, {}])), null)).toBeNull();
    expect(nextLandmark({}, null, LANDMARKS)).toBeNull();
  });

  it("skips to the next Landmark, placed or not", () => {
    expect(skipLandmark(null)).toBe("near_baseline_left");
    expect(skipLandmark("near_baseline_left")).toBe("near_baseline_centre");
    expect(skipLandmark("far_baseline_right")).toBe("near_baseline_left");
  });
});

/** How far a polyline's middle sits below the chord between its ends (0 when straight). */
function sag(run: { x: number; y: number }[]): number {
  const first = run[0]!;
  const last = run.at(-1)!;
  const mid = run[Math.floor(run.length / 2)]!;
  return mid.y - (first.y + last.y) / 2;
}

describe("project", () => {
  it("applies the homography and rejects points behind the camera", () => {
    const scaled = [
      [2, 0, 1],
      [0, 2, 1],
      [0, 0, 2],
    ];

    expect(project(scaled, { x: 1, y: 3 })).toEqual({ x: 1.5, y: 3.5 });
    expect(project([...IDENTITY.slice(0, 2), [0, -1, 1]], { x: 0, y: 2 })).toBeNull();
  });

  it("splits a line where it passes behind the camera", () => {
    // w = 1 - y / 10: positive for y below 10, behind the camera beyond.
    const matrix = [...IDENTITY.slice(0, 2), [0, -0.1, 1]];

    const runs = projectLine(matrix, { from: { x: 0, y: 0 }, to: { x: 0, y: 20 }, dashed: false });

    expect(runs).toHaveLength(1);
    expect(runs[0]!.at(-1)!.y).toBeGreaterThan(0);
    expect(runs[0]!.length).toBeLessThan(25);
  });

  it("bends a court line through a lens, and leaves it straight without one", () => {
    // A horizontal court line projected off-centre, near the top of the frame.
    const matrix = [
      [0.04, 0, 0.5],
      [0, 0, 0.15],
      [0, 0, 1],
    ];
    const line = { from: { x: -10, y: 0 }, to: { x: 10, y: 0 }, dashed: false };

    const straight = projectLine(matrix, line)[0]!;
    const bent = projectLine(matrix, line, { k1: 0.1, aspect: 16 / 9 })[0]!;

    expect(sag(straight)).toBeCloseTo(0, 9);
    // Barrel distortion pulls the ends towards the centre more than the middle: the line bows.
    expect(Math.abs(sag(bent))).toBeGreaterThan(0.002);
  });

  it("draws the court lines and the dashed Zone boundaries", () => {
    expect(COURT_LINES.filter((l) => l.dashed).map((l) => l.from.y)).toEqual([
      -18, -12, -9, 9, 12, 18,
    ]);
  });
});

describe("distort", () => {
  it("matches the server's Lens.distort on the shared golden fixture", () => {
    // Generated from `Lens.distort` in src/pb_tokei/calibration.py and asserted by pytest too.
    expect(LENS_GOLDEN.length).toBeGreaterThanOrEqual(20);
    for (const { k1, aspect, point, distorted } of LENS_GOLDEN) {
      const got = distort({ x: point[0]!, y: point[1]! }, { k1, aspect });
      expect(got.x).toBeCloseTo(distorted[0]!, 12);
      expect(got.y).toBeCloseTo(distorted[1]!, 12);
    }
  });

  it("inverts the server's undistortion across the frame", () => {
    const lens = { k1: 0.12, aspect: 16 / 9 };
    for (const x of [0, 0.2, 0.5, 0.8, 1]) {
      for (const y of [0, 0.3, 0.5, 1]) {
        const back = distort(undistort({ x, y }, lens), lens);
        // Within a millionth of the frame: far below a pixel.
        expect(back.x).toBeCloseTo(x, 6);
        expect(back.y).toBeCloseTo(y, 6);
      }
    }
  });

  it("undistort inverts distort on the shared golden fixture", () => {
    for (const { k1, aspect, point, distorted } of LENS_GOLDEN) {
      const got = undistort({ x: distorted[0]!, y: distorted[1]! }, { k1, aspect });
      expect(got.x).toBeCloseTo(point[0]!, 5);
      expect(got.y).toBeCloseTo(point[1]!, 5);
    }
  });

  it("moves points by their distance from the centre in pixels, and not at all without k1", () => {
    const lens = { k1: 0.1, aspect: 16 / 9 };
    // 300 px right of and below the centre of a 1920x1080 frame.
    const right = distort({ x: 0.5 + 300 / 1920, y: 0.5 }, lens);
    const below = distort({ x: 0.5, y: 0.5 + 300 / 1080 }, lens);

    expect((right.x - 0.5) * 1920).toBeCloseTo((below.y - 0.5) * 1080, 9);
    expect((right.x - 0.5) * 1920).toBeLessThan(300);
    expect(distort({ x: 0.9, y: 0.1 }, { k1: 0, aspect: 16 / 9 })).toEqual({ x: 0.9, y: 0.1 });
  });
});

describe("calibrationKeyFor", () => {
  it("names the Calibration the first click creates", () => {
    const edit = placeLandmark([], SEGMENT, 1234, "near_kitchen_left", { x: 0.2, y: 0.7 });

    expect(calibrationKeyFor(SEGMENT, undefined)).toBe(fitKey(edit.edited!));
  });

  it("names the Calibration in effect when there is one", () => {
    const existing = cal("main", 400);

    expect(calibrationKeyFor(SEGMENT, existing)).toBe("main:400");
  });
});

describe("currentFit", () => {
  const placed = cal(
    "main",
    0,
    {
      near_kitchen_left: { x: 0.1, y: 0.2, frame: 5 },
      far_kitchen_left: { x: 0.3, y: 0.4, frame: 8 },
    },
    ["near_baseline_left"],
  );
  const fit = {
    camera_view: "main",
    effective_from_frame: 0,
    reference_frame: 5,
    landmarks: placed.landmarks,
    not_visible: placed.not_visible,
  } as CalibrationOut;
  const fits = new Map([[fitKey(placed), fit]]);

  it("returns the fit of exactly these Landmarks, in any order", () => {
    const reordered = {
      ...placed,
      landmarks: {
        far_kitchen_left: { x: 0.3, y: 0.4, frame: 8 },
        near_kitchen_left: { x: 0.1, y: 0.2, frame: 5 },
      },
    };

    expect(currentFit(fits, reordered)).toBe(fit);
  });

  it("returns nothing while an edit (coords, frame, or not_visible) is unsaved", () => {
    const moved = {
      ...placed,
      landmarks: { ...placed.landmarks, near_kitchen_left: { x: 0.1, y: 0.3, frame: 5 } },
    };
    const reframed = {
      ...placed,
      landmarks: { ...placed.landmarks, far_kitchen_left: { x: 0.3, y: 0.4, frame: 5 } },
    };
    const differentNotVisible = { ...placed, not_visible: [] };

    expect(currentFit(fits, moved)).toBeUndefined();
    expect(currentFit(fits, reframed)).toBeUndefined();
    expect(currentFit(fits, differentNotVisible)).toBeUndefined();
    expect(currentFit(fits, cal("main", 5))).toBeUndefined();
  });
});

describe("reuseCalibration", () => {
  const original = cal("main", 26, { near_kitchen_left: { x: 0.1, y: 0.2, frame: 31 } }, [
    "near_baseline_left",
  ]);
  const moved = cal("main", 600, { near_kitchen_left: { x: 0.4, y: 0.5, frame: 605 } });
  // The camera is back at the frame-26 angle in this later segment.
  const later: PlaySegment = { start_frame: 900, end_frame: 1100, camera_view: "main" };

  it("carries over an earlier Calibration's points (with their original frames) from the segment's start", () => {
    const edit = reuseCalibration([original, moved], original, later, 950);

    expect(edit.calibrations).toHaveLength(3);
    expect(edit.edited).toEqual({
      camera_view: "main",
      effective_from_frame: 900,
      reference_frame: 950,
      landmarks: original.landmarks,
      not_visible: original.not_visible,
    });
    expect(edit.edited!.landmarks).not.toBe(original.landmarks);
    expect(edit.edited!.landmarks.near_kitchen_left?.frame).toBe(31);
    expect(calibrationAt(edit.calibrations, "main", 1000)).toBe(edit.edited);
  });

  it("replaces the points of a Calibration already starting with the segment", () => {
    const here = cal("main", 900, { far_kitchen_left: { x: 0.6, y: 0.3, frame: 905 } });

    const edit = reuseCalibration([original, moved, here], original, later, 950);

    const replaced = {
      ...here,
      reference_frame: 950,
      landmarks: original.landmarks,
      not_visible: original.not_visible,
    };
    expect(edit.calibrations).toEqual([original, moved, replaced]);
    expect(edit.edited).toBe(edit.calibrations[2]);
    expect(edit.edited!.landmarks).not.toBe(original.landmarks);
  });

  it("does nothing the second time, once the segment uses those points", () => {
    const once = reuseCalibration([original, moved], original, later, 950);

    const twice = reuseCalibration(once.calibrations, original, later, 960);

    expect(twice.calibrations).toBe(once.calibrations);
    expect(twice.message).toMatch(/already uses these points/);
  });

  it("does nothing when that Calibration is already in effect", () => {
    const list = [original];

    expect(reuseCalibration(list, original, later, 950).calibrations).toBe(list);
  });

  it("refuses when another Calibration starts inside the segment", () => {
    const inside = cal("main", 1000, { far_kitchen_left: { x: 0.6, y: 0.3, frame: 1005 } });
    const list = [original, moved, inside];

    const edit = reuseCalibration(list, original, later, 950);

    expect(edit.calibrations).toBe(list);
    expect(edit.message).toMatch(/starts inside this Play Segment, at frame 1000/);
  });

  it("refuses another view's Calibration", () => {
    const list = [original, cal("sideline", 0)];

    const edit = reuseCalibration(list, list[1]!, later, 950);

    expect(edit.calibrations).toBe(list);
    expect(edit.message).toMatch(/Sideline View Calibration/);
  });
});

describe("reuseBlocker", () => {
  const original = cal("main", 26, { near_kitchen_left: { x: 0.1, y: 0.2, frame: 31 } });
  const moved = cal("main", 600, { near_kitchen_left: { x: 0.4, y: 0.5, frame: 605 } });
  const later: PlaySegment = { start_frame: 900, end_frame: 1100, camera_view: "main" };

  it("allows an earlier angle on a segment using different points", () => {
    expect(reuseBlocker([original, moved], original, later)).toBeNull();
  });

  it("blocks the Calibration in effect, or any with the same points", () => {
    expect(reuseBlocker([original, moved], moved, later)).not.toBeNull();
    const copy = cal("main", 700, { ...original.landmarks });
    expect(reuseBlocker([original, copy], original, later)).not.toBeNull();
  });

  it("ignores a Calibration starting after the segment", () => {
    expect(reuseBlocker([original, moved, cal("main", 1101)], original, later)).toBeNull();
  });
});

describe("reanchorCalibration", () => {
  it("starts a fresh empty Calibration at the playhead inside a Play Segment", () => {
    const existing = cal("main", 1000, { near_kitchen_left: { x: 0.2, y: 0.5, frame: 1005 } });

    const edit = reanchorCalibration([existing], SEGMENT, 1450);

    expect(edit.calibrations).toHaveLength(2);
    expect(edit.edited).toEqual({
      camera_view: "main",
      effective_from_frame: 1450,
      reference_frame: 1450,
      landmarks: {},
      not_visible: [],
    });
    expect(calibrationAt(edit.calibrations, "main", 1450)).toBe(edit.edited);
  });

  it("refuses when a Calibration of the same view already starts at that frame", () => {
    const existing = cal("main", 1450);

    const edit = reanchorCalibration([existing], SEGMENT, 1450);

    expect(edit.calibrations).toEqual([existing]);
    expect(edit.message).toMatch(/already starts at frame 1450/);
  });
});

describe("unmappedRangeAt", () => {
  const ranges = [
    { start_frame: 200, end_frame: 250, camera_view: "sideline" as const },
    { start_frame: 400, end_frame: 400, camera_view: "main" as const },
  ];

  it("finds the inclusive range containing the frame", () => {
    expect(unmappedRangeAt(ranges, 200)).toBe(ranges[0]);
    expect(unmappedRangeAt(ranges, 250)).toBe(ranges[0]);
    expect(unmappedRangeAt(ranges, 400)).toBe(ranges[1]);
    expect(unmappedRangeAt(ranges, 199)).toBeUndefined();
    expect(unmappedRangeAt(ranges, 251)).toBeUndefined();
  });
});

describe("landmarkHighlight", () => {
  // Maps court feet x in [-10, 10], y in [-22, 22] linearly into [0.1, 0.9] x [0.06, 0.94].
  const COURT_MATRIX = [
    [0.04, 0, 0.5],
    [0, -0.02, 0.5],
    [0, 0, 1],
  ];

  it("returns none when no Landmark is selected", () => {
    const c = cal("main", 1000, { near_kitchen_left: { x: 0.2, y: 0.6, frame: 1005 } });

    expect(
      landmarkHighlight({
        selected: null,
        calibration: c,
        frame: 1005,
        matrix: COURT_MATRIX,
      }),
    ).toEqual({ kind: "none" });
  });

  it("returns marker when the selected Landmark was clicked on this frame, even without a matrix", () => {
    const c = cal("main", 1000, { near_kitchen_left: { x: 0.2, y: 0.6, frame: 1005 } });

    expect(
      landmarkHighlight({
        selected: "near_kitchen_left",
        calibration: c,
        frame: 1005,
        matrix: null,
      }),
    ).toEqual({ kind: "marker", at: { x: 0.2, y: 0.6 } });
  });

  it("returns marker on the reference frame for an other-frame Landmark drawn resolved or raw", () => {
    const c = cal("main", 1000, { near_kitchen_left: { x: 0.2, y: 0.6, frame: 1020 } });

    // Drawn dashed at its in-frame resolved position.
    expect(
      landmarkHighlight({
        selected: "near_kitchen_left",
        calibration: c,
        frame: 1005,
        resolvedLandmarks: { near_kitchen_left: { x: 0.25, y: 0.62 } },
        matrix: COURT_MATRIX,
      }),
    ).toEqual({ kind: "marker", at: { x: 0.25, y: 0.62 } });

    // Drawn dashed at its raw position when unresolved (e.g. carried over or fitting).
    expect(
      landmarkHighlight({
        selected: "near_kitchen_left",
        calibration: c,
        frame: 1005,
        resolvedLandmarks: {},
        matrix: null,
      }),
    ).toEqual({ kind: "marker", at: { x: 0.2, y: 0.6 } });

    // Resolved outside the picture -> marker is hidden, so falls back to ghost if projected inside.
    expect(
      landmarkHighlight({
        selected: "near_kitchen_left",
        calibration: c,
        frame: 1005,
        resolvedLandmarks: { near_kitchen_left: { x: -0.1, y: 0.6 } },
        matrix: COURT_MATRIX,
      }),
    ).toEqual({ kind: "ghost", at: { x: expect.closeTo(0.1), y: expect.closeTo(0.64) } });
  });

  it("returns marker at the live drag position while dragging the selected Landmark", () => {
    const c = cal("main", 1000, { near_kitchen_left: { x: 0.2, y: 0.6, frame: 1020 } });

    expect(
      landmarkHighlight({
        selected: "near_kitchen_left",
        calibration: c,
        frame: 1050,
        drag: { landmark: "near_kitchen_left", at: { x: 0.4, y: 0.5 } },
        matrix: COURT_MATRIX,
      }),
    ).toEqual({ kind: "marker", at: { x: 0.4, y: 0.5 } });
  });

  it("returns ghost at the projected court point for remaining, not-visible, and off-ref other-frame Landmarks", () => {
    const c = cal("main", 1000, { near_kitchen_left: { x: 0.2, y: 0.6, frame: 1005 } }, [
      "far_kitchen_centre",
    ]);

    // Remaining Landmark: courtPoint("far_kitchen_right") = { x: 10, y: 7 } -> { x: 0.9, y: 0.36 }.
    expect(
      landmarkHighlight({
        selected: "far_kitchen_right",
        calibration: c,
        frame: 1005,
        matrix: COURT_MATRIX,
      }),
    ).toEqual({ kind: "ghost", at: { x: 0.9, y: 0.36 } });

    // Not-visible Landmark that projects in-frame still gets a ghost: { x: 0, y: 7 } -> { x: 0.5, y: 0.36 }.
    expect(
      landmarkHighlight({
        selected: "far_kitchen_centre",
        calibration: c,
        frame: 1005,
        matrix: COURT_MATRIX,
      }),
    ).toEqual({ kind: "ghost", at: { x: 0.5, y: 0.36 } });

    // Clicked on reference frame 1005, now viewing off-ref frame 1020 -> no marker here, gets ghost.
    expect(
      landmarkHighlight({
        selected: "near_kitchen_left",
        calibration: c,
        frame: 1020,
        matrix: COURT_MATRIX,
      }),
    ).toEqual({ kind: "ghost", at: { x: expect.closeTo(0.1), y: expect.closeTo(0.64) } });
  });

  it("returns none when no matrix is available (no fit or unmapped frame)", () => {
    const c = cal("main", 1000, { near_kitchen_left: { x: 0.2, y: 0.6, frame: 1005 } });

    expect(
      landmarkHighlight({
        selected: "far_kitchen_right",
        calibration: c,
        frame: 1005,
        matrix: undefined,
      }),
    ).toEqual({ kind: "none" });

    expect(
      landmarkHighlight({
        selected: "near_kitchen_left",
        calibration: c,
        frame: 1020,
        matrix: null,
      }),
    ).toEqual({ kind: "none" });
  });

  it("returns none when the projected court point lies outside the picture or behind the camera", () => {
    const c = cal("main", 1000);

    // Projects far_baseline_right (10, 22) to (1.5, 0.5) -> outside [0, 1]^2.
    const outOfPicture = [
      [0.1, 0, 0.5],
      [0, 0, 0.5],
      [0, 0, 1],
    ];
    expect(
      landmarkHighlight({
        selected: "far_baseline_right",
        calibration: c,
        frame: 1005,
        matrix: outOfPicture,
      }),
    ).toEqual({ kind: "none" });

    // w = 1 - y = 1 - 22 = -21 <= 0 -> behind the camera.
    const behindCamera = [
      [0.04, 0, 0.5],
      [0, -0.02, 0.5],
      [0, -1, 1],
    ];
    expect(
      landmarkHighlight({
        selected: "far_baseline_centre",
        calibration: c,
        frame: 1005,
        matrix: behindCamera,
      }),
    ).toEqual({ kind: "none" });
  });
});

describe("unproject", () => {
  // Perspective Main View court_to_image: camera elevated behind the near baseline looking forward.
  const MAIN_PERSPECTIVE = [
    [0.028, 0.004, 0.5],
    [0.001, -0.014, 0.55],
    [0.001, 0.018, 1.0],
  ];
  // Rotated perspective Sideline View court_to_image: camera off the right sideline looking across.
  const SIDELINE_PERSPECTIVE = [
    [-0.006, 0.019, 0.48],
    [0.022, 0.003, 0.58],
    [0.014, 0.005, 1.0],
  ];
  const COURT_SAMPLES = [
    { x: 0, y: 0 },
    { x: -10, y: -22 },
    { x: 10, y: -22 },
    { x: -10, y: 22 },
    { x: 10, y: 22 },
    { x: -7, y: -7 },
    { x: 6.5, y: 7 },
    { x: -13, y: 15 },
    { x: 12, y: -14 },
  ];

  it("round-trips court → image → court across perspective Main and Sideline Views with and without lens distortion", () => {
    const lenses = [
      null,
      { k1: 0, aspect: 16 / 9 },
      { k1: 0.09, aspect: 16 / 9 },
      { k1: 0.14, aspect: 16 / 9 },
      { k1: -0.05, aspect: 4 / 3 },
    ];
    for (const matrix of [MAIN_PERSPECTIVE, SIDELINE_PERSPECTIVE]) {
      for (const lens of lenses) {
        for (const courtPt of COURT_SAMPLES) {
          const imagePt = project(matrix, courtPt, lens);
          expect(imagePt).not.toBeNull();
          const roundTripped = unproject(matrix, imagePt!, lens);
          expect(roundTripped).not.toBeNull();
          expect(roundTripped!.x).toBeCloseTo(courtPt.x, 4);
          expect(roundTripped!.y).toBeCloseTo(courtPt.y, 4);

          const reprojected = project(matrix, roundTripped!, lens);
          expect(reprojected).not.toBeNull();
          expect(reprojected!.x).toBeCloseTo(imagePt!.x, 5);
          expect(reprojected!.y).toBeCloseTo(imagePt!.y, 5);
        }
      }
    }
  });

  it("is invariant to positive matrix scaling", () => {
    const lens = { k1: 0.09, aspect: 16 / 9 };
    const courtPt = { x: -4.2, y: 11.7 };
    const imagePt = project(MAIN_PERSPECTIVE, courtPt, lens)!;
    for (const factor of [1e-5, 1e5]) {
      const scaled = MAIN_PERSPECTIVE.map((row) => row.map((v) => v * factor));
      const got = unproject(scaled, imagePt, lens);
      expect(got).not.toBeNull();
      expect(got!.x).toBeCloseTo(courtPt.x, 4);
      expect(got!.y).toBeCloseTo(courtPt.y, 4);
    }
  });

  it("returns null for image points on or above the horizon (w <= 0)", () => {
    // Simple perspective where y_img = (0.5 - 0.02 * y_court) / (1 + 0.05 * y_court).
    // Horizon (y_court -> +inf) sits at y_img = -0.02 / 0.05 = -0.4; let's place the horizon at y_img = 0.2:
    // y_img = (0.2 * 0.05 * y + 0.6) / (0.05 * y + 1) = (0.01 * y + 0.6) / (0.05 * y + 1)
    const withVisibleHorizon = [
      [0.02, 0, 0.5],
      [0, 0.01, 0.6],
      [0, 0.05, 1],
    ];
    // Below horizon (y_img = 0.6 -> court (0, 0)): valid.
    const onCourt = unproject(withVisibleHorizon, { x: 0.5, y: 0.6 });
    expect(onCourt).not.toBeNull();
    expect(onCourt!.x).toBeCloseTo(0, 6);
    expect(onCourt!.y).toBeCloseTo(0, 6);
    // On horizon (y_img = 0.2) and above horizon (y_img = 0.1): rejected.
    expect(unproject(withVisibleHorizon, { x: 0.5, y: 0.2 })).toBeNull();
    expect(unproject(withVisibleHorizon, { x: 0.5, y: 0.1 })).toBeNull();
  });

  it("returns null for singular, non-finite, or malformed matrices", () => {
    const singular = [
      [1, 2, 3],
      [2, 4, 6],
      [0, 0, 1],
    ];
    const nonFinite = [
      [Number.NaN, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ];
    expect(unproject(singular, { x: 0.5, y: 0.5 })).toBeNull();
    expect(unproject(nonFinite, { x: 0.5, y: 0.5 })).toBeNull();
    expect(unproject([[1, 0]], { x: 0.5, y: 0.5 })).toBeNull();
  });
});
