import type { FranchisePosition } from "../api/client";
import { FRANCHISE_POSITIONS, positionLabel, REQUIRED_FRANCHISE_POSITIONS } from "./discipline";
import {
  type Lineup,
  LINEUP_ROLES,
  lineupMatchup,
  lineupUsage,
  type MatchupSlots,
  matchupUsage,
  type Overrides,
  type Seat,
  seatGender,
  seatOf,
  SIDE_LABELS,
  type Side,
  SIDES,
  TEAM_LABELS,
} from "./franchiseLineup";
import { PlayerField, type PlayerSlotState } from "./PlayerField";
import type { RosterPlayerOption } from "./playerMatching";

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
  onChangeOverride: (position: FranchisePosition, next: MatchupSlots | null) => void;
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

  function roleName(lineup: Lineup, index: number): string {
    const slot = lineup.slots[index]!;
    return slot.kind === "searching" ? LINEUP_ROLES[index]!.label : slotName(slot);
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
              {LINEUP_ROLES.map((role, index) => (
                <div className="new-match-player-slot" key={role.label}>
                  <PlayerField
                    label={role.label}
                    value={lineup.slots[index]!}
                    players={players}
                    otherSlots={lineupUsage(lineups, { side, index })}
                    forcedGender={role.gender}
                    showValidation={showValidation}
                    rosterFetching={rosterFetching}
                    disabled={disabled}
                    onChange={(next) => {
                      const slots = [...lineup.slots] as [
                        PlayerSlotState,
                        PlayerSlotState,
                        PlayerSlotState,
                        PlayerSlotState,
                      ];
                      slots[index] = next;
                      onChangeLineup(side, { ...lineup, slots });
                    }}
                    onEditPlayer={onEditPlayer}
                  />
                </div>
              ))}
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
                        {roleName(lineup, man)} + {roleName(lineup, 2 + woman)}
                      </option>
                    )),
                  )}
                </select>
                <span className="new-match-optional">The other pair plays Game 4.</span>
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
          const slots = override ?? lineupMatchup(position, lineups);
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
                    onClick={() => onChangeOverride(position, override ? null : slots)}
                  >
                    {override ? "Use lineups" : "Substitute Players"}
                  </button>
                )}
              </div>
              {override && included ? (
                <div className="new-match-teams">
                  {SIDES.map((side) => (
                    <div className="franchise-game-team" key={side}>
                      {([0, 1] as const).map((seat) => {
                        const index = (side === "a" ? 0 : 2) + seat;
                        return (
                          <div className="new-match-player-slot" key={seat}>
                            <PlayerField
                              label={`${TEAM_LABELS[side]} Player ${seat + 1}`}
                              value={override[index]!}
                              players={players}
                              otherSlots={matchupUsage(override, index)}
                              forcedGender={seatGender(position, seatOf(index))}
                              showValidation={showValidation}
                              rosterFetching={rosterFetching}
                              disabled={disabled}
                              onChange={(next) => {
                                const copy = [...override] as [
                                  PlayerSlotState,
                                  PlayerSlotState,
                                  PlayerSlotState,
                                  PlayerSlotState,
                                ];
                                copy[index] = next;
                                onChangeOverride(position, copy);
                              }}
                              onEditPlayer={onEditPlayer}
                            />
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
