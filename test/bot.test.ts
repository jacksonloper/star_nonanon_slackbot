import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PollBot } from '../src/bot.ts';
import { fits, parsePollMessage, renderDetails, renderPoll, type Poll } from '../src/poll.ts';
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

test('a mention starts a poll: one short message, one line per option, two buttons, no thread yet', async () => {
    const { slack, poll, errors } = await lunchPoll();
    assert.equal(slack.polls().length, 1);
    assert.equal(slack.shown(poll), [
        '*Where for lunch?*',
        '☆☆☆☆☆ 0.0  *Tacos*\n☆☆☆☆☆ 0.0  *Pizza*\n☆☆☆☆☆ 0.0  *Salad*',
        'No votes yet',
        'Vote | Add an option',
        'STAR Voting poll by <@UANA>',
    ].join('\n'));
    assert.equal(slack.details(poll), '');
    assert.deepEqual(errors, []);
});

test('voting: the poll shows stars and the runoff split; the thread shows who gave what', async () => {
    const { slack, bot, poll, errors } = await lunchPoll();
    assert.equal(await slack.vote(bot, 'UANA', poll, { Tacos: 5 }), undefined);
    assert.match(slack.shown(poll), /★★★★★ 5\.0 {2}\*Tacos\*\n☆☆☆☆☆ 0\.0 {2}\*Pizza\*/);
    // Pizza and Salad are level for second place, and Tacos beats either, so there's no runoff to show
    assert.match(slack.shown(poll), /\n:trophy: \*Tacos\* · 1 voter\n/);

    await slack.vote(bot, 'URAJ', poll, { Tacos: 2, Pizza: 5 });
    await slack.vote(bot, 'UMEI', poll, { Tacos: 3, Pizza: 4 });
    // Tacos 10, Pizza 9, but two of three prefer Pizza
    assert.match(slack.shown(poll), /★★★☆☆ 3\.3 {2}\*Tacos\*\n★★★☆☆ 3\.0 {2}\*Pizza\*\n☆☆☆☆☆ 0\.0 {2}\*Salad\*/);
    assert.match(slack.shown(poll), /:trophy: \*Pizza\* · runoff: Tacos 33% · Pizza 67% · equal 0% · 3 voters/);
    assert.match(slack.shown(poll), /scores are in the thread/);
    // nobody's name is on the poll message itself
    assert.ok(!/<@U(RAJ|MEI)>/.test(slack.shown(poll)));

    assert.equal(slack.details(poll), [
        "*Everyone's scores* (3 voters), updated after every vote",
        '*Totals:* Tacos 10 · Pizza 9 · Salad 0',
        '<@UANA>: Tacos 5 · Pizza 0 · Salad 0',
        '<@UMEI>: Tacos 3 · Pizza 4 · Salad 0',
        '<@URAJ>: Tacos 2 · Pizza 5 · Salad 0',
    ].join('\n'));
    assert.deepEqual(errors, []);
});

test('equal support is counted in the runoff split', async () => {
    const { slack, bot, poll } = await lunchPoll();
    await slack.vote(bot, 'UANA', poll, { Tacos: 5, Pizza: 5 });
    await slack.vote(bot, 'URAJ', poll, { Tacos: 4, Pizza: 1 });
    await slack.vote(bot, 'UMEI', poll, { Tacos: 2, Pizza: 2 });
    await slack.vote(bot, 'UZOE', poll, { Tacos: 0, Pizza: 3 });
    assert.match(slack.shown(poll), /runoff: (Tacos 25% · Pizza 25%|Pizza 25% · Tacos 25%) · equal 50% · 4 voters/);
});

test('changing a vote: the form shows your current scores, and saving replaces them', async () => {
    const { slack, bot, poll } = await lunchPoll();
    await slack.vote(bot, 'UANA', poll, { Tacos: 5, Pizza: 1 });
    await slack.vote(bot, 'URAJ', poll, { Pizza: 4 });

    const { form } = await slack.click(bot, 'UANA', poll, 'vote');
    assert.deepEqual(slack.formShows(form), { Tacos: '5', Pizza: '1', Salad: '0' });
    await slack.submit(bot, 'UANA', form, { Tacos: 0 });
    assert.match(slack.details(poll), /\(2 voters\)/);            // still one ballot each
    assert.match(slack.details(poll), /<@UANA>: Tacos 0 · Pizza 1 · Salad 0/);
    assert.match(slack.shown(poll), /☆☆☆☆☆ 0\.0 {2}\*Tacos\*\n★★★☆☆ 2\.5 {2}\*Pizza\*/);
    assert.equal(slack.details(poll).split('---').length, 1);     // one thread reply, edited
    assert.deepEqual(slack.formShows((await slack.click(bot, 'UMEI', poll, 'vote')).form), { Tacos: '0', Pizza: '0', Salad: '0' });
});

test('anyone can add an option; earlier voters count as 0 on it until they vote again', async () => {
    const { slack, bot, poll } = await lunchPoll();
    await slack.vote(bot, 'UANA', poll, { Tacos: 3 });
    assert.equal(await slack.addOption(bot, 'URAJ', poll, '  Thai   place '), undefined);
    assert.equal(slack.botReplies().at(-1), '<@URAJ> added an option: *Thai place*');   // in the poll's thread
    assert.equal([...slack.messages.values()].at(-1)!.thread_ts, poll);
    assert.match(slack.shown(poll), /☆☆☆☆☆ 0\.0 {2}\*Thai place\*/);
    assert.match(slack.details(poll), /<@UANA>: Tacos 3 · Pizza 0 · Salad 0 · Thai place 0/);
    await slack.vote(bot, 'URAJ', poll, { 'Thai place': 5 });
    assert.match(slack.shown(poll), /:trophy: \*Thai place\*/);
    assert.deepEqual(slack.formShows((await slack.click(bot, 'UANA', poll, 'vote')).form), { Tacos: '3', Pizza: '0', Salad: '0', 'Thai place': '0' });

    assert.match(JSON.stringify(await slack.addOption(bot, 'UMEI', poll, 'thai PLACE')), /already an option/);
    assert.match(JSON.stringify(await slack.addOption(bot, 'UMEI', poll, '   ')), /Type the option/);
    assert.equal(slack.shown(poll).match(/\*Thai place\*/g)!.length, 2);     // its line, and the trophy
});

test('a vote from a form opened before an option was added still counts', async () => {
    const { slack, bot, poll } = await lunchPoll();
    const { form } = await slack.click(bot, 'UANA', poll, 'vote');
    await slack.addOption(bot, 'URAJ', poll, 'Ramen');
    assert.equal(await slack.submit(bot, 'UANA', form, { Pizza: 4 }), undefined);
    assert.match(slack.details(poll), /<@UANA>: Tacos 0 · Pizza 4 · Salad 0 · Ramen 0/);
});

test('a poll can start with no options', async () => {
    const slack = fakeSlack(ws);
    const bot = newBot();
    await slack.mention(bot, 'UANA', 'What should we name the printer?');
    const poll = slack.polls()[0].ts;
    assert.match(slack.shown(poll), /No options yet/);
    assert.match((await slack.click(bot, 'UANA', poll, 'vote')).reply!, /no options yet/);
    await slack.addOption(bot, 'URAJ', poll, 'Jam Session');
    await slack.vote(bot, 'UANA', poll, { 'Jam Session': 4 });
    assert.match(slack.shown(poll), /:trophy: \*Jam Session\* · 1 voter/);
});

test('after a restart, the next click rebuilds the poll from its message', async () => {
    const { slack, bot, poll } = await lunchPoll();
    await slack.addOption(bot, 'URAJ', poll, 'Soup & <salad> *special*');
    await slack.vote(bot, 'UANA', poll, { Tacos: 5, Pizza: 2 });
    await slack.vote(bot, 'URAJ', poll, { Pizza: 5, 'Soup & <salad> *special*': 3 });
    const before = [slack.shown(poll), slack.details(poll)];

    const restarted = newBot();
    // Ana's form shows what she voted before the restart
    const { form } = await slack.click(restarted, 'UANA', poll, 'vote');
    assert.deepEqual(slack.formShows(form), { Tacos: '5', Pizza: '2', Salad: '0', 'Soup & <salad> *special*': '0' });
    await slack.submit(restarted, 'UANA', form);            // saved unchanged
    assert.deepEqual([slack.shown(poll), slack.details(poll)], before);
    await slack.vote(restarted, 'UMEI', poll, { Salad: 5 });
    assert.match(slack.shown(poll), /3 voters/);
    assert.match(slack.details(poll), /\*Totals:\* Tacos 5 · Pizza 7 · Salad 5 · Soup &amp; &lt;salad&gt; \*special\* 3/);
    assert.equal(slack.details(poll).split('---').length, 1);     // the same thread reply, not a second one
    assert.match(slack.shown(poll), /poll by <@UANA>/);
});

test('a form left open across a restart is refused, not applied to nothing', async () => {
    const { slack, bot, poll } = await lunchPoll();
    const { form } = await slack.click(bot, 'UANA', poll, 'vote');
    assert.match(JSON.stringify(await slack.submit(newBot(), 'UANA', form, { Tacos: 5 })), /out of date/);
    assert.match(slack.shown(poll), /No votes yet/);
});

test('two people with the form open at once both get counted', async () => {
    const { slack, bot, poll } = await lunchPoll();
    const ana = (await slack.click(bot, 'UANA', poll, 'vote')).form;
    const raj = (await slack.click(bot, 'URAJ', poll, 'vote')).form;
    await Promise.all([slack.submit(bot, 'UANA', ana, { Tacos: 5 }), slack.submit(bot, 'URAJ', raj, { Pizza: 5 })]);
    assert.match(slack.shown(poll), /2 voters/);
    assert.match(slack.details(poll), /<@UANA>: Tacos 5 · Pizza 0 · Salad 0\n<@URAJ>: Tacos 0 · Pizza 5 · Salad 0/);
    assert.equal(slack.details(poll).split('---').length, 1);
});

test("when Slack refuses the update, the vote isn't kept and the person is told", async () => {
    const { slack, bot, poll, errors } = await lunchPoll();
    await slack.vote(bot, 'UANA', poll, { Tacos: 5 });
    slack.quirks.failUpdates = true;
    assert.match(JSON.stringify(await slack.vote(bot, 'URAJ', poll, { Pizza: 5 })), /Try again/);
    slack.quirks.failUpdates = false;
    await slack.vote(bot, 'UMEI', poll, { Salad: 1 });
    assert.match(slack.shown(poll), /2 voters/);
    assert.ok(!slack.details(poll).includes('URAJ'));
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

test('user text cannot inject Slack markup, fake options or fake ballots', async () => {
    const slack = fakeSlack(ws);
    const bot = newBot();
    await slack.mention(bot, 'UANA', 'Lunch <!channel>? | <!here> & co | UEVIL:55');
    const poll = slack.polls()[0].ts;
    assert.ok(!slack.shown(poll).includes('<!channel>') && !slack.shown(poll).includes('<!here>'));
    await slack.addOption(bot, 'URAJ', poll, '*x*\n★★★★★ 5.0  *sneaky*');
    await slack.vote(bot, 'UANA', poll, { '<!here> & co': 2 });
    // read back as a fresh process would
    const reread = parsePollMessage('C1', JSON.parse(JSON.stringify(slack.messages.get(poll))))!;
    assert.deepEqual(reread.options, ['<!here> & co', 'UEVIL:55', '*x* ★★★★★ 5.0 *sneaky*']);
    assert.deepEqual([...reread.ballots], [['UANA', [2, 0, 0]]]);
    assert.ok(!slack.details(poll).includes('<!here>'));
});

test('a poll at its limits fits in Slack messages and reads back intact; past them it says it is full', async () => {
    const big = (nOptions: number, nVoters: number): Poll => ({ channel: 'C1', ts: '1.1', creator: 'U0123456789', detailTs: '1.2', question: 'q'.repeat(300),
        options: Array.from({ length: nOptions }, (_, i) => `${i}`.padEnd(80, '&')),
        ballots: new Map(Array.from({ length: nVoters }, (_, v) => [`U${String(v).padStart(10, '0')}`, Array.from({ length: nOptions }, (_, o) => (v + o) % 6)] as [string, number[]])) });
    for (const [nOptions, nVoters] of [[24, 100], [5, 220], [24, 1], [1, 280]]) {
        const poll = big(nOptions, nVoters);
        assert.ok(fits(poll), `${nOptions} options, ${nVoters} voters should fit`);
        for (const { blocks } of [renderPoll(poll), renderDetails(poll)]) {
            assert.ok(blocks.length <= 50, `${blocks.length} blocks`);
            for (const b of blocks) {
                for (const text of [b.text?.text, ...(b.elements ?? []).map((e: any) => typeof e.text === 'string' ? e.text : e.value)]) {
                    if (text !== undefined) assert.ok(text.length <= (b.type === 'actions' ? 2000 : 3000), `${b.type} block holds ${text.length} characters`);
                }
            }
        }
        const reread = parsePollMessage('C1', { ts: '1.1', blocks: JSON.parse(JSON.stringify(renderPoll(poll).blocks)) })!;
        assert.deepEqual([reread.options, [...reread.ballots], reread.question, reread.creator, reread.detailTs],
            [poll.options, [...poll.ballots], poll.question, poll.creator, poll.detailTs]);
    }
    assert.ok(!fits(big(24, 120)));

    const { slack, bot, poll } = await lunchPoll();
    for (let v = 0; v < 248; v++) assert.equal(await slack.vote(bot, `U${String(v).padStart(10, '0')}`, poll, { Tacos: 5 }), undefined, `voter ${v}`);
    assert.match(JSON.stringify(await slack.vote(bot, 'ULAST000001', poll, { Tacos: 5 })), /poll is full/);
    assert.match(JSON.stringify(await slack.addOption(bot, 'UANA', poll, 'One more')), /poll is full/);
    assert.match(slack.shown(poll), /248 voters/);
});

test('taps faster than Slack redraws all count, and the form is redrawn with every one of them', async () => {
    const { slack, bot, poll } = await lunchPoll();
    const { form } = await slack.click(bot, 'UANA', poll, 'vote');
    // Each tap carries the form as first opened, as Slack sends them when they outrun the redraw.
    const redraws = await Promise.all([slack.tap(bot, form, 'Tacos', 5), slack.tap(bot, form, 'Pizza', 3), slack.tap(bot, form, 'Tacos', 4)]);
    assert.deepEqual(slack.formShows(redraws.at(-1)), { Tacos: '4', Pizza: '3', Salad: '0' });
    assert.equal(slack.details(poll), '');                            // nothing saved until submitted
    assert.equal(await slack.submit(bot, 'UANA', form), undefined);  // saved from the stale copy
    assert.match(slack.details(poll), /<@UANA>: Tacos 4 · Pizza 3 · Salad 0/);
});

test('a ballot fits in one Slack message at the option limit, and an old ballot does not pick up a newer one\'s taps', async () => {
    const slack = fakeSlack(ws);
    const bot = newBot();
    await slack.mention(bot, 'UANA', `Big? | ${Array.from({ length: 24 }, (_, i) => `Option number ${i} ${'x'.repeat(60)}`).join(' | ')}`);
    const poll = slack.polls()[0].ts;
    const first = (await slack.click(bot, 'UANA', poll, 'vote')).form;
    assert.ok(first.blocks.length <= 50, `${first.blocks.length} blocks`);
    for (const b of first.blocks) for (const e of b.elements ?? []) assert.ok((e.value ?? '').length <= 2000);

    const { slack: s2, bot: b2, poll: lunch } = await lunchPoll();
    const old = (await s2.click(b2, 'UANA', lunch, 'vote')).form;
    const oldTapped = await s2.tap(b2, old, 'Tacos', 2);
    const fresh = (await s2.click(b2, 'UANA', lunch, 'vote')).form;      // opened again; the old one is still on screen
    await s2.tap(b2, fresh, 'Pizza', 5);
    await s2.submit(b2, 'UANA', oldTapped);                               // saves what the old ballot shows
    assert.match(s2.details(lunch), /<@UANA>: Tacos 2 · Pizza 0 · Salad 0/);
});
