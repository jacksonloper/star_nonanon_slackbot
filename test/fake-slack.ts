// A pretend Slack channel: it keeps messages and their reactions the way Slack would, and
// hands the bot back exactly what it stored. Tests drive it as users would.

import type { PollBot, SlackClient, Workspace } from '../src/bot.ts';

interface Message { ts: string; thread_ts?: string; user: string; text: string; blocks?: any[]; reactions: Map<string, string[]> }

export function fakeSlack(ws: Workspace, channel = 'C1') {
    const messages = new Map<string, Message>();
    const calls: string[] = [];
    let clock = 1000;
    const put = (m: Omit<Message, 'ts' | 'reactions'>): Message => {
        const ts = `${++clock}.000100`;
        const message = { ...m, ts, reactions: new Map<string, string[]>() };
        messages.set(ts, message);
        return message;
    };
    /** Set to make Slack list fewer people than actually reacted, as its docs warn it may. */
    const quirks = { truncateUsersTo: Infinity };

    const client: SlackClient = {
        chat: {
            postMessage: async (a) => {
                calls.push('chat.postMessage');
                return { ts: put({ user: ws.botUserId, text: a.text, blocks: a.blocks, thread_ts: a.thread_ts }).ts };
            },
            update: async (a) => {
                calls.push('chat.update');
                const m = messages.get(a.ts)!;
                if (m.user !== ws.botUserId) throw Object.assign(new Error('cant_update_message'), { data: { error: 'cant_update_message' } });
                m.text = a.text; m.blocks = a.blocks;
                return {};
            },
        },
        reactions: {
            add: async (a) => {
                calls.push('reactions.add');
                const m = messages.get(a.timestamp)!;
                m.reactions.set(a.name, [...(m.reactions.get(a.name) ?? []), ws.botUserId]);
                return {};
            },
            get: async (a) => {
                calls.push('reactions.get');
                const m = messages.get(a.timestamp);
                if (!m) throw Object.assign(new Error('message_not_found'), { data: { error: 'message_not_found' } });
                const reactions = [...m.reactions.entries()].filter(([, users]) => users.length)
                    .map(([name, users]) => ({ name, count: users.length, users: users.slice(0, quirks.truncateUsersTo) }));
                // a copy, as it would be over the wire
                return { message: JSON.parse(JSON.stringify({ ts: m.ts, thread_ts: m.thread_ts, user: m.user, text: m.text, blocks: m.blocks, ...(reactions.length ? { reactions } : {}) })) };
            },
        },
    };

    const all = () => [...messages.values()];
    return {
        client, calls, quirks, messages,
        /** A person posts a message, mentioning the bot. Returns its timestamp. */
        async mention(bot: PollBot, user: string, text: string, thread_ts?: string) {
            // Slack escapes these three characters in the text it sends to apps.
            const sent = `<@${ws.botUserId}> ${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}`;
            const m = put({ user, text: sent, thread_ts });
            await bot.onMention(client, ws, { channel, user, text: sent, ts: m.ts, thread_ts });
            await bot.idle();
            return m.ts;
        },
        async react(bot: PollBot, user: string, ts: string, name: string, remove = false) {
            const m = messages.get(ts)!;
            const users = (m.reactions.get(name) ?? []).filter(u => u !== user);
            m.reactions.set(name, remove ? users : [...users, user]);
            await bot.onReaction(client, ws, { user, reaction: name, item_user: m.user, item: { type: 'message', channel, ts } });
            await bot.idle();
        },
        polls: () => all().filter(m => !m.thread_ts && m.user === ws.botUserId && m.blocks),
        replies: (pollTs: string) => all().filter(m => m.thread_ts === pollTs),
        /** The option reply with this text. */
        option: (pollTs: string, name: string) => all().find(m => m.thread_ts === pollTs && m.user === ws.botUserId && m.text === name)!.ts,
        /** Everything a person would read on the poll message. */
        shown: (pollTs: string) => (messages.get(pollTs)!.blocks ?? []).map(b => b.text?.text ?? b.elements?.[0]?.text ?? '').join('\n'),
    };
}
