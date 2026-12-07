# star_nonanon_slackbot

STAR Voting polls in Slack for everyday questions like "where for lunch?". The poll is a
thread, and the votes are emoji reactions, so everything about a poll lives in Slack
itself: who voted, what they scored, and every option. The bot only counts.

**Status: first draft.** Tested against a pretend Slack. Not yet run in a real workspace.

## Using it

Invite the bot to a channel, then mention it:

```
@STAR Poll Where for lunch? | Tacos | Pizza | Salad
```

- The bot posts the poll, with each option as a reply in the thread and the numbers 1 to 5
  under each one.
- **Vote** by clicking a number under each option. No click counts as 0. Click again to
  take it back. If you click two numbers on one option, the higher counts.
- **Add an option** by replying in the thread with `@STAR Poll Thai place`.
- The poll message shows the current winner, the runoff, and each option's total.
- `@STAR Poll recount` in the thread makes the bot reread everything.

Votes are not secret: anyone can hover a reaction to see who clicked it. Polls never
close; the standing is always current.

## How the count works

STAR is Score Then Automatic Runoff. Scores are added up, the top two go to a runoff, and
the runoff winner is whichever of the two more people scored higher. Ties are broken head
to head, then by number of 5s; if that doesn't settle it, the poll reports a tie.

## If the bot goes away

Nothing is lost. Voting, changing votes and reading the poll all keep working, because
they are ordinary Slack reactions and messages. Two things stop until it is back: the
standing on the poll message stops updating, and new options can't be added. When it
returns, the next vote on a poll (or `recount`) rebuilds the count from Slack.

## What it stores

No polls and no votes. In Socket Mode, nothing at all. When hosted for many workspaces,
one SQLite file holding the token Slack issued to each workspace at install.

## What it can see

| Permission | Why |
|---|---|
| `app_mentions:read` | Hear messages that mention it. It sees no other messages. |
| `chat:write` | Post the poll and edit its own poll message. |
| `reactions:read` | Hear reactions in channels it has been invited to, and read the reactions on its own option messages. |
| `reactions:write` | Put the numbers under each option. |

It cannot read channel history. Note that `reactions:read` does let an app look up any
one message it knows the id of; this bot only ever looks up messages it posted.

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

## Things to find out in a real workspace

These come from Slack's docs or from guesses, and the pretend Slack assumes they hold:

- Slack returns a message's `blocks` (including block ids) and `thread_ts` when the bot
  looks up reactions on its own message. The rebuild after a restart depends on it.
- That lookup works on a message with no reactions, such as the poll message.
- With the `full` option, Slack lists everyone who reacted. Its docs say the list "might
  not always contain all users". The poll shows a warning when the list is short.
- Adding five reactions to each of many options stays within Slack's rate limits. The
  Slack library waits and retries when told to slow down, so a big poll may fill in slowly.

## Known gaps

- Options can't be removed or renamed, and a poll can't be closed or deleted.
- Works only where the bot has been invited. Direct messages aren't supported.
- A reaction made while the bot was down is only counted once something prompts a recount
  of that poll.
- No slash command; starting a poll is by mention only, to keep permissions small.

## Tests

`npm test` and `npm run typecheck`.
