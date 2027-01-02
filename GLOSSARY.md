# pb-tokei

Statistics on professional side-out-scored doubles pickleball (PPA, APP, MLP), derived from recorded broadcast footage, for understanding how pros win and lose rallies.

## Language

### Competition

**Tournament**:
A pro event on the PPA or APP tour, or an MLP event, containing many Matches.
_Avoid_: Event

**Rulebook**:
The named set of playing rules a Tournament was played under, such as `ppa-2025`: whether a net-cord Serve is a Let, what a failed Challenge costs, and what a Technical Foul does to the score. Each Tournament stores its Rulebook; rules checks and Inferred facts read it, and it never changes what was recorded.
_Avoid_: ruleset, tour rules

**Match**:
A contest between two Teams, made of one or more Games.

**Game**:
One scored game within a Match, played with side-out scoring. A Game spans a stretch of the video, and each Rally belongs to the Game whose span holds it.

**Adjustment**:
A change to a Game's state made outside any Rally: a Technical Foul, a Score Correction, a Retirement or a Forfeit. It sits between two Rallies of its Game (or before the first) and names the Team it applies to; its effect on the score follows from the Rulebook, except a Score Correction, which states the corrected score.
_Avoid_: penalty (only one kind of Adjustment), incident

**Technical Foul**:
An Adjustment for a conduct or administrative violation by a Team, outside any Rally; the Rulebook says whether it costs the Team a point or gives one to its opponents.

**Score Correction**:
An Adjustment in which the referee fixes a wrong score or server number.

**Retirement**:
An Adjustment in which a Team stops playing during a Game, after at least one of its Rallies, for injury or any other reason, ending the Game and the Match.

**Forfeit**:
An Adjustment in which a Team loses a Game without it being played, before any Rally of that Game (`after_rally` 0); stopping once play has started is a Retirement.

**Franchise**:
An MLP club of four or more Players that fields different Teams in different Matches.
_Avoid_: MLP team

**Franchise Match**:
An MLP contest between two Franchises, made of up to four Matches played in a fixed order (each MLP doubles game is its own one-Game Match). The fourth is not played when one Franchise wins the first three.
_Avoid_: MLP match

**Position**:
A Match's place, 1 to 4, in its Franchise Match. Each Position has one Discipline: 1 is Women's Doubles, 2 is Men's Doubles, 3 and 4 are Mixed Doubles. A Franchise Match has at most one Match at each Position. Matches set up before Positions existed may have none. The app shows Position 3 as "Game 3", as MLP does.
_Avoid_: slot, matchup

**Discipline**:
The doubles category of a Match or Team, derived from its Players' genders: Men's Doubles, Women's Doubles, or Mixed Doubles.
_Avoid_: Event, division

**Rally**:
Everything from a Serve until the ball is dead; the unit every stat is counted in. Its frames start when the Server begins the service motion (the ball drop or backswing) and end on the frame the ball becomes dead: the second bounce on one side, the first bounce out, the ball staying on the hitter's side of the net, the ball hitting a Player, or the fault itself. The Referee Call, any Challenge and its review, and the celebration afterwards fall outside those frames. A Rally stopped before the ball is dead and replayed (a stray ball, a referee stoppage, a net-cord Serve the referee replays as a let) is not a Rally; it is recorded as a Let on the replay.
_Avoid_: Point (for a Rally in general), exchange

**Let**:
A Rally attempt the referee stopped and replayed, recorded on the Rally that was finally played, with its reason: service net-cord (the referee replayed a Serve that had Net Cord), obstruction (a stray ball or object on court), referee stoppage (any other stoppage the referee made), or unknown. There is no limit to how many Lets a Rally has, and a Let never counts in Rally stats.
_Avoid_: replay (that is the Rally after the Let)

**Point**:
A Rally that changes the score; under side-out scoring, only a Rally won by the Serving Team.

**Referee Call**:
What the referee announces when a Rally ends: "point" (the Serving Team won), "second server" or "side out" (the Receiving Team won).

**Challenge**:
A Player's request to review a call, ending in a ruling that either upholds the call or overturns it and changes who won the Rally. What an upheld (failed) Challenge costs the challenging Team follows from the Rulebook and is never recorded separately.

**Winner in play**:
The Team the operator saw win the Rally on court. A Referee Call or Challenge can give the Rally a different effective winner.

**Opening**:
Shots 1 to 5 of a Rally: the Serve, Return, third, fourth and fifth Shots.
_Avoid_: early rally, first few shots

### People

**Team**:
The two Players on one side of the net in a Match; the same two Players form the same Team across Matches and Tournaments.
_Avoid_: pair, partnership, side

**Serving Team**:
The Team that serves in a given Rally.

**Receiving Team**:
The Team that receives the Serve in a given Rally.
_Avoid_: returner team, returning team, defense

**Server**:
The Player who hits the Serve.

**Returner**:
The Player on the Receiving Team who hits the Return.

**Target**:
The opponent a Shot is aimed at: the one who hits the next Shot, or for a Winner the one nearest where the ball crossed onto their side.

### Court

**Zone**:
One of three depth bands on each side of the net, measured by distance from the net and ignoring lateral position: Frontcourt, Midcourt, Backcourt.

**Frontcourt**:
The Zone from the net to 9 ft from the net: the kitchen plus 2 ft behind the kitchen line.
_Avoid_: kitchen (the kitchen is only the 7 ft non-volley zone), NVZ

**Midcourt**:
The Zone from 9 ft to 18 ft from the net.
_Avoid_: transition zone, no man's land

**Backcourt**:
The Zone from 18 ft from the net to beyond the baseline.
_Avoid_: baseline (that is the line, not the Zone)

**Court Half**:
The half of their court, Left or Right as the Team faces the net, that a Player covers in a Rally, taken from where the two Players stand at their Team's Arrival.
_Avoid_: side (that is a Team), even court, odd court (those are serving positions set by the score)

### Shots

**Shot**:
One contact of the ball by a Player's paddle within a Rally.
_Avoid_: hit, stroke

**Contact Frame**:
The frame when the hitter's paddle meets the ball, recorded as the Shot's `contact_frame` Fact.

**Bounce Frame**:
The first frame the ball touches the court after this Shot's contact. The Shot's `bounce_frame` Fact times the bounce described by its landing. If the next Player volleys the ball or the time is unclear, the frame stays Unknown.

**Shot Number**:
A Shot's position in its Rally, counting the Serve as 1.
_Avoid_: shot index

**Contact Zone**:
The Zone the hitter is standing in when they hit a Shot; not where the ball is or where it lands.

**Contact Kind**:
Whether a Shot was hit before the ball bounced (Volley) or after (Bounce).

**Shot Class**:
The recorded character of a Shot: Soft (pace taken off so the ball drops low), Hard (sent at or past the opponent, at any speed), Lob, or Overhead (hit above head height, swinging down).

**Attack**:
A Shot whose Shot Class is Hard or Overhead.

**Shot Type**:
The name of a Shot, worked out from its Shot Class, its Contact Zone, and whether the incoming Shot was an Attack; Serve and Return are fixed by Shot Number instead.

**Serve**:
Shot 1 of a Rally.

**Return**:
Shot 2 of a Rally.

**Dink**:
A Soft Shot from the Frontcourt when the incoming Shot was not an Attack.

**Block**:
A Soft Shot from the Frontcourt answering an Attack.

**Drop**:
A Soft Shot from the Midcourt or Backcourt when the incoming Shot was not an Attack.
_Avoid_: midcourt dink

**Reset**:
A Soft Shot from the Midcourt or Backcourt answering an Attack.

**Speedup**:
A Hard Shot from the Frontcourt when the incoming Shot was not an Attack.
_Avoid_: frontcourt drive

**Counter**:
A Hard Shot from the Frontcourt answering an Attack.
_Avoid_: frontcourt drive

**Drive**:
A Hard Shot from the Midcourt or Backcourt.

**Lob**:
A Shot of Shot Class Lob, from any Zone.

**Offensive Lob**:
A Lob hit while the hitter's Team is Established.

**Defensive Lob**:
A Lob hit while the hitter's Team is not Established.

**Overhead**:
A Shot of Shot Class Overhead, from any Zone.
_Avoid_: smash

**Winner**:
A Shot that goes in or hits an opponent, and that no opponent returns with the paddle.

**Error**:
Anything a Player does that loses the Rally for their Team: a Shot into the net or out, a kitchen fault, a double hit, being hit by the ball, touching or crossing the net, a fault at the Serve, or volleying before the two bounces; if a Player touches a ball and misses, the miss is that Player's Error. It is recorded on the Rally's last Shot, and its Player need not be that Shot's hitter; it counts toward the Shot's own stats only when they are the same Player.

**Error Kind**:
What an Error was: Net, Out, Kitchen Fault, Double Hit, Body Hit (the Player was hit by the ball), Net Touch, Net Plane, Service Fault, or Two-Bounce.

**Net Touch**:
An Error Kind: a Player's paddle, body or clothing touches the net or post while the ball is live.

**Net Plane**:
An Error Kind: a Player or their paddle crosses into the opponents' side while the ball is live, except a follow-through after contact on their own side or a ball that spins back over the net.
_Avoid_: over the net

**Service Fault**:
An Error Kind: any fault at the Serve other than where the ball lands, by either Team: an illegal motion, an illegal drop, a foot fault, or a Player out of position (the wrong Server, serving side or Returner). A Serve landing in the kitchen or outside the service court is Out.
_Avoid_: illegal serve

**Two-Bounce**:
An Error Kind: a Player volleys the Serve or the Return, before it has bounced.

**Shot Outcome**:
Whether a Shot left the hitter's Team better placed (Advantage), worse placed (Disadvantage), or neither (Neutral), judged over the opponent's reply and the Team's follow-up.
_Avoid_: shot success, shot quality

**Put-away**:
An Attack whose very next result is a Winner or an opponent's Error.

**Popup**:
A Soft Shot whose reply is an Overhead or a Put-away.

**Speedup Exchange**:
A Speedup and the Counters, Blocks and Overheads that follow it, ending Won or Lost (the speeding-up Team wins or loses the Rally) or Neutral (a Soft Shot or Lob is played and the next Shot is not an Attack).
_Avoid_: hands battle, firefight

**Erne**:
A flag on a Shot hit from beside the kitchen, outside the sideline, including what is sometimes called a Bert.
_Avoid_: Bert

**ATP**:
A flag on a Shot that passes around the net post rather than over the net.
_Avoid_: around the post

**Net Cord**:
A flag on a Shot that touches the top of the net on its way over. On a Serve that lands in, the Rulebook says whether it should be a Let or in play; the referee's call decides what was recorded.
_Avoid_: let (that is the replay, not the touch)

**Crossover**:
A Shot a Player hits from their partner's part of the court: past the point halfway between the two Players where they stood at the opponents' Shot before it.
_Avoid_: poach (that is the intent; a Crossover is what is measured)

**Initiative**:
A Shot that breaks a soft exchange: a Speedup, or a Dink that is a Winner, draws an Error or draws a Popup.

### Rally Phases

**Team Status**:
Where a Team stands at a Shot's contact: Established, Split (one Player in the Frontcourt), or Back (neither).

**Established**:
The Team Status a Team gains when both Players are in the Frontcourt, and keeps until either Player goes deeper than 12 ft from the net.
_Avoid_: at the kitchen, at the line

**Settled**:
A Player who is in the Frontcourt and no longer moving toward the net at a Shot's contact.
_Avoid_: set, stable

**Arrival**:
The first contact in a Rally at which a Team is Established.
_Avoid_: kitchen arrival (as a separate idea)

**Rally Phase**:
The stage of a Rally at a given Shot, worked out from Shot Number and both Teams' Team Status: Serve, Return, Transition, Frontcourt Battle, or Scramble.

**Transition**:
The Rally Phase in which some Team has not yet been Established in the Rally.

**Frontcourt Battle**:
The Rally Phase in which both Teams are Established.
_Avoid_: frontcourt conflict, kitchen battle, dink battle

**Scramble**:
The Rally Phase in which a Team that was Established earlier in the Rally no longer is; it takes precedence over Transition.

### Stats

**Hit Share**:
A Player's Shots from Shot 3 on, as a share of their Team's Shots in the same Rallies.

**Targeted Share**:
The share of the opponents' Shots from the Return on, among those that have a Target, whose Target is this Player; it adds the Winners hit at a Player to the balls they played.

**Arrival Rate**:
Of the Rallies a Team served that reached Shot 4, the share in which the Team arrived.

**Lost Before Arrival**:
A Rally that reached Shot 4 and that the Serving Team lost without ever being Established.

### Recording

**Camera View**:
The broadcast camera a stretch of footage comes from; the Main View (high, behind one baseline, showing the whole court) and the Sideline View (low, from the side at the kitchen) are the ones that count as live play.

**Play Segment**:
A stretch of broadcast showing live play from the Main View or Sideline View, with replays, crowd shots, close-ups and graphics removed.
_Avoid_: clip

**Landmark**:
One of 12 court-line intersections clicked on the video to calibrate a Camera View: where the centreline and each sideline meet each baseline and each kitchen line, named near or far and left or right as seen from the Main View camera. Auto-detect can place the remaining Landmarks on one frame, for the operator to adjust (ADR 0032).
_Avoid_: keypoint, corner (only some Landmarks are corners)

**Calibration**:
The Landmarks clicked in one Camera View (each recording the frame it was clicked on, or marked not visible), mapped back to the Calibration's reference frame via Camera Motion and fitted, with the camera lens's distortion when enough are placed, to map points on the court surface between the video and the court; it is in effect from a given frame until the next Calibration of that view, and its mapping follows the camera's movement via Camera Motion.

**Camera Motion**:
The derived frame-by-frame homography tracking how a Camera View pans and zooms relative to its Calibration's reference frame within a Play Segment, with the camera lens's distortion; combined with the Calibration's Landmark fit, it maps each frame to the court, or maps to nothing when a frame cannot be registered. The Main View is a fixed camera, so each of its frames is matched straight to the reference frame, and one Calibration covers every Main View Play Segment.

**Flight**:
The ball's fitted 3D path from one contact or bounce to the next, in a Play Segment. It gives the court point directly below the ball, the ball's height, and how far off that point is likely to be. Worked out from the ball's track, the Calibration, Player positions, any learned contacts and bounces, and any recorded Shots; it is part of Tracking and is never stored in the Rally Log.
_Avoid_: trajectory, arc

**Vision Task**:
One run of a neural model over one Play Segment's frames, producing a cached output that does not depend on Calibration, such as Player Tracking Layer 1.
_Avoid_: job, inference run

**Task Kind**:
Which Vision Task it is (`player_layer1` or `ball`), each with its own versioned output schema and cache key. Landmarks are detected on the CPU, one frame per click, not by a Vision Task (ADR 0032).
_Avoid_: model, task type

**Compute Backend**:
Where a Vision Task runs: `local` (CUDA, MPS or CPU on the operator's machine) or `cloud` (a serverless GPU).
_Avoid_: remote, device (a device is the hardware inside one Compute Backend)

**Roster File**:
The hand-written TOML file that sets up one Match: its Tournament, Teams, Players, optional Franchise Match (with an optional Position) and source video.

**Rally Log**:
The record of every Rally and Shot in a Match, holding only Observed and Inferred facts, including where all four Players stand at each Shot.

**Gold Annotation**:
Careful manual annotation of a Match with no time limit, producing the Gold Set that benchmarks the system. Training data comes from corrected Assisted Annotation instead.

**Gold Set**:
The fixed group of Gold-Annotated Matches used only to measure the system, never to train it. A Match is in it when its Gold Set flag is set in Match set-up. Ball labelling refuses those Matches and their videos.

**Label Clip**:
A run of consecutive frames within a Main View or Sideline View Play Segment. A position clip counts for training or testing the ball model once every frame has a label. An events-only clip records timing without filling in the flight. Either kind counts for event scores once the operator checks that every contact and first bounce is marked.
_Avoid_: clip on its own (a Play Segment is not a clip)

**Training Round**:
One cloud job that fine-tunes the ball detector on finished Label Clips, picks its epoch and threshold on validation clips, scores it against the starting checkpoint on held-out footage once and saves the weights and report privately.

**Keyframe**:
A ball label the operator placed by hand in a Label Clip. Label ball fills the frames between Keyframes; filled and bulk-accepted labels are not Keyframes. A Keyframe can carry a contact or bounce mark, where fill-in stops. In a Label Clip whose events are checked, these marks are the ground truth for ball event scores: Observed on a visible Keyframe, Inferred on an occluded one.

**Suspect Frame**:
A frame in a Label Clip flagged for manual review because the ball proposal has low confidence, departs from the fitted path, is near a detection gap, or is close to a sharp turn, or because ball tracking doubts it: Layer 2 drops it or fills the frame in, it lies on a short track or at either end of one, or it stays still. Bulk acceptance leaves these frames for the operator to label.

**Repeated Frame**:
A frame of converted footage that shows the same picture as the frame before it, because the broadcast holds fewer than 60 pictures a second. The ball seems to stop there, so ball event detection leaves these frames out and Label ball's fill-in gives them the label of the picture they repeat.

**Watch pass**:
A record of the frames played at 0.5× or slower during proposal review in Label ball. Bulk accept unlocks when the watch pass covers every frame in the Label Clip.

**Bulk accept**:
A single Label ball edit that applies the ball model's proposals to unlabelled frames outside the suspect set after a complete watch pass.

**Accept preview**:
A Label ball view that draws, frame by frame, the labels bulk accept would write, in place of the ball model's proposals and Suspect Frame markers. It saves nothing.

**Assisted Annotation**:
Annotation in which the system pre-fills the Rally Log and an operator confirms or fixes it.

**Match Stage**:
A Match's first unfinished step: Needs video, Calibrate, Annotate, or Review (Assisted Annotation only). The Match is Done when all its steps are finished.

**Operator Time Ratio**:
Operator minutes spent on a Match divided by its full broadcast minutes.

**Observed**:
A fact seen on screen.

**Inferred**:
A fact not seen but implied by what was seen or by the rules of the game, such as a Serve being in because the Rally continued.

**Unknown**:
A fact neither seen nor implied.

**Derived**:
A judgment computed from the Rally Log by a written rule, such as whether an error was unforced; never stored in the Rally Log.

**Observation Gap**:
A part of a Rally in which Shots happened but were not seen; whether an odd or even number of Shots is missing is known, the count is not.
