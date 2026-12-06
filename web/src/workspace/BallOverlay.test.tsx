// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BallTrackingFrameOut } from "../api/client";
import { BallOverlay } from "./BallOverlay";

afterEach(() => {
  cleanup();
});

function makeVideoRef(
  size: { width: number; height: number } | null = { width: 1000, height: 500 },
) {
  const video = document.createElement("video");
  Object.defineProperties(video, {
    clientWidth: { value: size?.width ?? 0, configurable: true },
    clientHeight: { value: size?.height ?? 0, configurable: true },
    videoWidth: { value: size?.width ?? 0, configurable: true },
    videoHeight: { value: size?.height ?? 0, configurable: true },
    offsetLeft: { value: 12, configurable: true },
    offsetTop: { value: 8, configurable: true },
  });
  return { current: video };
}

function point(
  frame: number,
  x: number,
  y: number,
  overrides: Partial<BallTrackingFrameOut> = {},
): BallTrackingFrameOut {
  return {
    frame,
    x,
    y,
    confidence: 0.92,
    interpolated: false,
    court_x: null,
    court_y: null,
    track_id: 1,
    ...overrides,
  };
}

describe("BallOverlay", () => {
  it("renders nothing when there is no picture rect or no ball points", () => {
    const empty = render(
      <BallOverlay videoRef={makeVideoRef()} frame={10} currentPoint={null} trail={[]} />,
    );
    expect(empty.container.firstChild).toBeNull();

    const noRect = render(
      <BallOverlay
        videoRef={makeVideoRef(null)}
        frame={10}
        currentPoint={point(10, 0.5, 0.5)}
        trail={[point(10, 0.5, 0.5)]}
      />,
    );
    expect(noRect.container.firstChild).toBeNull();

    const loneTrailPoint = render(
      <BallOverlay
        videoRef={makeVideoRef()}
        frame={40}
        currentPoint={null}
        trail={[point(10, 0.5, 0.5)]}
      />,
    );
    expect(loneTrailPoint.container.firstChild).toBeNull();
  });

  it("draws a solid dot and fading solid trail segments for detected frames and is read-only", () => {
    const p1 = point(10, 0.2, 0.4);
    const p2 = point(11, 0.3, 0.5);
    const p3 = point(12, 0.4, 0.6);

    const { container } = render(
      <BallOverlay videoRef={makeVideoRef()} frame={12} currentPoint={p3} trail={[p1, p2, p3]} />,
    );

    const layer = container.querySelector<HTMLElement>(".ball-track-layer");
    expect(layer).not.toBeNull();
    expect(layer?.style.left).toBe("12px");
    expect(layer?.style.top).toBe("8px");
    expect(layer?.style.width).toBe("1000px");
    expect(layer?.style.height).toBe("500px");
    expect(layer?.querySelectorAll("button")).toHaveLength(0);

    const svg = container.querySelector<SVGSVGElement>("svg.ball-track-svg");
    expect(svg?.getAttribute("role")).toBe("img");
    expect(svg?.getAttribute("aria-label")).toBe("Ball track");

    const segments = [...container.querySelectorAll<SVGLineElement>(".ball-trail-segment")];
    expect(segments).toHaveLength(2);
    expect(segments[0]?.classList.contains("detected")).toBe(true);
    expect(segments[0]?.dataset.interpolated).toBe("false");
    expect(segments[0]?.getAttribute("x1")).toBe("200");
    expect(segments[0]?.getAttribute("y1")).toBe("200");
    expect(segments[0]?.getAttribute("x2")).toBe("300");
    expect(segments[0]?.getAttribute("y2")).toBe("250");
    expect(segments[1]?.getAttribute("x2")).toBe("400");
    expect(segments[1]?.getAttribute("y2")).toBe("300");
    expect(Number(segments[1]?.style.strokeOpacity)).toBeGreaterThan(
      Number(segments[0]?.style.strokeOpacity),
    );

    const halos = container.querySelectorAll<SVGLineElement>(".ball-trail-halo");
    expect(halos).toHaveLength(2);

    const dot = container.querySelector<SVGCircleElement>(".ball-track-dot");
    expect(dot?.classList.contains("detected")).toBe(true);
    expect(dot?.dataset.interpolated).toBe("false");
    expect(dot?.getAttribute("cx")).toBe("400");
    expect(dot?.getAttribute("cy")).toBe("300");
    expect(dot?.getAttribute("r")).toBe("5");
    expect(container.querySelector(".ball-track-dot-halo")).not.toBeNull();
  });

  it("draws a hollow dashed dot and dashed trail segments for interpolated frames", () => {
    const p1 = point(20, 0.1, 0.2, { interpolated: false });
    const p2 = point(21, 0.2, 0.3, { interpolated: true });
    const p3 = point(22, 0.3, 0.4, { interpolated: true });

    const { container } = render(
      <BallOverlay videoRef={makeVideoRef()} frame={22} currentPoint={p3} trail={[p1, p2, p3]} />,
    );

    const svg = container.querySelector<SVGSVGElement>("svg.ball-track-svg");
    expect(svg?.getAttribute("aria-label")).toBe("Ball track (interpolated)");

    const segments = [...container.querySelectorAll<SVGLineElement>(".ball-trail-segment")];
    expect(segments).toHaveLength(2);
    for (const seg of segments) {
      expect(seg.classList.contains("interpolated")).toBe(true);
      expect(seg.dataset.interpolated).toBe("true");
    }

    const dot = container.querySelector<SVGCircleElement>(".ball-track-dot");
    expect(dot?.classList.contains("interpolated")).toBe(true);
    expect(dot?.dataset.interpolated).toBe("true");
    expect(dot?.getAttribute("r")).toBe("5.5");

    const closing = render(
      <BallOverlay
        videoRef={makeVideoRef()}
        frame={22}
        currentPoint={point(22, 0.3, 0.4, { interpolated: false })}
        trail={[
          point(20, 0.1, 0.2, { interpolated: false }),
          point(21, 0.2, 0.3, { interpolated: true }),
          point(22, 0.3, 0.4, { interpolated: false }),
        ]}
      />,
    );
    expect(closing.container.querySelector("svg.ball-track-svg")?.getAttribute("aria-label")).toBe(
      "Ball track",
    );
    const closingSegments = [
      ...closing.container.querySelectorAll<SVGLineElement>(".ball-trail-segment"),
    ];
    expect(closingSegments).toHaveLength(2);
    expect(closingSegments.every((seg) => seg.dataset.interpolated === "true")).toBe(true);
    const closingDot = closing.container.querySelector<SVGCircleElement>(".ball-track-dot");
    expect(closingDot?.classList.contains("detected")).toBe(true);
    expect(closingDot?.dataset.interpolated).toBe("false");
  });

  it("breaks the trail across frame gaps and track_id changes and labels trail-only frames", () => {
    const trail = [
      point(10, 0.1, 0.1, { track_id: 1 }),
      point(11, 0.2, 0.2, { track_id: 1 }),
      point(13, 0.3, 0.3, { track_id: 1 }),
      point(14, 0.4, 0.4, { track_id: 1 }),
      point(15, 0.8, 0.8, { track_id: 2 }),
      point(16, 0.85, 0.85, { track_id: 2 }),
    ];

    const { container } = render(
      <BallOverlay videoRef={makeVideoRef()} frame={18} currentPoint={null} trail={trail} />,
    );

    const svg = container.querySelector<SVGSVGElement>("svg.ball-track-svg");
    expect(svg?.getAttribute("aria-label")).toBe("Ball trail");
    expect(container.querySelector(".ball-track-dot")).toBeNull();

    const segments = [...container.querySelectorAll<SVGLineElement>(".ball-trail-segment")];
    expect(segments).toHaveLength(3);
    expect(
      segments.map((seg) => [Number(seg.getAttribute("x1")), Number(seg.getAttribute("x2"))]),
    ).toEqual([
      [100, 200],
      [300, 400],
      [800, 850],
    ]);
  });
});
