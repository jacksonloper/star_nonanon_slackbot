// What the bot does when Slack tells it something happened. It hears two things:
// someone mentioned it (start a poll, or add an option), and someone added or removed a
// reaction (recount). Everything it knows about a poll it reads from Slack; the maps below
// are a cache that can be thrown away at any time.

import {
    MAX_OPTION_LENGTH, MAX_OPTIONS, MAX_QUESTION_LENGTH, SCORE_OF, SEED_REACTIONS,
    esc, parsePollMessage, readVotes, renderPoll, splitParts, unesc,
    type Option, type OptionVotes, type Poll,
} from './poll.ts';

/** The Slack Web API methods the bot calls. */
export interface SlackClient {
    chat: {
        postMessage(args: { channel: string; text: string; blocks?: any[]; thread_ts?: string; unfurl_links?: boolean }): Promise<{ ts?: string }>;
        update(args: { channel: string; ts: string; text: string; blocks?: any[] }): Promise<unknown>;
    };
    reactions: {
        add(args: { channel: string; timestamp: string; name: string }): Promise<unknown>;
        get(args: { channel: string; timestamp: string; full?: boolean }): Promise<{ message?: any }>;
    };
}

export interface Workspace { teamId: string; botUserId: string }
export interface MentionEvent { channel: string; user: string; text: string; ts: string; thread_ts?: string }
export interface ReactionEvent { user: string; reaction: string; item_user?: string; item: { type: string; channel?: string; ts?: string } }

interface Cached { poll: Poll; votes: Map<string, OptionVotes> }

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class PollBot {
    /** Polls we've read from Slack, by workspace, channel and poll message. */
    private polls = new Map<string, Cached>();
    /** Which poll a thread reply belongs to; null for a reply that isn't an option. */
    private pollOfMessage = new Map<string, string | null>();
    /** One line of work per poll, so two changes to a poll never overlap. */
    private queues = new Map<string, Promise<void>>();
    /** Options whose reactions changed since the last recount, per poll. */
    private dirty = new Map<string, Set<string>>();
    private opts: { recountDelayMs: number; seedGapMs: number; log: (msg: string, err?: unknown) => void };

    constructor(opts: { recountDelayMs?: number; seedGapMs?: number; log?: (msg: string, err?: unknown) => void } = {}) {
        this.opts = { recountDelayMs: opts.recountDelayMs ?? 1500, seedGapMs: opts.seedGapMs ?? 1100, log: opts.log ?? (() => {}) };
    }

    /** Resolves when nothing is queued. For tests and shutdown. */
    async idle(): Promise<void> {
        let seen: Promise<void>[] = [];
        for (;;) {
            const now = [...this.queues.values()];
            if (now.length === seen.length && now.every((p, i) => p === seen[i])) return;
            seen = now;
            await Promise.all(now);
        }
    }

    private enqueue(key: string, work: () => Promise<void>): Promise<void> {
        const next = (this.queues.get(key) ?? Promise.resolve()).then(work).catch(err => this.opts.log(`work on poll ${key} failed`, err));
        this.queues.set(key, next);
        return next;
    }

    private key = (ws: Workspace, channel: string, ts: string) => `${ws.teamId}:${channel}:${ts}`;

    // ---- reading a poll back from Slack ----

    private async readOption(slack: SlackClient, ws: Workspace, channel: string, ts: string): Promise<{ message: any; votes: OptionVotes }> {
        const { message } = await slack.reactions.get({ channel, timestamp: ts, full: true });
        return { message, votes: readVotes(message?.reactions, ws.botUserId) };
    }

    /** The poll whose message is at `ts`, from the cache or from Slack. Null if that message isn't a poll of ours. */
    private async load(slack: SlackClient, ws: Workspace, channel: string, ts: string): Promise<Cached | null> {
        const key = this.key(ws, channel, ts);
        const hit = this.polls.get(key);
        if (hit) return hit;
        const { message } = await slack.reactions.get({ channel, timestamp: ts, full: true });
        const parsed = parsePollMessage(channel, message, ws.botUserId);
        if (!parsed) return null;
        const options: Option[] = [];
        const votes = new Map<string, OptionVotes>();
        for (const optionTs of parsed.optionTs) {
            const read = await this.readOption(slack, ws, channel, optionTs);
            options.push({ ts: optionTs, name: unesc(String(read.message?.text ?? '')) });
            votes.set(optionTs, read.votes);
            this.pollOfMessage.set(this.key(ws, channel, optionTs), key);
        }
        const cached: Cached = { poll: { channel, ts, creator: parsed.creator, question: parsed.question, options }, votes };
        this.polls.set(key, cached);
        return cached;
    }

    private async redraw(slack: SlackClient, ws: Workspace, c: Cached): Promise<void> {
        await slack.chat.update({ channel: c.poll.channel, ts: c.poll.ts, ...renderPoll(c.poll, c.votes, ws.botUserId) });
    }

    // ---- reactions ----

    async onReaction(slack: SlackClient, ws: Workspace, event: ReactionEvent): Promise<void> {
        const { channel, ts } = event.item;
        // Only number reactions, by people, on messages the bot wrote.
        if (event.item.type !== 'message' || !channel || !ts) return;
        if (!(event.reaction in SCORE_OF) || event.user === ws.botUserId || event.item_user !== ws.botUserId) return;

        const messageKey = this.key(ws, channel, ts);
        let pollKey = this.pollOfMessage.get(messageKey);
        if (pollKey === undefined) {
            // A reply we haven't seen since starting up. Ask Slack which thread it's in.
            const { message } = await slack.reactions.get({ channel, timestamp: ts, full: true });
            const parentTs: string | undefined = message?.thread_ts;
            const cached = parentTs && parentTs !== ts ? await this.load(slack, ws, channel, parentTs) : null;
            pollKey = cached?.poll.options.some(o => o.ts === ts) ? this.key(ws, channel, parentTs!) : null;
            this.pollOfMessage.set(messageKey, pollKey);
        }
        if (!pollKey) return;

        // Several clicks in quick succession become one recount.
        const waiting = this.dirty.get(pollKey);
        if (waiting) { waiting.add(ts); return; }
        this.dirty.set(pollKey, new Set([ts]));
        const key = pollKey;
        await this.enqueue(key, async () => {
            if (this.opts.recountDelayMs) await sleep(this.opts.recountDelayMs);
            const changed = this.dirty.get(key) ?? new Set();
            this.dirty.delete(key);
            const cached = this.polls.get(key);
            if (!cached) return;
            for (const optionTs of changed) {
                cached.votes.set(optionTs, (await this.readOption(slack, ws, channel, optionTs)).votes);
            }
            await this.redraw(slack, ws, cached);
        });
    }

    // ---- mentions ----

    async onMention(slack: SlackClient, ws: Workspace, event: MentionEvent): Promise<void> {
        if (event.user === ws.botUserId) return;
        const text = unesc(event.text.replaceAll(`<@${ws.botUserId}>`, ' ')).trim();
        const say = (message: string) => slack.chat.postMessage({ channel: event.channel, thread_ts: event.thread_ts ?? event.ts, text: message }).then(() => {});
        const inThread = event.thread_ts !== undefined && event.thread_ts !== event.ts;

        if (!inThread) {
            const [question, ...options] = splitParts(text);
            if (!question) return say(`To start a poll, mention me with a question and options, like:\n<@${ws.botUserId}> Where for lunch? | Tacos | Pizza | Salad\nOptions can also be added later in the poll's thread.`);
            const problem = checkOptions(options, []) ?? (question.length > MAX_QUESTION_LENGTH ? `The question can be at most ${MAX_QUESTION_LENGTH} characters.` : null);
            if (problem) return say(problem);
            return this.startPoll(slack, ws, event.channel, event.user, question, options);
        }

        const pollTs = event.thread_ts!;
        const key = this.key(ws, event.channel, pollTs);
        return this.enqueue(key, async () => {
            if (/^recount$/i.test(text)) this.polls.delete(key);
            const cached = await this.load(slack, ws, event.channel, pollTs).catch(err => { this.opts.log('could not read the thread', err); return null; });
            if (!cached) return say(`This thread isn't one of my polls. To start one, mention me in the channel (not in a thread) with a question.`);
            if (/^recount$/i.test(text)) return this.redraw(slack, ws, cached);
            const options = splitParts(text);
            if (options.length === 0) return say(`To add an option, mention me with it, like: <@${ws.botUserId}> Thai place`);
            const problem = checkOptions(options, cached.poll.options.map(o => o.name));
            if (problem) return say(problem);
            const added = await this.postOptions(slack, ws, cached, options);
            await this.redraw(slack, ws, cached);
            await this.seed(slack, event.channel, added);
        });
    }

    private async startPoll(slack: SlackClient, ws: Workspace, channel: string, creator: string, question: string, options: string[]): Promise<void> {
        const poll: Poll = { channel, ts: '', creator, question, options: [] };
        const posted = await slack.chat.postMessage({ channel, unfurl_links: false, ...renderPoll(poll, new Map(), ws.botUserId) });
        poll.ts = posted.ts!;
        const key = this.key(ws, channel, poll.ts);
        const cached: Cached = { poll, votes: new Map() };
        this.polls.set(key, cached);
        await this.enqueue(key, async () => {
            const added = await this.postOptions(slack, ws, cached, options);
            if (options.length) await this.redraw(slack, ws, cached);
            await this.seed(slack, channel, added);
        });
    }

    /** Posts each option as a thread reply. The caller redraws the poll, then calls seed(). */
    private async postOptions(slack: SlackClient, ws: Workspace, cached: Cached, names: string[]): Promise<string[]> {
        const { poll } = cached;
        const added: string[] = [];
        for (const name of names) {
            const posted = await slack.chat.postMessage({ channel: poll.channel, thread_ts: poll.ts, text: esc(name), unfurl_links: false });
            const ts = posted.ts!;
            poll.options.push({ ts, name });
            cached.votes.set(ts, { scores: new Map(), incomplete: false });
            this.pollOfMessage.set(this.key(ws, poll.channel, ts), this.key(ws, poll.channel, poll.ts));
            added.push(ts);
        }
        return added;
    }

    /**
     * Puts the numbers under each new option. Slack shows reactions in the order they were
     * first added, and reactions added in the same instant come out in no particular
     * order, so this adds one number at a time to all the options and pauses in between.
     */
    private async seed(slack: SlackClient, channel: string, optionTs: string[]): Promise<void> {
        if (optionTs.length === 0) return;
        for (const [i, reaction] of SEED_REACTIONS.entries()) {
            if (i > 0 && this.opts.seedGapMs) await sleep(this.opts.seedGapMs);
            await Promise.all(optionTs.map(ts => slack.reactions.add({ channel, timestamp: ts, name: reaction })
                .catch(err => this.opts.log(`could not add :${reaction}: to an option`, err))));
        }
    }
}

function checkOptions(adding: string[], existing: string[]): string | null {
    if (existing.length + adding.length > MAX_OPTIONS) return `A poll can have at most ${MAX_OPTIONS} options.`;
    const tooLong = adding.find(o => o.length > MAX_OPTION_LENGTH);
    if (tooLong) return `An option can be at most ${MAX_OPTION_LENGTH} characters.`;
    const seen = new Set(existing.map(o => o.toLowerCase()));
    for (const o of adding) {
        if (seen.has(o.toLowerCase())) return `"${esc(o)}" is already an option.`;
        seen.add(o.toLowerCase());
    }
    return null;
}
