// STAR Voting for one winner: Score Then Automatic Runoff.
// Add up everyone's scores; the two highest go to a runoff; in the runoff each ballot
// counts for whichever of the two it scored higher, and the one with more ballots wins.
//
// Ties are broken the way BetterVoting's tabulator does it (Tabulators/Star.ts), minus the
// final coin toss: where its rules would pick at random, this reports a tie.
//   For a place in the runoff: head to head if exactly two are level, then most 5s.
//   In the runoff: higher total score, then most 5s.

export interface Tally {
    voters: number;
    /** Total score per option, in the options' own order. */
    totals: number[];
    /** The one or two options that reached the runoff (indexes). Empty with no voters. */
    finalists: number[];
    /** Present when two finalists were compared. forA goes with finalists[0]. */
    runoff?: { forA: number; forB: number; noPreference: number };
    /** The winner's index, or null when there is no winner yet (no voters, no options, or a tie). */
    winner: number | null;
    /** The options a tie is between, when winner is null and there are voters. */
    tied: number[];
}

/** ballots[v][o] is voter v's score, 0 to 5, for option o. */
export function tallyStar(nOptions: number, ballots: number[][]): Tally {
    const totals = Array.from({ length: nOptions }, (_, o) => ballots.reduce((sum, b) => sum + b[o], 0));
    const fives = Array.from({ length: nOptions }, (_, o) => ballots.filter(b => b[o] === 5).length);
    const empty: Tally = { voters: ballots.length, totals, finalists: [], winner: null, tied: [] };
    if (nOptions === 0 || ballots.length === 0) return empty;
    if (nOptions === 1) return { ...empty, finalists: [0], winner: 0 };

    const prefer = (a: number, b: number) => ballots.filter(v => v[a] > v[b]).length;
    /** Positive if a beats b head to head, negative if b beats a. */
    const headToHead = (a: number, b: number) => prefer(a, b) - prefer(b, a);

    // Scoring round. Options level on total for a place in the runoff are separated here.
    const groups = new Map<number, number[]>();
    totals.forEach((t, o) => groups.set(t, [...(groups.get(t) ?? []), o]));
    const finalists: number[] = [];
    let unresolved: number[] = [];
    for (const total of [...groups.keys()].sort((x, y) => y - x)) {
        const slots = 2 - finalists.length;
        if (slots === 0) break;
        const group = groups.get(total)!;
        if (group.length <= slots) { finalists.push(...group); continue; }
        // Head to head only settles a tie between exactly two; with more, go straight to 5s.
        const wins = (o: number) => group.length === 2 ? Math.sign(headToHead(o, group.find(p => p !== o)!)) : 0;
        const ranked = [...group].sort((x, y) => wins(y) - wins(x) || fives[y] - fives[x]);
        const same = (x: number, y: number) => wins(x) === wins(y) && fives[x] === fives[y];
        if (same(ranked[slots - 1], ranked[slots])) {
            // The last place in the runoff can't be decided. Keep whoever is clearly ahead of
            // that boundary, and remember everyone level with it.
            const boundary = ranked[slots - 1];
            finalists.push(...ranked.slice(0, slots).filter(o => !same(o, boundary)));
            unresolved = ranked.filter(o => same(o, boundary));
        } else {
            finalists.push(...ranked.slice(0, slots));
        }
        break;
    }

    const runoffBetween = (a: number, b: number) => {
        const forA = prefer(a, b), forB = prefer(b, a);
        const decided = forA - forB || totals[a] - totals[b] || fives[a] - fives[b];
        return { forA, forB, noPreference: ballots.length - forA - forB, winner: decided > 0 ? a : decided < 0 ? b : null };
    };

    if (unresolved.length === 0) {
        const [a, b] = finalists;
        const r = runoffBetween(a, b);
        return { ...empty, finalists, runoff: { forA: r.forA, forB: r.forB, noPreference: r.noPreference },
            winner: r.winner, tied: r.winner === null ? [a, b] : [] };
    }
    if (finalists.length === 1) {
        // One finalist is settled and several are level for the other place. If the settled
        // one would win the runoff against each of them, it wins whichever is picked.
        const a = finalists[0];
        if (unresolved.every(b => runoffBetween(a, b).winner === a)) return { ...empty, finalists, winner: a };
        return { ...empty, finalists, tied: [a, ...unresolved] };
    }
    return { ...empty, tied: unresolved };
}
