import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tallyStar } from '../src/star.ts';

test('the runoff can overturn the highest total', () => {
    // A has the most points, but more ballots prefer B to A.
    const t2 = tallyStar(2, [[5, 0], [1, 2], [1, 2]]);
    assert.deepEqual(t2.totals, [7, 4]);
    assert.equal(t2.winner, 1);
    assert.deepEqual(t2.runoff, { forA: 1, forB: 2, noPreference: 0 });
});

test('no voters, no options, one option', () => {
    assert.equal(tallyStar(3, []).winner, null);
    assert.equal(tallyStar(0, [[]]).winner, null);
    assert.equal(tallyStar(1, [[3]]).winner, 0);
});

test('ballots with no preference between the finalists are counted as such', () => {
    const t = tallyStar(2, [[5, 5], [3, 1], [0, 0]]);
    assert.equal(t.winner, 0);
    assert.deepEqual(t.runoff, { forA: 1, forB: 0, noPreference: 2 });
});

test('a tied runoff goes to the higher total, then to more 5s, then is a tie', () => {
    assert.equal(tallyStar(2, [[5, 0], [0, 1]]).winner, 0);                  // 1-1 in the runoff, 5 points to 1
    assert.equal(tallyStar(2, [[5, 3], [3, 5], [4, 4], [0, 0]]).winner, null);   // level on everything
    assert.deepEqual(tallyStar(2, [[5, 3], [3, 5]]).tied, [0, 1]);
    assert.equal(tallyStar(2, [[5, 1], [1, 4], [0, 1]]).winner, 1);          // 1-2 in the runoff
});

test('a tie for second place is broken head to head', () => {
    // A is clear first on 10. B and C both have 6; C beats B on two ballots to one.
    const t = tallyStar(3, [[5, 4, 0], [5, 1, 3], [0, 1, 3]]);
    assert.deepEqual(t.totals, [10, 6, 6]);
    assert.deepEqual(t.finalists, [0, 2]);
    assert.equal(t.winner, 0);
});

test('an unbreakable tie for second place still gives a winner when the leader beats both', () => {
    const t = tallyStar(3, [[5, 2, 0], [5, 0, 2]]);
    assert.deepEqual(t.totals, [10, 2, 2]);
    assert.equal(t.winner, 0);
});

test('three options level on everything is a three-way tie', () => {
    const t = tallyStar(3, [[5, 3, 1], [1, 5, 3], [3, 1, 5]]);
    assert.equal(t.winner, null);
    assert.deepEqual(t.tied.sort(), [0, 1, 2]);
});

test('three level for second place skip head to head and go to 5s, as BetterVoting does', () => {
    // A is first on 15. B, C and D all have 5. B has a 5; C and D don't.
    const t = tallyStar(4, [[5, 5, 2, 0], [5, 0, 3, 1], [5, 0, 0, 4]]);
    assert.deepEqual(t.totals, [15, 5, 5, 5]);
    assert.deepEqual(t.finalists, [0, 1]);
    assert.equal(t.winner, 0);
});
