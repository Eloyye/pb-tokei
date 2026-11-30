# Faults, Lets, Adjustments and Rulebooks

_Extends [ADR 0001](0001-rally-log-is-the-seam.md), [ADR 0003](0003-judgments-are-derived-by-rule.md), [ADR 0013](0013-rally-status-and-scoreboard-winner.md) and [ADR 0017 (Games have frame spans)](0017-games-have-frame-spans.md)._

The Rally Log could only say how a Rally ended through five Error Kinds tied to the last Shot, and could not say anything about what happened between Rallies. Several real events had nowhere to go:

- faults that are not a bad Shot: touching the net, crossing the net plane, an illegal Serve, volleying before the two bounces;
- a net-cord Serve that lands in, which PPA and MLP replay as a let and APP plays on, with no limit on consecutive lets;
- stray-ball and referee-stoppage replays, which the glossary dropped entirely;
- a failed Challenge that costs a point, a technical foul, a referee fixing the score, a retirement — events that change the score or end a Game with no Rally at all, and so looked like unexplained score jumps.

The tours also differ on some of these rules, and the rules change between seasons, but a Tournament only recorded its Tour.

## Decisions

### 1. The Rally Log records what happened; the Rulebook only judges it

The operator records what was seen and what the referee did: a Net Cord flag on the Serve, the Referee Call, any Lets. The app never turns a recorded fact into a different one because a rule says so. The Rulebook is read by the rules checks in the Issues lane, which flag disagreements (a net-cord Serve played on under a Rulebook that calls it a let), and by pre-fill of Inferred facts. This follows ADR 0003 and the Referee Call against scoreboard split in ADR 0013: referees miss calls, and that is worth recording.

### 2. A Tournament stores an explicit Rulebook id; Rulebooks are defined in code

`tournaments.rulebook` holds an id such as `ppa-2025`, named by tour and the first year the rules were in force. A new id is added only when the rules actually change. Each Rulebook is a typed value in a `rulebooks` module, with its sources cited, holding at first:

- `service_let`: whether a Serve with Net Cord that lands in is a Let;
- the cost of an upheld (failed) Challenge: nothing, a timeout, or a point penalty;
- the effect of a Technical Foul.

A point penalty under side-out scoring depends on who is serving, so these effects are rules, not numbers, and live in code. The Roster File takes an optional `rulebook` key; a Tournament created without one gets the latest Rulebook for its Tour, and that id is stored. Later Matches of the same Tournament use the stored id. Adding a newer Rulebook later therefore never changes how an older Tournament is read.

### 3. In-rally faults are new Error Kinds on the last Shot

Error Kind gains Net Touch, Net Plane, Service Fault and Two-Bounce. Service Fault is one coarse kind covering any fault at the Serve except where the ball lands, by either Team (an illegal motion, an illegal drop, a foot fault, a Player out of position); its Player says which Team committed it. A Serve landing in the kitchen or outside the service court stays Out, so each kind names one cause.

The Error stays on the Rally's last Shot, as Body Hit already does, and its Player need not be that Shot's hitter (a Net Touch after an opponent's Shot). An Error counts toward the Shot's own stats (Errors by Shot Type, Shot Outcome, Popup) only when its Player hit that Shot; otherwise it counts only in that Player's Error totals. One rule covers every kind and leaves existing stats meaning what they did.

Every Shot gains a `net_cord: Fact[bool]` flag beside `erne` and `atp`. Rules checks use it only on the Serve.

### 4. Lets are recorded on the Rally that was played

A Rally gains a list of Lets, each with a reason (service net-cord, obstruction, referee stoppage, unknown) and optional frames. A Let is recorded only when the referee actually replayed the attempt. A Let is never a Rally and never counts in Rally stats; the list has no length limit. A net-cord Serve under a Rulebook without `service_let` is not a Let but an ordinary Rally with Net Cord on its Serve.

### 5. Adjustments are a list on each Game

A Game gains a list of Adjustments, each with a kind (Technical Foul, Score Correction, Retirement, Forfeit), the Team it applies to, an optional Player, an optional frame, and `after_rally` (0 for before the first Rally). Position comes from `after_rally` rather than frames so the order holds when frames are Unknown, and a pre-game Technical Foul or a Retirement has no Rally on one side to hang from.

An Adjustment's effect on the score is derived from its kind and the Rulebook, never stored. The next Rally's score already records what the referee actually did. The one exception is a Score Correction, which stores the corrected Score because no rule produces it. Timeouts are not Adjustments: they change neither score nor server.

### 6. A failed Challenge's cost is derived, not recorded

The Challenge already records its ruling. What an upheld Challenge costs follows from the Rulebook, so there is no "failed Challenge" Adjustment. A referee who does not apply the cost shows up as a score mismatch in the Issues lane.

### 7. New rules checks

Like every rules check, these never block saving or Mark Done:

1. a Serve with Net Cord and no Error on it (so it landed in and was played on), under a Rulebook with `service_let`, whether or not a Return follows;
2. a Let with reason service net-cord under a Rulebook without `service_let`;
3. a Rally's score that does not follow from the Rally before it, the Adjustments after that Rally, and any failed-Challenge cost;
4. a Service Fault on a Shot other than Shot 1, except Shot 2 when the Error's Player is on the Receiving Team (the wrong Returner hit the Return); or a Two-Bounce Error on a Shot other than 2 or 3;
5. a Rally or Adjustment after a Retirement or Forfeit.

### 8. Entry in the annotation app

Lets are a row in the Rally Inspector, one reason chip per Let with optional frames. Adjustments are their own rows between Rallies in the Rallies panel, added from the Rally menu ("Add Adjustment after this Rally"); a Score Correction row has a score field. Side-out pre-fill takes Adjustments into account.

## Migration

Existing Tournaments get the current default Rulebook for their Tour, stored explicitly. Existing Shots get `net_cord` Unknown, existing Rallies no Lets, and existing Games no Adjustments.

## Considered Options

- **Derive the rules from the Tour alone, or from Tour and date:** rejected. Tour alone silently reinterprets older Matches whenever the rules change, and Tour plus date needs exact rule-change dates we do not reliably have.
- **Apply the Rulebook at entry** (turn a net-cord Serve into a Let automatically): rejected under decision 1; it would erase the referee's actual call.
- **Record each Let as a Rally with no winner:** rejected because every stat would need a filter to skip them.
- **One "Incident" concept for in-rally faults and between-Rally events:** rejected. In-rally faults need a Rally winner, a Player and a Shot, which Adjustments do not have.
- **Store a fault that isn't a Shot at the Rally level:** rejected in favour of the Body Hit precedent; the Error's Player already separates the faulting Player from the hitter.
- **A detail field for Service Fault, and a separate Position Fault kind:** rejected for one coarse kind the operator can always fill from a broadcast.
- **Store each Adjustment's score effect:** rejected because it records the same fact as the next Rally's score, and the two could contradict each other.
- **Record a failed Challenge as an Adjustment:** rejected for the same reason.
- **Keep Adjustments on the Rally before or after them:** rejected because a pre-game Adjustment has no Rally before it and a Retirement none after it.
