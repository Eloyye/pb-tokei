import type { GameProgress } from "../api/client";

export function annotationComplete(done: number, total: number): boolean {
  return total > 0 && done === total;
}

/** Games and Rallies arrive in number order, including any Unseen Rallies. */
export function findResumeRally(games: readonly GameProgress[]) {
  for (const [gameIndex, game] of games.entries()) {
    const rallyIndex = game.rallies.findIndex((rally) => rally.status !== "done");
    const rally = game.rallies[rallyIndex];
    if (rally) {
      return { gameIndex, rallyIndex, rally, label: `G${game.number} R${rally.number}` };
    }
  }
  return null;
}
