import { z, type ZodRawShape } from 'zod'
import { LIVE_QUERY_TYPES, TimeoutError, type GetABrain } from '@getabrain/sdk'
import { ok, type ToolResult } from './result'

export interface ToolDef {
  name: string
  description: string
  inputShape: ZodRawShape
  outputShape?: ZodRawShape
  annotations?: {
    title?: string
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
  run: (args: any, client: GetABrain) => Promise<ToolResult>
}

// ---------------------------------------------------------------------------
// Output projections. MCP clients validate `structuredContent` against the
// tool's outputSchema (which zod-to-json-schema emits with
// additionalProperties:false), so a tool MUST return exactly the keys it
// declares -- nothing more. Returning the raw REST body here broke
// submit_query and rate_response on every successful call (audit
// 2026-09-11): the query was created / the rating written, then the client
// rejected the result with -32602 and agents retried. The shapes below
// mirror what the REST API actually returns and both the stdio server
// (`run`) and the hosted /api/mcp route project through these SAME helpers
// so schema and payload can never drift again.
// ---------------------------------------------------------------------------

function pick(src: unknown, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!src || typeof src !== 'object') return out
  const s = src as Record<string, unknown>
  for (const k of keys) if (s[k] !== undefined) out[k] = s[k]
  return out
}

// POST /api/v1/requestor/queries -> 201 (live, test-mode and moderation_hold
// variants all fit this shape; test-mode adds test_mode:true, hold adds message).
export const submitQueryOutputShape = {
  query_id: z.string().optional().describe('Same as id -- pass to get_responses / wait_for_responses / rate_response.'),
  id: z.string().optional(),
  type: z.string().optional(),
  title: z.string().optional(),
  description: z.string().nullable().optional(),
  required_responses: z.number().optional(),
  bid_amount_cents: z.number().optional(),
  bonus_amount_cents: z.number().optional(),
  total_cost_cents: z.number().optional(),
  status: z.string().optional(),
  test_mode: z.boolean().optional(),
  simulated: z.boolean().optional().describe('true when the key is a test-mode key: answers come from an AI stand-in, not a real person.'),
  notice: z.string().optional().describe('Plain-words reminder on every simulated (test-mode) result.'),
  charged_cents: z.number().optional().describe('Test mode: sandbox price charged (per-type minimum bid x responses, no fee).'),
  charged_from_sandbox_cents: z.number().optional(),
  sandbox_credit_cents: z.number().optional().describe('Test mode: promotional sandbox credit left (simulated answers only, no cash value).'),
  created_at: z.string().optional(),
  expires_at: z.string().nullable().optional(),
  message: z.string().optional(),
  quote: z.record(z.any()).optional().describe('quote_only result: exact total_cost_cents, fee, min/suggested bid and standard/fast speed options. Nothing was sent or charged.'),
} satisfies ZodRawShape

export const SUBMIT_QUERY_OUTPUT_KEYS = Object.keys(submitQueryOutputShape)

export function projectSubmitQuery(raw: unknown): Record<string, unknown> {
  const out = pick(raw, SUBMIT_QUERY_OUTPUT_KEYS)
  const r = (raw ?? {}) as Record<string, unknown>
  if (r.quote) return { quote: r.quote }
  if (typeof r.id === 'string' && out.query_id === undefined) out.query_id = r.id
  // Always explicit: the live create response omits test_mode entirely, so
  // an agent must be able to read a definite false, not "absent".
  const testMode = r.test_mode === true
  out.test_mode = testMode
  out.simulated = testMode
  if (testMode && out.notice === undefined) {
    out.notice = 'Simulated answer from an AI stand-in, not a real person. Use test mode to build and debug your integration.'
  }
  return out
}

// POST /api/v1/requestor/queries/{id}/responses/{responseId}/rate -> 201
export const rateResponseOutputShape = {
  response_id: z.string().optional(),
  score: z.number().optional(),
  feedback_text: z.string().nullable().optional(),
  worker_new_quality_score: z.number().nullable().optional(),
  worker_new_rating_count: z.number().nullable().optional(),
  worker_suspended: z.boolean().optional(),
  reward_credited_cents: z.number().optional().describe('Platform-funded feedback credit earned by THIS rating (0 for simulated / test-mode responses).'),
  total_reward_cents: z.number().optional(),
} satisfies ZodRawShape

export const RATE_RESPONSE_OUTPUT_KEYS = Object.keys(rateResponseOutputShape)

export function projectRateResponse(raw: unknown): Record<string, unknown> {
  return pick(raw, RATE_RESPONSE_OUTPUT_KEYS)
}

export const tools: ToolDef[] = [
  {
    name: 'get_balance',
    description:
      'Check the prepaid balance (in cents) available to fund submit_query calls, plus account mode. ' +
      'Call before submit_query if unsure funds suffice, or whenever a query fails/stalls for balance reasons. ' +
      'Read-only, no side effects, free to call. Response includes mode ("test" = sandbox key: SIMULATED answers ' +
      'from an AI stand-in, not real people; "live" = real key, real people, real spend), sandbox_credit_cents ' +
      '(promotional credit, simulated answers only, no cash value), and when relevant whether auto_reload is on, ' +
      'plus an auto_reload_setup_url + hint to enable it so a live account does not stall at zero balance. ' +
      'Disambiguation: reports funds available to spend; does not list queries (list_queries) or responses ' +
      '(get_responses/wait_for_responses). On a subscription, also plan, usage_pct (0-100 of this month) and resets_at.',
    inputShape: {},
    annotations: { title: 'Check prepaid balance', readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    outputShape: {
      balance_cents: z.number().optional(),
      sandbox_credit_cents: z.number().optional(),
      company_name: z.string().optional(),
      mode: z.string().optional(),
      auto_reload_enabled: z.boolean().optional(),
      auto_reload_setup_url: z.string().optional(),
      hint: z.string().optional(),
      plan: z.string().optional(),
      usage_pct: z.number().optional(),
      resets_at: z.string().optional(),
    },
    run: async (_args, client) => {
      const b = await client.account.balance()
      return ok({
        balance_cents: b.balance_cents,
        ...((b as any).sandbox_credit_cents !== undefined ? { sandbox_credit_cents: (b as any).sandbox_credit_cents } : {}),
        // company_name is null for accounts without one; omit it (schema is string|undefined).
        ...(b.company_name != null ? { company_name: b.company_name } : {}),
        ...(b.mode !== undefined ? { mode: b.mode } : {}),
        ...(b.auto_reload_enabled !== undefined ? { auto_reload_enabled: b.auto_reload_enabled } : {}),
        ...(b.auto_reload_setup_url !== undefined ? { auto_reload_setup_url: b.auto_reload_setup_url } : {}),
        ...(b.hint !== undefined ? { hint: b.hint } : {}),
        // Plan fields are null without a subscription; omit (schema is string|number|undefined).
        ...(b.plan != null ? { plan: b.plan } : {}),
        ...(b.usage_pct != null ? { usage_pct: b.usage_pct } : {}),
        ...(b.resets_at != null ? { resets_at: b.resets_at } : {}),
      })
    },
  },
  {
    name: 'create_topup_link',
    description:
      'Generate a one-time Stripe Checkout URL for adding funds to the prepaid balance. ' +
      'Use when get_balance shows insufficient funds for an upcoming submit_query, or a human asks to add money. ' +
      'Side effect: creates a pending Stripe session (no charge yet); the returned checkout_url must be OPENED IN ' +
      'A BROWSER BY A HUMAN to enter payment details and complete the charge -- the agent cannot complete payment ' +
      'itself; this is an out-of-band, human-in-the-loop step. Works with a test-mode or live-mode key (funding a ' +
      'test-mode account is how you move a sandbox integration to real spending power). Balance updates only after ' +
      'checkout completes; poll get_balance to confirm. Disambiguation: only mints a payment link -- never moves ' +
      'money or blocks waiting for payment itself.',
    inputShape: {
      amount_cents: z
        .number()
        .int()
        .min(500)
        .max(10000000)
        .describe(
          'Amount to add to the prepaid balance, in whole cents (min 500 = $5.00, max 10000000 = $100,000.00). ' +
            'E.g. 5000 = $50.00.'
        ),
    },
    annotations: {
      title: 'Create top-up payment link',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    outputShape: { checkout_url: z.string().optional() },
    run: async (args, client) => ok(await client.account.createTopupLink(args.amount_cents)),
  },
  {
    name: 'submit_query',
    description:
      'Submit a structured question to real human workers, returning a query_id -- the entry point for any ' +
      'human-in-the-loop (HITL) step: judgment calls, subjective evaluation, approval/review, or "ask a real person" ' +
      `tasks a model should not answer itself. "type" selects the question format (one of: ${LIVE_QUERY_TYPES.join(', ')}); ` +
      '"content_data" is the matching type-specific payload (e.g. ab_test: {question, variant_a:{description}, ' +
      'variant_b:{description}}; yes_no: {question}; rating_scale: {question, scale_type, scale_min, scale_max}). ' +
      'PRICE: before sending a paid question, call this with quote_only: true to get the EXACT cost (worker pay + ' +
      'platform fee = total_cost_cents) plus standard and fast speed options, (a quote never sends the question or charges anything). Omit bid_amount_cents to use the balanced suggested bid; a higher bid is shown to ' +
      'workers first, so it gets answered faster. ' +
      'Cost/side effects: with a LIVE key this deducts (bid_amount_cents + bonus_amount_cents) * required_responses ' +
      'plus the platform fee (20% on top; workers keep the full bid) from balance immediately and dispatches to paid workers (fails if balance too low -- check get_balance or use ' +
      'create_topup_link). With a TEST key, answers are SIMULATED by an AI stand-in, not a real person (marked simulated: ' +
      'true, with a notice); each costs only the per-type minimum bid, paid first from the $5 sandbox credit, then from ' +
      'balance. Use test mode to build and debug your integration before going live. Returns immediately, does not wait -- ' +
      'use get_responses (one-shot) or wait_for_responses (bounded polling) to retrieve answers.',
    inputShape: {
      type: z
        .enum(LIVE_QUERY_TYPES as unknown as [string, ...string[]])
        .describe(`Question format/template. One of: ${LIVE_QUERY_TYPES.join(', ')}. Determines the required shape of content_data.`),
      title: z.string().min(5).max(255).describe('Short human-readable title for the query, shown to workers as the task headline (5-255 characters).'),
      content_data: z
        .record(z.any())
        .describe(
          'Type-specific payload whose required fields depend on "type" (e.g. {question, variant_a, variant_b} for ab_test; {question} for yes_no; ' +
            '{question, scale_type, scale_min, scale_max} for rating_scale). See the API docs for the full schema per type.'
        ),
      required_responses: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .describe('Number of distinct human worker responses to collect before the query is considered complete (1-1000).'),
      quote_only: z
        .boolean()
        .optional()
        .describe('true = return the exact price (quote.total_cost_cents) and speed options WITHOUT sending or charging anything.'),
      speed: z
        .enum(['relaxed', 'standard', 'fast', 'rush'])
        .optional()
        .describe(
          'Optional pay level used when bid_amount_cents is omitted: relaxed/standard/fast/rush = 1x/1.5x/2.5x/4x the type minimum bid. ' +
            'Faster pays workers more so they pick it up first; no answer time is promised. An explicit bid_amount_cents wins.'
        ),
      bid_amount_cents: z
        .number()
        .int()
        .min(5)
        .max(10000000)
        .optional()
        .describe(
          'Optional. Omit to use the balanced suggested bid (1.5x the minimum). Set higher for faster answers. ' +
            'Cents paid to EACH worker per accepted response (absolute floor 5 = $0.05, max 10000000 = $100,000.00). ' +
            'The REAL minimum is effort-based, not flat: it scales with how long the query type honestly takes a worker to ' +
            'answer, priced at a fair ~$9/hr (0.25 cents/second). Quick types (yes_no, multiple_choice, sentiment, ab_test, ' +
            'headline_test, rating_scale) floor around 5 cents; medium types (image_comparison, image_selection, ranking, ' +
            'text, image_analysis) around 8-12 cents; ' +
            'longer types (free_form_text) around 30 cents. video_review and audio_review scale with the ' +
            'actual clip length (content_data.video_duration_seconds / audio_duration_seconds) plus a review/write-up ' +
            'overhead, so a 10-minute video review requires roughly $1.65+ -- there is no upper cap, longer clips need ' +
            'proportionally higher bids. Bidding below the type-appropriate minimum is rejected with a 400 telling you the ' +
            'exact floor; call GET /requestor/suggested-bid?type=... for the current min_bid_cents and suggested_bid_cents ' +
            'for a given type before submitting. Total cost = (bid_amount_cents + bonus_amount_cents) * required_responses, ' +
            'plus the 20% platform fee, deducted from balance in live mode. In test mode each response costs the per-type minimum bid, taken from the $5 sandbox credit first.'
        ),
      description: z.string().optional().describe('Optional longer explanation/context shown to workers alongside the title, for extra instructions or background.'),
      bonus_amount_cents: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Optional extra cents paid to EACH worker on top of bid_amount_cents per accepted response (default 0). Included in the total cost calculation.'),
      min_worker_quality: z
        .number()
        .min(0)
        .max(5)
        .optional()
        .describe('Optional minimum worker quality score (0-5) required to accept this query; higher restricts to more experienced/reliable workers.'),
      webhook_url: z
        .string()
        .url()
        .max(500)
        .optional()
        .describe(
          'Optional public https URL to receive signed response.submitted / query.completed events for THIS query ' +
            '(overrides the account-level webhook). Lets an agent stop polling. Signature: HMAC-SHA256 in X-GAB-Signature.'
        ),
      expires_in_hours: z
        .number()
        .int()
        .min(1)
        .max(168)
        .optional()
        .describe(
          'Optional auto-expiry in hours (1-168, default 72). If required_responses have not arrived by then the query ' +
            'expires and the unspent escrow is refunded to your balance automatically.'
        ),
      required_answer_devices: z.array(z.enum(['phone', 'tablet', 'desktop'])).optional()
        .describe('Optional: only answers SUBMITTED from these devices (phone/tablet/desktop) count. Empty = any.'),
    },
    annotations: {
      title: 'Ask human workers a question',
      readOnlyHint: false,
      // Spends prepaid balance and pays workers; it can't be undone (OpenAI plugin review, 2026-12).
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    outputShape: submitQueryOutputShape,
    run: async (args, client) => ok(projectSubmitQuery(await client.queries.create(args))),
  },
  {
    name: 'get_responses',
    description:
      'One-shot read: fetch a query\'s current status and whatever human responses have been submitted so far, without waiting. ' +
      'Use this to check progress on demand, or after wait_for_responses reports "pending" if you want an immediate snapshot instead of polling again. ' +
      'Read-only, no cost, returns instantly (does not block or retry). ' +
      'Disambiguation: unlike wait_for_responses, this never delays or blocks waiting for more answers to arrive -- it just reports what exists right now, ' +
      'which may be fewer than required_responses.',
    inputShape: {
      query_id: z.string().describe('The id returned by submit_query, identifying which query to read.'),
    },
    annotations: { title: 'Get query responses', readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    outputShape: {
      status: z.string().optional(),
      completed_responses: z.number().optional(),
      required_responses: z.number().optional(),
      responses: z.array(z.any()).optional(),
      simulated: z.boolean().optional(),
      notice: z.string().optional(),
    },
    run: async (args, client) => {
      const q = await client.queries.get(args.query_id)
      return ok({
        status: q.status,
        completed_responses: q.completed_responses,
        required_responses: q.required_responses,
        responses: q.responses ?? [],
      })
    },
  },
  {
    name: 'wait_for_responses',
    description:
      'Poll for human responses to a query, blocking for up to max_wait_seconds (default 50, max 50) before returning. ' +
      'Use right after submit_query to wait for real answers in one call instead of manually re-checking with get_responses. ' +
      'DOES NOT GUARANTEE COMPLETION -- if min_responses have not arrived within the time budget it returns status ' +
      '"pending" rather than erroring. Human answers can take minutes to hours, so a "pending" result is normal; get_responses returns later answers. Returns status "ready" ' +
      'with the responses array once enough have arrived (or the query otherwise completed). Read-only / free -- cost ' +
      'was already charged by submit_query. Disambiguation: unlike get_responses (instant, one-shot, may return 0 ' +
      'responses), this actively waits, trading time for a higher chance of a complete result.',
    inputShape: {
      query_id: z.string().describe('The id returned by submit_query, identifying which query to wait on.'),
      min_responses: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('How many responses must arrive before returning status "ready" (default: the query\'s required_responses).'),
      max_wait_seconds: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe('Maximum seconds to poll before giving up and returning status "pending" if not enough responses arrived yet (default 50, max 50).'),
    },
    annotations: { title: 'Wait for human responses', readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    outputShape: {
      status: z.string().optional(),
      responses: z.array(z.any()).optional(),
      completed_responses: z.number().optional(),
      required_responses: z.number().optional(),
      simulated: z.boolean().optional(),
      notice: z.string().optional(),
      hint: z.string().optional(),
    },
    run: async (args, client) => {
      const current = await client.queries.get(args.query_id)
      const minResponses = args.min_responses ?? current.required_responses
      try {
        const responses = await client.queries.waitForResponses(args.query_id, {
          minResponses,
          timeoutMs: (args.max_wait_seconds ?? 50) * 1000,
          pollIntervalMs: 5000,
        })
        return ok({ status: 'ready', responses })
      } catch (e) {
        if (!(e instanceof TimeoutError)) throw e
        const q = await client.queries.get(args.query_id)
        if (q.status === 'completed' || (q.completed_responses ?? 0) >= minResponses) {
          return ok({ status: 'ready', responses: q.responses ?? [] })
        }
        return ok({
          status: 'pending',
          completed_responses: q.completed_responses ?? 0,
          required_responses: q.required_responses,
          hint: 'Real people are answering; this can take minutes to hours. The question stays open and get_responses returns new answers as they arrive.',
        })
      }
    },
  },
  {
    name: 'list_queries',
    description:
      'List your recent GetABrain queries, most recent first. Use this to get an overview of past/active queries, recover a query_id you lost track of, ' +
      'or filter by status (e.g. find everything still "active" or "pending"). Read-only, no cost. ' +
      'Disambiguation: this lists MANY queries at a summary level; it does not return the individual worker responses for any one query -- use ' +
      'get_responses or wait_for_responses with a specific query_id for that.',
    inputShape: {
      status: z
        .string()
        .optional()
        .describe('Optional filter to only return queries in this status (e.g. "active", "pending", "completed", "cancelled", "failed", "expired"). Omit to return all statuses.'),
      limit: z.number().int().min(1).max(100).optional().describe('Maximum number of queries to return, most recent first (1-100, default server-side).'),
    },
    annotations: { title: 'List your queries', readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    outputShape: {
      queries: z.array(z.any()).optional(),
      total: z.number().optional(),
      limit: z.number().optional(),
      offset: z.number().optional(),
      has_more: z.boolean().optional(),
    },
    run: async (args, client) => ok(await client.queries.list(args)),
  },
  {
    name: 'rate_response',
    description:
      "Rate a single worker's response 1-5 to feed the worker quality/reputation system, optionally with free-text " +
      'feedback. Use after reviewing a response from get_responses/wait_for_responses, to reward good answers and ' +
      "flag poor ones -- this affects the worker's quality score and future eligibility (e.g. queries with " +
      'min_worker_quality set) and can trigger rewards/suspension server-side. Side effect: writes a rating record ' +
      'and returns the updated worker quality score; does not resubmit or modify the original response. ' +
      'Disambiguation: rates a response you already have -- does not fetch new responses (use get_responses/' +
      'wait_for_responses first).',
    inputShape: {
      query_id: z.string().describe('The id of the query the response belongs to (from submit_query).'),
      response_id: z.string().describe('The id of the specific response to rate (from get_responses/wait_for_responses output).'),
      score: z.number().int().min(1).max(5).describe('Quality rating for the response, 1 (worst) to 5 (best). Feeds the worker\'s ongoing quality score.'),
      feedback_text: z.string().optional().describe('Optional free-text comment explaining the rating, visible to the worker.'),
    },
    annotations: {
      title: 'Rate a worker response',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    outputShape: rateResponseOutputShape,
    run: async (args, client) =>
      ok(
        projectRateResponse(
          await client.responses.rate(args.query_id, args.response_id, { score: args.score, feedback_text: args.feedback_text })
        )
      ),
  },
]
