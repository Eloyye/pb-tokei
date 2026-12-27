# Landmarks are found by a network and refitted to the tape

_Supersedes how [ADR 0031](0031-landmarks-are-detected-from-painted-lines-on-the-cpu.md) finds the court. Its rules for naming, placing and filling Landmarks stand. Builds on [ADR 0028](0028-ball-model-versions-are-pinned-in-a-registry-and-served-from-private-r2.md)._

ADR 0031 searched each frame for the court from its white lines alone. It worked on synthetic frames and failed on broadcasts. On tournaments it was not tuned on, it got every Landmark right in 31% of Main View frames and 13% of Sideline View frames, and 10.6% of the points it placed in the Main View were wrong. Net tape, sponsor lettering, board edges and low sun all look like court lines, and a search over lines has no way to know a court when it sees one.

## Decisions

- **A network says where the court is.** A ConvNeXt-Tiny with a feature pyramid (`landmark_network`) reads one frame at 960 × 544 and gives a heatmap for each of the 12 Landmarks. It learns courts from many tournaments, so clutter that isn't a court stops mattering.
- **The tape says exactly where.** The network is good to a few pixels, which is not enough for a Calibration. `court_fit` takes the court that most peaks agree on, looks for the tape of all eight court lines at full resolution, and refits the court and its lens to it.
- **The lens has two terms, and its own centre where that fits clearly better.** One term about the frame's centre left some broadcasts 3 to 7 px off the tape, and more near the frame's edges. On training broadcasts, two terms also predicted a hidden Landmark better than one. A centre that is always free did not, so it is freed only when it brings the fit at least 10% nearer the tape.
- **No tape, no placed Landmark.** If the tape of a line in shot isn't where the fit puts it, no Landmark is placed. When the network is sure of the court, each Landmark is only expected there, for the operator to click. When it isn't, no court is found. Wrong points cost the operator more than missing ones.
- **Either end is right.** The court looks the same turned 180°. Training scores the better of the two namings, and ADR 0031's rules (clicks, then an earlier Calibration, then the Camera View) name the ends afterwards.
- **It runs on the CPU, one frame per click.** A click takes about 2.5 s on an M-series Mac. It never uses MPS, uploads nothing and needs no GPU, so there is still no `landmarks` Task Kind.
- **The weights are pinned and private.** `landmark_model` names them by sha256 and fetches them (111 MB) from private R2 into the model cache on first use, as ball weights are. If they can't be fetched, Auto-detect works only from four or more clicks that place the court; with fewer it says so and places nothing.
- **Tournaments are split, not frames.** The dataset holds 39 broadcasts, one per tournament. Nine are for testing only. A model is judged on courts and cameras it never saw.

## Considered Options

- **Keep the line search as a fallback without the weights:** rejected. It would place wrong points with no sign that it was the fallback, which is the complaint that led here.
- **A cloud Vision Task:** rejected. One frame per click doesn't earn a GPU's cold start.
- **A public court dataset:** rejected. The largest pickleball set we found has 1,135 images whose previews all show similar views of what looks like one court. The large tennis set states no licence.
- **The network's points as they are:** rejected. They are a few pixels off, and the court's far half is small in the picture, so a few pixels there are a lot of court.

## Consequences

- Without R2 access, the operator clicks at least four Landmarks before Auto-detect can fill in the rest.
- Training frames come from public broadcasts. The footage and weights stay private.
- A new model means a new sha256 in `landmark_model`. Score it first: [the Landmark model](../landmark-model.md) has the benchmark and the commands.
