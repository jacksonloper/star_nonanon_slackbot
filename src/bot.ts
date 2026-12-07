// What the bot does when Slack tells it something happened: someone mentioned it (start
// a poll), clicked a button on a poll (open a form), or submitted a form (change the poll).
//
// The poll message is the record. Every button click hands the bot that message, which
// is how it learns about a poll it hasn't seen since starting up. From then on it keeps
// the poll in memory, and every change goes: copy, change, write to Slack, keep.

import {
    MAX_QUESTION_LENGTH,
    addOption, addOptionForm, checkNewOptions, fits, parsePollMessage, draftScores, readStarClick, readVoteDraft, renderDetails, renderPoll, setBallot, splitParts, unesc, voteForm, voteNotice,
    type Poll,
} from './poll.ts';

/** The Slack Web API methods the bot calls. */
export interface SlackClient {
    chat: {
        postMessage(args: { channel: string; text: string; blocks?: any[]; thread_ts?: string; unfurl_links?: boolean }): Promise<{ ts?: string }>;
        update(args: { channel: string; ts: string; text: string; blocks?: any[] }): Promise<unknown>;
    };
    views: {
        open(args: { trigger_id: string; view: any }): Promise<unknown>;
        update(args: { view_id: string; view: any }): Promise<unknown>;
    };
}

export interface Workspace { teamId: string; botUserId: string }
export interface MentionEvent { channel: string; user: string; text: string; ts: string; thread_ts?: string }
export interface Click { channel: string; user: string; trigger_id: string; message: any }
export interface Submission { user: string; where: string; values: any; viewId?: string }
/** A tap on a star in an open vote form. */
export interface StarClick { viewId: string; where: string; blockId: string; value: string }
/** What a form submission answers Slack with: nothing (close the form), errors under fields, or a replacement form. */
export type FormAnswer = void | { response_action: 'errors'; errors: Record<string, string> } | { response_action: 'update'; view: any };

const copyOf = (poll: Poll): Poll => ({ ...poll, options: [...poll.options], ballots: new Map([...poll.ballots].map(([user, scores]) => [user, [...scores]])) });
const FULL = 'This poll is full: it can\'t hold any more votes or options.';
/** Open vote forms remembered at once. Past this the oldest falls back to what its form carries. */
const MAX_DRAFTS = 2000;
const STALE = 'This form is out of date. Close it and click the button on the poll again.';

export class PollBot {
    private polls = new Map<string, Poll>();
    /** One line of work per poll, so two changes to a poll never overlap. */
    private queues = new Map<string, Promise<unknown>>();
    /** Scores picked so far in open vote forms, by Slack's id for the form. */
    private drafts = new Map<string, number[]>();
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
    private change(slack: SlackClient, ws: Workspace, where: string, fail: (message: string) => FormAnswer,
        apply: (poll: Poll) => string | null): Promise<FormAnswer> {
        let at: { c?: string; t?: string };
        try { at = JSON.parse(where); } catch { return Promise.resolve(fail(STALE)); }
        if (typeof at?.c !== 'string' || typeof at?.t !== 'string') return Promise.resolve(fail(STALE));
        const key = this.key(ws, at.c, at.t);
        return this.enqueue(key, async () => {
            const held = this.polls.get(key);
            if (!held) return fail(STALE);        // the bot restarted while the form was open
            const next = copyOf(held);
            const problem = apply(next);
            if (problem) return fail(problem);
            if (!fits(next)) return fail(FULL);
            try {
                // The thread reply has to exist before the poll message can point at it.
                if (next.ballots.size && !next.detailTs) {
                    next.detailTs = (await slack.chat.postMessage({ channel: next.channel, thread_ts: next.ts, unfurl_links: false, ...renderDetails(next) })).ts;
                }
                await slack.chat.update({ channel: next.channel, ts: next.ts, ...renderPoll(next) });
            } catch (err) {
                this.log('could not update the poll message', err);
                return fail("Slack wouldn't let me update the poll. Try again in a moment.");
            }
            this.polls.set(key, next);
            // The poll message is the record and is already written; the thread reply is a
            // readable copy, so a failure here is logged and repaired by the next change.
            if (next.detailTs && held.detailTs) {
                await slack.chat.update({ channel: next.channel, ts: next.detailTs, ...renderDetails(next) })
                    .catch(err => this.log('could not update the scores in the thread', err));
            }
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

    async onVoteClick(slack: SlackClient, ws: Workspace, click: Click): Promise<string | void> {
        const poll = this.pollFromClick(ws, click);
        if (!poll) return "I can't read that poll.";
        if (poll.options.length === 0) return 'There are no options yet. Add one first.';
        await slack.views.open({ trigger_id: click.trigger_id, view: voteForm(poll, { c: poll.channel, t: poll.ts }, draftScores(poll, poll.ballots.get(click.user))) });
    }

    /**
     * A star was tapped in an open vote form: redraw the form with that score. Taps can
     * arrive faster than Slack redraws, each carrying the form as it was, so the scores
     * picked so far are kept here and redraws for one form go one at a time.
     */
    async onStarClick(slack: SlackClient, ws: Workspace, click: StarClick): Promise<void> {
        const at = readVoteDraft(click.where);
        const tap = readStarClick(click.blockId, click.value);
        if (!at || !tap) return;
        const poll = this.polls.get(this.key(ws, at.c, at.t));
        if (!poll) {                              // the bot restarted while the form was open
            await slack.views.update({ view_id: click.viewId, view: voteNotice(STALE) });
            return;
        }
        const scores = this.drafts.get(click.viewId) ?? at.s;
        if (tap.index < poll.options.length) scores[tap.index] = tap.score;
        this.drafts.delete(click.viewId);         // re-added last, so the oldest is first
        this.drafts.set(click.viewId, scores);
        if (this.drafts.size > MAX_DRAFTS) this.drafts.delete(this.drafts.keys().next().value!);
        await this.enqueue(`form:${click.viewId}`, async () => {
            const now = this.polls.get(this.key(ws, at.c, at.t)) ?? poll;
            await slack.views.update({ view_id: click.viewId, view: voteForm(now, at, draftScores(now, this.drafts.get(click.viewId) ?? scores)) });
        }).finally(() => { if (this.queues.size > MAX_DRAFTS) this.queues.delete(`form:${click.viewId}`); });
    }

    async onAddClick(slack: SlackClient, ws: Workspace, click: Click): Promise<string | void> {
        const poll = this.pollFromClick(ws, click);
        if (!poll) return "I can't read that poll.";
        await slack.views.open({ trigger_id: click.trigger_id, view: addOptionForm(poll, JSON.stringify({ c: poll.channel, t: poll.ts })) });
    }

    // ---- forms ----

    async onVoteSubmit(slack: SlackClient, ws: Workspace, form: Submission): Promise<FormAnswer> {
        const at = readVoteDraft(form.where);
        if (!at) return { response_action: 'update', view: voteNotice(STALE) };
        const picked = (form.viewId && this.drafts.get(form.viewId)) || at.s;
        // On a problem the form comes back with a note, still holding what was picked.
        const fail = (message: string): FormAnswer => {
            const poll = this.polls.get(this.key(ws, at.c, at.t));
            return { response_action: 'update', view: poll ? voteForm(poll, at, draftScores(poll, picked), message) : voteNotice(message) };
        };
        const answer = await this.change(slack, ws, form.where, fail, poll => {
            setBallot(poll, form.user, new Map(draftScores(poll, picked).map((score, i) => [i, score])));
            return null;
        });
        if (!answer && form.viewId) this.drafts.delete(form.viewId);
        return answer;
    }

    onAddSubmit(slack: SlackClient, ws: Workspace, form: Submission): Promise<FormAnswer> {
        const name = String(form.values?.option?.value?.value ?? '').replace(/\s+/g, ' ').trim();
        return this.change(slack, ws, form.where, message => ({ response_action: 'errors', errors: { option: message } }), poll => {
            if (!name) return 'Type the option to add.';
            const problem = checkNewOptions([name], poll.options);
            if (problem) return problem;
            addOption(poll, name);
            return null;
        });
    }
}
