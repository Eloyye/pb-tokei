import type { FranchisePosition } from "../api/client";
import { FRANCHISE_POSITIONS, positionLabel, REQUIRED_FRANCHISE_POSITIONS } from "./discipline";
import {
  type Lineup,
  type LineupRole,
  LINEUP_ROLE_KEYS,
  LINEUP_ROLES,
  lineupAssignments,
  lineupSlotNeedsValidation,
  lineupUsage,
  type MatchupAssignment,
  type MatchupAssignments,
  matchupUsage,
  type Overrides,
  resolveMatchup,
  type Seat,
  seatGender,
  SIDE_LABELS,
  type Side,
  SIDES,
  STARTING_MEN,
  STARTING_WOMEN,
  TEAM_LABELS,
} from "./franchiseLineup";
import { PlayerField, type PlayerSlotState } from "./PlayerField";
import { normalizeName, type RosterPlayerOption } from "./playerMatching";

export function FranchiseLineupFields({
  franchiseNames,
  lineups,
  overrides,
  includeFourth,
  players,
  showValidation,
  rosterFetching,
  disabled,
  onChangeLineup,
  onChangeOverride,
  onIncludeFourthChange,
  onEditPlayer,
}: {
  franchiseNames: Record<Side, string>;
  lineups: Record<Side, Lineup>;
  overrides: Overrides;
  includeFourth: boolean;
  players: readonly RosterPlayerOption[];
  showValidation: boolean;
  rosterFetching: boolean;
  disabled: boolean;
  onChangeLineup: (side: Side, next: Lineup) => void;
  onChangeOverride: (position: FranchisePosition, next: MatchupAssignments | null) => void;
  onIncludeFourthChange: (include: boolean) => void;
  onEditPlayer: (player: RosterPlayerOption) => void;
}) {
  function slotName(slot: PlayerSlotState): string {
    if (slot.kind === "existing") {
      return players.find((player) => player.id === slot.id)?.name ?? "Unknown Player";
    }
    if (slot.kind === "new") return slot.name.trim() || "New Player";
    return "—";
  }

  function roleName(lineup: Lineup, role: LineupRole): string {
    const slot = lineup.slots[role];
    return slot.kind === "searching" ? LINEUP_ROLES[role].label : slotName(slot);
  }

  return (
    <>
      <div className="new-match-teams">
        {SIDES.map((side) => {
          const lineup = lineups[side];
          const name = franchiseNames[side].trim();
          return (
            <fieldset className="new-match-team" key={side}>
              <legend>
                <span className={`swatch team-${side}`} aria-hidden="true" /> {SIDE_LABELS[side]}{" "}
                lineup
              </legend>
              {name && <p className="lineup-franchise">{name}</p>}
              {LINEUP_ROLE_KEYS.map((role) => {
                const { label, gender, required } = LINEUP_ROLES[role];
                const slot = lineup.slots[role];
                return (
                  <div className="new-match-player-slot" key={role}>
                    <PlayerField
                      label={required ? label : `${label} (optional)`}
                      value={slot}
                      players={players}
                      otherSlots={lineupUsage(lineups, { side, role })}
                      forcedGender={gender}
                      showValidation={showValidation && lineupSlotNeedsValidation(role, slot)}
                      rosterFetching={rosterFetching}
                      disabled={disabled}
                      onChange={(next) =>
                        onChangeLineup(side, {
                          ...lineup,
                          slots: { ...lineup.slots, [role]: next },
                        })
                      }
                      onEditPlayer={onEditPlayer}
                    />
                  </div>
                );
              })}
              <label className="new-match-field lineup-pair">
                Game 3 pair
                <select
                  aria-label={`${SIDE_LABELS[side]} Game 3 pair`}
                  value={`${lineup.game3.man}-${lineup.game3.woman}`}
                  onChange={(event) => {
                    const [man, woman] = event.target.value.split("-").map(Number) as [Seat, Seat];
                    onChangeLineup(side, { ...lineup, game3: { man, woman } });
                  }}
                >
                  {([0, 1] as const).flatMap((man) =>
                    ([0, 1] as const).map((woman) => (
                      <option key={`${man}-${woman}`} value={`${man}-${woman}`}>
                        {roleName(lineup, STARTING_MEN[man])} +{" "}
                        {roleName(lineup, STARTING_WOMEN[woman])}
                      </option>
                    )),
                  )}
                </select>
                <span className="new-match-optional">
                  The other pair is the default for Game 4.
                </span>
              </label>
            </fieldset>
          );
        })}
      </div>

      <section className="franchise-games" aria-labelledby="franchise-games-heading">
        <h2 id="franchise-games-heading">Games</h2>
        {FRANCHISE_POSITIONS.map((position) => {
          const override = overrides[position];
          const optional = !REQUIRED_FRANCHISE_POSITIONS.includes(position);
          const included = !optional || includeFourth;
          const assignments = override ?? lineupAssignments(position, lineups);
          const slots = resolveMatchup(assignments, lineups);
          return (
            <fieldset
              className="franchise-game"
              key={position}
              aria-label={`Game ${position}`}
              disabled={disabled}
            >
              <div className="franchise-game-head">
                <span className="franchise-game-label">{positionLabel(position)}</span>
                {optional && (
                  <label className="franchise-game-toggle">
                    <input
                      type="checkbox"
                      checked={includeFourth}
                      disabled={disabled}
                      onChange={(event) => onIncludeFourthChange(event.target.checked)}
                    />
                    Include Game 4
                  </label>
                )}
                {included && (
                  <button
                    type="button"
                    className="button"
                    onClick={() => onChangeOverride(position, override ? null : assignments)}
                  >
                    {override ? "Reset substitutions" : "Substitute Players"}
                  </button>
                )}
              </div>
              {override && included ? (
                <div className="new-match-teams">
                  {SIDES.map((side) => (
                    <div className="franchise-game-team" key={side}>
                      {([0, 1] as const).map((seat) => {
                        const index = (side === "a" ? 0 : 2) + seat;
                        const label = `${TEAM_LABELS[side]} Player ${seat + 1}`;
                        const gender = seatGender(position, seat);
                        const otherSlots = matchupUsage(slots, index);
                        const lineup = lineups[side];
                        const options = LINEUP_ROLE_KEYS.filter(
                          (role) =>
                            LINEUP_ROLES[role].gender === gender &&
                            lineup.slots[role].kind !== "searching" &&
                            role !== assignments[index],
                        );
                        function changeAssignment(next: MatchupAssignment) {
                          const copy: [...MatchupAssignments] = [...assignments];
                          copy[index] = next;
                          onChangeOverride(position, copy);
                        }
                        return (
                          <div className="new-match-player-slot" key={seat}>
                            <PlayerField
                              label={label}
                              value={slots[index]!}
                              players={players}
                              otherSlots={otherSlots}
                              forcedGender={gender}
                              showValidation={showValidation}
                              rosterFetching={rosterFetching}
                              disabled={disabled}
                              onChange={changeAssignment}
                              onEditPlayer={onEditPlayer}
                            />
                            {options.length > 0 && (
                              <div className="new-match-field game-lineup-picker">
                                <select
                                  aria-label={`${label} from lineup`}
                                  value=""
                                  onChange={(event) => {
                                    const role = options.find(
                                      (option) => option === event.target.value,
                                    );
                                    if (role) changeAssignment(role);
                                  }}
                                >
                                  <option value="" disabled>
                                    Choose from lineup
                                  </option>
                                  {options.map((role) => {
                                    const candidate = lineup.slots[role];
                                    const alreadyPlaying =
                                      candidate.kind === "existing"
                                        ? otherSlots.existingIds.has(candidate.id)
                                        : candidate.kind === "new" &&
                                          otherSlots.stagedNew.some(
                                            (player) =>
                                              player.normalizedName ===
                                              normalizeName(candidate.name),
                                          );
                                    return (
                                      <option key={role} value={role} disabled={alreadyPlaying}>
                                        {roleName(lineup, role)} ({LINEUP_ROLES[role].label})
                                      </option>
                                    );
                                  })}
                                </select>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="franchise-game-teams">
                  {included
                    ? `${slotName(slots[0])} / ${slotName(slots[1])} vs ${slotName(slots[2])} / ${slotName(slots[3])}`
                    : "Not set up. Game 4 is not played when one Franchise wins Games 1-3."}
                </p>
              )}
            </fieldset>
          );
        })}
      </section>
    </>
  );
}
