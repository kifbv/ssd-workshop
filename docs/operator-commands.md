# Operator commands (npm run)

Every command runs from the repository root on Franck's machine with his own AWS credentials
(`AWS_PROFILE=franck`), except `smoke -- signin`, which needs none. Keep the `-s`: without it npm
echoes the command line, and with it any address you typed. No command prints a participant's
address. A command given an unknown subcommand prints its own usage text.

## At a glance

| Command | What it does | When to use it |
| ------- | ------------ | -------------- |
| `allowlist` | Load, count or remove people allowed to sign in | Before the workshop; when someone joins or leaves |
| `flags` | List, let through or decline messages the guardrail held | During the workshop, when a participant waits on a decision |
| `builds` | List builds, retry a failed one | A participant's build failed or is stuck |
| `conversation` | Send a participant back to step 1, keeping their app | A conversation went wrong, the app is fine |
| `participant` | Start a participant over completely, app included | Test participants; a clean restart |
| `apps` | Republish the workshop's shared script in every live app | After a deploy that changes `workshop-data.js` |
| `smoke` | Check Bedrock, quotas, email, sign-in and the GitHub App | After a deploy or an access stack change |
| `eval` | Run the AI quality checks against real Claude | Before changing a prompt or a model |
| `backfill-list-type` | One-off data fix for the dashboard (ticket 3.10) | Already done; only if told to |

## Allow-list

```
AWS_PROFILE=franck npm run -s allowlist -- import /absolute/path/outside/repo/people.csv
AWS_PROFILE=franck npm run -s allowlist -- list
AWS_PROFILE=franck npm run -s allowlist -- remove <email>          # only says whether the address has an entry
AWS_PROFILE=franck npm run -s allowlist -- remove <email> --yes    # removes it
```

- `import`: adds or updates people from a CSV with the header `email,group,role` (role is
  `participant`, `facilitator` or `admin`). Importing again updates group and role. The file must be
  outside this repository and any other git work tree. Prints counts and the reason for each
  rejected line.
- `list`: how many people are allow-listed, per group and role.
- `remove ... --yes`: removes the entry and deletes that person's app edit link, app secrets, server
  code and email counters. The person is signed out at their next call.

## Guardrail flags

```
AWS_PROFILE=franck npm run -s flags -- list
AWS_PROFILE=franck npm run -s flags -- approve <nickname>
AWS_PROFILE=franck npm run -s flags -- reject <nickname>
```

- `list`: nicknames whose last message waits for a decision, with the message and the guardrail's
  reason.
- `approve`: the AI answers the message (no new guardrail check).
- `reject`: declines it with a polite sentence; the participant can write again.

## Builds

```
AWS_PROFILE=franck npm run -s builds -- list
AWS_PROFILE=franck npm run -s builds -- retry <nickname>
```

- `list`: every build, newest first, with date, status, nickname and id.
- `retry`: queues a failed (or stuck queued) build again on the same repository.

## Resets

```
AWS_PROFILE=franck npm run -s conversation -- reset <nickname>          # dry run, changes nothing
AWS_PROFILE=franck npm run -s conversation -- reset <nickname> --yes
AWS_PROFILE=franck npm run -s participant -- reset <nickname>           # dry run, changes nothing
AWS_PROFILE=franck npm run -s participant -- reset <nickname> --yes
```

- `conversation reset`: deletes the messages, AI replies and spec versions and sends the participant
  back to step 1. The app, its data and its repository stay.
- `participant reset`: everything `conversation reset` does, plus the app's data, photos and
  recordings, secrets, server code, email counters, live marker, GitHub repository and app sign-ins.
  The allow-list entry, nickname, AI usage totals and build records stay. The app's published files
  stay online until the next build replaces them. A run that stopped part way finishes on the next
  run.
- Both refuse while the AI is answering or a build is queued, building or deploying.

## Apps

```
AWS_PROFILE=franck npm run -s apps -- refresh
```

- `refresh`: republishes the platform's current `workshop-data.js` in every live app; CloudFront
  serves the new copy within a minute. Safe to run again.

## Smoke checks

```
AWS_PROFILE=franck npm run -s smoke -- bedrock
AWS_PROFILE=franck npm run -s smoke -- quota
AWS_PROFILE=franck npm run -s smoke -- ses <your address>
npm run -s smoke -- signin <your address>
AWS_PROFILE=franck npm run -s smoke -- github
```

- `bedrock`: a short answer from Claude on Bedrock and its latency. `SMOKE_MODEL_ID=eu.anthropic....`
  tries another profile.
- `quota`: the model's tokens-per-minute and requests-per-minute quotas in `eu-central-1`.
- `ses`: a test email from `ssd-workshop@rankly.games`.
- `signin`: asks the live site for a sign-in code; it arrives only for an allow-listed address.
- `github`: reports the GitHub App, where it is installed and its rights (prints no key or token).

## AI evals

```
AWS_PROFILE=franck npm run -s eval -- clarify | spec | readiness | suggestions | app-ai
AWS_PROFILE=franck npm run -s eval -- build [--model <eu.anthropic.* profile>] [--example <n>]
AWS_PROFILE=franck npm run -s eval -- change
```

Each suite runs real examples through real Claude calls and prints pass or fail. Ticket 3.39 deleted the
`guardrails` suite with the guardrail; build evals are no longer run as part of a ticket (phase 3f). Most cost a few cents
per example; `build` about $1 per spec, `change` about $0.50. Use `build --model` to try another model
before switching the builder.

## One-off

```
AWS_PROFILE=franck npm run -s backfill-list-type
```

Ran once after the ticket 3.10 deploy to index older items for the dashboard. Prints counts only.
