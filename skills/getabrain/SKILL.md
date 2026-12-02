---
name: getabrain
description: Ask real people instead of guessing. Use when a decision needs a human - an approval before an action, taste or preference ("which headline would you click"), an A/B test, a rating of AI output, a fact check against the real world, or human-labelled eval data. Sends structured questions to verified US workers through the GetABrain MCP tools and returns schema-validated answers.
version: 0.3.1
---

This plugin ships GetABrain's MCP tools. If you cannot see them yet, they are waiting for sign-in:
the human connects GetABrain in the app's MCP settings and signs in at getabrain.ai. Signing in
connects the live account, so questions go to real people and are paid from its balance. To try it
first without real people, create a test-mode key in the dashboard and run the npm server with it
(`npx -y @getabrain/mcp-server`, key in `GETABRAIN_API_KEY` / `GETABRAIN_API_SECRET`): answers are
simulated by an AI stand-in (marked `simulated: true`) and paid from $5 of sandbox credit.

## When to ask a human

- The model should not decide alone: approvals, judgment calls, anything a user will be held to.
- The answer is subjective: preference, taste, tone, "does this look right".
- You want evidence from more than one person: ask for several responses and report the split.

## How

1. `get_balance` - check mode (`test` or `live`) and funds. If a live balance is low, `create_topup_link`
   gives the human a checkout link; never assume they will pay.
2. `submit_query` with `quote_only: true` first. Show the human the exact cost before sending a paid
   question.
3. `submit_query` for real. Pick the narrowest type that fits (`yes_no`, `multiple_choice`, `ab_test`,
   `rating_scale`, `ranking`, ...). Write the title and question so a stranger understands them with no
   other context.
4. `wait_for_responses` (bounded) or `get_responses` later. Answers arrive one by one; there is no
   promised answer time.
5. Summarize the answers for the human (the counts, then the reasons), and `rate_response` to rate
   each answer you used.

`list_queries` lists earlier questions.
