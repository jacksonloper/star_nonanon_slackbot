import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PollBot } from '../src/bot.ts';
import { fakeSlack } from './fake-slack.ts';

const ws = { teamId: 'T1', botUserId: 'UBOT' };
const newBot = (errors: string[] = []) => new PollBot({ recountDelayMs: 0, seedGapMs: 0, log: (m, e) => errors.push(`${m}: ${(e as any)?.message ?? e}`) });

async function lunchPoll() {
    const errors: string[] = [];
    const slack = fakeSlack(ws);
    const bot = newBot(errors);
    await slack.mention(bot, 'UANA', 'Where for lunch? | Tacos | Pizza | Salad');
    const poll = slack.polls()[0].ts;
    const opt = (name: string) => slack.option(poll, name);
    return { slack, bot, poll, opt, errors };
}

test('a mention starts a poll: a message, one reply per option, numbers under each', async () => {
    const { slack, poll, errors } = await lunchPoll();
    assert.equal(slack.polls().length, 1);
    const options = slack.replies(poll).filter(m => m.user === 'UBOT');
    assert.deepEqual(options.map(m => m.text), ['Tacos', 'Pizza', 'Salad']);
    for (const o of options) assert.deepEqual([...o.reactions.keys()], ['one', 'two', 'three', 'four', 'five']);
    const shown = slack.shown(poll);
    assert.match(shown, /\*Where for lunch\?\*/);
    assert.match(shown, /No votes yet/);
    assert.match(shown, /poll by <@UANA>/);
    assert.deepEqual(errors, []);
});

test("votes are reactions: the bot's own don't count, the higher of two wins, and taking one back works", async () => {
    const { slack, bot, poll, opt } = await lunchPoll();
    await slack.react(bot, 'UANA', opt('Tacos'), 'five');
    assert.match(slack.shown(poll), /\*Tacos\* is winning\. 1 person has voted/);
    assert.match(slack.shown(poll), /Tacos\*: 5 points, average 5\.0/);

    await slack.react(bot, 'URAJ', opt('Pizza'), 'five');
    await slack.react(bot, 'URAJ', opt('Tacos'), 'two');
    await slack.react(bot, 'UMEI', opt('Pizza'), 'four');
    await slack.react(bot, 'UMEI', opt('Tacos'), 'three');
    // Tacos 5+2+3 = 10, Pizza 0+5+4 = 9, but two of three prefer Pizza
    assert.match(slack.shown(poll), /\*Pizza\* is winning\. 3 people have voted/);
    assert.match(slack.shown(poll), /Runoff: 1 prefer Tacos, 2 prefer Pizza, 0 have no preference|Runoff: 2 prefer Pizza, 1 prefer Tacos, 0 have no preference/);
    assert.match(slack.shown(poll), /Salad\*: 0 points/);

    // Mei also clicks 5 on Tacos without removing her 3: the 5 counts
    await slack.react(bot, 'UMEI', opt('Tacos'), 'five');
    assert.match(slack.shown(poll), /Tacos\*: 12 points/);
    assert.match(slack.shown(poll), /\*Tacos\* is winning/);
    // and takes it back
    await slack.react(bot, 'UMEI', opt('Tacos'), 'five', true);
    assert.match(slack.shown(poll), /Tacos\*: 10 points/);
    assert.match(slack.shown(poll), /\*Pizza\* is winning/);
});

test('reactions that are not votes are ignored without touching Slack', async () => {
    const { slack, bot, poll, opt } = await lunchPoll();
    const someonesMessage = await slack.mention(bot, 'URAJ', '', undefined);    // also: an empty mention gets help
    assert.match(slack.replies(someonesMessage)[0].text, /To start a poll/);
    const before = slack.calls.length;
    await slack.react(bot, 'URAJ', opt('Tacos'), 'thumbsup');          // not a number
    await slack.react(bot, 'URAJ', someonesMessage, 'five');           // not the bot's message
    await bot.onReaction(slack.client, ws, { user: 'UBOT', reaction: 'five', item_user: 'UBOT', item: { type: 'message', channel: 'C1', ts: opt('Tacos') } });
    assert.equal(slack.calls.length, before);
    // a number on the poll message itself, or on the bot's help reply, reads Slack but changes nothing
    await slack.react(bot, 'URAJ', poll, 'five');
    await slack.react(bot, 'URAJ', slack.replies(someonesMessage)[0].ts, 'five');
    assert.match(slack.shown(poll), /No votes yet/);
});

test('anyone can add an option in the thread, and then vote on it', async () => {
    const { slack, bot, poll, opt, errors } = await lunchPoll();
    await slack.mention(bot, 'URAJ', 'Thai place', poll);
    assert.match(slack.shown(poll), /• \*Thai place\*/);
    assert.deepEqual([...slack.messages.get(opt('Thai place'))!.reactions.keys()], ['one', 'two', 'three', 'four', 'five']);
    await slack.react(bot, 'UMEI', opt('Thai place'), 'four');
    assert.match(slack.shown(poll), /\*Thai place\* is winning/);

    const replies = () => slack.replies(poll).filter(m => m.user === 'UBOT').map(m => m.text);
    await slack.mention(bot, 'UMEI', 'thai PLACE', poll);
    assert.match(replies().at(-1)!, /already an option/);
    await slack.mention(bot, 'UMEI', '', poll);
    assert.match(replies().at(-1)!, /To add an option/);
    assert.equal(replies().filter(t => t === 'Thai place').length, 1);
    assert.deepEqual(errors, []);
});

test('a poll can start with no options and be filled in by the thread', async () => {
    const slack = fakeSlack(ws);
    const bot = newBot();
    await slack.mention(bot, 'UANA', 'What should we name the printer?');
    const poll = slack.polls()[0].ts;
    assert.match(slack.shown(poll), /No options yet/);
    await slack.mention(bot, 'URAJ', 'Printy | Jam Session', poll);
    await slack.react(bot, 'UANA', slack.option(poll, 'Jam Session'), 'five');
    assert.match(slack.shown(poll), /\*Jam Session\* is winning/);
});

test('after a restart the poll is rebuilt from Slack alone', async () => {
    const { slack, bot, poll, opt } = await lunchPoll();
    await slack.mention(bot, 'URAJ', 'Soup & <salad>', poll);
    await slack.react(bot, 'UANA', opt('Tacos'), 'five');
    await slack.react(bot, 'URAJ', opt('Pizza'), 'three');
    const before = slack.shown(poll);

    // A new process that knows nothing. Votes arrive while it was away, then one event.
    const restarted = newBot();
    slack.messages.get(opt('Pizza'))!.reactions.set('five', ['UBOT', 'UMEI', 'UZOE']);
    await slack.react(restarted, 'UZOE', opt('Salad'), 'one');
    const after = slack.shown(poll);
    assert.match(after, /4 people have voted/);
    assert.match(after, /Pizza\*: 13 points/);       // Raj's 3 and the two 5s cast while it was away
    assert.match(after, /• \*Soup &amp; &lt;salad&gt;\*/);
    assert.match(after, /poll by <@UANA>/);
    assert.notEqual(after, before);

    // adding an option after a restart keeps the earlier ones
    const again = newBot();
    await slack.mention(again, 'UMEI', 'Ramen', poll);
    for (const name of ['Tacos', 'Pizza', 'Salad', 'Soup &amp; &lt;salad&gt;', 'Ramen']) assert.ok(slack.shown(poll).includes(`• *${name}*`), name);
    assert.match(slack.shown(poll), /Pizza\*: 13 points/);
});

test('"recount" in the thread rereads everything', async () => {
    const { slack, bot, poll, opt } = await lunchPoll();
    await slack.react(bot, 'UANA', opt('Tacos'), 'five');
    slack.messages.get(opt('Salad'))!.reactions.set('five', ['UBOT', 'UMEI', 'UZOE']);   // no event reached the bot
    assert.match(slack.shown(poll), /1 person has voted/);
    await slack.mention(bot, 'UANA', 'recount', poll);
    assert.match(slack.shown(poll), /\*Salad\* is winning\. 3 people have voted/);
});

test("a thread that isn't a poll gets an explanation, not a poll", async () => {
    const slack = fakeSlack(ws);
    const bot = newBot();
    const chat = await slack.mention(bot, 'UANA', '');
    await slack.mention(bot, 'URAJ', 'Tacos', chat);
    assert.match(slack.replies(chat).filter(m => m.user === 'UBOT').at(-1)!.text, /isn't one of my polls/);
    assert.equal(slack.polls().length, 0);
});

test('the poll says so when Slack lists fewer people than reacted', async () => {
    const { slack, bot, poll, opt } = await lunchPoll();
    slack.messages.get(opt('Tacos'))!.reactions.set('five', ['UBOT', 'U1', 'U2', 'U3', 'U4']);
    slack.quirks.truncateUsersTo = 3;
    await slack.react(bot, 'U5', opt('Tacos'), 'four');
    assert.match(slack.shown(poll), /may be missing votes/);
});

test('user text cannot inject Slack markup into the poll', async () => {
    const slack = fakeSlack(ws);
    const bot = newBot();
    await slack.mention(bot, 'UANA', 'Lunch <!channel>? | <!here> & co');
    const shown = slack.shown(slack.polls()[0].ts);
    assert.ok(!shown.includes('<!channel>') && !shown.includes('<!here>'));
    assert.match(shown, /&lt;!here&gt; &amp; co/);
});

test('a burst of clicks becomes one redraw', async () => {
    const slack = fakeSlack(ws);
    const bot = new PollBot({ recountDelayMs: 20, seedGapMs: 0 });
    await slack.mention(bot, 'UANA', 'Lunch? | Tacos | Pizza');
    const poll = slack.polls()[0].ts;
    const updatesBefore = slack.calls.filter(c => c === 'chat.update').length;
    const clicks = ['U1', 'U2', 'U3', 'U4'].flatMap(u => ['Tacos', 'Pizza'].map(o => [u, o]));
    for (const [u, o] of clicks) slack.messages.get(slack.option(poll, o))!.reactions.get('five')!.push(u);
    await Promise.all(clicks.map(([u, o]) => bot.onReaction(slack.client, ws, { user: u, reaction: 'five', item_user: 'UBOT', item: { type: 'message', channel: 'C1', ts: slack.option(poll, o) } })));
    await bot.idle();
    assert.equal(slack.calls.filter(c => c === 'chat.update').length - updatesBefore, 1);
    assert.match(slack.shown(poll), /4 people have voted/);
});
