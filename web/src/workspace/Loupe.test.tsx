// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Loupe } from "./Loupe";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function video1080p() {
  const video = document.createElement("video");
  Object.defineProperties(video, {
    videoWidth: { value: 1920 },
    videoHeight: { value: 1080 },
  });
  return video;
}

const RECT = { left: 0, top: 0, width: 960, height: 540, sourceWidth: 1920, sourceHeight: 1080 };

it("copies a 4× square of the video around the pointer and redraws after a seek", () => {
  const drawImage = vi.fn<(...args: unknown[]) => void>();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
  } as unknown as CanvasRenderingContext2D);
  const video = video1080p();

  const { unmount } = render(
    <Loupe videoRef={{ current: video }} rect={RECT} pointer={{ x: 0.5, y: 0.5 }} />,
  );

  // 132 / 4 = 33 CSS pixels of a picture shown at half size: 66 video pixels, centred.
  expect(drawImage).toHaveBeenCalledTimes(1);
  expect(drawImage.mock.calls[0]?.slice(0, 5)).toEqual([video, 927, 507, 66, 66]);

  video.dispatchEvent(new Event("seeked"));
  expect(drawImage).toHaveBeenCalledTimes(2);

  unmount();
  video.dispatchEvent(new Event("seeked"));
  expect(drawImage).toHaveBeenCalledTimes(2);
});
