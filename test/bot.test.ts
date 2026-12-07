import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PollBot } from '../src/bot.ts';
import { MAX_VOTERS, parsePollMessage, renderPoll } from '../src/poll.ts';
import { fakeSlack } from './fake-slack.ts';

const ws = { teamId: 'T1', botUserId: 'UBOT' };
const newBot = (errors: string[] = []) => new PollBot({ log: (m, e) => errors.push(`${m}: ${(e as any)?.message ?? e}`) });

async function lunchPoll() {
    const errors: string[] = [];
    const slack = fakeSlack(ws);
    const bot = newBot(errors);
    await slack.mention(bot, 'UANA', 'Where for lunch? | Tacos | Pizza | Salad');
    return { slack, bot, poll: slack.polls()[0].ts, errors };
}

test('a mention starts a poll: one message with the options and two buttons', async () => {
    const { slack, poll, errors } = await lunchPoll();
    assert.equal(slack.polls().length, 1);
    const shown = slack.shown(poll);
    for (const expected of ['*Where for lunch?*', 'No votes yet', '*Tacos*', '*Pizza*', '*Salad*', 'Vote | Add an option', 'poll by <@UANA>']) {
        assert.ok(shown.includes(expected), expected);
    }
    assert.deepEqual(errors, []);
});

test('voting: scores are recorded per person and shown on the poll', async () => {
    const { slack, bot, poll, errors } = await lunchPoll();
    assert.equal(await slack.vote(bot, 'UANA', poll, { Tacos: 5 }), undefined);
    assert.match(slack.shown(poll), /\*Tacos\* is winning\. 1 person has voted/);
    assert.match(slack.shown(poll), /\*Tacos\*\n5 points · average 5\.0\n<@UANA> 5/);
    assert.match(slack.shown(poll), /\*Salad\*\n0 points · average 0\.0\n<@UANA> 0/);

    await slack.vote(bot, 'URAJ', poll, { Tacos: 2, Pizza: 5 });
    await slack.vote(bot, 'UMEI', poll, { Tacos: 3, Pizza: 4 });
    // Tacos 10, Pizza 9, but two of three prefer Pizza
    assert.match(slack.shown(poll), /\*Pizza\* is winning\. 3 people have voted/);
    assert.match(slack.shown(poll), /Runoff: 1 prefer Tacos, 2 prefer Pizza, 0 have no preference/);
    assert.match(slack.shown(poll), /\*Tacos\*\n10 points · average 3\.3\n<@UANA> 5 · <@UMEI> 3 · <@URAJ> 2/);
    assert.match(slack.shown(poll), /Vote or change your vote/);
    assert.deepEqual(errors, []);
});

test('changing a vote: the form shows your current scores, and saving replaces them', async () => {
    const { slack, bot, poll } = await lunchPoll();
    await slack.vote(bot, 'UANA', poll, { Tacos: 5, Pizza: 1 });
    await slack.vote(bot, 'URAJ', poll, { Pizza: 4 });

    const { form } = await slack.click(bot, 'UANA', poll, 'vote');
    assert.deepEqual(slack.formShows(form), { Tacos: '5', Pizza: '1', Salad: '0' });
    await slack.submit(bot, 'UANA', form, { Tacos: 0 });
    assert.match(slack.shown(poll), /\*Tacos\*\n0 points/);
    assert.match(slack.shown(poll), /\*Pizza\*\n5 points · average 2\.5\n<@URAJ> 4 · <@UANA> 1/);
    assert.match(slack.shown(poll), /2 people have voted/);       // still one ballot each
    // someone who hasn't voted sees zeros
    assert.deepEqual(slack.formShows((await slack.click(bot, 'UMEI', poll, 'vote')).form), { Tacos: '0', Pizza: '0', Salad: '0' });
});

test('anyone can add an option; earlier voters count as 0 on it until they vote again', async () => {
    const { slack, bot, poll } = await lunchPoll();
    await slack.vote(bot, 'UANA', poll, { Tacos: 3 });
    assert.equal(await slack.addOption(bot, 'URAJ', poll, '  Thai   place '), undefined);
    assert.match(slack.shown(poll), /\*Thai place\*\n0 points · average 0\.0(\n|$)/);
    await slack.vote(bot, 'URAJ', poll, { 'Thai place': 5 });
    assert.match(slack.shown(poll), /\*Thai place\* is winning/);
    assert.deepEqual(slack.formShows((await slack.click(bot, 'UANA', poll, 'vote')).form), { Tacos: '3', Pizza: '0', Salad: '0', 'Thai place': '0' });

    assert.match(JSON.stringify(await slack.addOption(bot, 'UMEI', poll, 'thai PLACE')), /already an option/);
    assert.match(JSON.stringify(await slack.addOption(bot, 'UMEI', poll, '   ')), /Type the option/);
    assert.equal(slack.shown(poll).match(/Thai place\*\n/g)!.length, 1);
});

test('a poll can start with no options', async () => {
    const slack = fakeSlack(ws);
    const bot = newBot();
    await slack.mention(bot, 'UANA', 'What should we name the printer?');
    const poll = slack.polls()[0].ts;
    assert.match(slack.shown(poll), /No options yet/);
    assert.ok(!slack.shown(poll).includes('Vote'));
    await slack.addOption(bot, 'URAJ', poll, 'Jam Session');
    await slack.vote(bot, 'UANA', poll, { 'Jam Session': 4 });
    assert.match(slack.shown(poll), /\*Jam Session\* is winning/);
});

test('after a restart, the next click rebuilds the poll from its message', async () => {
    const { slack, bot, poll } = await lunchPoll();
    await slack.addOption(bot, 'URAJ', poll, 'Soup & <salad> *special*');
    await slack.vote(bot, 'UANA', poll, { Tacos: 5, Pizza: 2 });
    await slack.vote(bot, 'URAJ', poll, { Pizza: 5, 'Soup & <salad> *special*': 3 });
    const before = slack.shown(poll);

    const restarted = newBot();
    // Ana's form shows what she voted before the restart
    const { form } = await slack.click(restarted, 'UANA', poll, 'vote');
    assert.deepEqual(slack.formShows(form), { Tacos: '5', Pizza: '2', Salad: '0', 'Soup & <salad> *special*': '0' });
    await slack.submit(restarted, 'UANA', form);            // saved unchanged
    assert.equal(slack.shown(poll), before);
    await slack.vote(restarted, 'UMEI', poll, { Salad: 5 });
    assert.match(slack.shown(poll), /3 people have voted/);
    assert.match(slack.shown(poll), /\*Pizza\*\n7 points · average 2\.3\n<@URAJ> 5 · <@UANA> 2 · <@UMEI> 0/);
    assert.match(slack.shown(poll), /poll by <@UANA>/);
});

test('a form left open across a restart is refused, not applied to nothing', async () => {
    const { slack, bot, poll } = await lunchPoll();
    const { form } = await slack.click(bot, 'UANA', poll, 'vote');
    const answer = await slack.submit(newBot(), 'UANA', form, { Tacos: 5 });
    assert.match(JSON.stringify(answer), /out of date/);
    assert.match(slack.shown(poll), /No votes yet/);
});

test('two people with the form open at once both get counted', async () => {
    const { slack, bot, poll } = await lunchPoll();
    const ana = (await slack.click(bot, 'UANA', poll, 'vote')).form;
    const raj = (await slack.click(bot, 'URAJ', poll, 'vote')).form;
    await Promise.all([slack.submit(bot, 'UANA', ana, { Tacos: 5 }), slack.submit(bot, 'URAJ', raj, { Pizza: 5 })]);
    assert.match(slack.shown(poll), /2 people have voted/);
    assert.match(slack.shown(poll), /<@UANA> 5 · <@URAJ> 0/);
    assert.match(slack.shown(poll), /<@URAJ> 5 · <@UANA> 0/);
});

test("when Slack refuses the update, the vote isn't kept and the person is told", async () => {
    const { slack, bot, poll, errors } = await lunchPoll();
    await slack.vote(bot, 'UANA', poll, { Tacos: 5 });
    slack.quirks.failUpdates = true;
    assert.match(JSON.stringify(await slack.vote(bot, 'URAJ', poll, { Pizza: 5 })), /Try again/);
    slack.quirks.failUpdates = false;
    await slack.vote(bot, 'UMEI', poll, { Salad: 1 });
    assert.match(slack.shown(poll), /2 people have voted/);
    assert.ok(!slack.shown(poll).includes('URAJ'));
    assert.equal(errors.length, 1);
});

test('mentions that are not poll requests get an explanation', async () => {
    const { slack, bot, poll } = await lunchPoll();
    await slack.mention(bot, 'URAJ', '');
    assert.match(slack.botReplies().at(-1)!, /To start a poll/);
    await slack.mention(bot, 'URAJ', 'Thai place', poll);
    assert.match(slack.botReplies().at(-1)!, /use the buttons/);
    assert.equal(slack.polls().length, 1);
});

test('user text cannot inject Slack markup or fake ballots', async () => {
    const slack = fakeSlack(ws);
    const bot = newBot();
    await slack.mention(bot, 'UANA', 'Lunch <!channel>? | <!here> & co | <@UEVIL> 5');
    const poll = slack.polls()[0].ts;
    const shown = slack.shown(poll);
    assert.ok(!shown.includes('<!channel>') && !shown.includes('<!here>') && !shown.includes('<@UEVIL>'));
    await slack.addOption(bot, 'URAJ', poll, 'x\n<@UEVIL> 5');
    // read back as a fresh process would: no ballot for UEVIL anywhere, names intact
    const reread = parsePollMessage('C1', slack.messages.get(poll));
    assert.deepEqual(reread!.options.map(o => o.name), ['<!here> & co', '<@UEVIL> 5', 'x <@UEVIL> 5']);
    assert.ok(reread!.options.every(o => o.scores.size === 0));
});

test('the largest poll allowed still fits in a Slack message, and reads back intact', () => {
    const poll = { channel: 'C1', ts: '1.1', creator: 'U0123456789', question: 'q'.repeat(300),
        options: Array.from({ length: 40 }, (_, i) => ({ id: `o${i + 1}`, name: `${i}`.padEnd(80, '&'),
            scores: new Map(Array.from({ length: MAX_VOTERS }, (_, v) => [`U${String(v).padStart(10, '0')}`, v % 6] as [string, number])) })) };
    const { blocks } = renderPoll(poll);
    assert.ok(blocks.length <= 50, `${blocks.length} blocks`);
    for (const b of blocks) if (b.text) assert.ok(b.text.text.length <= 3000, `a block has ${b.text.text.length} characters`);
    const reread = parsePollMessage('C1', { ts: '1.1', blocks: JSON.parse(JSON.stringify(blocks)) })!;
    assert.deepEqual(reread.options.map(o => [o.id, o.name, [...o.scores].sort()]), poll.options.map(o => [o.id, o.name, [...o.scores].sort()]));
    assert.equal(reread.question, poll.question);
});
