# star_nonanon_slackbot

STAR Voting polls in Slack for everyday questions like "where for lunch?". Everyone's
scores are visible, anyone can add an option, and votes can be changed. The poll lives
entirely in Slack: the bot keeps no database of polls or votes.

**Status: first draft, `buttons` branch.** Tested against a pretend Slack. The `main`
branch holds an earlier design where votes were emoji reactions in a thread.

## Using it

Invite the bot to a channel, then mention it:

```
@STAR Poll Where for lunch? | Tacos | Pizza | Salad
```

- The bot posts the poll with a **Vote** button and an **Add an option** button.
- **Vote** gives you a ballot: a message only you can see, with a row of five stars under
  each option (and a 0). Tap a star to fill the row up to it, then **Save my vote**.
  Voting again starts from your current scores and replaces them.
- **Add an option** adds a line to the poll for everyone and posts a note in the poll's
  thread saying who added what.
- The poll message stays short: one line per option with its average as stars, then the
  winner and how the runoff split (prefer one, prefer the other, equal support).
- A reply in the poll's thread lists every person's score for every option. The bot
  rewrites it after each change.
- An option added after you voted counts as 0 on your ballot until you vote again.

Polls never close; the standing is always current.

## How the count works

STAR is Score Then Automatic Runoff. Scores are added up, the top two go to a runoff, and
the runoff winner is whichever of the two more people scored higher. Ties follow BetterVoting's
rules: for a place in the runoff, head to head if exactly two are level, then most 5s; in
the runoff, higher total, then most 5s. Where BetterVoting would then pick at random, this
bot reports a tie.

## If the bot goes away

The poll stays readable in Slack, with the last standing on the poll message and every
score in its thread. Voting, changing a vote and adding options stop until the bot is
back. When it returns, the first button click on a poll hands the bot that poll's message,
and it carries on from there.

The bot rebuilds a poll from the poll message alone. Option names are read from its lines.
The ballots are packed into the two buttons' hidden values (`UANA:503,URAJ:250`: a voter,
then one digit per option), which Slack hands back with every click. The thread reply is
for people and is never read back.

## What it stores

No polls and no votes. In Socket Mode, nothing at all. When hosted for many workspaces,
one SQLite file holding the token Slack issued to each workspace at install.

## What it can see

| Permission | Why |
|---|---|
| `app_mentions:read` | Hear messages that mention it, to start a poll. It sees no other messages. |
| `chat:write` | Post the poll and edit its own poll message. |

Button clicks and form submissions on its own polls reach it without any permission.

## Limits

- 24 options, each up to 80 characters (a ballot is one Slack message of at most 50 blocks).
- The ballots must fit in the two buttons, about 4,000 characters. That is roughly 220
  voters on a 5-option poll and 100 on a 24-option poll. A poll that is full says so and
  refuses further voters and options.

## Try it in one workspace (no public URL needed)

Needs Node 22.18 or newer. It runs the TypeScript directly; there is no build step.

1. `npm install`
2. At <https://api.slack.com/apps> choose **Create New App → From a manifest**, pick the
   workspace, and paste [manifest.dev.yml](manifest.dev.yml).
3. **Basic Information → App-Level Tokens**: generate a token with the `connections:write`
   scope. This is `SLACK_APP_TOKEN` (starts `xapp-`).
4. **Install App**: install to the workspace. The Bot User OAuth Token is
   `SLACK_BOT_TOKEN` (starts `xoxb-`).
5. `cp .env.example .env` and put both tokens in it.
6. `npm start`, invite the bot to a channel (`/invite @STAR Poll`), and mention it.

## Hosting it for many workspaces

Run it at a public HTTPS address with `SLACK_SIGNING_SECRET`, `SLACK_CLIENT_ID`,
`SLACK_CLIENT_SECRET` and `SLACK_STATE_SECRET` set instead of the two tokens, and create
the Slack app from [manifest.yml](manifest.yml). Workspaces install at
`https://YOUR-HOST/slack/install`. This path is untested.

It must run as a single process. The bot treats its in-memory copy of a poll as the
latest, so two copies of the bot handling the same poll could overwrite each other's votes.

## Things to find out in a real workspace

- A button click hands the bot the message's full layout, including block ids, button
  values, and the text of each block exactly as the bot wrote it. Rebuilding after a
  restart depends on it.
- Editing the thread reply to add someone's name as a mention doesn't notify them.
- Slack accepts messages at the size limits above.

## Known gaps

- Options can't be removed or renamed, and a poll can't be closed or deleted.
- A ballot can be changed but not withdrawn.
- A form or ballot left open while the bot restarts has to be reopened. An unsaved
  ballot also disappears if Slack is reloaded.
- Works only where the bot has been invited. Direct messages aren't supported.

## Tests

`npm test` and `npm run typecheck`.
