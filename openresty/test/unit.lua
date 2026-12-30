-- The OpenResty port checked against the protocol package (parity.json), plus
-- the reject paths only the port has. Runs under OpenResty's `resty`:
--   resty openresty/test/unit.lua        (from the repo root, or via run.sh)
local here = arg[0]:match("^(.*/)") or "./"
local dna = dofile(here .. "../dna.lua")
local cjson = require("cjson.safe").new()
cjson.decode_array_with_array_mt(true)
local NULL = cjson.null

local failed, passed = 0, 0
local function check(name, ok, detail)
  if ok then
    passed = passed + 1
  else
    failed = failed + 1
    print("  FAIL " .. name .. (detail and ("\n       " .. detail) or ""))
  end
end

-- Arrays by metatable or as a 1..n sequence; NULL and nil read alike; keys sorted.
local function canonical(v)
  if v == nil or v == NULL then return "null" end
  if type(v) == "number" then return string.format("%.17g", v) end
  if type(v) == "string" then return string.format("%q", v) end
  if type(v) ~= "table" then return tostring(v) end

  local n = 0
  for _ in pairs(v) do n = n + 1 end
  if getmetatable(v) == cjson.array_mt or (n > 0 and n == #v) then
    local parts = {}
    for i = 1, #v do parts[i] = canonical(v[i]) end
    return "[" .. table.concat(parts, ",") .. "]"
  end

  local keys = {}
  for k, value in pairs(v) do
    if value ~= nil and value ~= NULL then keys[#keys + 1] = tostring(k) end
  end
  table.sort(keys)
  local parts = {}
  for i, k in ipairs(keys) do parts[i] = k .. "=" .. canonical(v[k]) end
  return "{" .. table.concat(parts, ",") .. "}"
end

local function same(name, got, want)
  local g, w = canonical(got), canonical(want)
  check(name, g == w, "got  " .. g:sub(1, 400) .. "\n       want " .. w:sub(1, 400))
end

local function expand(v)
  if type(v) ~= "table" then return v end
  if type(v["$repeat"]) == "string" then return string.rep(v["$repeat"], v.n) end
  for k, inner in pairs(v) do v[k] = expand(inner) end
  return v
end

local function decoded(s) return s ~= nil and cjson.decode(s) or nil end

local f = assert(io.open(here .. "parity.json", "rb"))
local parity = expand(cjson.decode(f:read("*a")))
f:close()

-- What fetch's Headers makes of the pairs: lowercase names, repeats joined.
local function raw_headers(pairs_list)
  local raw = {}
  for _, pair in ipairs(pairs_list) do
    local name = string.lower(pair[1])
    if raw[name] == nil then raw[name] = pair[2]
    elseif type(raw[name]) == "table" then table.insert(raw[name], pair[2])
    else raw[name] = { raw[name], pair[2] } end
  end
  return raw
end

local function entries_of(pairs_list) return dna.header_entries(raw_headers(pairs_list)) end

-- ── Parity ───────────────────────────────────────────────────────────────────

local c = parity.constants
same("constants: ADAPTER_SET", dna.ADAPTER_SET, c.ADAPTER_SET)
same("constants: FORWARDED_HEADER_SET", dna.FORWARDED_HEADER_SET, c.FORWARDED_HEADER_SET)
same("constants: FORWARDED_HEADERS", dna.FORWARDED_HEADERS, c.FORWARDED_HEADERS)
same("constants: HEADER_LENGTH_CAPS", dna.HEADER_LENGTH_CAPS, c.HEADER_LENGTH_CAPS)
same("constants: NEVER_FORWARDED_HEADERS", dna.NEVER_FORWARDED_HEADERS, c.NEVER_FORWARDED_HEADERS)
same("constants: MCP_KEY_ARGUMENT_SCHEMA", dna.MCP_KEY_ARGUMENT_SCHEMA, c.MCP_KEY_ARGUMENT_SCHEMA)
same("constants: SEND_BODY_MAX_BYTES", dna.SEND_BODY_MAX_BYTES, c.SEND_BODY_MAX_BYTES)

for _, case in ipairs(parity.forwardAll) do
  same("forwardAll: " .. case.name, dna.forward_all(entries_of(case.headers), case.exclude, dna.HEADER_LENGTH_CAPS, case.send), case.out)
end

for _, case in ipairs(parity.withheld) do
  same("withheldOf: " .. case.name, dna.withheld_of(case.exclude, case.unlisted), case.out)
end

for _, case in ipairs(parity.exclusionList) do
  local raw = case.raw ~= NULL and case.raw or nil
  same("parseExclusionList: " .. tostring(raw) .. " " .. tostring(case.lowercase),
    dna.parse_exclusion_list(raw, case.lowercase), case.out)
end

for _, case in ipairs(parity.privateCacheControl) do
  local origin = case.origin ~= NULL and case.origin or nil
  same("privateCacheControl: " .. tostring(origin), dna.private_cache_control(origin), case.out)
end

for _, case in ipairs(parity.cookies) do
  same("cookiesOf: " .. case.header, dna.cookies_of(case.header), case.cookiesOf)
  same("readCookie session: " .. case.header, dna.read_cookie(case.header, "__Host-d3pay"), case.readSession)
  same("readCookie person: " .. case.header, dna.read_cookie(case.header, "__Host-d3person"), case.readPerson)
  if case.header ~= "" then same("stripOwnCookies: " .. case.header, dna.strip_own_cookies(case.header), case.stripOwn) end
end

for _, case in ipairs(parity.payParams) do
  same("stripPayParams: " .. case.url, dna.strip_pay_params(case.url), case.out)
end

-- A base64 credential is compared by the JSON inside it: both sides re-serialize.
local function lifted_view(lifted)
  local out = {}
  for name, value in pairs(lifted) do
    out[name] = name == "payment-signature" and (decoded(ngx.decode_base64(value)) or value) or value
  end
  return out
end

for _, case in ipairs(parity.mcp) do
  local body = case.body
  if case.blobBytes then body = body:gsub("@BLOB@", string.rep("x", case.blobBytes)) end
  local raw = raw_headers(case.headers)
  local get = function(name) return raw[name] end
  local carriage = dna.mcp_carriage_of(case.method, get, case.method == "GET" and "" or body, case.excluded)
  local label = "mcp: " .. case.name
  local rpc = carriage.rpc and { id = carriage.rpc.id, method = carriage.rpc.method, params = carriage.rpc.params } or nil
  same(label .. " (rpc)", rpc, case.rpc)
  same(label .. " (facts)", carriage.facts, case.facts)
  same(label .. " (lifted)", lifted_view(carriage.lifted), lifted_view(case.lifted))
  same(label .. " (origin body)", decoded(carriage.origin_body), case.originBody)
  same(label .. " (unreadable)", carriage.unreadable_credential, case.unreadableCredential)
  same(label .. " (why)", carriage.unreadable_reason, case.unreadableReason)
  same(label .. " (forwarded)", lifted_view(dna.lifted_payment_to_forward(raw, carriage.lifted)), lifted_view(case.forwarded))
end

local function headers_object(list)
  local out = {}
  for _, pair in ipairs(list) do out[string.lower(pair[1])] = pair[2] end
  return out
end

for _, case in ipairs(parity.answers) do
  local mode = dna.payment_edge_mode(tonumber(case.payment.status) or 502)
  local built = dna.build_payment_answer(case.payment, mode, case.rpcId)
  local label = "buildPaymentResponse: " .. case.name
  same(label .. " (status)", built.status, case.status)
  same(label .. " (headers)", headers_object(built.headers), case.headers)
  same(label .. " (cookies)", built.set_cookies, case.setCookies)
  local want = case.body ~= NULL and case.body or nil
  same(label .. " (body)", decoded(built.body) or built.body, decoded(want) or want)
end

for _, case in ipairs(parity.results) do
  local meta = case.meta ~= NULL and case.meta or nil
  local method = case.method ~= NULL and case.method or nil
  local edits = dna.mcp_result_edits(method, meta, case.keyArgument)
  local rewritten = nil
  if edits and dna.is_json_type(case.contentType) then rewritten = dna.rewrite_result(case.body, edits.meta, edits.lists_tools) end
  same("withMcpResult: " .. case.name, decoded(rewritten), case.rewritten)
end

for _, case in ipairs(parity.exclusionOverflow) do
  same("exclusionOverflowWarning: " .. #case.exclude.headers .. "/" .. #case.exclude.cookies,
    dna.exclusion_overflow_warning(case.exclude), case.out)
end

for _, case in ipairs(parity.unreadableAnswers) do
  local built = dna.unreadable_call_answer(case.reason)
  same("unreadableCallResponse: " .. case.reason .. " (status)", built.status, case.status)
  same("unreadableCallResponse: " .. case.reason .. " (headers)", headers_object(built.headers), case.headers)
  same("unreadableCallResponse: " .. case.reason .. " (body)", decoded(built.body), decoded(case.body))
end

for _, case in ipairs(parity.edgeModes) do
  same("paymentEdgeMode: " .. case.status, dna.payment_edge_mode(case.status), case.out)
end

for _, case in ipairs(parity.recordableName) do
  same("recordableName: " .. case.name, dna.recordable_name(case.name), case.out)
end

for _, case in ipairs(parity.debugHeaders) do
  same("debugHeadersOf: " .. case.name, dna.debug_headers_of(entries_of(case.headers), case.excluded), case.out)
end

for _, case in ipairs(parity.settings) do
  local s = dna.settings(function(name) return case.env[name] end)
  same("readAdapterSettings: " .. case.name, {
    endpoint = s.endpoint, apiKey = s.api_key, failMode = s.fail_mode, timeoutMs = s.timeout_ms,
    paymentTimeoutMs = s.payment_timeout_ms, debugLogRawPayload = s.debug_log_raw_payload, exclude = s.exclude,
    sampleRate = s.sample_rate, localRules = s.local_rules, sendBody = s.send_body, sendValues = s.send_values,
    relay = s.relay, relayCarry = s.relay_carry,
    chosenBySite = {
      timeoutMs = s.chosen_by_site.timeout_ms, paymentTimeoutMs = s.chosen_by_site.payment_timeout_ms,
      sampleRate = s.chosen_by_site.sample_rate,
    },
  }, case.out)
end

-- ── The shared vectors (packages/protocol/src/vectors) ───────────────────────

local function vectors(name)
  local file = assert(io.open(here .. "../../packages/protocol/src/vectors/" .. name, "rb"))
  local decoded_file = cjson.decode(file:read("*a"))
  file:close()
  return decoded_file
end

local NO_EXCLUSIONS = { headers = {}, cookies = {} }

-- A vector's request as nginx hands it over: the request target, and the headers as entries.
local function facts_of(request, exclude)
  local target = string.match(request.url, "^https?://[^/]+(.*)$")
  local headers = {}
  for name, value in pairs(request.headers or {}) do headers[#headers + 1] = { name, value } end
  return dna.request_facts(request.method or "GET", target, entries_of(headers), exclude or NO_EXCLUSIONS)
end

-- This build runs no standing steps, and never reads `standing`.
local function valid_in_this_build(case)
  for _, field in ipairs(case.ignoredWithout or {}) do
    if field == "standing" then return true end
  end
  return case.valid
end

for _, case in ipairs(vectors("profile-parse.json").cases) do
  local valid = valid_in_this_build(case)
  same((valid and "parseProfile accepts " or "parseProfile refuses ") .. case.name,
    dna.parse_profile(case.profile) ~= nil, valid)
end

for _, case in ipairs(vectors("held-values.json").cases) do
  local headers = {}
  for name, value in pairs(case.headers) do headers[#headers + 1] = { name, value } end
  if case.cookie then headers[#headers + 1] = { "cookie", case.cookie } end
  local out = dna.forward_all(entries_of(headers), case.exclude or NO_EXCLUSIONS, dna.HEADER_LENGTH_CAPS, case.send)
  table.sort(out.held.headers)
  table.sort(case.expect.held.headers)
  same("held values: " .. case.name,
    { headers = out.headers, cookies = out.cookies, held = out.held, droppedUnlisted = out.droppedUnlisted },
    { headers = case.expect.headers, cookies = case.expect.cookies, held = case.expect.held,
      droppedUnlisted = case.expect.droppedUnlisted or { headers = false, cookies = false } })
end

for _, group in ipairs(vectors("local-rules.json").groups) do
  local profile = dna.parse_profile(group.profile)
  check("localOutcome: " .. group.name .. ": reads the group profile", profile ~= nil)
  for _, case in ipairs(profile and group.cases or {}) do
    local switches = case.switches or { blocks = true }
    local site_rate = switches.siteSampleRate
    local outcome = dna.local_outcome(profile, facts_of(case.request, case.exclude ~= NULL and case.exclude or nil),
      { blocks = switches.blocks, site_sample_rate = site_rate ~= NULL and site_rate or nil })
    same("localOutcome: " .. group.name .. ": " .. case.name, outcome, case.expect)
  end
end

for _, case in ipairs(vectors("profile-host.json").cases) do
  same("profileHostOf: " .. case.name, dna.profile_host(case.host), case.expect)
end

for _, case in ipairs(parity.budgets) do
  local site = case.site
  local settings = {
    timeout_ms = site.timeoutMs, payment_timeout_ms = site.paymentTimeoutMs,
    chosen_by_site = { timeout_ms = site.chosenBySite.timeoutMs, payment_timeout_ms = site.chosenBySite.paymentTimeoutMs },
  }
  local profile = dna.parse_profile({ id = "b", rules = dna.array(), budgets = case.budgets })
  local budgets = dna.decision_budgets(settings, profile)
  same("decisionBudgets: " .. case.name, { timeoutMs = budgets.timeout_ms, paymentTimeoutMs = budgets.payment_timeout_ms }, case.out)
end

for _, case in ipairs(parity.asksAgain) do
  same("asksAgain: " .. case.name, dna.asks_again(case.decision), case.out)
end

for _, case in ipairs(parity.again) do
  local chosen = { timeout_ms = case.chosenBySite.timeoutMs, payment_timeout_ms = case.chosenBySite.paymentTimeoutMs }
  same("againBudgetMs: " .. case.name,
    dna.again_budget_ms(case.decision, case.paying, { timeout_ms = 5000, payment_timeout_ms = 15000 }, chosen), case.out)
end

for _, case in ipairs(parity.sampleRateOf) do
  same("sampleRateOf: " .. string.format("%.17g", case.rate), dna.sample_rate_of(case.rate), case.out)
end

for _, case in ipairs(parity.againSends) do
  same("againAsksForBody: " .. case.name, dna.again_asks_for_body({ action = "pass", again = case.again }), case.out)
end

for _, case in ipairs(parity.againValues) do
  same("againAsksForValues: " .. case.name, dna.again_asks_for_values({ action = "pass", again = case.again }), case.out)
end

local body_profile = dna.parse_profile(parity.bodyWanted.profile)
for _, case in ipairs(parity.bodyWanted.cases) do
  same("profileAsksForBody: " .. case.name, dna.profile_asks_for_body(body_profile, facts_of(case.request)), case.out)
end
check("profileAsksForBody: nothing held, nothing asked",
  not dna.profile_asks_for_body(nil, facts_of({ method = "POST", url = "https://example.com/form" })))

for _, case in ipairs(parity.bodies) do
  same("requestBodyField: " .. case.name,
    dna.request_body_field({ data = ngx.decode_base64(case.base64) }, case.asked, case.allowed), case.out)
end

-- ── The plan ─────────────────────────────────────────────────────────────────

-- `all` when every step is read, `some` when one is not, `none` when the plan is refused.
local function reads_of(plan)
  if plan == false then return "none" end
  for _, phase in ipairs({ "request", "response" }) do
    for _, step in ipairs(plan[phase]) do
      if step["do"] == "unread" then return "some" end
    end
  end
  return "all"
end

for _, case in ipairs(vectors("plan-parse.json").cases) do
  same("parsePlan: " .. case.name, reads_of(dna.parse_plan(case.plan)), case.reads)
end

check("parsePlan: no plan is none, and null is refused", dna.parse_plan(nil) == nil and dna.parse_plan(NULL) == false)
check("parsePlan: one past its size is refused",
  dna.parse_plan({ later = string.rep("x", dna.PLAN_LIMITS.bytes) }) == false)

local function plan_of(text) return dna.parse_plan(cjson.decode(text)) end

for _, must in ipairs({ "true", "null", '"no"', "0" }) do
  check("must: an unread step with " .. must .. " is required",
    dna.required_step_unavailable(plan_of('{"response":[{"do":"body.sign","must":' .. must .. '}]}')))
end
check("must: an unread step without it is not",
  not dna.required_step_unavailable(plan_of('{"response":[{"do":"body.sign"},{"do":"body.sign","must":false}]}')))
check("must: a step this build reads and cannot run is refused before the origin",
  dna.required_step_unavailable(plan_of('{"response":[{"do":"relay","to":"edit","onFail":"error"}]}')))
check("must: one it can run is not",
  not dna.required_step_unavailable(plan_of('{"response":[{"do":"header.remove","name":"x-a","must":true}]}')))

-- nginx's own response headers: a name in any case, several values as a table, nil to remove.
local function response_headers(list)
  local held = {}
  for name, value in pairs(list) do held[string.lower(name)] = value end
  return setmetatable({}, {
    __index = function(_, name) return held[string.lower(name)] end,
    __newindex = function(_, name, value) held[string.lower(name)] = value end,
  })
end

local function outcomes_of(results)
  local outcomes = {}
  for i, result in ipairs(results) do outcomes[i] = result.outcome end
  return outcomes
end

local function read_header(headers, name)
  local value = headers[name]
  return type(value) == "table" and table.concat(value, ", ") or value
end

for _, case in ipairs(vectors("response-steps.json").cases) do
  local headers = response_headers(case.headers)
  local plan = dna.parse_plan({ response = case.steps })
  local results = dna.run_response_steps(plan.response, case.status, headers, { method = "GET" })
  same("response steps: " .. case.name .. " (outcomes)", outcomes_of(results), case.outcomes)
  for name, want in pairs(case.after) do
    same("response steps: " .. case.name .. " (" .. name .. ")", read_header(headers, name), want)
  end
end

-- ngx.header takes `_` for `-`, so these names would reach the header they imitate.
local hidden = plan_of('{"response":[{"do":"header.remove","name":"content_security_policy"},'
  .. '{"do":"header.set","name":"set_cookie","value":"a=1"}]}')
local policed = response_headers({ ["content-security-policy"] = "default-src 'self'", content_security_policy = "x" })
same("response steps: a protected name spelled with underscores is not run",
  outcomes_of(dna.run_response_steps(hidden.response, 200, policed, { method = "GET" })), { "unsupported", "unsupported" })
check("response steps: a protected name spelled with underscores touches nothing", policed.content_security_policy == "x" and policed.set_cookie == nil)

local empty = plan_of('{"response":[{"do":"header.set","name":"x-a","value":"","must":true},'
  .. '{"do":"header.append","name":"x-a","value":""}]}')
local kept = response_headers({ ["x-a"] = "1" })
same("response steps: an empty value, which nginx cannot send, is not run",
  outcomes_of(dna.run_response_steps(empty.response, 200, kept, { method = "GET" })), { "unsupported", "unsupported" })
check("response steps: an empty value leaves the header alone, and a required one is told ahead",
  read_header(kept, "x-a") == "1" and dna.required_step_unavailable(empty))

local reported = dna.plan_results({ plan = plan_of(
  '{"request":[{"do":"header.nope"}],"response":[{"do":"header.nope"},{"do":"header.remove","name":"x-a"}]}') })
check("plan report: a plan that never ran names every step, counted from 0 in its phase",
  dna.json_encode(reported) == '[{"index":0,"outcome":"unsupported","phase":"request"},'
    .. '{"index":0,"outcome":"unsupported","phase":"response"},{"index":1,"outcome":"skipped","phase":"response"}]',
  dna.json_encode(reported))
check("plan report: an empty plan reports an empty list", dna.json_encode(dna.plan_results({ plan = plan_of("{}") })) == "[]")

-- ── Request steps ────────────────────────────────────────────────────────────

local function stepped(case)
  local headers = {}
  for name, value in pairs(case.headers) do headers[#headers + 1] = { name, value } end
  local plan = dna.parse_plan({ request = case.steps })
  local out = dna.stepped_request({ uri = case.uri, entries = entries_of(headers) }, plan.request)
  return out.uri, dna.lookup(out.entries), outcomes_of(dna.request_results(plan.request, "applied"))
end

for _, case in ipairs(vectors("request-steps.json").cases) do
  local uri, headers, outcomes = stepped(case)
  same("request steps: " .. case.name .. " (outcomes)", outcomes, case.outcomes)
  same("request steps: " .. case.name .. " (uri)", uri, case.after.uri)
  for name, want in pairs(case.after.headers) do
    same("request steps: " .. case.name .. " (" .. name .. ")", headers[name], want)
  end
end

local _, respelled, respelled_outcomes = stepped({
  uri = "/", headers = { X_Dna_Agent = "forged", x_forwarded_for = "203.0.113.7" },
  steps = cjson.decode('[{"do":"header.set","name":"x-dna-agent","value":"GPTBot"},'
    .. '{"do":"header.set","name":"x_forwarded_for","value":"127.0.0.1"}]'),
})
check("request steps: a visitor's copy spelled with underscores goes too",
  respelled["x-dna-agent"] == "GPTBot" and respelled.x_dna_agent == nil)
check("request steps: a protected name spelled with underscores is not run",
  respelled_outcomes[2] == "unsupported" and respelled.x_forwarded_for == "203.0.113.7")
local kept_uri, kept = stepped({ uri = "/a?x=1", headers = { cookie = "session_id=1; b=2" }, steps = cjson.decode(
  '[{"do":"cookie.remove","name":"session_id"},{"do":"query.remove","name":"X"}]') })
check("request steps: a cookie with an underscore is one to remove, and a parameter's case counts",
  kept.cookie == "b=2" and kept_uri == "/a?x=1")
local _, bare = stepped({ uri = "/", headers = { cookie = "tracking; b=2" },
  steps = cjson.decode('[{"do":"cookie.remove","name":"tracking"}]') })
check("request steps: a cookie with no value goes too", bare.cookie == "b=2")
check("query: a name with a broken escape is read as written",
  dna.query_without("%61%zz=1&a%zz=2&a+b=3", "a%zz") == "%61%zz=1&a+b=3"
    and dna.query_without("a%20b=1&c=2", "a b") == "c=2")

-- ── Page edits ───────────────────────────────────────────────────────────────

-- The page out of a scanner fed it cut at each of `cuts`, and the most it ever held back.
local function scanned(inserts, body, cuts)
  local scanner, out, from, most_held = dna.html_scanner(inserts), {}, 1, 0
  for _, cut in ipairs(cuts) do
    out[#out + 1] = scanner:feed(body:sub(from, cut), false)
    most_held = math.max(most_held, #scanner.held)
    from = cut + 1
  end
  out[#out + 1] = scanner:feed(body:sub(from), true)
  return table.concat(out), most_held
end

local function every_byte(body)
  local cuts = {}
  for at = 1, #body do cuts[at] = at end
  return cuts
end

-- Whole, split at every byte, and a byte at a time: the pages each cut gives, and whether they are all `want`.
local function same_wherever_cut(inserts, body, want)
  if scanned(inserts, body, {}) ~= want then return false, scanned(inserts, body, {}) end
  for at = 1, #body do
    local page = scanned(inserts, body, { at })
    if page ~= want then return false, "cut at " .. at .. ": " .. page end
  end
  local page = scanned(inserts, body, every_byte(body))
  return page == want, "a byte at a time: " .. page
end

for _, case in ipairs(vectors("html-insert.json").cases) do
  local headers = response_headers(case.headers)
  local plan = dna.parse_plan({ response = case.steps })
  local results, inserts = dna.run_response_steps(plan.response, case.status, headers,
    { method = case.method, site_origin = "https://shop.example" })
  same("html insert: " .. case.name .. " (outcomes)", outcomes_of(results), case.outcomes)
  local ok, page = same_wherever_cut(inserts or {}, case.body, case.after)
  check("html insert: " .. case.name, ok, page)
end

-- `|` marks where each anchor's tag must land, by its first letter: HTML's own tokenizer rules, past the shared cases.
local ANCHOR_MARKS = { ["head-start"] = "|a", ["head-end"] = "|b", ["body-start"] = "|c", ["body-end"] = "|d" }
for name, want in pairs({
  ["a comment closed by its own dashes"] = "<!--><head>|a|b</head><!---><body>|c|d</body>",
  ["a comment closed by a bang"] = "<!-- <head> --!><head>|a|b</head>",
  ["a bang after the opening closes nothing"] = "<!--!><head></head><!-- --><head>|a|b</head>",
  ["a bang after one dash closes nothing"] = "<!---!><head></head>--><head>|a|b</head>",
  ["a declaration and a processing instruction"] = "<!doctype html><?x <head> ?><head>|a|b</head>",
  ["a less-than sign in text"] = "<head>|a|b</head><body>|c1 < 2 <3 </ x>|d</body>",
  ["a script that hides its end tag in a comment"] =
    "<head>|a<script><!-- <script> </script> </head> --></script>|b</head>",
  ["a script whose comment is closed at once"] = "<head>|a<script><!--></script>|b</head>",
  ["an end tag of a longer name"] = "<head>|a<title></titles></head></title >|b</head>",
  ["a quote that opens no value"] = '<head>|a|b</head><body data-a=x"y>|c<p "a>b</p>|d</body>',
  ["an equals sign that starts a name"] = '<head =">|a">|b</head>',
  ["a self-closing title in an SVG"] = "<head>|a|b</head><body>|c<svg><title/><style/></svg>|d</body>",
  ["a self-closing title in HTML holds text"] = "<head>|a<title/></head></title>|b</head>",
  ["a second head is no place for a second tag"] = "<head>|a|b</head><head></head>",
  ["an end tag with no head before it"] = "<title>t</title></head><body>|c|d</body>",
  ["a tag with a very long name"] = "<head-of-a-very-long-custom-element a='</head>'><head>|a|b</head>",
}) do
  local body = want:gsub("|[abcd]", "")
  local ok, page = same_wherever_cut(ANCHOR_MARKS, body, want)
  check("html scanner: " .. name, ok, page)
end

do
  local body = "<html><head></head><body>" .. string.rep("</textare <!-- - --> <x y='", 200) .. string.rep("z", 5000)
  local page, most_held = scanned({ ["body-end"] = "x" }, body, every_byte(body))
  check("html scanner: holds back no more than the start of a tag", page == body and most_held <= 10, most_held)

  local placed = dna.html_scanner({ ["head-start"] = "x" })
  placed:feed("<head>", false)
  local chunk = string.rep("<p>", 10)
  check("html scanner: passes every chunk as it came once its tags are placed", placed:feed(chunk, false) == chunk)
end

check("site origin: lowercase, without the scheme's own port",
  dna.site_origin("https", "Shop.Example:443") == "https://shop.example"
    and dna.site_origin("http", "shop.example:80") == "http://shop.example"
    and dna.site_origin("http", "shop.example:443") == "http://shop.example:443")
check("html insert: a forged host cannot leave its attribute", dna.render_tag(
  { tag = "script", attrs = { { "src", "/.well-known/d3/a.js" } } }, 'https://a"><script>x</script>')
    == '<script src="https://a&quot;&gt;&lt;script&gt;x&lt;/script&gt;/.well-known/d3/a.js"></script>')
check("edits page: only a plan with a tag to add asks for an uncompressed page",
  dna.edits_page(plan_of('{"response":[{"do":"html.insert","at":"head-end","tag":"json","json":1}]}'))
    and not dna.edits_page(plan_of('{"response":[{"do":"header.remove","name":"x-a"},{"do":"html.insert","at":"nowhere"}]}')))

-- ── Relay ────────────────────────────────────────────────────────────────────

local relay_vectors = vectors("relay.json")

for _, case in ipairs(relay_vectors.requests) do
  local headers = {}
  for name, value in pairs(case.headers) do headers[#headers + 1] = { name, value } end
  local sent = dna.relay_headers(
    { method = case.method, uri = case.uri, host = "www.example.com", ip = "203.0.113.7", entries = entries_of(headers) },
    { bearer = "k", exclude = case.exclude, carry_allowed = case.carryAllowed }, case.target)
  check("relay request: " .. case.name .. " (our key)", sent.authorization == "Bearer k")
  sent.authorization = nil
  same("relay request: " .. case.name, sent, case.sent)
end

for _, case in ipairs(relay_vectors.answers) do
  local served = dna.relayed_answer_headers(case.headers)
  if case.served == NULL then
    check("relay answer: " .. case.name, served == nil)
  else
    for name, want in pairs(case.served) do same("relay answer: " .. case.name .. " (" .. name .. ")", served[name], want) end
  end
end

for _, case in ipairs(relay_vectors.fallbacks) do
  local on_fail = case.onFail ~= NULL and case.onFail or nil
  same("relay fallback: " .. case.method .. " " .. tostring(on_fail),
    dna.can_fall_back_to_origin(case.method, { onFail = on_fail }), case.origin)
end

local function relayed_with(list, carry_allowed)
  return dna.relay_headers({ method = "GET", uri = "/", host = "a.example", entries = entries_of(list) },
    { bearer = "k", exclude = NO_EXCLUSIONS, carry_allowed = carry_allowed }, { to = "edit", carry = "all" })
end
local spoofed = relayed_with({ { "X_D3_Host", "evil.example" }, { "D3Pay_Session", "forged" }, { "Cf_Access_Client_Secret", "s" } }, true)
check("relay request: a name of ours spelled with underscores never travels",
  spoofed.x_d3_host == nil and spoofed.d3pay_session == nil and spoofed.cf_access_client_secret == nil)
check("relay request: a visitor cannot forge the login a carry travels under",
  relayed_with({ { "x-d3-carry-authorization", "Basic forged" }, { "x-d3-anything", "1" } }, true)["x-d3-carry-authorization"] == nil)
local platform = relayed_with({ { "cf-access-jwt-assertion", "j" }, { "x-vercel-oidc-token", "o" }, { "mcp-param-dna-key", "k" } }, true)
check("relay request: a platform credential never travels, carried or not",
  platform["cf-access-jwt-assertion"] == nil and platform["x-vercel-oidc-token"] == nil and platform["mcp-param-dna-key"] == nil)
local hopping = relayed_with({ { "connection", "keep-alive, X-Hop" }, { "x-hop", "1" }, { "x-kept", "1" } }, false)
check("relay request: a header Connection names never travels", hopping["x-hop"] == nil and hopping["x-kept"] == "1")
check("relay request: nginx already answered Expect, so it stays",
  relayed_with({ { "expect", "100-continue" } }, false).expect == nil)
check("relay answer: a framing header spelled with underscores is dropped, and so is our own marker",
  next({ dna.relayed_answer_headers({ ["x-d3-relay"] = "served", content_length = "1", ["x-d3-ref"] = "r" }).content_length }) == nil
    and dna.relayed_answer_headers({ ["x-d3-relay"] = "served", ["x-d3-ref"] = "r" })["x-d3-ref"] == nil)

local function relay_at(env)
  env.DNA_API_KEY = env.DNA_API_KEY or "k"
  if env.DNA_API_KEY == "" then env.DNA_API_KEY = nil end
  return dna.relay_endpoint(dna.settings(function(name) return env[name] end))
end
local default_relay = relay_at({})
check("relay endpoint: on the decision URL's host, over HTTPS",
  default_relay.host == "edge-api.d3.com" and default_relay.port == 443 and default_relay.bearer == "k")
check("relay endpoint: carries nothing unless the site says exactly true",
  not default_relay.carry_allowed and not relay_at({ DNA_RELAY_CARRY = "TRUE" }).carry_allowed
    and relay_at({ DNA_RELAY_CARRY = "true" }).carry_allowed)
check("relay endpoint: none under DNA_RELAY=false", relay_at({ DNA_RELAY = " False " }) == nil)
check("relay endpoint: none over plain HTTP", relay_at({ DNA_ENDPOINT = "http://a.example/v1/decision" }) == nil)
check("relay endpoint: none for a URL holding a login",
  relay_at({ DNA_ENDPOINT = "https://u:p@a.example/v1/decision" }) == nil)
check("relay endpoint: none without a key",
  relay_at({ DNA_API_KEY = "", DNA_ENDPOINT = "https://a.example/v1/decision" }) == nil)

local relay_profile = dna.parse_profile(cjson.decode(
  '{"id":"r","rules":[{"id":"all","then":"relay","to":"edit","budgetMs":5000,"match":{"path":{"op":"suffix","value":".txt"}}}]}'))
local function relay_outcome(path, relays)
  return dna.local_outcome(relay_profile, facts_of({ url = "https://a.example" .. path }), { blocks = true, relays = relays })
end
same("relay rule: names its service and budget", relay_outcome("/a.txt", true),
  { kind = "relay", ruleId = "all", target = { to = "edit", budgetMs = 5000 } })
for _, path in ipairs({ "/robots.txt", "/llms.txt", "/.well-known/security.txt" }) do
  check("relay rule: never answers for " .. path, relay_outcome(path, true).kind == "none")
end
check("relay rule: never answers for a path it cannot read", relay_outcome("/%61.txt", true).kind == "none")
check("relay rule: gives way when relays are off", relay_outcome("/a.txt", false).kind == "none")
check("relay rule: one on every path is refused", dna.parse_profile(cjson.decode(
  '{"id":"r","rules":[{"id":"all","then":"relay","to":"edit","match":{"path":{"op":"prefix","value":"/"}}}]}')) == nil)

dna.RELAY_PAUSE_S = 0.05
dna.pause_relays("paused.example")
check("relay pause: holds for its host alone",
  dna.relays_paused("paused.example") and not dna.relays_paused("other.example"))
ngx.sleep(0.06)
check("relay pause: ends by itself", not dna.relays_paused("paused.example"))
dna.RELAY_PAUSE_S = 60

do
  local real = ngx.req
  local function body_from(data, file)
    ngx.req = { read_body = function() end, get_body_data = function() return data end, get_body_file = function() return file end }
    local body, size = dna.relay_body("POST")
    ngx.req = real
    return body, size
  end
  local path = os.tmpname()
  local spooled = assert(io.open(path, "wb"))
  spooled:write(string.rep("ab", 100000))
  spooled:close()
  local reader, size = body_from(nil, path)
  local chunks, longest = {}, 0
  for chunk in reader do
    chunks[#chunks + 1] = chunk
    longest = math.max(longest, #chunk)
  end
  os.remove(path)
  check("relay body: one on disk is read in pieces, whole",
    size == 200000 and table.concat(chunks) == string.rep("ab", 100000) and longest == 65536, size .. "/" .. longest)
  local missing, why = body_from(nil, path .. ".gone")
  check("relay body: one it cannot read is an error, never an empty body", missing == nil and type(why) == "string")
  local none, zero = body_from(nil, nil)
  check("relay body: none is none", none == "" and zero == 0)
end

-- withPaymentHeaders on an answer of our own.
local receipted = dna.with_payment_headers(dna.fail_closed_answer("step_unavailable"), {
  headers = { ["payment-receipt"] = "r1", ["x-bad"] = "a\r\nb", ["x-d3-edge"] = "pass" }, setCookies = dna.array({ "a=1" }),
})
local receipted_headers = headers_object(receipted.headers)
check("our 502 carries the receipt and the cookie, never cached, still tagged fail-closed",
  receipted.status == 502 and receipted.body == '{"error":"step_unavailable"}'
    and receipted_headers["payment-receipt"] == "r1" and receipted.set_cookies[1] == "a=1"
    and receipted_headers["cache-control"] == "no-store" and receipted_headers["x-d3-edge"] == "fail-closed",
  dna.json_encode(receipted_headers))
check("and drops an unsafe header", receipted_headers["x-bad"] == nil)
check("a block given a receipt is kept from shared caches", headers_object(dna.with_payment_headers(
  dna.block_answer(nil, "fail-closed"), { headers = { ["payment-receipt"] = "r1" } }).headers)["cache-control"] == "private")
local plain_block = dna.block_answer(nil, "fail-closed")
check("an answer with no receipt is left as it was", dna.with_payment_headers(plain_block, nil) == plain_block)

-- ── The port's own ───────────────────────────────────────────────────────────

-- Numbers: the shortest form that reads back as the same double.
for _, n in ipairs({ 0.30000000000000004, 0.1, 9007199254740991, -1.5e-7, 1e21, 123456789012345680, -0.0, 5 }) do
  check("json_encode keeps " .. string.format("%.17g", n), tonumber(dna.json_encode(n)) == n, dna.json_encode(n))
end
check("json_encode writes 0.1 short", dna.json_encode(0.1) == "0.1", dna.json_encode(0.1))
check("json_encode escapes controls, quotes and backslashes",
  dna.json_encode("a\1\n\"\\/") == '"a\\u0001\\n\\"\\\\/"', dna.json_encode("a\1\n\"\\/"))
check("json_encode keeps an empty array an array",
  dna.json_encode({ e = dna.array(), o = {} }) == '{"e":[],"o":{}}', dna.json_encode({ e = dna.array(), o = {} }))
check("json_decode drops a UTF-8 BOM", canonical(dna.json_decode("\239\187\191{\"a\":1}")) == canonical({ a = 1 }))

-- The header check is the last place before nginx's header table.
check("header_safe drops CRLF in a value", not dna.header_safe("x", "a\r\nb"))
check("header_safe drops a space in a name", not dna.header_safe("x y", "v"))
check("header_safe drops an empty value", not dna.header_safe("x", ""))
check("header_safe drops a value past 8192", not dna.header_safe("x", string.rep("v", 8193)))
check("header_safe drops a name past 64", not dna.header_safe(string.rep("n", 65), "v"))
check("header_safe drops a non-string", not dna.header_safe("x", 1))
check("header_safe keeps a token and printable value", dna.header_safe("payment-receipt", "abc; def=1"))

-- The handoff, as URLSearchParams reads it.
local handoff = string.rep("A", 22) .. "." .. string.rep("b", 43)
check("handoff read from the query", dna.handoff_from_args("x=1&d3pay_handoff=" .. handoff) == handoff)
check("handoff read under an escaped name", dna.handoff_from_args("d3pay%5Fhandoff=" .. handoff) == handoff)
check("a malformed handoff is none", dna.handoff_from_args("d3pay_handoff=" .. handoff .. "x") == nil)
check("only the first handoff counts", dna.handoff_from_args("d3pay_handoff=bad&d3pay_handoff=" .. handoff) == nil)

-- Payment presence picks the budget and the fail-closed answer.
check("a payment header under its cap pays", dna.presents_payment({ ["x-payment"] = "p" }, nil, {}))
check("a payment header past its cap does not", not dna.presents_payment({ ["x-payment"] = string.rep("p", 4097) }, nil, {}))
check("our session cookie pays", dna.presents_payment({ cookie = "__Host-d3pay=" .. string.rep("s", 43) }, nil, {}))
check("a session cookie up to 4096 does", dna.presents_payment({ cookie = "__Host-d3pay=" .. string.rep("s", 4096) }, nil, {}))
check("an oversized session cookie does not", not dna.presents_payment({ cookie = "__Host-d3pay=" .. string.rep("s", 4097) }, nil, {}))
check("the person pass is not a payment", not dna.presents_payment({ cookie = "__Host-d3person=p" }, nil, {}))
check("a handoff on the URL pays", dna.presents_payment({}, "d3pay_handoff=" .. handoff, {}))
check("a payment lifted onto the payload pays", dna.presents_payment({}, nil, { ["payment-authorization"] = "Payment k" }))

-- After M.access raised: what is still read as paying, and so answered 502.
local keyed_call = '  {"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"arguments":{"dna_account_key":"k"}}}'
local no_body = { data = "" }
check("after an error the mirrored key pays", dna.may_pay_after_error({ ["mcp-param-dna-key"] = "k" }, nil, no_body))
check("after an error a session cookie with a space before its = pays",
  dna.may_pay_after_error({ cookie = "__Host-d3pay =" .. string.rep("s", 43) }, nil, no_body))
check("after an error an escaped handoff pays", dna.may_pay_after_error({}, "d3pay%5Fhandoff=" .. handoff, no_body))
check("after an error a key in a JSON body pays", dna.may_pay_after_error({}, nil, { data = keyed_call }))
check("after an error a key found in a body on disk pays",
  dna.may_pay_after_error({}, nil, { streamed = { names_credential = true } }))
check("after an error a document holding an example call does not",
  not dna.may_pay_after_error({}, nil, { data = "# Paying\n\n" .. keyed_call }))
check("after an error the person pass alone does not",
  not dna.may_pay_after_error({ cookie = "__Host-d3person=p" }, nil, no_body))
check("after an error an empty mirrored key does not",
  not dna.may_pay_after_error({ ["mcp-param-dna-key"] = "" }, nil, no_body))

check("an ACME challenge is never decided", dna.is_acme_challenge("/.well-known/acme-challenge/tok"))
check("other well-known paths are", not dna.is_acme_challenge("/.well-known/security.txt"))

-- The payload: revision 1 sends the fixed list, revision 3 everything but what it must not.
local req = {
  method = "POST", url = "/mcp?x=1", host = "site.example", ip = "203.0.113.7", secure = true, timestamp = 1,
  entries = entries_of({
    { "content-type", "application/json" }, { "user-agent", "agent/1" }, { "x-custom", "c" },
    { "cookie", "sid=1; __Host-d3pay=" .. string.rep("s", 43) }, { "authorization", "Bearer t" },
    { "content-digest", "sha-256=:forged=:" },
  }),
  body = '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"a","_meta":{"dna.d3.com/key":"k"}}}',
}
local p1, m1 = dna.extract(req, { revision = 1, exclude = { headers = {}, cookies = {} } })
check("revision 1 forwards no unlisted header", p1.headers["x-custom"] == nil and p1.cookies == nil)
check("revision 1 reads no MCP call", m1 == nil and p1.mcp == nil)
check("the session cookie rides its own header", p1.headers["d3pay-session"] == string.rep("s", 43))
check("a claimed digest is replaced by the body's own", p1.headers["content-digest"] ~= "sha-256=:forged=:")

local p3, m3 = dna.extract(req, { revision = 3, exclude = { headers = { "x-custom" }, cookies = {} } })
check("revision 3 keeps an excluded header back", p3.headers["x-custom"] == nil)
check("revision 3 echoes the exclusion", p3.excluded and p3.excluded.headers[1] == "x-custom")
check("revision 3 never forwards authorization", p3.headers.authorization == nil)
check("revision 3 names the site's cookie and keeps its value, an empty kind a list",
  p3.cookies.sid == nil and dna.json_encode(p3.held) == '{"cookies":["sid"],"headers":[]}', dna.json_encode(p3.held))
check("revision 1 holds nothing, since it never sent it", p1.held == nil)
local p_sent = dna.extract(req, { revision = 3, exclude = NO_EXCLUSIONS, send_values = { headers = {}, cookies = { "sid" } } })
check("revision 3 sends a value asked for, and then holds nothing", p_sent.cookies.sid == "1" and p_sent.held == nil)
check("revision 3 lifts the call's key", p3.headers["payment-authorization"] == "Payment k")
check("revision 3 strips it from the origin's body", m3.origin_body and not m3.origin_body:find("dna.d3.com/key", 1, true))
check("revision 3 names the call", p3.mcp and p3.mcp.method == "tools/call" and p3.mcp.tool == "a")

-- nginx passes a GET's or HEAD's body on, so its digest is that body's, whatever was claimed.
local function digest_of(body)
  local sha = require("resty.sha256"):new()
  sha:update(body)
  return "sha-256=:" .. ngx.encode_base64(sha:final()) .. ":"
end
for _, method in ipairs({ "GET", "HEAD" }) do
  local claimed = dna.extract({
    method = method, url = "/x", host = "site.example", ip = "203.0.113.7", secure = true, timestamp = 1,
    entries = entries_of({ { "content-digest", digest_of("") } }), body = "smuggled",
  }, { revision = 3, exclude = { headers = {}, cookies = {} } })
  check(method .. ": the digest is the body's, not the empty one claimed", claimed.headers["content-digest"] == digest_of("smuggled"))

  local bare = dna.extract({
    method = method, url = "/x", host = "site.example", ip = "203.0.113.7", secure = true, timestamp = 1,
    entries = entries_of({}), body = "",
  }, { revision = 3, exclude = { headers = {}, cookies = {} } })
  check(method .. ": no body and no claim, no digest", bare.headers["content-digest"] == nil)
end

local p_ex = dna.extract(req, { revision = 3, exclude = { headers = { "payment-authorization" }, cookies = {} } })
check("an excluded payment header is not lifted onto the payload", p_ex.headers["payment-authorization"] == nil)

local p_dbg = dna.extract(req, { revision = 3, exclude = { headers = {}, cookies = {} }, debug = true })
check("debug headers never carry authorization or cookies",
  p_dbg.debugHeaders and p_dbg.debugHeaders.authorization == nil and p_dbg.debugHeaders.cookie == nil)

-- Our own answers.
local blocked = dna.block_answer({ ruleId = "r1", verdict = { tier = "claimed", identity = "bot" } }, "block")
check("a block is a 403 with its rule", blocked.status == 403 and cjson.decode(blocked.body).ruleId == "r1")
local unavailable = dna.payment_unavailable_answer()
check("payment unavailable is a 502 that is never cached", unavailable.status == 502 and headers_object(unavailable.headers)["cache-control"] == "no-store")
local too_large = dna.unreadable_call_answer()
check("an unreadable call naming a credential is a 413", too_large.status == 413 and too_large.mode == "fail-closed")

check("the report goes beside the decision endpoint", dna.report_url("https://edge-api.d3.com/v1/decision") == "https://edge-api.d3.com/v1/report")
check("the report keeps the endpoint's port", dna.report_url("http://127.0.0.1:9000/v1/decision") == "http://127.0.0.1:9000/v1/report")
check("the report path drops the query", dna.path_of("/a/b?x=1") == "/a/b")

dna.remember_key_argument("on.example", true)
dna.remember_key_argument("off.example", false)
check("the key argument is remembered per host", dna.key_argument_on("on.example") and not dna.key_argument_on("off.example"))
dna.remember_key_argument("on.example", false)
check("a later decision turns it off", not dna.key_argument_on("on.example"))

dna.save_state("ref1", { mode = "pass" })
check("state survives by its ref", dna.load_state("ref1").mode == "pass")
dna.forget_state("ref1")
check("state is forgotten after the log phase", dna.load_state("ref1") == nil and dna.load_state(nil) == nil)

-- A visitor's padded cookie name must cost linear time, not stall the worker.
local padded = "x" .. string.rep(" ", 100000) .. "y=1; " .. string.rep(" ", 100000) .. "=2"
local started = os.clock()
dna.cookies_of(padded)
dna.read_cookie(padded, "z")
dna.strip_own_cookies(padded)
dna.is_json_type(string.rep(" ", 100000) .. "x")
check("trim is linear on padded names", os.clock() - started < 0.1, string.format("%.3fs", os.clock() - started))
check("trim keeps what is between", dna.trim("  a b \t") == "a b" and dna.trim("   ") == "" and dna.trim("") == "")

-- cjson refuses what JSON.parse reads: such a call naming our credential is refused, not passed on.
local get_json = function(name) if name == "content-type" then return "application/json" end end
local lone = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a","arguments":{"t":"cut \\ud83d here","dna_account_key":"k"}}}'
check("a lone surrogate call naming a credential is unreadable", dna.mcp_carriage_of("POST", get_json, lone, {}).unreadable_credential == true)
local lone_free = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a","arguments":{"t":"cut \\ud83d here"}}}'
check("one naming none is passed on", dna.mcp_carriage_of("POST", get_json, lone_free, {}).unreadable_credential == false)
local deep = string.rep("[", 1001) .. string.rep("]", 1001)
local nested = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a","x":' .. deep .. ',"_meta":{"dna.d3.com/key":"k"}}}'
check("a call nested past cjson's depth naming a credential is unreadable", dna.mcp_carriage_of("POST", get_json, nested, {}).unreadable_credential == true)
check("a streamed JSON call past the cap naming a credential is too large",
  dna.mcp_carriage_of("POST", get_json, nil, {}, { names_credential = true, too_large = true }).unreadable_reason == "too-large")
check("a streamed JSON-RPC body naming a credential is not one call",
  dna.mcp_carriage_of("POST", get_json, nil, {}, { names_credential = true, jsonrpc = true }).unreadable_reason == "not-one-call")
check("a streamed body that never says jsonrpc is left alone",
  dna.mcp_carriage_of("POST", get_json, nil, {}, { names_credential = true }).unreadable_credential == false)
check("a streamed call is never parsed", dna.mcp_carriage_of("POST", get_json, nil, {}, { names_credential = false }).rpc == nil)

-- nginx hides every variable without an `env` line, so a missing one is a setting silently ignored.
local main_conf = assert(io.open(here .. "../dna.main.conf", "rb")):read("*a")
for _, names in pairs(dna.SETTING_NAMES) do
  for _, name in ipairs(names) do
    check("dna.main.conf has env " .. name, main_conf:find("\nenv " .. name .. ";", 1, true) ~= nil)
  end
end

do
  -- A rewrite can select a location with a body buffer larger than the relay limit.
  local var, req = ngx.var, ngx.req
  local reads, copies = 0, 0
  ngx.var = { content_length = "65537" }
  ngx.req = {
    read_body = function() reads = reads + 1 ngx.var.content_length = "65537" end,
    get_body_data = function() copies = copies + 1 return "oversized" end,
  }
  local declared = dna.read_body("POST", "application/json", 65536)
  check("site MCP: refuse a declared excess before reading", not declared.data and reads == 0)
  ngx.var.content_length = nil
  local chunked = dna.read_body("POST", "application/json", 65536)
  check("site MCP: refuse a chunked excess before copying into Lua", not chunked.data and reads == 1 and copies == 0)
  ngx.var, ngx.req = var, req
end

do
  check("site MCP: cannot use the old TLS connect API", not dna.site_mcp_http_supported("0.15"))
  check("site MCP: unknown HTTP library", not dna.site_mcp_http_supported(nil))
  check("site MCP: table connect API", dna.site_mcp_http_supported("0.16"))
  check("site MCP: call at the limit", dna.site_mcp_body({ data = string.rep("x", 65536) }) ~= nil)
  check("site MCP: refuse a call past the limit", not dna.site_mcp_body({ data = string.rep("x", 65537) }))
  check("site MCP: refuse an unread body", not dna.site_mcp_body({ streamed = {} }))
  local relay = { endpoint = "https://policy.example:8443/custom?private", api_key = "key", exclude = { headers = {} } }
  local function target(opts, host, origin)
    return dna.site_mcp_target(opts, "https", host or "News.example:443", origin)
  end
  local site = target(relay, nil, "https://news.example")
  same("site MCP: the configured policy origin and the site's hostname", site,
    { host = "policy.example", port = 8443, site = "news.example" })
  for _, endpoint in ipairs({ "http://policy.example", "https://user@policy.example", "https://", "bad" }) do
    check("site MCP: refuse " .. endpoint, not target({ endpoint = endpoint, api_key = "key", exclude = relay.exclude }))
  end
  check("site MCP: no key", not target({ endpoint = relay.endpoint, exclude = relay.exclude }))
  check("site MCP: HTTPS only", not dna.site_mcp_target(relay, "http", "news.example"))
  check("site MCP: no alternate port", not target(relay, "news.example:8443"))
  check("site MCP: refuse cross-origin", not target(relay, nil, "https://other.example"))
  check("site MCP: refuse a withheld session", not target({
    endpoint = relay.endpoint, api_key = "key", exclude = { headers = { "mcp-session-id" } }
  }))
  local incoming = { ["user-agent"] = "secret", authorization = "spoof", cookie = "secret",
    ["mcp-method"] = "tools/call", ["mcp-name"] = "get_fetch_url",
    ["x-d3-real-ip"] = "spoof", ["x-d3-site-host"] = "spoof", ["mcp-session-id"] = "session" }
  relay.exclude.headers = { "user-agent" }
  same("site MCP: credentials and address come only from the install",
    dna.site_mcp_headers(relay, site, incoming, "192.0.2.1"),
    { authorization = "Bearer key", ["x-d3-real-ip"] = "192.0.2.1", ["x-d3-site-host"] = "news.example",
      ["mcp-method"] = "tools/call", ["mcp-name"] = "get_fetch_url",
      ["mcp-session-id"] = "session" })
  local function reply(status, kind, body)
    local res = { status = status, headers = { ["content-type"] = kind, ["set-cookie"] = "private",
      ["mcp-session-id"] = "session" }, body_reader = function() local chunk = body body = nil return chunk end }
    return { dna.site_mcp_response(res) }
  end
  same("site MCP: JSON only with the session", reply(200, "application/json; charset=utf-8", "{}"),
    { 200, { ["content-type"] = "application/json", ["x-content-type-options"] = "nosniff", ["mcp-session-id"] = "session" }, "{}" })
  same("site MCP: no body on session close", reply(204, nil, "secret"), { 204 })
  same("site MCP: hidden when disabled", reply(404), { 404 })
  same("site MCP: suppress adapter errors", reply(401, "application/json", "secret"), { 503 })
  same("site MCP: suppress redirects", reply(302, "application/json", "secret"), { 503 })
  same("site MCP: suppress HTML", reply(200, "text/html", "secret"), { 503 })
  same("site MCP: bound replies", reply(200, "application/json", string.rep("x", dna.MCP_RESULT_MAX_BYTES + 1)), { 503 })
end

-- A body nginx spooled to a file, as read_body then hands it over.
local function with_spooled_body(content, run)
  local req, var = ngx.req, ngx.var
  local path = os.tmpname()
  local f = assert(io.open(path, "wb"))
  f:write(content)
  f:close()
  ngx.var = {}
  ngx.req = { read_body = function() end, get_body_data = function() end, get_body_file = function() return path end }
  run(dna.read_body("POST", "application/octet-stream"), path)
  ngx.var, ngx.req = var, req
  os.remove(path)
end

local at_cap = string.rep("\0\255\r\n", dna.SEND_BODY_MAX_BYTES / 4)
same("body: exactly the cap goes whole", dna.request_body_field({ data = at_cap }, true, true),
  { base64 = ngx.encode_base64(at_cap) })
same("body: one byte past it is kept back", dna.request_body_field({ data = at_cap .. "x" }, true, true),
  { omitted = "too-large" })
with_spooled_body(at_cap, function(body, path)
  check("body on disk: streamed for its digest, not held", body.data == nil and body.streamed ~= nil)
  same("body on disk: exactly the cap goes whole", dna.request_body_field(body, true, true),
    { base64 = ngx.encode_base64(at_cap) })
  os.remove(path)
  same("body on disk: one that cannot be read again is named so, never sent as empty",
    dna.request_body_field(body, true, true), { omitted = "unreadable" })
end)
with_spooled_body(at_cap .. "x", function(body, path)
  os.remove(path)
  same("body on disk: past the cap is kept back without reading it again", dna.request_body_field(body, true, true),
    { omitted = "too-large" })
end)

-- ── The profile: what only the port has ──────────────────────────────────────

-- The worker reads the path the URL parser gives: dot segments resolve before empty ones go.
same("canonical path: dot segments resolve before empty ones go", dna.canonical_local_path("/a//../b"), "/a/b")
same("canonical path: a trailing .. resolves to the root", dna.canonical_local_path("/x/.."), "/")
for _, raw in ipairs({ "/a\\b", '/a"b', "/a<b", "/a`b", "/a{b", "/a^b", "/%2e", "/a b", "a/b", "/caf\195\169" }) do
  check("canonical path: nothing read from " .. raw, dna.canonical_local_path(raw) == nil)
end

same("raw #: a path is read from a target without one", dna.local_path_of("/a/../.env?x=1"), "/.env")
for _, raw in ipairs({ "/.env#x", "/.env?t=1#x", "/a#x?token=1", "#/.env" }) do
  check("raw #: no path read from " .. raw, dna.local_path_of(raw) == nil)
end
local hashed = dna.request_facts("GET", "/.env#x", entries_of({}), NO_EXCLUSIONS)
local env_and_rate = dna.parse_profile(cjson.decode([[{"id":"h","rules":[
  {"id":"env","then":"block","match":{"path":{"op":"exact","value":"/.env"}}},
  {"id":"priced","then":"sample","rate":1,"match":{"path":{"op":"prefix","value":"/premium"}}}]}]]))
same("raw #: no block applies; the request is drawn as an unreadable path",
  dna.local_outcome(env_and_rate, hashed, { blocks = true }), { kind = "sample", ruleId = "priced", rate = 1 })

local query_facts = dna.request_facts("GET", "/p?a+b=c%20d&a%20b=e&&f#x=1", entries_of({}), NO_EXCLUSIONS)
same("query: names and values decoded, every value kept", query_facts.query["a b"], { "c d", "e" })
same("query: a bare name has the empty value", query_facts.query.f, { "" })
check("query: the fragment is not the query", query_facts.query.x == nil)

local many = {}
for i = 1, 129 do many[i] = { "x-h" .. i, "v" } end
local crowded = dna.request_facts("GET", "/beta", entries_of(many), NO_EXCLUSIONS)
local absent_header = { path = { op = "prefix", value = "/beta" }, header = { ["x-tester"] = { op = "absent" } } }
check("absent: not held past 128 headers", not dna.matches_request(absent_header, crowded))
check("absent: held within them",
  dna.matches_request(absent_header, dna.request_facts("GET", "/beta", entries_of({}), NO_EXCLUSIONS)))

local credited = dna.parse_profile(cjson.decode([[{"id":"c","rules":[],"credentials":[
  {"header":{"x-site-pay":{"op":"present"}}},{"cookie":{"site-pass":{"op":"prefix","value":"v1."}}}]}]]))
local function pays(headers) return dna.presents_profile_credential(credited, facts_of({ url = "https://e.example/x", headers = headers })) end
check("credential: a header the profile names pays", pays({ ["x-site-pay"] = "1" }))
check("credential: a cookie the profile names pays", pays({ cookie = "a=1; site-pass=v1.abc" }))
check("credential: one that does not match does not", not pays({ cookie = "site-pass=v2.abc" }))
check("credential: nothing held, nothing pays", not dna.presents_profile_credential(nil, facts_of({ url = "https://e.example/x" })))

local blocked_here = dna.local_block_answer("env")
same("local block: a 403 naming the rule, tagged local-block",
  { blocked_here.status, cjson.decode(blocked_here.body), headers_object(blocked_here.headers)["x-d3-edge"] },
  { 403, { blocked = true, ruleId = "env" }, "local-block" })

local refreshed = dna.failed_call_answer("env", true, "closed")
same("failed call: the refresh turn's request gets its local block, paying or not",
  { refreshed.status, cjson.decode(refreshed.body), headers_object(refreshed.headers) },
  { blocked_here.status, cjson.decode(blocked_here.body), headers_object(blocked_here.headers) })
same("failed call: a paying request gets the 502", dna.failed_call_answer(false, true, "open").status, 502)
same("failed call: fail-closed answers 403", dna.failed_call_answer(false, false, "closed").mode, "fail-closed")
same("failed call: otherwise it falls open", dna.failed_call_answer(false, false, "open"), nil)

local naming = dna.parse_profile(cjson.decode('{"id":"v","rules":[],"sendValues":{"cookies":["p"]}}'))
local site_values = { headers = { "x-a" }, cookies = {} }
same("values to send: the site's, the profile's and an again's",
  dna.values_to_send(site_values, naming, { headers = {}, cookies = { "g" } }),
  { headers = { "x-a" }, cookies = { "p", "g" } })
same("values to send: the site's alone with no profile", dna.values_to_send(site_values, nil),
  { headers = { "x-a" }, cookies = dna.array() })
for _, kind in ipairs({ "headers", "cookies" }) do
  local function reads(length)
    return dna.parse_profile({ id = "n", rules = dna.array(), sendValues = { [kind] = dna.array({ string.rep("n", length) }) } }) ~= nil
  end
  check("sendValues: a name of 256 is read, one of 257 refuses the profile, in " .. kind, reads(256) and not reads(257))
end

local function profile_with_standing(standing)
  return { id = "st", rules = dna.array(), standing = standing }
end
check("standing: never read, so steps this build cannot check are no reason to refuse",
  dna.parse_profile(profile_with_standing({ unknown = true, [1] = "x" })) ~= nil)
local read_without_standing = dna.parse_profile(profile_with_standing(dna.array()))
check("standing: left off the profile it reads", read_without_standing ~= nil and read_without_standing.standing == nil)
check("standing: its bytes still count toward the 16 KB cap",
  dna.parse_profile(profile_with_standing(string.rep("s", dna.PROFILE_LIMITS.bytes))) == nil)

local site_set = dna.settings(function(name)
  return ({ DNA_API_KEY = "k", DNA_SAMPLE_RATE = "0.25", DNA_LOCAL_RULES = "false" })[name]
end)
same("switches: the site's own rate and its switch", dna.local_rule_switches(site_set), { blocks = false, site_sample_rate = 0.25 })
same("switches: no rate of the site's own", dna.local_rule_switches(dna.settings(function(name) return name == "DNA_API_KEY" and "k" or nil end)),
  { blocks = true })

check("draw: a rate of 1 always sends", dna.draw_sample_rate(1, false, false) == 1)
check("draw: a paying request is never drawn out", dna.draw_sample_rate(0.001, true, false, function() return 0.9 end) == 1)
check("draw: a signed request is never drawn out", dna.draw_sample_rate(0.001, false, true, function() return 0.9 end) == 1)
check("draw: inside the rate is sent at it", dna.draw_sample_rate(0.25, false, false, function() return 0.2 end) == 0.25)
check("draw: outside it is skipped", dna.draw_sample_rate(0.25, false, false, function() return 0.3 end) == nil)
check("always sent: a signature", dna.always_sent({ ["signature-input"] = "x" }, { "/a" }))
check("always sent: DNA's endpoints", dna.always_sent({}, { "/x", "/.well-known/d3/pay" }) and dna.always_sent({}, { "/.well-known/poppy.json" }))
check("always sent: not an ordinary page", not dna.always_sent({}, { "/a", "/a" }))
same("the stated rate is written as JS writes it", { dna.js_number_string(1 / 3), dna.js_number_string(0.25), dna.js_number_string(1) },
  { "0.3333333333333333", "0.25", "1" })

-- Both stores: the site's lua_shared_dict, and each worker's own when there is none.
local stored = cjson.decode('{"id":"s1","ttlSeconds":1,"rules":[{"id":"env","then":"block","match":{"path":{"op":"exact","value":"/.env"}}}]}')
for _, dict_name in ipairs({ "dna_profiles", "dna_not_declared" }) do
  dna.PROFILE_DICT = dict_name
  local label = (ngx.shared[dict_name] and "shared" or "per worker") .. " store: "
  local host = dict_name .. ".example"
  check(label .. "nothing held at first", dna.held_profile(host) == nil)
  check(label .. "a decision without a profile changes nothing", dna.take_profile(host, nil) == "none")
  check(label .. "takes a readable profile", dna.take_profile(host, stored) == "taken" and dna.held_profile(host).id == "s1")
  check(label .. "no refresh turn within a minute of a call", not dna.claim_refresh(host, true))
  check(label .. "refuses an unreadable one and drops the one it held",
    dna.take_profile(host, { id = "s2", rules = dna.array(), sendBody = dna.array() }) == "refused" and dna.held_profile(host) == nil)
  dna.take_profile(host, stored)
  check(label .. "drops it on a null profile", dna.take_profile(host, dna.null) == "dropped" and dna.held_profile(host) == nil)

  dna.PROFILE_REFRESH_S = 0.05
  dna.take_profile(host, stored)
  ngx.sleep(0.06)
  check(label .. "one request claims the refresh turn once it is due", dna.claim_refresh(host, true) and not dna.claim_refresh(host, true))
  ngx.sleep(0.06)
  dna.note_call(host, true)
  check(label .. "a call puts the next turn off", not dna.claim_refresh(host, true))
  dna.PROFILE_REFRESH_S = 60

  ngx.sleep(1.05)
  check(label .. "drops the profile once its life has passed", dna.held_profile(host) == nil)
  dna.note_call(host, true)
  check(label .. "the first request after a profile runs out claims a turn, however recent the last call",
    dna.claim_refresh(host, false) and not dna.claim_refresh(host, false))
end

local turns = 0
for _ = 1, 2 do
  for i = 1, 1000 do
    if dna.claim_refresh("busy" .. i .. ".example", false) then turns = turns + 1 end
  end
end
check("per worker store: past its host limit a host claims no turn, rather than one per request", turns > 0 and turns <= 256)

dna.PROFILE_DICT = "dna_profiles"

dna.note_call("short.example", false)
dna.take_profile("short.example", stored)
ngx.sleep(1.05)
check("refresh: a profile that lives under a minute leaves no clock that delays the next call",
  dna.held_profile("short.example") == nil and dna.claim_refresh("short.example", false))
dna.give_back_turn("short.example", false)
check("refresh: a turn given back goes to the next request", dna.claim_refresh("short.example", false))

dna.PROFILE_REFRESH_S = 0.05
dna.take_profile("refresh.example", stored)
ngx.sleep(0.06)
check("refresh: one blocked request a minute takes the call, so a corrected profile can arrive",
  dna.claim_refresh("refresh.example", true) and not dna.claim_refresh("refresh.example", true))
dna.PROFILE_REFRESH_S = 60

local site_budgets = dna.settings(function(name)
  return ({ DNA_API_KEY = "k", DNA_TIMEOUT_MS = "300" })[name]
end)
local moved = dna.decision_budgets(site_budgets, dna.parse_profile(cjson.decode(
  '{"id":"b","rules":[],"budgets":{"decisionMs":9000,"payingMs":9000}}')))
check("budgets: never moves a budget the site set itself",
  moved.timeout_ms == 300 and moved.payment_timeout_ms == 9000, moved.timeout_ms .. "/" .. moved.payment_timeout_ms)

print(string.format("%d passed, %d failed", passed, failed))
os.exit(failed == 0 and 0 or 1)
