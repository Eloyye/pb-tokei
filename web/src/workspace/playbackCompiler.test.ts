// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { usePlayer } from "../player/usePlayer";
import { BallOverlay } from "./BallOverlay";
import { CourtDiagram } from "./CourtDiagram";
import { Monitor } from "./Monitor";
import { PlayerOverlay } from "./PlayerOverlay";
import { CourtPanel } from "./SidePanels";
import { Timeline } from "./Timeline";
import { Workspace } from "./Workspace";

const playbackFunctions = [
  Workspace,
  Monitor,
  PlayerOverlay,
  BallOverlay,
  CourtPanel,
  CourtDiagram,
  Timeline,
  usePlayer,
];
const memoCacheCall = /\bconst \$\s*=\s*(?:_c|\(0,\s*\w+\.c\))\([1-9]\d*\)/;

it.each(playbackFunctions.map((component) => ({ name: component.name, component })))(
  "$name allocates a React Compiler memo cache",
  ({ component }) => {
    expect(memoCacheCall.test(String(component))).toBe(true);
  },
);
