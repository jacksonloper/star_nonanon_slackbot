// A poll, as it exists in Slack. Nothing about a poll is stored anywhere else.
//
//   the poll message      the question, the current standing, and one line per option
//     └ thread reply      one per option; its number reactions are the votes
//
// The poll message is also the index: each option line's block_id holds the timestamp of
// that option's thread reply, so the whole poll can be rebuilt from Slack by reading the
// poll message and then each reply's reactions.

import { tallyStar, type Tally } from './star.ts';

export const MAX_OPTIONS = 40;          // a Slack message holds 50 blocks; a few are ours
export const MAX_OPTION_LENGTH = 150;
export const MAX_QUESTION_LENGTH = 300;

/** Reaction names that count as scores. Nobody needs :zero:, but it's honoured if used. */
export const SCORE_OF: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5 };
/** The reactions the bot puts under each option as things to click. */
export const SEED_REACTIONS = ['one', 'two', 'three', 'four', 'five'];

export interface Option { ts: string; name: string }
export interface Poll { channel: string; ts: string; creator: string; question: string; options: Option[] }

/** Who scored one option what, read from its reactions. */
export interface OptionVotes {
    scores: Map<string, number>;
    /** Slack reported more reactions than it listed people for, so some votes are missing. */
    incomplete: boolean;
}

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const unesc = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const HEAD = 'starpoll1|';
const OPT = 'opt|';

/** Someone who clicked two numbers on one option gets the higher. */
export function readVotes(reactions: { name: string; users?: string[]; count?: number }[] | undefined, botUserId: string): OptionVotes {
    const scores = new Map<string, number>();
    let incomplete = false;
    for (const r of reactions ?? []) {
        const score = SCORE_OF[r.name];
        if (score === undefined) continue;
        const users = r.users ?? [];
        if ((r.count ?? users.length) > users.length) incomplete = true;
        for (const u of users) {
            if (u === botUserId) continue;
            scores.set(u, Math.max(score, scores.get(u) ?? 0));
        }
    }
    return { scores, incomplete };
}

/** Anyone who scored at least one option is a voter; options they didn't score get 0. */
export function ballotsOf(poll: Poll, votes: Map<string, OptionVotes>): { voters: string[]; ballots: number[][] } {
    const voters = [...new Set(poll.options.flatMap(o => [...(votes.get(o.ts)?.scores.keys() ?? [])]))].sort();
    return { voters, ballots: voters.map(v => poll.options.map(o => votes.get(o.ts)?.scores.get(v) ?? 0)) };
}

const list = (names: string[]) => names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

function standing(poll: Poll, t: Tally): string {
    const name = (i: number) => `*${esc(poll.options[i].name)}*`;
    if (poll.options.length === 0) return '_No options yet._';
    if (t.voters === 0) return '_No votes yet._';
    const people = `${t.voters} ${t.voters === 1 ? 'person has' : 'people have'} voted`;
    if (t.winner === null) return `:scales: Tied between ${list(t.tied.map(name))}. ${people}.`;
    let line = `:trophy: ${name(t.winner)} is winning. ${people}.`;
    if (t.runoff) {
        const [a, b] = t.finalists;
        line += `\nRunoff: ${t.runoff.forA} prefer ${esc(poll.options[a].name)}, ${t.runoff.forB} prefer ${esc(poll.options[b].name)}, ${t.runoff.noPreference} have no preference.`;
    }
    return line;
}

/** The poll message. `botUserId` is only used to show people how to add an option. */
export function renderPoll(poll: Poll, votes: Map<string, OptionVotes>, botUserId: string) {
    const { ballots } = ballotsOf(poll, votes);
    const t = tallyStar(poll.options.length, ballots);
    const incomplete = poll.options.some(o => votes.get(o.ts)?.incomplete);
    const blocks: any[] = [
        { type: 'section', block_id: `${HEAD}${poll.creator}`, text: { type: 'mrkdwn', text: `*${esc(poll.question)}*` } },
        { type: 'section', block_id: 'standing', text: { type: 'mrkdwn', text: standing(poll, t) } },
        ...poll.options.map((o, i) => ({
            type: 'section', block_id: `${OPT}${o.ts}`,
            text: { type: 'mrkdwn', text: `• *${esc(o.name)}*${t.voters ? `: ${t.totals[i]} point${t.totals[i] === 1 ? '' : 's'}, average ${(t.totals[i] / t.voters).toFixed(1)}` : ''}` },
        })),
        { type: 'context', block_id: 'how', elements: [{ type: 'mrkdwn', text:
            `*To vote:* open the thread and click a number from 1 to 5 under each option. No click counts as 0. Click again to take it back.\n` +
            `*To add an option:* reply in the thread with <@${botUserId}> and the option.\n` +
            `STAR Voting poll by <@${poll.creator}>. Everyone's scores are visible on the reactions.` +
            (incomplete ? '\n:warning: Slack did not list everyone who reacted, so this count may be missing votes.' : '') }] },
    ];
    return { text: `STAR poll: ${poll.question}`, blocks };
}

/** Rebuilds a poll from its message as Slack returns it. Null if the message isn't one of ours. */
export function parsePollMessage(channel: string, message: any, botUserId: string): Omit<Poll, 'options'> & { optionTs: string[] } | null {
    const blocks: any[] = message?.blocks ?? [];
    const head = blocks[0];
    if (message?.user !== botUserId || typeof head?.block_id !== 'string' || !head.block_id.startsWith(HEAD)) return null;
    const question = unesc(String(head.text?.text ?? '').replace(/^\*/, '').replace(/\*$/, ''));
    const optionTs = blocks.map(b => b.block_id).filter((id): id is string => typeof id === 'string' && id.startsWith(OPT)).map(id => id.slice(OPT.length));
    return { channel, ts: message.ts, creator: head.block_id.slice(HEAD.length), question, optionTs };
}

/** Splits "Question | A | B" (or one per line) and tidies each part. */
export function splitParts(text: string): string[] {
    return text.split(/[|\n]/).map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}
