// A pretend Slack channel. It keeps the bot's messages, hands a copy of the message to
// the bot on each button click as Slack does, and fills in forms the way a person would:
// starting from what the form shows and changing only what the test says.

import type { FormAnswer, PollBot, SlackClient, Workspace } from '../src/bot.ts';

interface Message { ts: string; thread_ts?: string; user: string; text: string; blocks?: any[] }

export function fakeSlack(ws: Workspace, channel = 'C1') {
    const messages = new Map<string, Message>();
    const calls: string[] = [];
    let clock = 1000;
    let openForm: any = null;
    /** The latest redraw of each open form, by its id. */
    const redrawn = new Map<string, any>();
    const starRows = (form: any) => form.blocks.filter((b: any) => b.type === 'actions').map((b: any) =>
        ({ blockId: b.block_id as string, label: form.blocks.find((n: any) => n.block_id === b.block_id.replace('score', 'name')).text.text as string, stars: b.elements.filter((e: any) => e.text.text === ':star:').length }));
    const quirks = { failUpdates: false };
    const put = (m: Omit<Message, 'ts'>): Message => {
        const message = { ...m, ts: `${++clock}.000100` };
        messages.set(message.ts, message);
        return message;
    };
    const client: SlackClient = {
        chat: {
            postMessage: async (a) => { calls.push('chat.postMessage'); return { ts: put({ user: ws.botUserId, text: a.text, blocks: a.blocks, thread_ts: a.thread_ts }).ts }; },
            update: async (a) => {
                calls.push('chat.update');
                if (quirks.failUpdates) throw Object.assign(new Error('ratelimited'), { data: { error: 'ratelimited' } });
                const m = messages.get(a.ts)!;
                m.text = a.text; m.blocks = a.blocks;
                return {};
            },
        },
        views: {
            open: async (a) => { calls.push('views.open'); openForm = { ...JSON.parse(JSON.stringify(a.view)), id: `V${++clock}` }; return {}; },
            update: async (a) => { calls.push('views.update'); redrawn.set(a.view_id, { ...JSON.parse(JSON.stringify(a.view)), id: a.view_id }); return {}; },
        },
    };
    const wire = (m: Message) => JSON.parse(JSON.stringify(m));
    const valuesOf = (form: any, changes: Record<string, string | number>) => {
        const values: any = {};
        for (const b of form.blocks) {
            if (b.type !== 'input') continue;
            const label: string = b.label.text;
            if (b.element.type === 'static_select') {
                const picked = label in changes ? { value: String(changes[label]) } : b.element.initial_option ?? null;
                values[b.block_id] = { value: { type: 'static_select', selected_option: picked } };
            } else {
                values[b.block_id] = { value: { type: 'plain_text_input', value: label in changes ? String(changes[label]) : null } };
            }
        }
        return values;
    };

    return {
        client, calls, quirks, messages,
        async mention(bot: PollBot, user: string, text: string, thread_ts?: string) {
            const sent = `<@${ws.botUserId}> ${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}`;
            const m = put({ user, text: sent, thread_ts });
            await bot.onMention(client, ws, { channel, user, text: sent, ts: m.ts, thread_ts });
            return m.ts;
        },
        /** Clicks a button on a poll. Returns the form that opened, or the bot's private reply. */
        async click(bot: PollBot, user: string, ts: string, button: 'vote' | 'add_option'): Promise<{ form?: any; reply?: string }> {
            openForm = null;
            const click = { channel, user, trigger_id: 'trig', message: wire(messages.get(ts)!) };
            const reply = await (button === 'vote' ? bot.onVoteClick(client, ws, click) : bot.onAddClick(client, ws, click));
            return { form: openForm ?? undefined, reply: reply ?? undefined };
        },
        /** Taps a star in an open vote form. Returns the form as redrawn. */
        async tap(bot: PollBot, form: any, label: string, score: number): Promise<any> {
            const row = starRows(form).find((r: any) => r.label === label);
            if (!row) throw new Error(`the form has no option "${label}"`);
            await bot.onStarClick(client, ws, { viewId: form.id, where: form.private_metadata, blockId: row.blockId, value: String(score) });
            return redrawn.get(form.id);
        },
        /** Submits a form, changing the fields named (by their label) and leaving the rest as shown. */
        async submit(bot: PollBot, user: string, form: any, changes: Record<string, string | number> = {}): Promise<FormAnswer> {
            if (form.callback_id !== 'cast_vote') return bot.onAddSubmit(client, ws, { user, where: form.private_metadata, values: valuesOf(form, changes) });
            let shown = form;
            for (const [label, score] of Object.entries(changes)) shown = await this.tap(bot, shown, label, Number(score));
            return bot.onVoteSubmit(client, ws, { user, where: shown.private_metadata ?? form.private_metadata, values: {}, viewId: form.id });
        },
        /** Click Vote, fill in, submit. */
        async vote(bot: PollBot, user: string, ts: string, scores: Record<string, number>): Promise<FormAnswer> {
            const { form } = await this.click(bot, user, ts, 'vote');
            return this.submit(bot, user, form, scores);
        },
        async addOption(bot: PollBot, user: string, ts: string, name: string): Promise<FormAnswer> {
            const { form } = await this.click(bot, user, ts, 'add_option');
            return this.submit(bot, user, form, { 'New option': name });
        },
        polls: () => [...messages.values()].filter(m => !m.thread_ts && m.user === ws.botUserId && m.blocks),
        /** What a person would read in the poll's thread reply listing everyone's scores. */
        details: (ts: string) => [...messages.values()].filter(m => m.thread_ts === ts && m.user === ws.botUserId && m.blocks)
            .map(m => m.blocks!.map(b => b.text.text).join('\n')).join('\n---\n'),
        botReplies: () => [...messages.values()].filter(m => m.user === ws.botUserId && !m.blocks).map(m => m.text),
        /** Everything a person would read on the poll message. */
        shown: (ts: string) => (messages.get(ts)!.blocks ?? []).map(b => b.text?.text ?? b.elements?.map((e: any) => e.text?.text ?? e.text).join(' | ') ?? '').join('\n'),
        /** What the form shows as each field's current value, by label. */
        formShows: (form: any) => Object.fromEntries(starRows(form).map((r: any) => [r.label, String(r.stars)])),
    };
}
