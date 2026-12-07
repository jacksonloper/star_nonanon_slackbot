// What the bot does when Slack tells it something happened: someone mentioned it (start
// a poll), clicked a button on a poll (hand over a ballot or open a form), or saved a
// ballot or form (change the poll).
//
// The poll message is the record. Every button click hands the bot that message, which
// is how it learns about a poll it hasn't seen since starting up. From then on it keeps
// the poll in memory, and every change goes: copy, change, write to Slack, keep.

import { randomUUID } from 'node:crypto';
import {
    MAX_QUESTION_LENGTH,
    addOption, addOptionForm, addedNote, checkNewOptions, fits, parsePollMessage, draftScores, readStarClick, readVoteDraft, renderBallot, renderDetails, renderPoll, setBallot, splitParts, unesc,
    type VoteDraft,
    type Poll,
} from './poll.ts';

/** The Slack Web API methods the bot calls. */
export interface SlackClient {
    chat: {
        postMessage(args: { channel: string; text: string; blocks?: any[]; thread_ts?: string; unfurl_links?: boolean }): Promise<{ ts?: string }>;
        update(args: { channel: string; ts: string; text: string; blocks?: any[] }): Promise<unknown>;
    };
    views: { open(args: { trigger_id: string; view: any }): Promise<unknown> };
}

export interface Workspace { teamId: string; botUserId: string }
export interface MentionEvent { channel: string; user: string; text: string; ts: string; thread_ts?: string }
export interface Click { channel: string; user: string; trigger_id: string; message: any }
export interface Submission { user: string; where: string; values: any }
/** A button pressed on someone's ballot (the private message they vote in). */
export interface BallotClick { user: string; blockId: string; value: string }
/** Replaces or removes the private message a button was pressed on. */
export type Respond = (message: { replace_original?: boolean; delete_original?: boolean; text?: string; blocks?: any[] }) => Promise<unknown>;
/** A private message for the person who clicked. */
export type Reply = string | { text: string; blocks: any[] };
/** What a form submission answers Slack with: nothing (close the form) or errors under fields. */
export type FormAnswer = void | { response_action: 'errors'; errors: Record<string, string> };

const copyOf = (poll: Poll): Poll => ({ ...poll, options: [...poll.options], ballots: new Map([...poll.ballots].map(([user, scores]) => [user, [...scores]])) });
const FULL = 'This poll is full: it can\'t hold any more votes or options.';
/** Open ballots remembered at once. Past this the oldest falls back to what its buttons carry. */
const MAX_DRAFTS = 2000;
const STALE = 'This form is out of date. Close it and click the button on the poll again.';
const STALE_BALLOT = 'This ballot is out of date. Press Vote on the poll again.';

export class PollBot {
    private polls = new Map<string, Poll>();
    /** One line of work per poll, so two changes to a poll never overlap. */
    private queues = new Map<string, Promise<unknown>>();
    /** The ballot each person has open on each poll: the scores picked so far. */
    private drafts = new Map<string, VoteDraft>();
    private log: (msg: string, err?: unknown) => void;

    constructor(opts: { log?: (msg: string, err?: unknown) => void } = {}) {
        this.log = opts.log ?? (() => {});
    }

    private key = (ws: Workspace, channel: string, ts: string) => `${ws.teamId}:${channel}:${ts}`;

    private enqueue<T>(key: string, work: () => Promise<T>): Promise<T> {
        const next = (this.queues.get(key) ?? Promise.resolve()).then(work);
        this.queues.set(key, next.catch(() => {}));
        return next;
    }

    /** The poll a button was clicked on. What we hold is newer than the click's copy, so it wins. */
    private pollFromClick(ws: Workspace, click: Click): Poll | null {
        const ts = click.message?.ts;
        if (typeof ts !== 'string') return null;
        const key = this.key(ws, click.channel, ts);
        const held = this.polls.get(key);
        if (held) return held;
        const parsed = parsePollMessage(click.channel, click.message);
        if (parsed) this.polls.set(key, parsed);
        return parsed;
    }

    /** Applies a change to a copy of the poll, writes it to Slack, and only then keeps it. */
    private change(slack: SlackClient, ws: Workspace, where: string, apply: (poll: Poll) => string | null): Promise<string | null> {
        let at: { c?: string; t?: string };
        try { at = JSON.parse(where); } catch { return Promise.resolve(STALE); }
        if (typeof at?.c !== 'string' || typeof at?.t !== 'string') return Promise.resolve(STALE);
        const key = this.key(ws, at.c, at.t);
        return this.enqueue(key, async () => {
            const held = this.polls.get(key);
            if (!held) return STALE;        // the bot restarted while the form was open
            const next = copyOf(held);
            const problem = apply(next);
            if (problem) return problem;
            if (!fits(next)) return FULL;
            try {
                // The thread reply has to exist before the poll message can point at it.
                if (next.ballots.size && !next.detailTs) {
                    next.detailTs = (await slack.chat.postMessage({ channel: next.channel, thread_ts: next.ts, unfurl_links: false, ...renderDetails(next) })).ts;
                }
                await slack.chat.update({ channel: next.channel, ts: next.ts, ...renderPoll(next) });
            } catch (err) {
                this.log('could not update the poll message', err);
                return "Slack wouldn't let me update the poll. Try again in a moment.";
            }
            this.polls.set(key, next);
            // The poll message is the record and is already written; the thread reply is a
            // readable copy, so a failure here is logged and repaired by the next change.
            if (next.detailTs && held.detailTs) {
                await slack.chat.update({ channel: next.channel, ts: next.detailTs, ...renderDetails(next) })
                    .catch(err => this.log('could not update the scores in the thread', err));
            }
            return null;
        });
    }

    // ---- starting a poll ----

    async onMention(slack: SlackClient, ws: Workspace, event: MentionEvent): Promise<void> {
        if (event.user === ws.botUserId) return;
        const say = (message: string) => slack.chat.postMessage({ channel: event.channel, thread_ts: event.thread_ts ?? event.ts, text: message }).then(() => {});
        if (event.thread_ts !== undefined && event.thread_ts !== event.ts) {
            return say('To vote or add an option, use the buttons on the poll. To start a new poll, mention me in the channel itself, not in a thread.');
        }
        const text = unesc(event.text.replaceAll(`<@${ws.botUserId}>`, ' ')).trim();
        const [question, ...options] = splitParts(text);
        if (!question) return say(`To start a poll, mention me with a question and options, like:\n<@${ws.botUserId}> Where for lunch? | Tacos | Pizza | Salad\nOptions can also be added afterwards.`);
        const problem = checkNewOptions(options, []) ?? (question.length > MAX_QUESTION_LENGTH ? `The question can be at most ${MAX_QUESTION_LENGTH} characters.` : null);
        if (problem) return say(problem);

        const poll: Poll = { channel: event.channel, ts: '', creator: event.user, question, options: [], ballots: new Map() };
        for (const name of options) addOption(poll, name);
        const posted = await slack.chat.postMessage({ channel: event.channel, unfurl_links: false, ...renderPoll(poll) });
        poll.ts = posted.ts!;
        this.polls.set(this.key(ws, poll.channel, poll.ts), poll);
    }

    // ---- buttons: each returns a message for the person who clicked, if there is one ----

    /** Vote was pressed on a poll: hand the person a ballot, starting from their current scores. */
    async onVoteClick(_slack: SlackClient, ws: Workspace, click: Click): Promise<Reply | void> {
        const poll = this.pollFromClick(ws, click);
        if (!poll) return "I can't read that poll.";
        if (poll.options.length === 0) return 'There are no options yet. Add one first.';
        const draft: VoteDraft = { c: poll.channel, t: poll.ts, s: draftScores(poll, poll.ballots.get(click.user)), id: randomUUID().slice(0, 8) };
        this.keepDraft(this.draftKey(ws, draft, click.user), draft);
        return renderBallot(poll, draft);
    }

    private draftKey = (ws: Workspace, at: { c: string; t: string }, user: string) => `${this.key(ws, at.c, at.t)}:${user}`;

    private keepDraft(key: string, draft: VoteDraft): void {
        this.drafts.delete(key);                  // re-added last, so the oldest is first
        this.drafts.set(key, draft);
        if (this.drafts.size > MAX_DRAFTS) this.drafts.delete(this.drafts.keys().next().value!);
    }

    /**
     * What the person has picked so far. Taps can arrive faster than Slack redraws the
     * ballot, each carrying the ballot as it was, so what's held here wins over what the
     * button carried, as long as it is the same opening of the ballot.
     */
    private currentDraft(key: string, carried: VoteDraft): VoteDraft {
        const held = this.drafts.get(key);
        return held && held.id === carried.id ? held : carried;
    }

    /** A star was tapped on a ballot: redraw it with that score. Redraws of one ballot go one at a time. */
    async onStarClick(ws: Workspace, click: BallotClick, respond: Respond): Promise<void> {
        const tap = readStarClick(click.blockId, click.value);
        if (!tap) return;
        const pollKey = this.key(ws, tap.draft.c, tap.draft.t);
        const poll = this.polls.get(pollKey);
        if (!poll) {                              // the bot restarted while the ballot was open
            await respond({ replace_original: true, text: STALE_BALLOT });
            return;
        }
        const key = this.draftKey(ws, tap.draft, click.user);
        const draft = this.currentDraft(key, tap.draft);
        const scores = draftScores(poll, draft.s);
        if (tap.index < scores.length) scores[tap.index] = tap.score;
        this.keepDraft(key, { ...draft, s: scores });
        await this.enqueue(`ballot:${key}`, async () => {
            const now = this.polls.get(pollKey) ?? poll;
            const latest = this.currentDraft(key, { ...draft, s: scores });
            await respond({ replace_original: true, ...renderBallot(now, { ...latest, s: draftScores(now, latest.s) }) });
        }).finally(() => this.queues.delete(`ballot:${key}`));
    }

    /** Save was pressed on a ballot. On a problem the ballot stays, with a note, still holding what was picked. */
    async onVoteSave(slack: SlackClient, ws: Workspace, click: BallotClick, respond: Respond): Promise<void> {
        const carried = readVoteDraft(click.value);
        if (!carried) return;
        const key = this.draftKey(ws, carried, click.user);
        const draft = this.currentDraft(key, carried);
        const problem = await this.change(slack, ws, JSON.stringify({ c: draft.c, t: draft.t }), poll => {
            setBallot(poll, click.user, new Map(draftScores(poll, draft.s).map((score, i) => [i, score])));
            return null;
        });
        if (!problem) {
            this.drafts.delete(key);
            await respond({ delete_original: true });
            return;
        }
        const poll = this.polls.get(this.key(ws, draft.c, draft.t));
        await respond(poll ? { replace_original: true, ...renderBallot(poll, { ...draft, s: draftScores(poll, draft.s) }, problem) }
            : { replace_original: true, text: problem === STALE ? STALE_BALLOT : problem });
    }

    async onAddClick(slack: SlackClient, ws: Workspace, click: Click): Promise<string | void> {
        const poll = this.pollFromClick(ws, click);
        if (!poll) return "I can't read that poll.";
        await slack.views.open({ trigger_id: click.trigger_id, view: addOptionForm(poll, JSON.stringify({ c: poll.channel, t: poll.ts })) });
    }

    // ---- forms ----

    async onAddSubmit(slack: SlackClient, ws: Workspace, form: Submission): Promise<FormAnswer> {
        const name = String(form.values?.option?.value?.value ?? '').replace(/\s+/g, ' ').trim();
        const problem = await this.change(slack, ws, form.where, poll => {
            if (!name) return 'Type the option to add.';
            const bad = checkNewOptions([name], poll.options);
            if (bad) return bad;
            addOption(poll, name);
            return null;
        });
        if (problem) return { response_action: 'errors', errors: { option: problem } };
        // The edit to the poll message notifies nobody, so say it in the thread too.
        const at = JSON.parse(form.where) as { c: string; t: string };
        await slack.chat.postMessage({ channel: at.c, thread_ts: at.t, unfurl_links: false, text: addedNote(form.user, name) })
            .catch(err => this.log('could not post the note about the new option', err));
    }
}
