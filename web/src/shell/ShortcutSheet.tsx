import { useEffect, useRef } from "react";
import { useBackdropClick } from "./backdropClick";

const GROUPS: [string, [string[], string][]][] = [
  [
    "Home",
    [
      [["J", "K", "↑", "↓"], "Move between Matches"],
      [["Enter"], "Open the selected Match's next step"],
      [["E", "R"], "Edit the selected Match or open its Report"],
      [["N"], "New Match"],
      [["/"], "Focus the Match filter"],
      [["Esc", "Enter"], "Leave the Match filter"],
      [["1–6"], "All, Needs video, Calibrate, Annotate, Review, Done"],
    ],
  ],
  [
    "Playback",
    [
      [["Space"], "Play / pause"],
      [["←", "→"], "One frame back / forward"],
      [["⇧←", "⇧→"], "±1 second"],
      [["⌥←", "⌥→"], "±10 seconds"],
      [["[", "]"], "Slower / faster"],
      [["\\"], "Back to 1×"],
      [["/"], "Go to a frame or time"],
      [["⇧PgUp", "⇧PgDn"], "Previous / next Game of a Franchise Match, at the same frame"],
    ],
  ],
  [
    "Timeline",
    [
      [["-", "="], "Zoom out / in around the playhead"],
      [
        ["Scroll ↑ / ↓", "Pinch"],
        "Zoom at the pointer when paused, or at the playhead while playing or over track headers",
      ],
      [["⇧Scroll", "Swipe ↔", "Middle drag"], "Pan the Timeline"],
      [["Scroll or middle drag on Overview"], "Move the visible window"],
      [["Drag"], "Scrub on the ruler or tracks"],
      [
        ["Right-click"],
        "Show actions and shortcuts on Timeline items, empty lanes or Rallies rows",
      ],
      [["Esc"], "Close the context menu"],
      [
        ["Drag Rally edge"],
        "Move its start or end in Annotate and Review; snaps to nearby edges and the playhead. Open-ended Rallies have a start handle",
      ],
      [
        ["Drag Play Segment edge"],
        "Move its start or end in any workspace; snaps to nearby edges and the playhead",
      ],
      [["⌥ + drag edge"], "Turn snapping off while dragging a Rally or Play Segment edge"],
      [["⌘Z", "⇧⌘Z"], "Undo / redo a Timeline edit in any workspace"],
    ],
  ],
  [
    "Court",
    [
      [["Scroll ↑ / ↓", "Trackpad pinch"], "Zoom around the pointer"],
      [["Space + drag", "Middle drag"], "Pan the Court diagram"],
      [["Fit", "Double-click surround"], "Fit the whole playing area"],
      [["`"], "Swap Court and Monitor in Annotate and Review"],
    ],
  ],
  [
    "Calibrate: Play Segments",
    [
      [["⇧I"], "Start a segment, or move the start of the segment under the playhead"],
      [["⇧O"], "End a pending segment, or move the end of the segment under the playhead"],
      [["⌘K", "Ctrl+K"], "Split Play Segment at playhead after its first frame"],
      [["1", "2"], "Main View / Sideline View"],
      [["⌫"], "Remove the segment under the playhead"],
      [["Esc"], "Clear Play Segment selection and drop any pending segment"],
      [["⌘Z", "⇧⌘Z"], "Undo / redo"],
    ],
  ],
  [
    "Calibrate: Landmarks",
    [
      [["A"], "Auto-detect the remaining Landmarks on this frame"],
      [["Click"], "Place the highlighted Landmark on the video"],
      [["Drag"], "Move a placed Landmark"],
      [["V"], "Mark the selected Landmark as not visible"],
      [["C"], "Confirm a carried-over Landmark on the current frame"],
      [["Tab"], "Skip to the next Landmark"],
      [["X"], "Clear the selected Landmark"],
      [["N"], "New Calibration from this Play Segment, carrying over the one in effect"],
    ],
  ],
  [
    "Annotate: Rallies",
    [
      [["⇧I"], "Start an open-ended Rally here, or move the selected Rally's start"],
      [["⇧O"], "End the selected Rally here"],
      [["⌘K", "Ctrl+K"], "Split Rally at playhead (when strictly inside the selected Rally)"],
      [["⇧P", "⇧2", "⇧X"], "Referee Call: Point / Second server / Side out (again clears)"],
      [["⇧S"], "Edit Score called: pick a chip or type into the slots"],
      [["P", "S", "X", "O"], "In the Score picker: Point / Second server / Side out / Opening"],
      [["Enter"], "In the Score picker with empty slots: accept the shown score as Observed"],
      [["Tab", "⇧Tab"], "Move between inline Rally editors"],
      [["⇧C"], "Challenge: challenger, original call, ruling"],
      [["⇧U"], "Insert an Unseen Rally after this one"],
      [["⇧⌫"], "Delete the selected Rally"],
      [["Enter"], "Mark the Rally Done and go to the next"],
      [["⇧Enter"], "Start the next Game at the playhead (not inside a Rally)"],
      [["PgUp", "PgDn"], "Previous / next Rally"],
      [["F8", "⇧F8"], "Next / previous rule issue"],
      [["Space"], "Play; pauses at the Rally's end (again replays it until Done)"],
    ],
  ],
  [
    "Annotate: Shots",
    [
      [["M"], "Add a Shot here, with Players' tracked positions and Settled"],
      [["⇧B"], "Set the selected Shot’s first bounce at the playhead"],
      [["↑", "↓"], "Previous / next Shot"],
      [["S", "H", "L", "O"], "Shot Class: Soft / Hard / Lob / Overhead"],
      [["V", "B"], "Contact Kind: Volley / Bounce"],
      [["X", "⇧H"], "Hitter: partner / other Team"],
      [["E", "T"], "Erne / ATP"],
      [["1", "2", "3", "4", "5"], "Error: Net, Out, Kitchen Fault, Double Hit, Body Hit"],
      [["6", "7", "8", "9"], "Error: Net Touch, Net Plane, Service Fault, Two-Bounce"],
      [["5 5", "3 3"], "Again: cycle the hit opponent / the faulting Player"],
      [["0"], "Clear the Error"],
      [["G", "⇧G"], "Odd / even Observation Gap after this Shot (again removes)"],
      [["⌫"], "Delete the selected Shot or gap"],
      [
        ["Click court", "Click video"],
        "Set the landing (ground bounce on mapped frames; Alt+click video over a Player); paused, a 4× magnifier follows the pointer",
      ],
      [["Drag dot"], "Fix this Shot's position (no Calibration needed)"],
      [["Tab", "⇧Tab"], "Move the field cursor"],
      [["C"], "Cycle the field's certainty: Observed → Inferred → Unknown"],
      [["A"], "Accept the field's Inferred value as Observed"],
      [["Esc"], "Close a form, cancel Player placement, or deselect the Shot then the Rally"],
      [["⌘Z", "⇧⌘Z"], "Undo / redo"],
    ],
  ],
  [
    "Soft or Hard?",
    [
      [
        ["Soft"],
        "Descending as it crosses the net and landing (or, for a Volley, would land) in the opponent's Frontcourt",
      ],
      [["Hard"], "Anything else that isn't a Lob or Overhead"],
    ],
  ],
  [
    "Players (Calibrate & Annotate)",
    [
      [["Click box"], "Bind the selected Player to a detected person (auto-advances)"],
      [
        ["Drag dot"],
        "Override a Player's foot position on the Monitor (or Court, with no Shot selected)",
      ],
      [["Click dot again", "Esc"], "Cancel Player placement in Annotate"],
      [["⌘Z", "⇧⌘Z"], "Undo / redo anchor and end-change edits"],
    ],
  ],
  [
    "App",
    [
      [["?"], "This sheet"],
      [["Esc"], "Close"],
    ],
  ],
];

/** The shortcuts and gestures that work today. */
export function ShortcutSheet({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  const backdrop = useBackdropClick(onClose);
  return (
    <dialog
      ref={dialogRef}
      className="sheet-card shortcut-sheet"
      aria-labelledby="sheet-title"
      onClose={onClose}
      {...backdrop}
    >
      <header>
        <h2 id="sheet-title">Keyboard shortcuts</h2>
        <button type="button" className="button" onClick={onClose}>
          Close <kbd>Esc</kbd>
        </button>
      </header>
      <div className="sheet-grid">
        {GROUPS.map(([title, keys]) => (
          <div key={title}>
            <h3>{title}</h3>
            <dl>
              {keys.map(([combo, action]) => (
                <div key={action} style={{ display: "contents" }}>
                  <dt>
                    {combo.map((key) => (
                      <kbd key={key}>{key}</kbd>
                    ))}
                  </dt>
                  <dd>{action}</dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>
    </dialog>
  );
}
