// A poll, as it exists in Slack. The poll message is the only record: what people read
// on it is also what the bot reads back to rebuild the poll. Nothing is stored elsewhere.
//
//   *Where for lunch?*                      <- block id carries who started it
//   🏆 Pizza is winning. 3 people have voted.
//   *Tacos*                                 <- one block per option; block id is its id
//   10 points · average 3.3
//   @ana 5 · @raj 2 · @mei 3                <- every ballot's score for this option
//   [Vote] [Add an option]

import { tallyStar, type Tally } from './star.ts';

export const MAX_OPTIONS = 40;          // a Slack message holds 50 blocks; a few are ours
export const MAX_OPTION_LENGTH = 80;
export const MAX_QUESTION_LENGTH = 300;
/** Each option's block lists every voter, and a block's text is capped at 3,000 characters. */
export const MAX_VOTERS = 120;

export interface Option { id: string; name: string; scores: Map<string, number> }
export interface Poll { channel: string; ts: string; creator: string; question: string; options: Option[] }

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const unesc = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const HEAD = 'starpoll2|';
const OPT = 'opt|';

/** Everyone who has cast a ballot, in a stable order. */
export const votersOf = (poll: Poll): string[] => [...new Set(poll.options.flatMap(o => [...o.scores.keys()]))].sort();

/** An option added after someone voted counts as 0 on their ballot until they vote again. */
export function tallyOf(poll: Poll): Tally {
    const voters = votersOf(poll);
    return tallyStar(poll.options.length, voters.map(v => poll.options.map(o => o.scores.get(v) ?? 0)));
}

/** Replaces one person's ballot. `scores` is by option id; options it doesn't mention are left alone. */
export function setBallot(poll: Poll, user: string, scores: Map<string, number>): void {
    for (const o of poll.options) {
        const s = scores.get(o.id);
        if (s !== undefined) o.scores.set(user, s);
    }
}

export function addOption(poll: Poll, name: string): Option {
    const next = 1 + Math.max(0, ...poll.options.map(o => Number(o.id.slice(1)) || 0));
    const option = { id: `o${next}`, name, scores: new Map<string, number>() };
    poll.options.push(option);
    return option;
}

const list = (names: string[]) => names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** The standing names several options in one block, so long names are shortened there. */
const short = (name: string) => name.length > 40 ? `${name.slice(0, 39)}…` : name;

function standing(poll: Poll, t: Tally): string {
    const name = (i: number) => `*${esc(short(poll.options[i].name))}*`;
    if (poll.options.length === 0) return '_No options yet._';
    if (t.voters === 0) return '_No votes yet._';
    const people = `${t.voters} ${t.voters === 1 ? 'person has' : 'people have'} voted`;
    if (t.winner === null) return `:scales: Tied between ${t.tied.length > 4 ? `${t.tied.length} options` : list(t.tied.map(name))}. ${people}.`;
    let line = `:trophy: ${name(t.winner)} is winning. ${people}.`;
    if (t.runoff) {
        const [a, b] = t.finalists;
        line += `\nRunoff: ${t.runoff.forA} prefer ${esc(short(poll.options[a].name))}, ${t.runoff.forB} prefer ${esc(short(poll.options[b].name))}, ${t.runoff.noPreference} have no preference.`;
    }
    return line;
}

export function renderPoll(poll: Poll) {
    const t = tallyOf(poll);
    const optionText = (o: Option, i: number) => {
        const lines = [`*${esc(o.name)}*`];
        if (t.voters) lines.push(`${t.totals[i]} point${t.totals[i] === 1 ? '' : 's'} · average ${(t.totals[i] / t.voters).toFixed(1)}`);
        // highest first; this line is also where ballots are read back from
        const given = [...o.scores.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
        if (given.length) lines.push(given.map(([user, score]) => `<@${user}> ${score}`).join(' · '));
        return lines.join('\n');
    };
    const blocks: any[] = [
        { type: 'section', block_id: `${HEAD}${poll.creator}`, text: { type: 'mrkdwn', text: `*${esc(poll.question)}*` } },
        { type: 'section', block_id: 'standing', text: { type: 'mrkdwn', text: standing(poll, t) } },
        ...poll.options.map((o, i) => ({ type: 'section', block_id: `${OPT}${o.id}`, text: { type: 'mrkdwn', text: optionText(o, i) } })),
        { type: 'actions', block_id: 'actions', elements: [
            ...(poll.options.length ? [{ type: 'button', action_id: 'vote', style: 'primary', text: { type: 'plain_text', text: t.voters ? 'Vote or change your vote' : 'Vote' } }] : []),
            { type: 'button', action_id: 'add_option', text: { type: 'plain_text', text: 'Add an option' } },
        ] },
        { type: 'context', block_id: 'about', elements: [{ type: 'mrkdwn', text:
            `STAR Voting poll by <@${poll.creator}>. Score each option from 0 to 5; the two highest go to a runoff. Everyone's scores are shown here.` }] },
    ];
    return { text: `STAR poll: ${poll.question}`, blocks };
}

/** Rebuilds a poll from its message as Slack hands it back. Null if the message isn't one of ours. */
export function parsePollMessage(channel: string, message: any): Poll | null {
    const blocks: any[] = message?.blocks ?? [];
    const head = blocks[0];
    if (typeof message?.ts !== 'string' || typeof head?.block_id !== 'string' || !head.block_id.startsWith(HEAD)) return null;
    const bare = (text: unknown) => unesc(String(text ?? '').replace(/^\*/, '').replace(/\*$/, ''));
    const options: Option[] = [];
    for (const b of blocks) {
        if (typeof b.block_id !== 'string' || !b.block_id.startsWith(OPT)) continue;
        const lines = String(b.text?.text ?? '').split('\n');
        const scores = new Map<string, number>();
        // the name is line 1 and may contain anything; ballots are only read from later lines
        for (const m of lines.slice(1).join('\n').matchAll(/<@([A-Z0-9]+)(?:\|[^>]*)?> ([0-5])(?![0-9])/g)) scores.set(m[1], Number(m[2]));
        options.push({ id: b.block_id.slice(OPT.length), name: bare(lines[0]), scores });
    }
    return { channel, ts: message.ts, creator: head.block_id.slice(HEAD.length), question: bare(head.text?.text), options };
}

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

// ---- the two pop-up forms ----

const plain = (text: string) => ({ type: 'plain_text' as const, text, emoji: true });
const SCORE_LABELS = ['0', '1', '2', '3', '4', '5'];
const scoreOption = (score: number) => ({ text: plain(SCORE_LABELS[score]), value: String(score) });

/** `where` travels with the form so the submission knows which poll it is for. */
export function voteForm(poll: Poll, user: string, where: string) {
    return {
        type: 'modal' as const, callback_id: 'cast_vote', private_metadata: where,
        title: plain('Vote'), submit: plain('Save my vote'), close: plain('Cancel'),
        blocks: [
            { type: 'section', text: { type: 'mrkdwn', text: `*${esc(poll.question)}*\nScore each option from 0 (worst) to 5 (best). You can give the same score to more than one, and change your vote any time. Your scores will be shown on the poll.` } },
            ...poll.options.map(o => ({
                type: 'input', block_id: `score|${o.id}`, label: plain(o.name),
                element: { type: 'static_select', action_id: 'value', options: SCORE_LABELS.map((_, s) => scoreOption(s)), initial_option: scoreOption(o.scores.get(user) ?? 0) },
            })),
        ],
    };
}

/** Scores by option id. Anything that isn't a whole number from 0 to 5 is dropped. */
export function readVoteForm(values: any): Map<string, number> {
    const scores = new Map<string, number>();
    for (const [blockId, block] of Object.entries(values ?? {})) {
        if (!blockId.startsWith('score|')) continue;
        const raw = (block as any)?.value?.selected_option?.value;
        const n = raw === undefined || raw === null ? NaN : Number(raw);
        if (Number.isInteger(n) && n >= 0 && n <= 5) scores.set(blockId.slice('score|'.length), n);
    }
    return scores;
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
