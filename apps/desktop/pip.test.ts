import { expect, test } from "bun:test";
import { action, agentAction, canPictureInPicture, pictureInPictureTarget } from "./contract";
import { pages } from "./model";

function video(width: number, height: number, paused = false) {
  return {
    videoWidth: 640,
    videoHeight: 360,
    paused,
    ended: false,
    disablePictureInPicture: false,
    getBoundingClientRect: () => ({ width, height }),
  };
}

test("prefer playback, then rendered area in either playback state", () => {
  const small = video(300, 100);
  const large = video(250, 200);
  const paused = video(640, 360, true);
  expect(pictureInPictureTarget(null, [paused, small, large])).toBe(large);
  expect(pictureInPictureTarget(null, [large, small, paused])).toBe(large);
  large.paused = true;
  expect(pictureInPictureTarget(null, [large, paused])).toBe(paused);
  expect(pictureInPictureTarget(null, [paused, large])).toBe(paused);
});

test("ignore opted-out, ended and dimensionless videos, and exit existing Picture in Picture", () => {
  const v = video(640, 360);
  const invalid = [
    { ...v, disablePictureInPicture: true },
    { ...v, ended: true, paused: true },
    { ...v, videoWidth: 0 },
    { ...v, videoHeight: 0 },
  ];
  expect(pictureInPictureTarget(null, [])).toBeUndefined();
  expect(pictureInPictureTarget(null, invalid)).toBeUndefined();
  const fallback = video(160, 90, true);
  expect(pictureInPictureTarget(null, [...invalid, fallback])).toBe(fallback);
  expect(pictureInPictureTarget(v as HTMLVideoElement, [fallback])).toBe("exit");
});

test("only the displayed, committed owner web page can toggle Picture in Picture", () => {
  const url = "https://example.org/watch";
  const page = { getURL: () => url, isLoadingMainFrame: () => false };
  expect(canPictureInPicture(page, page, page, url)).toBeTrue();
  expect(canPictureInPicture(page, {}, page, url)).toBeFalse();
  expect(canPictureInPicture(page, page, {}, url)).toBeFalse();
  expect(canPictureInPicture(page, page, page, `${url}/next`)).toBeFalse();
  const loading = { ...page, isLoadingMainFrame: () => true };
  expect(canPictureInPicture(loading, loading, loading, url)).toBeFalse();
  for (const address of [...Object.keys(pages), `view-source:${url}`]) {
    const internal = { ...page, getURL: () => address };
    expect(canPictureInPicture(internal, internal, internal, address)).toBeFalse();
  }
  expect(action.safeParse(["command", "pictureInPicture"]).success).toBeTrue();
  expect(agentAction.safeParse(["pictureInPicture"]).success).toBeFalse();
});
