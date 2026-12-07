// A poll, as it exists in Slack. Nothing about a poll is stored anywhere else.
//
//   *Where for lunch?*                                   <- the poll message, kept short
//   ★★★☆☆ 3.3  Tacos
//   ★★★☆☆ 3.0  Pizza
//   🏆 Pizza · runoff: Pizza 67% · Tacos 33% · equal 0% · 3 voters
//   [Vote] [Add an option]
//     └ thread reply: who gave what, rewritten after every change
//
// The poll message is what the bot rebuilds a poll from: option names are read from its
// lines, and every ballot rides, unseen, in the two buttons' values, which Slack hands
// back with each click. The thread reply is for people to read and is never read back.

import { tallyStar, type Tally } from './star.ts';

/** A ballot message has two blocks per option, and Slack allows 50 blocks in a message. */
export const MAX_OPTIONS = 24;
export const MAX_OPTION_LENGTH = 80;
export const MAX_QUESTION_LENGTH = 300;
/** A button's value holds 2,000 characters, and there are two buttons. */
const BALLOT_ROOM = 2 * 1990;

export interface Poll {
    channel: string;
    ts: string;
    creator: string;
    question: string;
    /** The thread reply listing everyone's scores; absent until the first vote. */
    detailTs?: string;
    options: string[];
    /** One score per option, in the options' order. */
    ballots: Map<string, number[]>;
}

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const unesc = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const short = (name: string, max: number) => name.length > max ? `${name.slice(0, max - 1)}…` : name;

const HEAD = 'starpoll3|';
const OPTIONS = 'options|';
const BALLOTS = 'b1:';

export const tallyOf = (poll: Poll): Tally => tallyStar(poll.options.length, [...poll.ballots.values()]);

/** Replaces one person's ballot. `scores` is by option number; options it leaves out keep their old score, or 0. */
export function setBallot(poll: Poll, user: string, scores: Map<number, number>): void {
    const old = poll.ballots.get(user) ?? [];
    poll.ballots.set(user, poll.options.map((_, i) => scores.get(i) ?? old[i] ?? 0));
}

/** Everyone who has already voted counts as 0 on a new option until they vote again. */
/** The line posted in the poll's thread when someone adds an option, so people following it hear about it. */
export const addedNote = (user: string, name: string): string => `<@${user}> added an option: *${esc(name)}*`;

export function addOption(poll: Poll, name: string): void {
    poll.options.push(name);
    for (const b of poll.ballots.values()) b.push(0);
}

// ---- ballots, packed into the buttons ----

/** "UANA:503,URAJ:250": each voter, then one digit per option. */
const packBallots = (poll: Poll) => [...poll.ballots.entries()].map(([user, scores]) => `${user}:${scores.join('')}`).join(',');

function unpackBallots(packed: string, nOptions: number): Map<string, number[]> {
    const ballots = new Map<string, number[]>();
    for (const part of packed.split(',')) {
        const m = /^([A-Z0-9]+):([0-5]*)$/.exec(part);
        if (!m) continue;
        const scores = [...m[2]].map(Number).slice(0, nOptions);
        while (scores.length < nOptions) scores.push(0);
        ballots.set(m[1], scores);
    }
    return ballots;
}

/** Whether the poll's ballots still fit in the buttons. Checked before accepting a change. */
export const fits = (poll: Poll): boolean => packBallots(poll).length <= BALLOT_ROOM;

// ---- the poll message ----

const stars = (average: number) => '★'.repeat(Math.round(average)) + '☆'.repeat(5 - Math.round(average));
const percent = (n: number, of: number) => `${Math.round(100 * n / of)}%`;

function standing(poll: Poll, t: Tally): string {
    const name = (i: number) => esc(short(poll.options[i], 40));
    if (poll.options.length === 0) return 'No options yet';
    if (t.voters === 0) return 'No votes yet';
    const voters = `${t.voters} voter${t.voters === 1 ? '' : 's'}`;
    const parts: string[] = [];
    if (t.winner !== null) parts.push(`:trophy: *${name(t.winner)}*`);
    else parts.push(`:scales: Tied: ${t.tied.length > 4 ? `${t.tied.length} options` : t.tied.map(name).join(', ')}`);
    if (t.runoff) {
        const [a, b] = t.finalists;
        parts.push(`runoff: ${name(a)} ${percent(t.runoff.forA, t.voters)} · ${name(b)} ${percent(t.runoff.forB, t.voters)} · equal ${percent(t.runoff.noPreference, t.voters)}`);
    }
    return [...parts, voters].join(' · ');
}

/** Lines gathered into as few blocks as will hold them (a block's text is capped at 3,000 characters). */
function chunk(lines: string[], room = 2900): string[] {
    const chunks: string[] = [];
    for (const line of lines) {
        if (chunks.length && chunks.at(-1)!.length + 1 + line.length <= room) chunks[chunks.length - 1] += `\n${line}`;
        else chunks.push(line);
    }
    return chunks;
}

export function renderPoll(poll: Poll) {
    const t = tallyOf(poll);
    const lines = poll.options.map((o, i) => {
        const average = t.voters ? t.totals[i] / t.voters : 0;
        return `${stars(average)} ${average.toFixed(1)}  *${esc(o)}*`;
    });
    const packed = packBallots(poll);
    const blocks: any[] = [
        { type: 'section', block_id: `${HEAD}${poll.creator}|${poll.detailTs ?? ''}`, text: { type: 'mrkdwn', text: `*${esc(poll.question)}*` } },
        ...chunk(lines).map((text, i) => ({ type: 'section', block_id: `${OPTIONS}${i}`, text: { type: 'mrkdwn', text } })),
        { type: 'context', block_id: 'standing', elements: [{ type: 'mrkdwn', text: standing(poll, t) }] },
        { type: 'actions', block_id: 'actions', elements: [
            { type: 'button', action_id: 'vote', style: 'primary', text: { type: 'plain_text', text: 'Vote' }, value: BALLOTS + packed.slice(0, 1990) },
            { type: 'button', action_id: 'add_option', text: { type: 'plain_text', text: 'Add an option' }, value: BALLOTS + packed.slice(1990) },
        ] },
        { type: 'context', block_id: 'about', elements: [{ type: 'mrkdwn', text:
            `STAR Voting poll by <@${poll.creator}>${poll.detailTs ? ' · everyone\'s scores are in the thread' : ''}` }] },
    ];
    return { text: `STAR poll: ${poll.question}`, blocks };
}

/** Rebuilds a poll from its message as Slack hands it back. Null if the message isn't one of ours. */
export function parsePollMessage(channel: string, message: any): Poll | null {
    const blocks: any[] = message?.blocks ?? [];
    const head = blocks[0];
    if (typeof message?.ts !== 'string' || typeof head?.block_id !== 'string' || !head.block_id.startsWith(HEAD)) return null;
    const [creator, detailTs] = head.block_id.slice(HEAD.length).split('|');
    const bare = (text: unknown) => unesc(String(text ?? '').replace(/^\*/, '').replace(/\*$/, ''));
    // Each option line is "<stars> <average>  *<name>*". The name may contain anything but a line break.
    const options = blocks.filter(b => typeof b.block_id === 'string' && b.block_id.startsWith(OPTIONS))
        .flatMap(b => String(b.text?.text ?? '').split('\n'))
        .map(line => /^\S+ \S+ {2}\*(.*)\*$/.exec(line)?.[1])
        .filter((name): name is string => name !== undefined).map(unesc);
    const buttons: any[] = blocks.find(b => b.block_id === 'actions')?.elements ?? [];
    const value = (id: string) => String(buttons.find(e => e.action_id === id)?.value ?? '').replace(BALLOTS, '');
    return { channel, ts: message.ts, creator, question: bare(head.text?.text), detailTs: detailTs || undefined,
        options, ballots: unpackBallots(value('vote') + value('add_option'), options.length) };
}

// ---- the thread reply ----

/** Who gave what, for people to read. */
export function renderDetails(poll: Poll) {
    const t = tallyOf(poll);
    const name = (i: number) => esc(short(poll.options[i], 30));
    const totals = `*Totals:* ${poll.options.map((_, i) => `${name(i)} ${t.totals[i]}`).join(' · ')}`;
    const voters = [...poll.ballots.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([user, scores]) => `<@${user}>: ${scores.map((s, i) => `${name(i)} ${s}`).join(' · ')}`);
    const MAX_BLOCKS = 45;
    let chunks = chunk([`*Everyone's scores* (${t.voters} voter${t.voters === 1 ? '' : 's'}), updated after every vote`, totals, ...voters]);
    if (chunks.length > MAX_BLOCKS) chunks = [...chunks.slice(0, MAX_BLOCKS), '_Too many voters to list them all here._'];
    return { text: `Everyone's scores: ${poll.question}`, blocks: chunks.map(text => ({ type: 'section', text: { type: 'mrkdwn', text: short(text, 2990) } })) };
}

// ---- starting a poll, and the two pop-up forms ----

/** Splits "Question | A | B" (or one per line) and tidies each part. */
export function splitParts(text: string): string[] {
    return text.split(/[|\n]/).map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

export function checkNewOptions(adding: string[], existing: string[]): string | null {
    if (existing.length + adding.length > MAX_OPTIONS) return `A poll can have at most ${MAX_OPTIONS} options.`;
    if (adding.some(o => o.length > MAX_OPTION_LENGTH)) return `An option can be at most ${MAX_OPTION_LENGTH} characters.`;
    const seen = new Set(existing.map(o => o.toLowerCase()));
    for (const o of adding) {
        if (seen.has(o.toLowerCase())) return `"${o}" is already an option.`;
        seen.add(o.toLowerCase());
    }
    return null;
}

const plain = (text: string) => ({ type: 'plain_text' as const, text, emoji: true });

/** `where` travels with the form so the submission knows which poll it is for. */
/** A ballot being filled in: which poll, the scores picked so far, and which opening of the ballot it is. */
export interface VoteDraft { c: string; t: string; s: number[]; id: string }

const isScore = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 5;

/** One score per option, 0 where there is none or it isn't a score. */
export const draftScores = (poll: Poll, from: unknown): number[] =>
    poll.options.map((_, i) => { const n = Array.isArray(from) ? from[i] : undefined; return isScore(n) ? n : 0; });

/**
 * The ballot: a message only the voter sees. Under each option a row of buttons, 0 then
 * five stars; tapping a star fills the row up to it. Nothing is saved until Save is
 * pressed. Every button carries the whole draft, because Slack doesn't hand the bot a
 * private message's contents when a button on it is clicked.
 */
export function renderBallot(poll: Poll, draft: VoteDraft, note?: string) {
    const carried = JSON.stringify({ c: draft.c, t: draft.t, s: draft.s.join(''), id: draft.id });
    return {
        text: `Your ballot for: ${esc(poll.question)}`,
        blocks: [
            { type: 'section', text: { type: 'mrkdwn', text: `${note ? `:warning: ${esc(note)}\n` : ''}*Your ballot: ${esc(poll.question)}*\nTap a star to score each option, or 0 for none. Nothing counts until you save.` } },
            ...poll.options.flatMap((o, i) => [
                { type: 'section', block_id: `name|${i}`, text: plain(o) },
                {
                    type: 'actions', block_id: `score|${i}`,
                    elements: [0, 1, 2, 3, 4, 5].map(n => ({
                        type: 'button', action_id: `star|${n}`, value: `${n}${carried}`,
                        text: plain(n === 0 ? '0' : n <= draft.s[i] ? ':star:' : '☆'),
                        accessibility_label: `Score ${n} for ${o}`.slice(0, 75),
                    })),
                },
            ]),
            {
                type: 'actions', block_id: 'ballot',
                elements: [
                    { type: 'button', action_id: 'save_vote', style: 'primary', text: plain('Save my vote'), value: carried },
                    { type: 'button', action_id: 'cancel_vote', text: plain('Cancel') },
                ],
            },
        ],
    };
}

/** Reads the draft a ballot button carries. Null if it isn't one of ours. */
export function readVoteDraft(carried: unknown): VoteDraft | null {
    try {
        const d = JSON.parse(String(carried));
        if (typeof d?.c !== 'string' || typeof d?.t !== 'string' || typeof d?.s !== 'string' || typeof d?.id !== 'string') return null;
        return { c: d.c, t: d.t, s: [...d.s].map(Number), id: d.id };
    } catch { return null; }
}

/** A star button: which option, which score, and the draft it carried. Null if anything is off. */
export function readStarClick(blockId: unknown, value: unknown): { index: number; score: number; draft: VoteDraft } | null {
    const index = /^score\|(\d+)$/.exec(String(blockId))?.[1];
    const text = String(value ?? '');
    const score = Number(text[0]);
    const draft = readVoteDraft(text.slice(1));
    return index !== undefined && text.length > 1 && isScore(score) && draft ? { index: Number(index), score, draft } : null;
}

export function addOptionForm(poll: Poll, where: string) {
    return {
        type: 'modal' as const, callback_id: 'add_option', private_metadata: where,
        title: plain('Add an option'), submit: plain('Add'), close: plain('Cancel'),
        blocks: [
            { type: 'section', text: { type: 'mrkdwn', text: `*${esc(poll.question)}*` } },
            { type: 'input', block_id: 'option', label: plain('New option'),
                element: { type: 'plain_text_input', action_id: 'value', max_length: MAX_OPTION_LENGTH } },
        ],
    };
}
