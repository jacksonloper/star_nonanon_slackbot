// Connects the bot to Slack through Bolt.
//   Socket Mode (SLACK_APP_TOKEN + SLACK_BOT_TOKEN): one workspace, no public URL.
//   HTTP (SLACK_SIGNING_SECRET, SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, SLACK_STATE_SECRET):
//     any workspace can install at /slack/install; needs a public HTTPS address.

import { App, type Installation, type InstallationQuery } from '@slack/bolt';
import { PollBot, type SlackClient } from './bot.ts';
import { TokenStore } from './tokens.ts';

export const BOT_SCOPES = ['app_mentions:read', 'chat:write'];

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;
const need = (name: string): string => {
    const v = env(name);
    if (!v) throw new Error(`${name} is not set. See .env.example.`);
    return v;
};
const port = Number(env('PORT') ?? 3000);

function makeApp(): App {
    if (env('SLACK_APP_TOKEN')) {
        return new App({ socketMode: true, appToken: need('SLACK_APP_TOKEN'), token: need('SLACK_BOT_TOKEN') });
    }
    const tokens = new TokenStore(env('DB_PATH') ?? 'tokens.sqlite');
    const idOf = (i: { isEnterpriseInstall?: boolean; enterpriseId?: string; teamId?: string }) =>
        i.isEnterpriseInstall && i.enterpriseId ? i.enterpriseId : i.teamId;
    return new App({
        signingSecret: need('SLACK_SIGNING_SECRET'),
        clientId: need('SLACK_CLIENT_ID'),
        clientSecret: need('SLACK_CLIENT_SECRET'),
        stateSecret: need('SLACK_STATE_SECRET'),
        scopes: BOT_SCOPES,
        installationStore: {
            storeInstallation: async (installation: Installation) => {
                const id = idOf({ isEnterpriseInstall: installation.isEnterpriseInstall, enterpriseId: installation.enterprise?.id, teamId: installation.team?.id });
                if (!id) throw new Error('installation has no team or enterprise id');
                tokens.save(id, installation);
            },
            fetchInstallation: async (query: InstallationQuery<boolean>) => {
                const id = idOf(query);
                const found = id ? tokens.get<Installation>(id) : undefined;
                if (!found) throw new Error('this workspace has not installed the app');
                return found;
            },
            deleteInstallation: async (query: InstallationQuery<boolean>) => {
                const id = idOf(query);
                if (id) tokens.delete(id);
            },
        },
    });
}

const app = makeApp();
// Errors only. Message text and who voted what are never logged.
const bot = new PollBot({ log: (msg, err) => console.error(msg, (err as any)?.data?.error ?? (err instanceof Error ? err.message : err ?? '')) });
const workspace = (context: { teamId?: string; enterpriseId?: string; botUserId?: string }) =>
    ({ teamId: context.teamId ?? context.enterpriseId ?? '', botUserId: context.botUserId ?? '' });

app.event('app_mention', async ({ event, client, context }) => {
    if (!event.user) return;
    await bot.onMention(client as unknown as SlackClient, workspace(context),
        { channel: event.channel, user: event.user, text: event.text, ts: event.ts, thread_ts: event.thread_ts });
});

for (const [actionId, handle] of [['vote', bot.onVoteClick.bind(bot)], ['add_option', bot.onAddClick.bind(bot)]] as const) {
    app.action(actionId, async ({ ack, body, client, context, respond }) => {
        await ack();
        if (body.type !== 'block_actions' || !body.message || !body.channel) return;
        try {
            const message = await handle(client as unknown as SlackClient, workspace(context),
                { channel: body.channel.id, user: body.user.id, trigger_id: body.trigger_id, message: body.message });
            if (message) await respond({ response_type: 'ephemeral', replace_original: false, ...(typeof message === 'string' ? { text: message } : message) });
        } catch (err) {
            console.error(`${actionId} click failed`, (err as any)?.data?.error ?? (err as Error).message);
            await respond({ response_type: 'ephemeral', replace_original: false, text: "Sorry, I couldn't open the form. Try again." });
        }
    });
}

// Buttons on a ballot, the private message a person votes in.
const ballotClick = (body: any, action: any) => ({ user: body.user.id as string, blockId: String(action.block_id ?? ''), value: String(action.value ?? '') });
app.action(/^star\|[0-5]$/, async ({ ack, body, action, context, respond }) => {
    await ack();
    await bot.onStarClick(workspace(context), ballotClick(body, action), respond as any)
        .catch(err => console.error('star click failed', (err as any)?.data?.error ?? (err as Error).message));
});
app.action('save_vote', async ({ ack, body, action, client, context, respond }) => {
    await ack();
    await bot.onVoteSave(client as unknown as SlackClient, workspace(context), ballotClick(body, action), respond as any)
        .catch(err => console.error('saving a vote failed', (err as any)?.data?.error ?? (err as Error).message));
});
app.action('cancel_vote', async ({ ack, respond }) => {
    await ack();
    await respond({ delete_original: true }).catch(() => {});
});

for (const [callbackId, handle] of [['add_option', bot.onAddSubmit.bind(bot)]] as const) {
    app.view(callbackId, async ({ ack, body, view, client, context }) => {
        const answer = await handle(client as unknown as SlackClient, workspace(context),
            { user: body.user.id, where: view.private_metadata, values: view.state.values });
        await (answer ? ack(answer) : ack());
    });
}

app.error(async (error) => { console.error('slack error', (error as any)?.code ?? '', error.message); });

await app.start(port);
console.log(env('SLACK_APP_TOKEN') ? 'star poll bot running in Socket Mode' : `star poll bot listening on :${port} (install at /slack/install)`);
