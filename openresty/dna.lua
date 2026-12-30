-- dna.lua: the DNA wire contract for OpenResty, ported from
-- @d3-inc/d3-dna-protocol. The phase scripts beside it load it, and
-- test/unit.lua checks each function against the package's own answers
-- (test/parity.json), so the TS function named above each one is the spec.
-- OpenResty bundles these, so a build without one fails the load and dna_access.lua takes over.
local cjson    = require "cjson.safe"
local lrucache = require "resty.lrucache"
local sha256   = require "resty.sha256"
local random   = require "resty.random"

-- Installed apart from OpenResty, so the one most often missing: without it the
-- module still loads, and each call fails as one DNA never answered.
local http_loaded, http = pcall(require, "resty.http")
if not http_loaded then
  ngx.log(ngx.ERR, "dna: lua-resty-http cannot load, so every decision call fails: ", http)
  http = nil
end

local M = {}

-- An instance of our own, so the site's other Lua keeps cjson's defaults.
local json = cjson.new()
json.decode_array_with_array_mt(true)
local NULL, ARRAY_MT = json.null, json.array_mt
M.null = NULL

-- Revisions (extract.ts ADAPTER_SET, forwarding.constants.ts).
M.ADAPTER_SET            = 3
M.FORWARDED_HEADER_SET   = 2
local FORWARDS_ALL_SINCE = 2
local CARRIES_MCP_SINCE  = 3

local FORWARDED_MAX_COOKIES      = 256
local FORWARDED_MAX_NAMES        = 128
local FORWARDED_VALUE_MAX_LENGTH = 2048
local FORWARDED_MAX_TOTAL_LENGTH = 16384
local MAX_DEBUG_HEADERS          = 64
local MAX_DEBUG_HEADER_LENGTH    = 2048
M.MCP_BODY_MAX_BYTES             = 1048576
M.MCP_RESULT_MAX_BYTES           = 4 * 1048576
local MCP_METHOD_MAX_LENGTH      = 128
local MCP_NAME_MAX_LENGTH        = 256
local MCP_KEY_ARGUMENT_MEMORY_S  = 300
local MCP_KEY_ARGUMENT_MAX_HOSTS = 10000

M.DEFAULT_ENDPOINT           = "https://edge-api.d3.com/v1/decision"
M.DEFAULT_TIMEOUT_MS         = 5000
M.DEFAULT_PAYMENT_TIMEOUT_MS = 15000

local PAY_SESSION_COOKIE  = "__Host-d3pay"
local PAY_SESSION_HEADER  = "d3pay-session"
local PERSON_PASS_COOKIE  = "__Host-d3person"
local PERSON_PASS_HEADER  = "d3pay-person"
local COOKIE_TOKEN_MAX    = 4096
local VISITOR_ID_ZONE_COOKIE = "__Secure-d3visitor"
local VISITOR_ID_HOST_COOKIE = "__Host-d3visitor"
local PAY_HANDOFF_PARAM   = "d3pay_handoff"
local MCP_DNA_KEY_HEADER  = "mcp-param-dna-key"
local MCP_KEY_ARGUMENT    = "dna_account_key"
local MCP_X402_META       = "x402/payment"
local MCP_DNA_KEY_META    = "dna.d3.com/key"
local ACME_PREFIX         = "/.well-known/acme-challenge/"

M.FORWARDED_HEADERS = {
  "signature", "signature-input", "signature-agent", "user-agent", "content-digest", "accept",
  "sec-fetch-mode", "sec-fetch-dest", "upgrade-insecure-requests",
  "sec-ch-ua", "sec-ch-ua-platform", "sec-ch-ua-mobile", "accept-language",
  "sec-purpose", "x-purpose", "purpose",
  "x-scitt-receipt", "x-ans-status-token", "dpop",
  "payment-signature", "x-payment", "payment-authorization",
}

M.HEADER_LENGTH_CAPS = {
  ["x-scitt-receipt"] = 1398104, ["x-ans-status-token"] = 1398104, ["dpop"] = 8192,
  ["accept"] = 256,
  ["sec-fetch-mode"] = 32, ["sec-fetch-dest"] = 32, ["upgrade-insecure-requests"] = 32,
  ["sec-ch-ua"] = 256, ["sec-ch-ua-platform"] = 256, ["sec-ch-ua-mobile"] = 256, ["accept-language"] = 256,
  ["payment-signature"] = 4096, ["x-payment"] = 4096, ["payment-authorization"] = 4096,
  [PAY_SESSION_HEADER] = COOKIE_TOKEN_MAX,
}

M.NEVER_FORWARDED_HEADERS = {
  "connection", "transfer-encoding", "content-length", "host", "authorization", "proxy-authorization",
  "cookie", MCP_DNA_KEY_HEADER, "x-vercel-oidc-token",
  "cf-access-jwt-assertion", "cf-access-client-id", "cf-access-client-secret",
}

-- Presenting one of these under its cap is a payment, and buys the payment budget.
local PAYMENT_HEADER_CAPS = {
  ["payment-signature"] = 4096, ["x-payment"] = 4096, ["payment-authorization"] = 4096,
  [PAY_SESSION_HEADER] = COOKIE_TOKEN_MAX,
}

-- Never to the origin (payment-header.ts ORIGIN_STRIPPED_HEADERS).
M.ORIGIN_STRIPPED_HEADERS = {
  "payment-signature", "x-payment", "payment-authorization", PAY_SESSION_HEADER,
  PERSON_PASS_HEADER, MCP_DNA_KEY_HEADER,
}

M.MCP_KEY_ARGUMENT_SCHEMA = {
  type = "string",
  description = "A DNA account key that pays for this call. Leave it out to be told how to pay.",
  ["x-mcp-header"] = "Dna-Key",
}

local function set_of(list)
  local set = {}
  for _, v in ipairs(list) do set[v] = true end
  return set
end

local NEVER_FORWARDED = set_of(M.NEVER_FORWARDED_HEADERS)
local OWN_COOKIES     = set_of({ PAY_SESSION_COOKIE, PERSON_PASS_COOKIE })
-- namespace.ts: ours on a site. The lowercase letter keeps out our own apps'
-- `__Host-d3_*` and `__Secure-d3-*` cookies, which no adapter should touch.
local RESERVED_COOKIES = set_of({
  PAY_SESSION_COOKIE, PERSON_PASS_COOKIE, VISITOR_ID_ZONE_COOKIE, VISITOR_ID_HOST_COOKIE,
})
local NAMESPACE_MAX_COOKIES = 8
local NAMESPACE_MAX_TOTAL_LENGTH = 4096
local NAMESPACE_NAME_MAX_LENGTH = 256

local function is_namespace_cookie(name)
  if name == nil then return false end

  local next_char
  if string.sub(name, 1, 9) == "__Host-d3" then
    next_char = string.sub(name, 10, 10)
  elseif string.sub(name, 1, 11) == "__Secure-d3" then
    next_char = string.sub(name, 12, 12)
  else
    return false
  end

  return string.match(next_char, "^[a-z]$") ~= nil
end

local function is_namespace_param(name)
  return name ~= nil and string.sub(name, 1, 6) == "d3pay_"
end

local function array(t) return setmetatable(t or {}, ARRAY_MT) end
local function is_array(v) return type(v) == "table" and getmetatable(v) == ARRAY_MT end
local function is_record(v) return type(v) == "table" and getmetatable(v) ~= ARRAY_MT and v ~= NULL end
local function string_or_nil(v) if type(v) == "string" and #v > 0 then return v end end

-- By position, not a pattern: `^%s*(.-)%s*$` backtracks quadratically, and a
-- visitor's cookie name padded with spaces would stall the worker.
local function trim(s)
  local from = string.find(s, "%S")
  if from == nil then return "" end
  local to = #s
  while to > from and string.find(string.sub(s, to, to), "^%s$") do to = to - 1 end
  return string.sub(s, from, to)
end

M.trim = trim

local function copy(t)
  local out = {}
  for k, v in pairs(t) do out[k] = v end
  return setmetatable(out, getmetatable(t))
end

local function count_keys(t)
  local n = 0
  for _ in pairs(t) do n = n + 1 end
  return n
end

-- string.gmatch skips the empty fields a split must keep.
local function split(s, sep)
  local out, from = {}, 1
  while true do
    local at = string.find(s, sep, from, true)
    if at == nil then
      out[#out + 1] = string.sub(s, from)
      return out
    end

    out[#out + 1] = string.sub(s, from, at - 1)
    from = at + #sep
  end
end

local function contains(list, value)
  for _, v in ipairs(list) do if v == value then return true end end
  return false
end

-- ── JSON out ─────────────────────────────────────────────────────────────────
-- cjson writes at most 16 significant digits, so 0.30000000000000004 would reach
-- the origin as 0.3. This writes the shortest form that reads back exactly.

local ESCAPES = { ['"'] = '\\"', ["\\"] = "\\\\", ["\b"] = "\\b", ["\f"] = "\\f", ["\n"] = "\\n", ["\r"] = "\\r", ["\t"] = "\\t" }

local function encode_string(s)
  return '"' .. string.gsub(s, '[%z\1-\31"\\]', function(c)
    return ESCAPES[c] or string.format("\\u%04x", string.byte(c))
  end) .. '"'
end

-- Number.prototype.toString: the fewest digits that read back as n, laid out as JS lays them out.
local function js_number_string(n)
  if n == 0 then return "0" end
  if n == math.floor(n) and math.abs(n) <= 2 ^ 53 then return string.format("%.0f", n) end

  local sign, digits, exponent = "", nil, nil
  for precision = 1, 17 do
    local s = string.format("%." .. (precision - 1) .. "e", n)
    if tonumber(s) == n then
      local minus, lead, rest, e = string.match(s, "^(-?)(%d)%.?(%d*)e([-+]%d+)$")
      sign, digits, exponent = minus, lead .. rest, tonumber(e) + 1
      break
    end
  end

  local k = #digits
  if exponent >= k and exponent <= 21 then return sign .. digits .. string.rep("0", exponent - k) end
  if exponent > 0 and exponent <= 21 then
    return sign .. string.sub(digits, 1, exponent) .. "." .. string.sub(digits, exponent + 1)
  end
  if exponent > -6 and exponent <= 0 then return sign .. "0." .. string.rep("0", -exponent) .. digits end

  local e = exponent - 1
  local mantissa = k == 1 and digits or (string.sub(digits, 1, 1) .. "." .. string.sub(digits, 2))
  return sign .. mantissa .. "e" .. (e >= 0 and "+" or "-") .. math.abs(e)
end

M.js_number_string = js_number_string

local function encode_number(n)
  if n ~= n or n == math.huge or n == -math.huge then return "null" end
  return js_number_string(n)
end

local encode

local function encode_value(v)
  local kind = type(v)
  if v == NULL or v == nil then return "null" end
  if kind == "string" then return encode_string(v) end
  if kind == "number" then return encode_number(v) end
  if kind == "boolean" then return v and "true" or "false" end
  if kind == "table" then return encode(v) end
  error("dna: cannot encode a " .. kind)
end

-- Keys sorted, so the same table always encodes to the same bytes.
encode = function(t)
  if is_array(t) then
    local parts = {}
    for i = 1, #t do parts[i] = encode_value(t[i]) end
    return "[" .. table.concat(parts, ",") .. "]"
  end

  local keys = {}
  for k in pairs(t) do keys[#keys + 1] = tostring(k) end
  table.sort(keys)
  local parts = {}
  for i, k in ipairs(keys) do parts[i] = encode_string(k) .. ":" .. encode_value(t[k]) end
  return "{" .. table.concat(parts, ",") .. "}"
end

M.json_encode = encode_value
M.is_record = is_record

-- A UTF-8 byte order mark, which TextDecoder drops before JSON.parse reads.
function M.json_decode(s)
  if string.sub(s, 1, 3) == "\239\187\191" then s = string.sub(s, 4) end
  return json.decode(s)
end

M.array = array

-- ── Settings (adapter-settings.ts) ───────────────────────────────────────────

M.SETTING_NAMES = {
  api_key            = { "DNA_API_KEY", "POLICY_ADAPTER_KEY", "POLICY_SHARED_SECRET" },
  endpoint           = { "DNA_ENDPOINT", "POLICY_WORKER_URL" },
  enabled            = { "DNA_ENABLED" },
  fail_mode          = { "DNA_FAIL_MODE", "FAIL_MODE" },
  timeout_ms         = { "DNA_TIMEOUT_MS", "POLICY_TIMEOUT_MS" },
  payment_timeout_ms = { "DNA_PAYMENT_TIMEOUT_MS", "POLICY_PAYMENT_TIMEOUT_MS" },
  debug              = { "DNA_DEBUG_LOG_RAW_PAYLOAD", "DEBUG_LOG_RAW_PAYLOAD" },
  exclude_headers    = { "DNA_EXCLUDE_HEADERS" },
  exclude_cookies    = { "DNA_EXCLUDE_COOKIES" },
  sample_rate        = { "DNA_SAMPLE_RATE" },
  local_rules        = { "DNA_LOCAL_RULES" },
  send_body          = { "DNA_SEND_BODY" },
  send_headers       = { "DNA_SEND_HEADERS" },
  send_cookies       = { "DNA_SEND_COOKIES" },
  relay              = { "DNA_RELAY" },
  relay_carry        = { "DNA_RELAY_CARRY" },
}

local function first_setting(getenv, names, counts_empty)
  for _, name in ipairs(names) do
    local value = getenv(name)
    if value ~= nil and (counts_empty or value ~= "") then return name, value end
  end
end

local function positive_number(raw, fallback)
  local n = tonumber(raw)
  if n ~= nil and n == n and n > 0 and n < math.huge then return n end
  return fallback
end

-- parseExclusionList: names, trimmed, blanks and repeats dropped, never capped.
function M.parse_exclusion_list(raw, lowercase)
  local names, seen = array(), {}
  for _, part in ipairs(split(raw or "", ",")) do
    local name = trim(part)
    if lowercase then name = string.lower(name) end
    if #name > 0 and not seen[name] then
      seen[name] = true
      names[#names + 1] = name
    end
  end

  return names
end

-- sampleRate: 1/n, at most 1/1000. An unusable rate sends everything: a typo must not silently drop traffic.
local function sample_rate_setting(raw)
  local n = tonumber(raw)
  if n == nil or n ~= n or n <= 0 or n > 1 then return 1 end
  return 1 / math.min(math.floor(1 / n + 0.5), 1000)
end

local function is_switched_off(value)
  return value ~= nil and string.lower(trim(value)) == "false"
end

-- dnaEndpoint: DNA_ENABLED=false, an empty endpoint, or no DNA_API_KEY is off.
function M.dna_endpoint(endpoint, has_dna_api_key, enabled)
  if is_switched_off(enabled) then return nil end
  if endpoint ~= nil then
    if endpoint == "" then return nil end
    return endpoint
  end

  return has_dna_api_key and M.DEFAULT_ENDPOINT or nil
end

-- readAdapterSettings.
function M.settings(getenv)
  local names = M.SETTING_NAMES
  local read = function(list) return select(2, first_setting(getenv, list, false)) end
  local _, endpoint = first_setting(getenv, names.endpoint, true)
  local key_name, api_key = first_setting(getenv, names.api_key, false)
  -- A host's own DEBUG_LOG_RAW_PAYLOAD would forward every header to us, so that
  -- generic name counts only on an install still using POLICY_WORKER_URL.
  local debug_names = getenv("POLICY_WORKER_URL") ~= nil and names.debug or { "DNA_DEBUG_LOG_RAW_PAYLOAD" }

  return {
    endpoint = M.dna_endpoint(endpoint, key_name == "DNA_API_KEY", read(names.enabled)),
    api_key = api_key,
    fail_mode = read(names.fail_mode) == "closed" and "closed" or "open",
    timeout_ms = positive_number(read(names.timeout_ms), M.DEFAULT_TIMEOUT_MS),
    payment_timeout_ms = positive_number(read(names.payment_timeout_ms), M.DEFAULT_PAYMENT_TIMEOUT_MS),
    debug_log_raw_payload = read(debug_names) == "true",
    exclude = {
      headers = M.parse_exclusion_list(read(names.exclude_headers), true),
      cookies = M.parse_exclusion_list(read(names.exclude_cookies), false),
    },
    sample_rate = sample_rate_setting(read(names.sample_rate)),
    local_rules = not is_switched_off(read(names.local_rules)),
    send_body = not is_switched_off(read(names.send_body)),
    send_values = {
      headers = M.parse_exclusion_list(read(names.send_headers), true),
      cookies = M.parse_exclusion_list(read(names.send_cookies), false),
    },
    relay = not is_switched_off(read(names.relay)),
    relay_carry = read(names.relay_carry) == "true",
    chosen_by_site = {
      timeout_ms = read(names.timeout_ms) ~= nil,
      payment_timeout_ms = read(names.payment_timeout_ms) ~= nil,
      sample_rate = read(names.sample_rate) ~= nil,
    },
  }
end

-- exclusionOverflowWarning: what to tell a site whose list is longer than DNA is sent.
function M.exclusion_overflow_warning(exclude)
  local lines = {}
  for _, kind in ipairs({ "headers", "cookies" }) do
    local n = #exclude[kind]
    if n > FORWARDED_MAX_NAMES then
      lines[#lines + 1] = string.format(
        "DNA_EXCLUDE_%s lists %d names, past the %d DNA is sent: it reads any %s a request lacks as kept back, and skips the rules that check one",
        string.upper(kind), n, FORWARDED_MAX_NAMES, kind == "headers" and "header" or "cookie")
    end
  end
  if #lines == 0 then return nil end
  return table.concat(lines, "; ")
end

local cached

-- The environment is fixed for a worker's life, so read it, and warn about it, once per worker.
function M.cached_settings(getenv)
  if cached == nil then
    cached = M.settings(getenv)
    local overflow = M.exclusion_overflow_warning(cached.exclude)
    if overflow ~= nil then ngx.log(ngx.ERR, "dna: ", overflow) end
  end
  return cached
end

-- ── Cookies and our URL params (pay-session.ts) ──────────────────────────────

local function cookie_name(pair)
  local eq = string.find(pair, "=", 1, true)
  return trim(eq and string.sub(pair, 1, eq - 1) or pair)
end

-- cookiesOf: every cookie as { name, value }, in order.
function M.cookies_of(header)
  local out = array()
  if header == nil or header == "" then return out end
  for _, pair in ipairs(split(header, ";")) do
    local eq = string.find(pair, "=", 1, true)
    if eq ~= nil then
      local name = cookie_name(pair)
      if name ~= "" then out[#out + 1] = { name, trim(string.sub(pair, eq + 1)) } end
    end
  end

  return out
end

function M.read_cookie(header, name)
  if header == nil or header == "" then return nil end
  for _, pair in ipairs(split(header, ";")) do
    local eq = string.find(pair, "=", 1, true)
    if eq ~= nil and cookie_name(pair) == name then return trim(string.sub(pair, eq + 1)) end
  end
end

-- cookieHeaderWithout: the header without each cookie `drop` names, or nil when none is left. By name as read,
-- never a prefix, so `__Host-d3person =x` goes too.
function M.cookies_without(header, drop)
  local kept = {}
  for _, pair in ipairs(split(header, ";")) do
    local trimmed = trim(pair)
    if #trimmed > 0 and not drop(cookie_name(trimmed)) then kept[#kept + 1] = trimmed end
  end

  if #kept == 0 then return nil end
  return table.concat(kept, "; ")
end

function M.strip_own_cookies(header) return M.cookies_without(header, is_namespace_cookie) end

-- Whether the jar holds anything of ours, which is what makes a strip worth doing.
function M.holds_own_cookie(header)
  for _, pair in ipairs(split(header, ";")) do
    if is_namespace_cookie(cookie_name(trim(pair))) then return true end
  end
  return false
end

local function unescape(s)
  return ngx.unescape_uri((string.gsub(s, "%+", " ")))
end

-- splitHandoffToken: a 22-char id, a dot, a 43-char signature, base64url both.
local function is_handoff_token(token)
  local id, sig = string.match(token, "^([A-Za-z0-9_-]+)%.([A-Za-z0-9_-]+)$")
  return id ~= nil and #id == 22 and #sig == 43
end

-- handoffFromUrl, from the query string: the first d3pay_handoff, if well formed.
function M.handoff_from_args(args)
  if args == nil or args == "" then return nil end
  for _, pair in ipairs(split(args, "&")) do
    local eq = string.find(pair, "=", 1, true)
    local name = eq and string.sub(pair, 1, eq - 1) or pair
    if unescape(name) == PAY_HANDOFF_PARAM then
      local value = unescape(eq and string.sub(pair, eq + 1) or "")
      if is_handoff_token(value) then return value end
      return nil
    end
  end
end

-- stripPayParams: the URL without our params; the rest keep their order and escapes.
function M.strip_pay_params(url)
  local query = string.find(url, "?", 1, true)
  if query == nil then return url end

  local kept = {}
  for _, pair in ipairs(split(string.sub(url, query + 1), "&")) do
    if not is_namespace_param(unescape(split(pair, "=")[1])) then kept[#kept + 1] = pair end
  end

  if #kept == 0 then return string.sub(url, 1, query - 1) end
  return string.sub(url, 1, query) .. table.concat(kept, "&")
end

-- ── Held values (held-values.ts) ─────────────────────────────────────────────

local NO_VALUES = { headers = array(), cookies = array() }

local SECRET_WORDS = {
  "auth", "token", "secret", "key", "session", "cookie", "passw", "csrf", "xsrf", "jwt", "credential", "oidc", "nonce",
}

-- Secret-looking names whose value DNA itself verifies, or that hold no secret.
local ALWAYS_SENT = set_of({ "payment-authorization", "x-ans-status-token", "idempotency-key", "signature-key" })

-- isHeldHeader: a lowercase name that reads like a credential, so its value stays here until asked for by name.
local function is_held_header(name)
  if ALWAYS_SENT[name] or string.sub(name, 1, 4) == "sec-" then return false end
  for _, word in ipairs(SECRET_WORDS) do
    if string.find(name, word, 1, true) then return true end
  end
  return false
end

-- ── Forwarding (forward-all.ts, extract.ts) ──────────────────────────────────

-- Header pairs as fetch's Headers iterates them: lowercase, sorted, repeats joined.
function M.header_entries(raw)
  local names = {}
  for name in pairs(raw) do names[#names + 1] = string.lower(name) end
  table.sort(names)
  local out = {}
  for _, name in ipairs(names) do
    local value = raw[name]
    if type(value) == "table" then value = table.concat(value, name == "cookie" and "; " or ", ") end
    out[#out + 1] = { name, value }
  end

  return out
end

local function entry_lookup(entries)
  local by_name = {}
  for _, entry in ipairs(entries) do by_name[entry[1]] = entry[2] end
  return by_name
end

M.lookup = entry_lookup

local function drop(out, candidate)
  local list = candidate.kind == "header" and out.droppedHeaders or out.droppedCookies
  list[#list + 1] = candidate.name
end

-- withinTotal: each over-long value goes, then the longest until the rest fit.
-- Ties keep arrival order, as JS's stable sort does; table.sort is not stable.
local function within_total(pooled, out)
  local fitting = {}
  for _, candidate in ipairs(pooled) do
    if #candidate.value > FORWARDED_VALUE_MAX_LENGTH then drop(out, candidate) else fitting[#fitting + 1] = candidate end
  end

  local function size(c) return #c.name + #c.value end
  local total = 0
  for _, c in ipairs(fitting) do total = total + size(c) end
  if total <= FORWARDED_MAX_TOTAL_LENGTH then return fitting end

  local order = {}
  for i, c in ipairs(fitting) do order[i] = { c = c, i = i } end
  table.sort(order, function(a, b)
    local sa, sb = size(a.c), size(b.c)
    if sa ~= sb then return sa > sb end
    return a.i < b.i
  end)

  local dropped = {}
  for _, o in ipairs(order) do
    if total <= FORWARDED_MAX_TOTAL_LENGTH then break end
    dropped[o.c] = true
    total = total - size(o.c)
    drop(out, o.c)
  end

  local kept = {}
  for _, c in ipairs(fitting) do if not dropped[c] then kept[#kept + 1] = c end end
  return kept
end

-- The endpoint reads no longer name, and no rule can hold one, so it goes unnamed without a flag.
local function listable(names)
  local out = array()
  for _, name in ipairs(names) do
    if #name <= NAMESPACE_NAME_MAX_LENGTH then out[#out + 1] = name end
  end
  return out
end

local function with_listed_drops(out)
  local function capped(list)
    local first = array()
    for i = 1, math.min(#list, FORWARDED_MAX_NAMES) do first[i] = list[i] end
    return first
  end

  local held = { headers = listable(out.held.headers), cookies = listable(out.held.cookies) }
  out.droppedUnlisted = {
    headers = #out.droppedHeaders > FORWARDED_MAX_NAMES or #held.headers > FORWARDED_MAX_NAMES,
    cookies = #out.droppedCookies > FORWARDED_MAX_NAMES or #held.cookies > FORWARDED_MAX_NAMES,
  }
  out.held = { headers = capped(held.headers), cookies = capped(held.cookies) }
  out.droppedHeaders = capped(out.droppedHeaders)
  out.droppedCookies = capped(out.droppedCookies)
  return out
end

-- keepOurs: ours ride outside the shared caps, so a site's own cookies can
-- never crowd one out. The prefix is a label no browser enforces, though, so
-- the ones we set keep their place and the rest share a budget — dropped
-- unnamed past it, because a list of them would reach FORWARDED_MAX_NAMES and
-- the endpoint reads an overflowing list as its reason never to mint an id.
local function keep_ours(out, name, value, budget)
  if RESERVED_COOKIES[name] then
    if #value > FORWARDED_VALUE_MAX_LENGTH then
      out.droppedCookies[#out.droppedCookies + 1] = name
    else
      out.cookies[name] = value
    end
    return
  end

  if #name > NAMESPACE_NAME_MAX_LENGTH or budget.count >= NAMESPACE_MAX_COOKIES then return end

  local size = #name + #value
  if budget.length + size > NAMESPACE_MAX_TOTAL_LENGTH then return end

  budget.count = budget.count + 1
  budget.length = budget.length + size
  out.cookies[name] = value
end

-- forwardAll: every header and cookie but the never-sent, the excluded and our two cookies. A site's cookie, and
-- a header that reads like a credential, goes by name alone unless `send` names it.
function M.forward_all(entries, exclude, caps, send)
  local excluded_headers = set_of(exclude.headers)
  local excluded_cookies = set_of(exclude.cookies)
  local sent_headers = set_of((send or NO_VALUES).headers)
  local sent_cookies = set_of((send or NO_VALUES).cookies)
  local out = {
    headers = {}, cookies = {}, droppedHeaders = array(), droppedCookies = array(),
    held = { headers = array(), cookies = array() },
  }
  local pooled = {}

  for _, entry in ipairs(entries) do
    local name, value = entry[1], entry[2]
    if not NEVER_FORWARDED[name] and not excluded_headers[name] then
      local cap = caps[name]
      if cap ~= nil then
        if #value > cap then out.droppedHeaders[#out.droppedHeaders + 1] = name else out.headers[name] = value end
      elseif is_held_header(name) and not sent_headers[name] then
        out.held.headers[#out.held.headers + 1] = name
      else
        pooled[#pooled + 1] = { kind = "header", name = name, value = value }
      end
    end
  end

  -- The first of a repeated name, as readCookie and most servers read it.
  -- Ours ride outside the shared caps, so a site's own cookies can never crowd
  -- one out; see keep_ours for what the prefix costs.
  local seen, theirs = {}, 0
  local budget = { count = 0, length = 0 }
  for _, cookie in ipairs(M.cookies_of(entry_lookup(entries)["cookie"])) do
    local name, value = cookie[1], cookie[2]
    if not OWN_COOKIES[name] and not excluded_cookies[name] and not seen[name] then
      seen[name] = true
      if is_namespace_cookie(name) then
        keep_ours(out, name, value, budget)
      elseif not sent_cookies[name] then
        out.held.cookies[#out.held.cookies + 1] = name
      else
        theirs = theirs + 1
        if theirs > FORWARDED_MAX_COOKIES then
          out.droppedCookies[#out.droppedCookies + 1] = name
        else
          pooled[#pooled + 1] = { kind = "cookie", name = name, value = value }
        end
      end
    end
  end

  for _, c in ipairs(within_total(pooled, out)) do
    if c.kind == "header" then out.headers[c.name] = c.value else out.cookies[c.name] = c.value end
  end

  return with_listed_drops(out)
end

-- Below revision 2: the fixed list, each header under its cap.
local function allowlisted(by_name)
  local headers, dropped = {}, array()
  for _, name in ipairs(M.FORWARDED_HEADERS) do
    local value = by_name[name]
    if value ~= nil then
      local cap = M.HEADER_LENGTH_CAPS[name]
      if cap ~= nil and #value > cap then dropped[#dropped + 1] = name else headers[name] = value end
    end
  end

  return { headers = headers, cookies = {}, droppedHeaders = dropped, droppedCookies = array(), held = NO_VALUES,
           droppedUnlisted = { headers = false, cookies = false } }
end

-- withheldOf: the exclusions echoed, and each kind past its lists flagged.
function M.withheld_of(exclude, dropped_unlisted)
  local function first(list)
    local out = array()
    for i = 1, math.min(#list, FORWARDED_MAX_NAMES) do out[i] = list[i] end
    return out
  end

  local unlisted = {
    headers = dropped_unlisted.headers or #exclude.headers > FORWARDED_MAX_NAMES,
    cookies = dropped_unlisted.cookies or #exclude.cookies > FORWARDED_MAX_NAMES,
  }
  local out = {}
  if unlisted.headers or unlisted.cookies then out.droppedUnlisted = unlisted end
  if #exclude.headers > 0 or #exclude.cookies > 0 then
    out.excluded = { headers = first(exclude.headers), cookies = first(exclude.cookies) }
  end

  return out
end

-- debugHeadersOf: for the request record alone, under DNA_DEBUG_LOG_RAW_PAYLOAD.
function M.debug_headers_of(entries, excluded)
  local kept_back = set_of(excluded)
  local out, kept = {}, 0
  for _, entry in ipairs(entries) do
    if kept == MAX_DEBUG_HEADERS then break end
    local name, value = entry[1], entry[2]
    if not NEVER_FORWARDED[name] and not kept_back[name] and not is_held_header(name)
      and #value <= MAX_DEBUG_HEADER_LENGTH then
      out[name] = value
      kept = kept + 1
    end
  end

  return out
end

-- ── Payment presence (payment-header.ts) ─────────────────────────────────────

-- hasPaymentHeader over the visitor's headers: presence under the cap, never a decode.
function M.has_payment_header(by_name)
  for name, cap in pairs(PAYMENT_HEADER_CAPS) do
    local value = by_name[name]
    if value ~= nil and #value > 0 and #value <= cap then return true end
  end

  local session = M.read_cookie(by_name["cookie"], PAY_SESSION_COOKIE)
  return session ~= nil and #session > 0 and #session <= COOKIE_TOKEN_MAX
end

-- edgeRequestPresentsPayment: on the request, or lifted from an MCP call onto the payload.
function M.presents_payment(by_name, args, payload_headers)
  return M.has_payment_header(by_name) or M.handoff_from_args(args) ~= nil
    or M.has_payment_header(payload_headers)
end

function M.is_acme_challenge(path)
  return string.sub(path, 1, #ACME_PREFIX) == ACME_PREFIX
end

-- ── MCP (mcp.ts) ─────────────────────────────────────────────────────────────

local function media_type_of(content_type)
  return string.lower(trim(string.match(content_type or "", "^[^;]*")))
end

local function is_json_type(content_type)
  local kind = media_type_of(content_type)
  return kind == "application/json" or string.sub(kind, -5) == "+json"
end

M.is_json_type = is_json_type

-- readJsonRpcRequest: one call in a JSON POST body, else nil. `id` is nil when absent.
function M.read_json_rpc_request(method, content_type, body)
  if method ~= "POST" or not is_json_type(content_type) then return nil end
  if #body == 0 or #body > M.MCP_BODY_MAX_BYTES then return nil end

  local parsed = M.json_decode(body)
  if not is_record(parsed) or parsed.jsonrpc ~= "2.0" or type(parsed.method) ~= "string" then return nil end

  local id = parsed.id
  if id ~= nil and id ~= NULL and type(id) ~= "string" and type(id) ~= "number" then return nil end

  return { id = id, method = parsed.method, params = is_record(parsed.params) and parsed.params or nil }
end

-- A byte search, not a parse: a key hidden behind JSON escapes is the client hiding its own credential.
-- Each key as JSON spells it: PHP's encoder writes `/` as `\/` by default, so both count.
local CREDENTIAL_NEEDLES = {}
for _, key in ipairs({ MCP_X402_META, MCP_DNA_KEY_META, MCP_KEY_ARGUMENT }) do
  local quoted = '"' .. key .. '"'
  CREDENTIAL_NEEDLES[#CREDENTIAL_NEEDLES + 1] = quoted
  if string.find(quoted, "/", 1, true) then
    CREDENTIAL_NEEDLES[#CREDENTIAL_NEEDLES + 1] = (string.gsub(quoted, "/", "\\/"))
  end
end

-- Found past its opening quote, then the quote checked: a body of quotes would
-- otherwise make every position a candidate.
local function find_quoted(body, needle)
  local rest = string.sub(needle, 2)
  local init = 2
  while true do
    local at = string.find(body, rest, init, true)
    if at == nil then return false end
    if string.byte(body, at - 1) == 34 then return true end
    init = at + 1
  end
end

local function names_credential(body)
  for _, needle in ipairs(CREDENTIAL_NEEDLES) do
    if find_quoted(body, needle) then return true end
  end

  return false
end

local function first_nonspace_byte(s, init)
  return string.byte(s, string.find(s, "[^ \t\r\n]", init) or #s + 1)
end

-- The first byte of a JSON body's first value, past a UTF-8 BOM and whitespace.
local function first_value_byte(body)
  return first_nonspace_byte(body, string.sub(body, 1, 3) == "\239\187\191" and 4 or 1)
end

local function opens_json(byte) return byte == 123 or byte == 91 end

local function starts_as_json(body)
  return opens_json(first_value_byte(body))
end

-- Whether a call carries one of our credentials where lift_mcp_payment takes it from.
local function call_carries_credential(call)
  local params = is_record(call.params) and call.params or nil
  if params == nil then return false end
  local meta = is_record(params._meta) and params._meta or nil
  if meta and (meta[MCP_X402_META] ~= nil or meta[MCP_DNA_KEY_META] ~= nil) then return true end
  return call.method == "tools/call" and is_record(params.arguments) and params.arguments[MCP_KEY_ARGUMENT] ~= nil
end

-- A JSON POST past the read cap whose bytes name a credential key: it cannot be stripped.
function M.oversized_call_names_credential(method, content_type, body)
  if method ~= "POST" or not is_json_type(content_type) or #body <= M.MCP_BODY_MAX_BYTES then return false end
  return names_credential(body)
end

-- unreadCallNamesCredential: a body JSON-RPC at its top level, not read as one call
-- (a batch, another content type), whose calls carry a credential. One that will
-- not parse (or that cjson rejects) falls back to the byte search.
function M.unread_call_names_credential(rpc, body)
  if rpc ~= nil or #body == 0 or not starts_as_json(body) then return false end

  local parsed = #body <= M.MCP_BODY_MAX_BYTES and M.json_decode(body) or nil
  if parsed == nil then return find_quoted(body, '"jsonrpc"') and names_credential(body) end

  for _, item in ipairs(is_array(parsed) and parsed or { parsed }) do
    if is_record(item) and item.jsonrpc ~= nil and call_carries_credential(item) then return true end
  end

  return false
end

-- recordableName: no query, fragment or userinfo in what the record keeps.
function M.recordable_name(name)
  if name == nil or name == "" then return nil end
  local base = string.match(name, "^[^?#]*")
  local scheme, rest = string.match(base, "^([A-Za-z][A-Za-z0-9+.%-]*://)[^/@]*@(.*)$")
  if scheme then return scheme .. rest end
  return base
end

local function bounded(value, max)
  if type(value) == "string" and #value > 0 and #value <= max and string.find(value, "^[\32-\126]+$") then
    return value
  end
end

local function name_in_call(rpc)
  local params = rpc.params
  if params == nil then return nil end
  if rpc.method == "resources/read" then return M.recordable_name(string_or_nil(params.uri)) end
  if rpc.method == "tools/call" or rpc.method == "prompts/get" then return string_or_nil(params.name) end
end

-- mcpFactsOf: the body when one call was read, the Mcp-* mirrors otherwise, never a mix.
function M.mcp_facts_of(get_header, rpc, excluded)
  local function mirror(name)
    if contains(excluded, name) then return nil end
    return get_header(name)
  end

  local method, tool
  if rpc then
    method = bounded(rpc.method, MCP_METHOD_MAX_LENGTH)
    tool = bounded(name_in_call(rpc), MCP_NAME_MAX_LENGTH)
  else
    method = bounded(mirror("mcp-method"), MCP_METHOD_MAX_LENGTH)
    tool = bounded(M.recordable_name(mirror("mcp-name")), MCP_NAME_MAX_LENGTH)
  end

  if not method and not tool then return nil end
  return { method = method, tool = tool, source = rpc and "body" or "headers" }
end

-- liftMcpPayment: the call's payment as the headers the worker reads, and the body without it.
function M.lift_mcp_payment(rpc)
  local params = rpc.params
  if params == nil then return {}, nil end

  local lifted = {}
  local meta = is_record(params._meta) and copy(params._meta) or nil
  local args = is_record(params.arguments) and copy(params.arguments) or nil
  local changed = false

  if meta and meta[MCP_X402_META] ~= nil then
    local payment = meta[MCP_X402_META]
    if is_record(payment) then lifted["payment-signature"] = ngx.encode_base64(M.json_encode(payment)) end
    meta[MCP_X402_META] = nil
    changed = true
  end

  if meta and meta[MCP_DNA_KEY_META] ~= nil then
    local key = string_or_nil(meta[MCP_DNA_KEY_META])
    if key then lifted["payment-authorization"] = "Payment " .. key end
    meta[MCP_DNA_KEY_META] = nil
    changed = true
  end

  if rpc.method == "tools/call" and args and args[MCP_KEY_ARGUMENT] ~= nil then
    local key = string_or_nil(args[MCP_KEY_ARGUMENT])
    if key and lifted["payment-authorization"] == nil then lifted["payment-authorization"] = "Payment " .. key end
    args[MCP_KEY_ARGUMENT] = nil
    changed = true
  end

  if not changed then return lifted, nil end

  local origin_params = {}
  for k, v in pairs(params) do
    if k ~= "_meta" and k ~= "arguments" then origin_params[k] = v end
  end
  if args then origin_params.arguments = args end
  if meta and count_keys(meta) > 0 then origin_params._meta = meta end

  local call = { jsonrpc = "2.0", method = rpc.method, params = origin_params, id = rpc.id }
  return lifted, M.json_encode(call)
end

-- mcpCarriageOf: everything revision 3 reads off a request. `body` is nil for one
-- streamed from disk, whose credential search `streamed` already holds.
function M.mcp_carriage_of(method, get_header, body, excluded, streamed)
  local content_type = get_header("content-type")
  local rpc
  if body ~= nil then rpc = M.read_json_rpc_request(method, content_type, body) end
  local facts = M.mcp_facts_of(get_header, rpc, excluded)
  local lifted, origin_body = {}, nil
  if rpc then lifted, origin_body = M.lift_mcp_payment(rpc) end

  local mirrored = string_or_nil(get_header(MCP_DNA_KEY_HEADER))
  if mirrored and lifted["payment-authorization"] == nil then
    lifted["payment-authorization"] = "Payment " .. mirrored
  end

  local too_large, not_one_call
  if streamed ~= nil then
    too_large = streamed.too_large and streamed.names_credential
    not_one_call = not too_large and streamed.names_credential and streamed.jsonrpc
  else
    too_large = M.oversized_call_names_credential(method, content_type, body)
    not_one_call = not too_large and M.unread_call_names_credential(rpc, body)
  end

  return {
    rpc = rpc,
    facts = facts,
    lifted = lifted,
    origin_body = origin_body,
    unreadable_credential = (too_large or not_one_call) == true,
    unreadable_reason = (too_large and "too-large") or (not_one_call and "not-one-call") or nil,
  }
end

-- liftedPaymentToForward: a header the client sent wins over the body, family by family.
function M.lifted_payment_to_forward(sent, lifted)
  local out = {}
  for _, family in ipairs({ { "payment-signature", "x-payment" }, { "payment-authorization" } }) do
    local sent_one = false
    for _, name in ipairs(family) do if sent[name] ~= nil then sent_one = true end end
    if not sent_one then
      for _, name in ipairs(family) do if lifted[name] ~= nil then out[name] = lifted[name] end end
    end
  end

  return out
end

-- ── The payload (extractEdgeRequest) ─────────────────────────────────────────

local function content_digest(body)
  local digest = sha256:new()
  digest:update(body)
  return "sha-256=:" .. ngx.encode_base64(digest:final()) .. ":"
end

-- ownCredentialHeaders: our two cookies as the headers they travel to DNA under.
local function own_credential_headers(cookie)
  local headers = {}
  for _, own in ipairs({ { PAY_SESSION_COOKIE, PAY_SESSION_HEADER }, { PERSON_PASS_COOKIE, PERSON_PASS_HEADER } }) do
    local value = M.read_cookie(cookie, own[1])
    if value ~= nil and #value > 0 and #value <= COOKIE_TOKEN_MAX then headers[own[2]] = value end
  end
  return headers
end

-- req: method, url (path and query), host, ip, secure, entries, body; opts: revision, exclude, send_values, debug.
function M.extract(req, opts)
  local revision = opts.revision
  local exclude = opts.exclude
  local by_name = entry_lookup(req.entries)
  local forwards_all = revision >= FORWARDS_ALL_SINCE
  local forwarded = forwards_all and M.forward_all(req.entries, exclude, M.HEADER_LENGTH_CAPS, opts.send_values)
    or allowlisted(by_name)
  local headers, dropped = forwarded.headers, forwarded.droppedHeaders

  for name, value in pairs(own_credential_headers(by_name["cookie"])) do headers[name] = value end

  -- Overwritten whenever there is a body or a claimed digest: a forged one never passes through.
  -- Whatever the method: nginx passes a GET's body on too.
  local streamed = req.streamed
  local body = (not streamed) and (req.body or "") or nil
  if streamed then
    headers["content-digest"] = streamed.digest
  elseif #body > 0 or headers["content-digest"] ~= nil then
    headers["content-digest"] = content_digest(body)
  end

  local mcp = nil
  if revision >= CARRIES_MCP_SINCE then
    mcp = M.mcp_carriage_of(req.method, function(name) return by_name[name] end, body, exclude.headers, streamed)
  end

  for name, value in pairs(M.lifted_payment_to_forward(by_name, mcp and mcp.lifted or {})) do
    -- The site's exclusion binds a lifted credential as it binds the header.
    if not contains(exclude.headers, name) then
      local cap = M.HEADER_LENGTH_CAPS[name]
      if cap ~= nil and #value > cap then dropped[#dropped + 1] = name else headers[name] = value end
    end
  end

  local payload = {
    ip = req.ip,
    headerSet = M.FORWARDED_HEADER_SET,
    adapterSet = revision,
    secure = req.secure,
    method = req.method,
    url = req.url,
    host = req.host,
    timestamp = req.timestamp,
    headers = headers,
  }
  if #dropped > 0 then payload.droppedHeaders = dropped end
  if forwards_all then
    payload.cookies = forwarded.cookies
    for k, v in pairs(M.withheld_of(exclude, forwarded.droppedUnlisted)) do payload[k] = v end
  end
  if #forwarded.droppedCookies > 0 then payload.droppedCookies = forwarded.droppedCookies end
  if #forwarded.held.headers > 0 or #forwarded.held.cookies > 0 then payload.held = forwarded.held end
  if mcp and mcp.facts then payload.mcp = mcp.facts end
  if opts.debug then payload.debugHeaders = M.debug_headers_of(req.entries, exclude.headers) end

  return payload, mcp
end

-- ── Answers (payment-response.ts) ────────────────────────────────────────────

-- Provider and tenant authored, and this is the last place before nginx's header
-- table: a CR or LF through here is response splitting. Dropped, never escaped.
function M.header_safe(name, value)
  if type(name) ~= "string" or type(value) ~= "string" then return false end
  if #name == 0 or #name > 64 or #value == 0 or #value > 8192 then return false end
  if string.find(name, "[^A-Za-z0-9!#$%%&'*+.%^_`|~%-]") ~= nil then return false end
  return string.find(value, "[^\32-\126]") == nil
end

function M.header_safe_payment_headers(headers)
  local safe = {}
  if not is_record(headers) then return safe end
  for name, value in pairs(headers) do
    if M.header_safe(name, value) then safe[name] = value end
  end

  return safe
end

M.MAX_SET_COOKIES = 2

-- headerSafeSetCookies: the list's entries under the value rule, past the cap dropped.
function M.header_safe_set_cookies(cookies)
  local safe = array()
  if not is_array(cookies) then return safe end
  for _, cookie in ipairs(cookies) do
    if #safe >= M.MAX_SET_COOKIES then break end
    if M.header_safe("set-cookie", cookie) then safe[#safe + 1] = cookie end
  end

  return safe
end

-- Every Set-Cookie of an instruction, in order: the one in headers, then setCookies.
function M.payment_set_cookies(payment)
  local cookies = array()
  for name, value in pairs(M.header_safe_payment_headers(payment and payment.headers)) do
    if string.lower(name) == "set-cookie" then cookies[#cookies + 1] = value end
  end
  for _, cookie in ipairs(M.header_safe_set_cookies(payment and payment.setCookies)) do
    cookies[#cookies + 1] = cookie
  end

  return cookies
end

function M.payment_edge_mode(status)
  if status == 402 then return "payment-required" end
  if status >= 300 and status <= 399 then return "payment-redirect" end
  if status == 200 then return "payment-stub" end
  return "fail-closed"
end

-- Headers are a list, applied in order with later names winning, as a JS object literal spreads.
-- Set-Cookie rides apart, as a list: one header line each, where a pair would keep only the last.
local function answer(status, body, headers, mode, set_cookies)
  local list = {}
  for _, pair in ipairs(headers) do list[#list + 1] = pair end
  list[#list + 1] = { "x-d3-edge", mode }
  local content_type = false
  for _, pair in ipairs(list) do
    if string.lower(pair[1]) == "content-type" then content_type = true end
  end
  return {
    status = status, body = body, headers = list, mode = mode, content_type = content_type,
    set_cookies = set_cookies or array(),
  }
end

local function payment_header_pairs(payment)
  local safe, pairs_out = M.header_safe_payment_headers(payment.headers), {}
  local names = {}
  for name in pairs(safe) do
    if string.lower(name) ~= "set-cookie" then names[#names + 1] = name end
  end
  table.sort(names)
  for _, name in ipairs(names) do pairs_out[#pairs_out + 1] = { name, safe[name] } end
  return pairs_out
end

local JSON_TYPE = "application/json; charset=utf-8"

local build_payment_answer

-- The MCP binding answers in band: a 200 with the result, whatever the status says.
local function json_rpc_answer(payment, mode, id)
  local result = type(payment.body) == "string" and M.json_decode(payment.body) or nil
  if result == nil then
    return build_payment_answer({ status = 502, body = '{"error":"payment_unavailable"}' }, "fail-closed")
  end

  local headers = { { "content-type", JSON_TYPE }, { "cache-control", "no-store" } }
  for _, pair in ipairs(payment_header_pairs(payment)) do headers[#headers + 1] = pair end
  local encoded = M.json_encode({ jsonrpc = "2.0", id = id, result = result })
  return answer(200, encoded, headers, mode, M.payment_set_cookies(payment))
end

-- buildPaymentResponse: rpc_id nil when no call was read, M.null for a null id.
build_payment_answer = function(payment, mode, rpc_id)
  if payment.bodyKind == "json-rpc" and rpc_id ~= nil then return json_rpc_answer(payment, mode, rpc_id) end

  local status = tonumber(payment.status) or 502
  local headers = {}
  -- A redirect carries no content type: a JSON type on it misleads the client that follows it.
  if not (status >= 300 and status <= 399) then headers[#headers + 1] = { "content-type", JSON_TYPE } end
  headers[#headers + 1] = { "cache-control", "no-store" }
  for _, pair in ipairs(payment_header_pairs(payment)) do headers[#headers + 1] = pair end
  local body = type(payment.body) == "string" and payment.body or nil
  return answer(status, body, headers, mode, M.payment_set_cookies(payment))
end

M.build_payment_answer = build_payment_answer

function M.block_answer(decision, mode)
  local verdict = is_record(decision) and is_record(decision.verdict) and decision.verdict or {}
  local body = { blocked = true }
  if is_record(decision) and type(decision.ruleId) == "string" then body.ruleId = decision.ruleId end
  if type(verdict.tier) == "string" then body.tier = verdict.tier end
  if type(verdict.identity) == "string" then body.identity = verdict.identity end
  return answer(403, M.json_encode(body), { { "content-type", JSON_TYPE } }, mode)
end

-- failClosedResponse.
function M.fail_closed_answer(reason)
  return answer(502, M.json_encode({ error = reason }),
    { { "content-type", JSON_TYPE }, { "cache-control", "no-store" } }, "fail-closed")
end

function M.payment_unavailable_answer() return M.fail_closed_answer("payment_unavailable") end

-- unreadableCallResponse: a call we could not read that names our credential.
function M.unreadable_call_answer(reason)
  local too_large = reason ~= "not-one-call"
  return answer(too_large and 413 or 400,
    too_large and '{"error":"mcp_call_too_large"}'
      or '{"detail":"Send one JSON-RPC request per call, as application/json.","error":"mcp_call_unreadable"}',
    { { "content-type", JSON_TYPE }, { "cache-control", "no-store" } }, "fail-closed")
end

-- Appended to the origin's own; every other payment header replaces the origin's.
M.MERGED_HEADERS = set_of({ "access-control-expose-headers", "set-cookie" })

-- privateCacheControl: a receipt or our Set-Cookie is one visitor's, so no shared cache holds it.
function M.private_cache_control(origin)
  local directives = {}
  for _, part in ipairs(split(origin or "", ",")) do
    local trimmed = trim(part)
    if #trimmed > 0 then directives[#directives + 1] = trimmed end
  end
  if #directives == 0 then return "private" end

  local shared
  for i, directive in ipairs(directives) do
    -- Only a bare `private` keeps a shared cache out: `private="set-cookie"` lets it store the page.
    local lowered = string.lower(directive)
    if lowered == "private" or lowered == "no-store" then return table.concat(directives, ", ") end
    if lowered == "public" and shared == nil then shared = i end
  end
  if shared == nil then return "private, " .. table.concat(directives, ", ") end

  directives[shared] = "private"
  return table.concat(directives, ", ")
end

-- withPaymentHeaders over an answer of our own: the decision's receipt and cookies on it, and no shared cache for it.
function M.with_payment_headers(built, payment)
  local receipt = payment and payment_header_pairs(payment) or {}
  local cookies = M.payment_set_cookies(payment)
  if #receipt == 0 and #cookies == 0 then return built end

  local headers, caching = {}, nil
  for _, list in ipairs({ built.headers, receipt }) do
    for _, pair in ipairs(list) do
      headers[#headers + 1] = pair
      if string.lower(pair[1]) == "cache-control" then caching = pair[2] end
    end
  end
  headers[#headers + 1] = { "cache-control", M.private_cache_control(caching) }

  local all_cookies = array()
  for _, list in ipairs({ built.set_cookies, cookies }) do
    for _, cookie in ipairs(list) do all_cookies[#all_cookies + 1] = cookie end
  end
  return answer(built.status, built.body, headers, built.mode, all_cookies)
end

-- ── The origin's MCP answer (mcp-response.ts) ────────────────────────────────

local function with_key_argument(tool)
  if not is_record(tool) then return tool end
  local schema = is_record(tool.inputSchema) and copy(tool.inputSchema) or { type = "object" }
  local properties = is_record(schema.properties) and copy(schema.properties) or {}
  properties[MCP_KEY_ARGUMENT] = M.MCP_KEY_ARGUMENT_SCHEMA
  schema.properties = properties
  local out = copy(tool)
  out.inputSchema = schema
  return out
end

-- rewriteResult: the result with our _meta and, on tools/list, the key argument; nil leaves it alone.
function M.rewrite_result(body, meta, lists_tools)
  local parsed = M.json_decode(body)
  if not is_record(parsed) or parsed.jsonrpc ~= "2.0" or not is_record(parsed.result) then return nil end

  local result = copy(parsed.result)
  if meta then
    local merged = is_record(result._meta) and copy(result._meta) or {}
    for k, v in pairs(meta) do merged[k] = v end
    result._meta = merged
  end

  if lists_tools and is_array(result.tools) then
    local tools = array()
    for i, tool in ipairs(result.tools) do tools[i] = with_key_argument(tool) end
    result.tools = tools
  end

  local out = copy(parsed)
  out.result = result
  return M.json_encode(out)
end

-- The edits withMcpResult makes, or nil when it would pass the answer untouched.
function M.mcp_result_edits(method, meta, key_argument)
  local has_meta = is_record(meta) and count_keys(meta) > 0
  local lists_tools = key_argument and method == "tools/list"
  if not has_meta and not lists_tools then return nil end
  return { meta = has_meta and meta or nil, lists_tools = lists_tools }
end

-- Per nginx worker, as the packages keep it per isolate: whether a host's site
-- turned the key argument on, as its last decision said.
local key_argument_memory = lrucache.new(MCP_KEY_ARGUMENT_MAX_HOSTS)

function M.remember_key_argument(host, on)
  if on then key_argument_memory:set(host, true, MCP_KEY_ARGUMENT_MEMORY_S) else key_argument_memory:delete(host) end
end

function M.key_argument_on(host)
  return key_argument_memory:get(host) == true
end

-- ── The report (types.ts ResponseReport) ─────────────────────────────────────

-- `new URL('/v1/report', endpoint)`: the endpoint's origin, this path.
function M.report_url(endpoint)
  local origin = string.match(endpoint, "^(https?://[^/?#]+)")
  return origin and (origin .. "/v1/report") or nil
end

-- pathOf: the URL's path, without the query.
function M.path_of(url)
  return string.match(url, "^[^?]*")
end

-- Request state, per worker, keyed by a ref the access phase puts on the
-- response: nginx resets ngx.ctx on an internal redirect (try_files to @app),
-- and keeps the response headers.
M.REF_HEADER = "x-d3-ref"
local states = lrucache.new(20000)
local STATE_TTL_S = 300

function M.save_state(ref, state) states:set(ref, state, STATE_TTL_S) end

-- One line per key per worker per interval, not one per request: a DNA outage or
-- a misconfigured location would otherwise flood the error log.
local logged = lrucache.new(1000)

function M.log_every(key, seconds, level, ...)
  if logged:get(key) then return end
  logged:set(key, true, seconds)
  ngx.log(level, ...)
end
function M.load_state(ref) return ref and states:get(ref) or nil end
function M.forget_state(ref) if ref then states:delete(ref) end end

-- ── The profile (profile.ts) ─────────────────────────────────────────────────

M.PROFILE_LIMITS = {
  bytes = 16384, rules = 64, default_ttl_s = 300, max_ttl_s = 3600, names_per_kind = 16, methods = 16,
  in_values = 32, value_length = 1024, name_length = 256, credentials = 8, send_body = 8,
  send_values = 32,
}
local LIMITS = M.PROFILE_LIMITS

-- Names the worker never reads, or reads with a value the adapter put there: a rule on one could match locally only.
local UNREADABLE_HEADERS = set_of(M.NEVER_FORWARDED_HEADERS)
for _, name in ipairs({
  "payment-authorization", PAY_SESSION_HEADER, PERSON_PASS_HEADER, "payment-signature", "x-payment",
  "content-digest", "mcp-method", "mcp-name", "d3-visitor",
}) do UNREADABLE_HEADERS[name] = true end

-- Sent by nearly every client, so a credential named after one would make every request pay and fail closed.
local EVERYDAY_HEADERS = set_of({
  "accept", "accept-encoding", "accept-language", "cache-control", "connection", "content-length",
  "content-type", "dnt", "forwarded", "origin", "pragma", "priority", "referer", "te", "true-client-ip",
  "upgrade-insecure-requests", "user-agent", "via", "x-real-ip",
})
local EVERYDAY_HEADER_PREFIXES = { "sec-", "x-forwarded-", "cf-", "x-vercel-" }

local MATCH_KEYS   = set_of({ "path", "method", "header", "query", "cookie" })
local BLOCK_KEYS   = set_of({ "id", "then", "match" })
local RELAY_KEYS   = set_of({ "id", "then", "to", "budgetMs", "onFail", "carry", "match" })
local SAMPLE_KEYS  = set_of({ "id", "then", "rate", "match" })
local BUDGET_KEYS  = set_of({ "decisionMs", "payingMs" })
local CREDENTIAL_KEYS = set_of({ "header", "cookie" })
local SEND_VALUES_KEYS = set_of({ "headers", "cookies" })
local OP_KEYS      = set_of({ "op" })
local OP_VALUE_KEYS  = set_of({ "op", "value" })
local OP_VALUES_KEYS = set_of({ "op", "values" })
local VALUE_OPS    = set_of({ "exact", "prefix", "suffix", "contains" })

local function has_only(raw, keys)
  for key in pairs(raw) do
    if not keys[key] then return false end
  end
  return true
end

local function is_whole_number(value, min, max)
  return type(value) == "number" and value == math.floor(value) and value >= min and value <= max
end

local function is_printable(value)
  return string.find(value, "[^\32-\126]") == nil
end

-- Printable ASCII only: a value a header table could not hold can never be compared like the worker compares it.
local function is_test_value(value)
  return type(value) == "string" and #value > 0 and #value <= LIMITS.value_length and is_printable(value)
end

local function is_profile_id(value)
  return type(value) == "string" and #value >= 1 and #value <= 64 and string.find(value, "[^A-Za-z0-9_%-]") == nil
end

local function is_token(name, pattern)
  return #name > 0 and #name <= LIMITS.name_length and string.find(name, pattern) == nil
end

-- Each kind's names as the worker can read them. A header name in capitals would never match, so it is refused.
local NAME_CHECKS = {
  header = function(name)
    return is_token(name, "[^!#$%%&'*+.%^_`|~0-9a-z%-]") and not UNREADABLE_HEADERS[name]
  end,
  query = function(name)
    return is_token(name, "[^!-~]") and string.find(name, "[%%+&=;#]") == nil and not is_namespace_param(name)
  end,
  cookie = function(name)
    return is_token(name, "[^!#$%%&'*+.%^_`|~0-9A-Za-z%-]") and not RESERVED_COOKIES[name]
      and not is_namespace_cookie(name)
  end,
}

function M.is_everyday_header(name)
  if EVERYDAY_HEADERS[name] then return true end
  for _, prefix in ipairs(EVERYDAY_HEADER_PREFIXES) do
    if string.sub(name, 1, #prefix) == prefix then return true end
  end
  return false
end

-- sampleRateOf: 1/n from 1/1 to 1/1000, because the worker counts each call a whole number of times.
function M.sample_rate_of(raw)
  if type(raw) ~= "number" or raw ~= raw or raw <= 0 or raw > 1 then return nil end
  local n = math.floor(1 / raw + 0.5)
  if n >= 1 and n <= 1000 and 1 / n == raw then return raw end
  return nil
end

local function parse_value_test(raw)
  if not is_record(raw) then return nil end

  local op = raw.op
  if op == "present" or op == "absent" then
    if has_only(raw, OP_KEYS) then return { op = op } end
    return nil
  end

  if op == "in" then
    if not has_only(raw, OP_VALUES_KEYS) or not is_array(raw.values) then return nil end
    if #raw.values == 0 or #raw.values > LIMITS.in_values then return nil end
    for _, value in ipairs(raw.values) do
      if not is_test_value(value) then return nil end
    end
    return { op = "in", values = raw.values }
  end

  if not VALUE_OPS[op] or not has_only(raw, OP_VALUE_KEYS) or not is_test_value(raw.value) then return nil end
  return { op = op, value = raw.value }
end

local function parse_named_tests(raw, name_is_readable)
  if not is_record(raw) then return nil end

  local tests, count = {}, 0
  for name, entry in pairs(raw) do
    count = count + 1
    if count > LIMITS.names_per_kind or not name_is_readable(name) then return nil end

    local test = parse_value_test(entry)
    if test == nil then return nil end
    tests[name] = test
  end

  if count == 0 then return nil end
  return tests
end

local function parse_path_test(raw)
  if not is_record(raw) or not has_only(raw, OP_VALUE_KEYS) then return nil end
  if not VALUE_OPS[raw.op] or not is_test_value(raw.value) then return nil end
  if (raw.op == "exact" or raw.op == "prefix") and string.sub(raw.value, 1, 1) ~= "/" then return nil end
  return { op = raw.op, value = raw.value }
end

local function parse_methods(raw)
  if not is_array(raw) or #raw == 0 or #raw > LIMITS.methods then return nil end
  for _, method in ipairs(raw) do
    if type(method) ~= "string" or #method > 16 or not is_token(method, "[^A-Z]") then return nil end
  end
  return raw
end

local function parse_match(raw)
  if not is_record(raw) or not has_only(raw, MATCH_KEYS) then return nil end

  local match = {}
  if raw.path ~= nil then
    match.path = parse_path_test(raw.path)
    if match.path == nil then return nil end
  end

  if raw.method ~= nil then
    match.method = parse_methods(raw.method)
    if match.method == nil then return nil end
  end

  for _, kind in ipairs({ "header", "query", "cookie" }) do
    if raw[kind] ~= nil then
      match[kind] = parse_named_tests(raw[kind], NAME_CHECKS[kind])
      if match[kind] == nil then return nil end
    end
  end

  return match
end

-- A block or relay on every path would take the site down, and `sendBody` on every path would send every upload.
local function names_paths(match)
  local path = match.path
  if path == nil then return false end
  if path.op == "prefix" then return path.value ~= "/" end
  return path.op == "exact" or path.value ~= "/"
end

local function parse_rule(raw)
  if not is_record(raw) or not is_profile_id(raw.id) then return nil end

  local match = parse_match(raw.match)
  if match == nil then return nil end

  if raw["then"] == "block" then
    if not has_only(raw, BLOCK_KEYS) or not names_paths(match) then return nil end
    return { id = raw.id, ["then"] = "block", match = match }
  end

  if raw["then"] == "relay" then
    if not has_only(raw, RELAY_KEYS) or not names_paths(match) then return nil end
    local target = M.parse_relay_target(raw)
    return target and { id = raw.id, ["then"] = "relay", target = target, match = match }
  end

  if raw["then"] == "sample" then
    if not has_only(raw, SAMPLE_KEYS) then return nil end
    local rate = M.sample_rate_of(raw.rate)
    if rate == nil then return nil end
    return { id = raw.id, ["then"] = "sample", rate = rate, match = match }
  end

  return nil
end

-- Exactly one present-style test on one header or cookie: a credential is something a request carries.
local function parse_credential(raw)
  if not is_record(raw) or not has_only(raw, CREDENTIAL_KEYS) or count_keys(raw) ~= 1 then return nil end

  local match = parse_match(raw)
  if match == nil then return nil end

  local tests = match.header or match.cookie
  local name, test = next(tests)
  if next(tests, name) ~= nil or test.op == "absent" then return nil end
  if match.header ~= nil and M.is_everyday_header(name) then return nil end
  return match
end

local function parse_pathed_match(raw)
  local match = parse_match(raw)
  if match == nil or not names_paths(match) then return nil end
  return match
end

-- Absent is fine and returns true with no list; present must be 1 to max entries, each one valid.
local function parse_list(raw, max, parse_one)
  if raw == nil then return true, nil end
  if not is_array(raw) or #raw == 0 or #raw > max then return false end

  local parsed = {}
  for i, entry in ipairs(raw) do
    parsed[i] = parse_one(entry)
    if parsed[i] == nil then return false end
  end
  return true, parsed
end

local function name_that(is_readable)
  return function(name) return type(name) == "string" and is_readable(name) and name or nil end
end

local function parse_send_values(raw)
  if raw == nil then return true, nil end
  if not is_record(raw) or not has_only(raw, SEND_VALUES_KEYS) then return false end

  local headers_ok, headers = parse_list(raw.headers, LIMITS.send_values, name_that(NAME_CHECKS.header))
  local cookies_ok, cookies = parse_list(raw.cookies, LIMITS.send_values, name_that(NAME_CHECKS.cookie))
  if not headers_ok or not cookies_ok or (headers == nil and cookies == nil) then return false end
  return true, { headers = headers or {}, cookies = cookies or {} }
end

local function parse_budgets(raw)
  if raw == nil then return true, nil end
  if not is_record(raw) or not has_only(raw, BUDGET_KEYS) then return false end

  for _, value in ipairs({ raw.decisionMs or false, raw.payingMs or false }) do
    if value ~= false and not is_whole_number(value, 1, 600000) then return false end
  end
  return true, { decisionMs = raw.decisionMs, payingMs = raw.payingMs }
end

-- Re-encoded, which is exactly as long as JSON.stringify for any profile DNA writes, unread fields too.
local function fits_profile_size(raw)
  local ok, text = pcall(M.json_encode, raw)
  return ok and #text <= LIMITS.bytes
end

-- parseProfile: the profile a decision carried, or nil when any field this build knows is not exactly what it
-- understands: one dropped rule could be the rate-1 rule that keeps a priced path out of the draw. A field it
-- does not know is ignored, and so is `standing`, whose steps this build cannot run.
function M.parse_profile(raw)
  if not is_record(raw) or not fits_profile_size(raw) then return nil end
  if not is_profile_id(raw.id) then return nil end

  local ttl = raw.ttlSeconds
  if ttl == nil then ttl = LIMITS.default_ttl_s end
  if not is_whole_number(ttl, 1, LIMITS.max_ttl_s) then return nil end

  if not is_array(raw.rules) or #raw.rules > LIMITS.rules then return nil end
  local rules = {}
  for i, entry in ipairs(raw.rules) do
    rules[i] = parse_rule(entry)
    if rules[i] == nil then return nil end
  end

  local budgets_ok, budgets = parse_budgets(raw.budgets)
  local credentials_ok, credentials = parse_list(raw.credentials, LIMITS.credentials, parse_credential)
  local send_body_ok, send_body = parse_list(raw.sendBody, LIMITS.send_body, parse_pathed_match)
  local send_values_ok, send_values = parse_send_values(raw.sendValues)
  if not budgets_ok or not credentials_ok or not send_body_ok or not send_values_ok then return nil end

  return {
    id = raw.id, ttlSeconds = ttl, rules = rules, budgets = budgets, credentials = credentials, sendBody = send_body,
    sendValues = send_values,
  }
end

-- ── The plan (plan.ts) ───────────────────────────────────────────────────────

M.PLAN_LIMITS = {
  bytes = 16384, steps_per_phase = 32, value_length = 4096, statuses = 16, types = 8,
  json_bytes = 8192, attribute_length = 1024,
}
M.RELAY_BUDGET_MS = { min = 1000, max = 60000, default = 30000 }
M.SCRIPT_SOURCE_PREFIX = "/.well-known/d3/"

-- What this build can run. A step it can read and not run is `unsupported`, as one it cannot read is.
M.RUNNABLE_STEPS = {
  request = set_of({ "header.set", "header.append", "header.remove", "cookie.remove", "query.remove", "relay" }),
  response = set_of({ "header.set", "header.append", "header.remove", "html.insert" }),
}

local HOP_BY_HOP_HEADERS = set_of({
  "connection", "content-length", "host", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
})

do
  local PLAN_LIMITS = M.PLAN_LIMITS

  -- An instruction must never weaken what the site's own security headers promise, nor touch the body's framing,
  -- nor send the visitor elsewhere, wipe their storage or report their visits.
  local PROTECTED_RESPONSE_HEADERS = set_of({
    "content-encoding", "content-security-policy", "content-security-policy-report-only",
    "cross-origin-embedder-policy", "cross-origin-opener-policy", "cross-origin-resource-policy",
    "permissions-policy", "referrer-policy", "set-cookie", "strict-transport-security", "x-content-type-options",
    "x-frame-options", "x-d3-edge", "clear-site-data", "content-disposition", "content-type", "location", "nel",
    "refresh", "report-to", "reporting-endpoints",
  })

  -- DNA must never hand the origin a credential it made up, nor rewrite who the visitor is or what they ask for.
  local PROTECTED_REQUEST_HEADERS = set_of({
    "payment-authorization", PAY_SESSION_HEADER, PERSON_PASS_HEADER, "payment-signature", "x-payment",
    "content-digest", "content-encoding", "content-type", "forwarded", "origin", "referer", "true-client-ip",
    "x-http-method", "x-http-method-override", "x-method-override", "x-original-url", "x-real-ip", "x-rewrite-url",
    "mcp-method", "mcp-name", "x-d3-identity", "x-d3-tier",
  })
  local PROTECTED_REQUEST_PREFIXES = { "cf-", "sec-", "x-forwarded-", "x-middleware-", "x-vercel-" }

  function M.is_protected_header(phase, name)
    if string.sub(name, 1, 15) == "access-control-" then return phase == "response" end
    if HOP_BY_HOP_HEADERS[name] then return true end
    if phase == "response" then return PROTECTED_RESPONSE_HEADERS[name] == true end
    if PROTECTED_REQUEST_HEADERS[name] or NEVER_FORWARDED[name] then return true end
    for _, prefix in ipairs(PROTECTED_REQUEST_PREFIXES) do
      if string.sub(name, 1, #prefix) == prefix then return true end
    end
    return false
  end

  -- Each loads, applies or replaces something on the page beyond a hint (link-rel.ts).
  local FORBIDDEN_LINK_RELS = set_of({ "stylesheet", "import", "canonical", "preload", "modulepreload" })

  local function names_forbidden_rel(rel)
    for word in string.gmatch(string.lower(rel), "%a+") do
      if FORBIDDEN_LINK_RELS[word] then return true end
    end
    return false
  end

  -- The quoted string comes first, so a bracket inside one never starts a target.
  local QUOTED_OR_TARGET = [[("(?:\\.|[^"\\])*+")|<[^>]*>]]
  local REL_PARAMETER = [[\brel\*?\s*=\s*("(?:\\.|[^"\\])*+"|[^;,]*)]]

  -- linkHeaderNamesForbiddenRel. A value the regex engine gives up on counts as naming one.
  function M.link_names_forbidden_rel(value)
    local params, _, failed = ngx.re.gsub(value, QUOTED_OR_TARGET, function(m) return m[1] or "" end, "o")
    if failed or params == nil then return true end

    local rels = ngx.re.gmatch(params, REL_PARAMETER, "io")
    if rels == nil then return true end
    while true do
      local m, err = rels()
      if err then return true end
      if m == nil then return false end
      if names_forbidden_rel((string.gsub(m[1], "\\(.)", "%1"))) then return true end
    end
  end

  local function fits_json_bytes(raw, max_bytes)
    local ok, text = pcall(M.json_encode, raw)
    return ok and #text <= max_bytes
  end

  -- 0 to max entries, each one valid, or nil.
  local function parse_bounded(raw, min, max, parse_one)
    if not is_array(raw) or #raw < min or #raw > max then return nil end

    local parsed = {}
    for i, entry in ipairs(raw) do
      parsed[i] = parse_one(entry)
      if parsed[i] == nil then return nil end
    end
    return parsed
  end

  local function status_of(raw) return is_whole_number(raw, 100, 599) and raw or nil end

  local function condition_type_of(raw)
    if type(raw) ~= "string" then return nil end
    return string.find(raw, "^[a-z0-9!#$&^_.+%-]+/[a-z0-9!#$&^_.+%-]+$") and raw or nil
  end

  local CONDITION_KEYS = set_of({ "status", "type" })

  local function parse_condition(raw)
    if not is_record(raw) or not has_only(raw, CONDITION_KEYS) then return nil end

    local when = {}
    if raw.status ~= nil then
      when.status = parse_bounded(raw.status, 1, PLAN_LIMITS.statuses, status_of)
      if when.status == nil then return nil end
    end
    if raw.type ~= nil then
      when.type = parse_bounded(raw.type, 1, PLAN_LIMITS.types, condition_type_of)
      if when.type == nil then return nil end
    end
    return when
  end

  local function parse_header_step(raw, phase, allowed)
    local name, kind = raw.name, raw["do"]
    if not has_only(raw, allowed) or type(name) ~= "string" then return nil end
    if not is_token(name, "[^!#$%%&'*+.%^_`|~0-9a-z%-]") or M.is_protected_header(phase, name) then return nil end
    if kind == "header.remove" then
      if raw.value ~= nil then return nil end
      return { ["do"] = kind, name = name }
    end

    local value = raw.value
    if kind ~= "header.set" and kind ~= "header.append" then return nil end
    if type(value) ~= "string" or #value > PLAN_LIMITS.value_length or string.find(value, "[^\32-\126\t]") then
      return nil
    end
    if name == "link" and M.link_names_forbidden_rel(value) then return nil end
    return { ["do"] = kind, name = name, value = value }
  end

  -- parseRelayTarget: a service name, a budget within bounds, a failure route.
  function M.parse_relay_target(raw)
    local to, budget = raw.to, raw.budgetMs
    if type(to) ~= "string" or #to > 32 or not string.find(to, "^[a-z][a-z0-9%-]*$") then return nil end
    if budget ~= nil and not is_whole_number(budget, M.RELAY_BUDGET_MS.min, M.RELAY_BUDGET_MS.max) then return nil end
    if raw.onFail ~= nil and raw.onFail ~= "error" and raw.onFail ~= "origin" then return nil end
    if raw.carry ~= nil and raw.carry ~= "all" then return nil end
    return { to = to, budgetMs = budget, onFail = raw.onFail, carry = raw.carry }
  end

  local function parse_relay_step(raw, allowed)
    if not has_only(raw, allowed) then return nil end
    local step = M.parse_relay_target(raw)
    if step then step["do"] = "relay" end
    return step
  end

  -- ── The closed list of tags (html-insert.ts) ───────────────────────────────

  local TAG_KEYS  = set_of({ "do", "at", "tag", "attrs", "must", "when" })
  local JSON_KEYS = set_of({ "do", "at", "tag", "json", "must", "when" })
  local ANCHORS   = set_of({ "head-start", "head-end", "body-start", "body-end" })

  local function is_plain_path(value) return string.find(value, "^/[A-Za-z0-9%-._~/%%]*$") ~= nil end

  -- A script under DNA's prefix on the site's own origin, nothing else: no other host, no scheme, no escape.
  local function is_own_script(src)
    local lowered = string.lower(src)
    return string.sub(src, 1, #M.SCRIPT_SOURCE_PREFIX) == M.SCRIPT_SOURCE_PREFIX and is_plain_path(src)
      and not string.find(src, "..", 1, true) and not string.find(lowered, "%2e", 1, true)
      and not string.find(lowered, "%2f", 1, true) and not string.find(lowered, "%5c", 1, true)
  end

  local function is_link_target(href)
    if is_plain_path(href) and string.sub(href, 1, 2) ~= "//" then return true end

    local authority = string.match(href, "^[Hh][Tt][Tt][Pp][Ss]://([^/?#]+)")
    if authority == nil then return false end
    local host, port = string.match(authority, "^([A-Za-z0-9%-._]+):?(%d*)$")
    return host ~= nil and (tonumber(port) or 0) <= 65535
  end

  local function empty_or_absent(value) return value == nil or value == "" end

  -- `order` is what a tag may carry, as PROTOCOL.md lists it, and how it is written: cjson keeps no key order.
  local TAG_RULES = {
    script = {
      order = { "src", "async", "defer", "type", "crossorigin" },
      holds = function(attrs)
        return attrs.src ~= nil and is_own_script(attrs.src) and (attrs.type == nil or attrs.type == "module")
          and empty_or_absent(attrs.async) and empty_or_absent(attrs.defer)
      end,
    },
    link = {
      order = { "rel", "href", "type", "title", "hreflang" },
      holds = function(attrs)
        return attrs.rel ~= nil and attrs.href ~= nil and #attrs.rel <= 64
          and string.find(attrs.rel, "^[a-z ]+$") ~= nil and not names_forbidden_rel(attrs.rel)
          and is_link_target(attrs.href)
      end,
    },
    meta = {
      order = { "name", "property", "content" },
      holds = function(attrs)
        if attrs.content == nil or (attrs.name ~= nil) == (attrs.property ~= nil) then return false end
        local name = string.lower(attrs.name or "")
        return name ~= "http-equiv" and name ~= "refresh" and name ~= "referrer" and name ~= "robots"
          and not string.find(name, "bot", 1, true)
      end,
    },
  }

  local function is_attribute_value(value)
    return type(value) == "string" and #value <= PLAN_LIMITS.attribute_length and is_printable(value)
  end

  -- parseHtmlInsert: the step with its attributes in the order they are written, or nil.
  local function parse_html_insert(raw)
    if type(raw.at) ~= "string" or not ANCHORS[raw.at] then return nil end

    if raw.tag == "json" then
      if not has_only(raw, JSON_KEYS) or raw.json == nil then return nil end
      if not fits_json_bytes(raw.json, PLAN_LIMITS.json_bytes) then return nil end
      return { ["do"] = "html.insert", at = raw.at, tag = "json", json = raw.json }
    end

    local rule = type(raw.tag) == "string" and TAG_RULES[raw.tag] or nil
    if rule == nil or not has_only(raw, TAG_KEYS) then return nil end
    if not is_record(raw.attrs) or not has_only(raw.attrs, set_of(rule.order)) then return nil end
    for _, value in pairs(raw.attrs) do
      if not is_attribute_value(value) then return nil end
    end
    if not rule.holds(raw.attrs) then return nil end

    local attrs = {}
    for _, name in ipairs(rule.order) do
      if raw.attrs[name] ~= nil then attrs[#attrs + 1] = { name, raw.attrs[name] } end
    end
    return { ["do"] = "html.insert", at = raw.at, tag = raw.tag, attrs = attrs }
  end

  -- ── Steps ──────────────────────────────────────────────────────────────────

  local REMOVE_KEYS          = set_of({ "do", "name", "must" })
  local REQUEST_HEADER_KEYS  = set_of({ "do", "name", "value", "must" })
  local RESPONSE_HEADER_KEYS = set_of({ "do", "name", "value", "must", "when" })
  local REQUEST_RELAY_KEYS   = set_of({ "do", "to", "budgetMs", "onFail", "carry" })
  local RESPONSE_RELAY_KEYS  = set_of({ "do", "to", "budgetMs", "onFail", "carry", "when" })

  local REMOVABLE_NAMES = {
    ["cookie.remove"] = NAME_CHECKS.cookie,
    ["query.remove"] = function(name) return is_token(name, "[^!-~]") and not is_namespace_param(name) end,
  }

  local function read_request_step(raw)
    local kind = raw["do"]
    if kind == "relay" then return parse_relay_step(raw, REQUEST_RELAY_KEYS) end

    local name_is_readable = type(kind) == "string" and REMOVABLE_NAMES[kind] or nil
    if name_is_readable == nil then return parse_header_step(raw, "request", REQUEST_HEADER_KEYS) end
    if not has_only(raw, REMOVE_KEYS) or type(raw.name) ~= "string" or not name_is_readable(raw.name) then return nil end
    return { ["do"] = kind, name = raw.name }
  end

  local function read_response_step(raw)
    local when = nil
    if raw.when ~= nil then
      when = parse_condition(raw.when)
      if when == nil then return nil end
    end

    local step
    if raw["do"] == "relay" then
      step = parse_relay_step(raw, RESPONSE_RELAY_KEYS)
    elseif raw["do"] == "html.insert" then
      step = parse_html_insert(raw)
    else
      step = parse_header_step(raw, "response", RESPONSE_HEADER_KEYS)
    end
    if step then step.when = when end
    return step
  end

  -- Anything but an absent or false `must` is read as required: a step this build cannot read may mean what it says.
  local function step_reader(read)
    return function(raw)
      if not is_record(raw) then return nil end

      local must = raw.must ~= nil and raw.must ~= false
      local step = (raw.must == nil or type(raw.must) == "boolean") and read(raw) or { ["do"] = "unread" }
      step.must = must or nil
      return step
    end
  end

  local function parse_steps(raw, read)
    if raw == nil then return {} end
    return parse_bounded(raw, 0, PLAN_LIMITS.steps_per_phase, step_reader(read))
  end

  -- parsePlan: nil for no plan, false for one refused whole. A step this build cannot read is kept as `unread`.
  function M.parse_plan(raw)
    if raw == nil then return nil end
    if not is_record(raw) or not fits_json_bytes(raw, PLAN_LIMITS.bytes) then return false end
    for _, field in ipairs({ "report", "standing" }) do
      if raw[field] ~= nil and type(raw[field]) ~= "boolean" then return false end
    end

    local request = parse_steps(raw.request, read_request_step)
    local response = parse_steps(raw.response, read_response_step)
    if request == nil or response == nil then return false end

    -- A request relay replaces the origin, so a step after it could never run.
    for i, step in ipairs(request) do
      if step["do"] == "relay" and i ~= #request then return false end
    end
    return { request = request, response = response, report = raw.report == true }
  end
end

-- A server that reads `X_D3_Host` as `X-D3-Host` cannot tell the two apart, so a name is judged by one spelling.
local function hyphenated(name) return (string.gsub(string.lower(name), "_", "-")) end

local HEADER_STEPS = set_of({ "header.set", "header.append", "header.remove" })

function M.can_run_step(phase, step)
  if HEADER_STEPS[step["do"]] then
    -- ngx.header reads `_` in a name as `-`, so `content_security_policy` would reach the protected header.
    if phase == "response" and string.find(step.name, "_", 1, true) then return false end
    -- ngx.header drops a header set to an empty value.
    if phase == "response" and step.value == "" then return false end
    -- A CGI upstream reads `x_forwarded_for` as the header a step may not name.
    if phase == "request" and M.is_protected_header(phase, hyphenated(step.name)) then return false end
  end
  return M.RUNNABLE_STEPS[phase][step["do"]] == true
end

-- The relay a plan's request steps end with, which says by `onFail` what a `must` would.
function M.planned_relay(plan)
  local last = plan.request[#plan.request]
  return last and last["do"] == "relay" and last or nil
end

-- requestResults: a relay's outcome is what became of it; every other step this build runs always applies.
function M.request_results(steps, relayed)
  return M.step_results("request", steps, function(step)
    return step["do"] == "relay" and relayed or "applied"
  end)
end

-- Whether a step the answer may not go without cannot run here: told before the origin is called.
function M.required_step_unavailable(plan)
  for _, step in ipairs(plan.request) do
    if step.must and not M.can_run_step("request", step) then return true end
  end
  for _, step in ipairs(plan.response) do
    if (step.must or step.onFail == "error") and not M.can_run_step("response", step) then return true end
  end
  return false
end

function M.step_results(phase, steps, outcome_of)
  local results = array()
  for i, step in ipairs(steps) do
    results[i] = {
      phase = phase, index = i - 1,
      outcome = M.can_run_step(phase, step) and outcome_of(step) or "unsupported",
    }
  end
  return results
end

-- Each step's outcome in a phase that never ran.
function M.unrun_results(phase, steps)
  return M.step_results(phase, steps, function() return "skipped" end)
end

-- What became of every step of the request's plan, for its report. A phase with no results of its own never ran.
function M.plan_results(state)
  local results = array()
  for _, phase in ipairs({ "request", "response" }) do
    local phase_results = state[phase .. "_results"] or M.unrun_results(phase, state.plan[phase])
    for _, result in ipairs(phase_results) do results[#results + 1] = result end
  end
  return results
end

-- ── Request steps (plan.ts applyRequestSteps) ────────────────────────────────

-- The query without each parameter of that decoded name; every other byte stays as the visitor sent it.
function M.query_without(query, name)
  local kept = {}
  for _, pair in ipairs(split(query, "&")) do
    local raw = string.gsub(split(pair, "=")[1], "%+", " ")
    -- A name with a broken escape is read as it is written, as decodeURIComponent refuses it.
    local broken = string.find(string.gsub(raw, "%%%x%x", ""), "%", 1, true)
    if (broken and raw or ngx.unescape_uri(raw)) ~= name then kept[#kept + 1] = pair end
  end
  return table.concat(kept, "&")
end

-- `request`: header(name), set_header(name, value), clear_header(name) in every spelling, query(), set_query(query).
local REQUEST_EDITS = {
  ["header.set"] = function(request, step)
    -- Every spelling goes, or a visitor's `X_Dna_Agent` would reach a CGI upstream beside the value set here.
    request.clear_header(step.name)
    request.set_header(step.name, step.value)
  end,
  ["header.append"] = function(request, step)
    local held = request.header(step.name)
    request.set_header(step.name, held and held .. ", " .. step.value or step.value)
  end,
  ["header.remove"] = function(request, step) request.clear_header(step.name) end,
  ["cookie.remove"] = function(request, step)
    local cookie, found = request.header("cookie"), false
    local kept = cookie and M.cookies_without(cookie, function(name)
      found = found or name == step.name
      return name == step.name
    end)
    if not found then return end
    if kept == nil then request.clear_header("cookie") else request.set_header("cookie", kept) end
  end,
  ["query.remove"] = function(request, step)
    local query = request.query()
    local kept = M.query_without(query, step.name)
    if kept ~= query then request.set_query(kept) end
  end,
}

-- A relay edits nothing: the request it is sent has every step before it applied.
local function apply_request_steps(steps, request)
  for _, step in ipairs(steps) do
    local edit = M.can_run_step("request", step) and REQUEST_EDITS[step["do"]]
    if edit then edit(request, step) end
  end
end

-- The request as DNA's relay gets it: method, uri, host, ip and header entries, with the steps applied to a copy.
function M.stepped_request(request, steps)
  local headers = entry_lookup(request.entries)
  local path, query = string.match(request.uri, "^([^?]*)%??(.*)$")
  local uri = request.uri
  apply_request_steps(steps, {
    header = function(name) return headers[name] end,
    set_header = function(name, value) headers[name] = value end,
    clear_header = function(name)
      for held in pairs(copy(headers)) do
        if hyphenated(held) == hyphenated(name) then headers[held] = nil end
      end
    end,
    query = function() return query end,
    set_query = function(kept)
      query = kept
      uri = kept == "" and path or path .. "?" .. kept
    end,
  })

  local out = copy(request)
  out.uri, out.entries = uri, M.header_entries(headers)
  return out
end

-- ── Response steps (response-steps.ts) ───────────────────────────────────────

function M.condition_holds(when, status, content_type)
  if when == nil then return true end
  if when.status and not contains(when.status, status) then return false end
  return when.type == nil or contains(when.type, media_type_of(content_type))
end

local function joined(value)
  if type(value) == "table" then return table.concat(value, ", ") end
  return value
end

-- `headers` reads and writes as ngx.header does. Appended on one line, since ngx.header keeps the last of a list for
-- a header nginx holds as one value.
local function apply_header_step(headers, step)
  if step["do"] == "header.remove" then
    headers[step.name] = nil
  elseif step["do"] == "header.set" then
    headers[step.name] = step.value
  else
    local held = joined(headers[step.name])
    headers[step.name] = held and held .. ", " .. step.value or step.value
  end
end

-- ── Page edits (html-tag.ts, html-insert.ts) ─────────────────────────────────

M.REPRESENTATION_HEADERS = { "Content-Length", "Content-Digest", "Repr-Digest", "Content-MD5", "ETag" }

do
  local ATTRIBUTE_ESCAPES = { ["&"] = "&amp;", ['"'] = "&quot;", ["<"] = "&lt;", [">"] = "&gt;" }
  local JSON_ESCAPES = { ["<"] = "\\u003c", [">"] = "\\u003e", ["&"] = "\\u0026" }

  local function escape_attribute(value) return (string.gsub(value, '[&"<>]', ATTRIBUTE_ESCAPES)) end

  -- renderTag: every value escaped, and a path under the site's origin, since a page's `<base>` would move it.
  function M.render_tag(step, site_origin)
    if step.tag == "json" then
      local text = string.gsub(M.json_encode(step.json), "[<>&]", JSON_ESCAPES)
      return '<script type="application/ld+json">' .. text .. "</script>"
    end

    local parts = { "<", step.tag }
    for _, attr in ipairs(step.attrs) do
      local name, value = attr[1], attr[2]
      if (name == "src" or name == "href") and string.sub(value, 1, 1) == "/" then value = site_origin .. value end
      parts[#parts + 1] = value == "" and " " .. name or " " .. name .. '="' .. escape_attribute(value) .. '"'
    end
    parts[#parts + 1] = step.tag == "script" and "></script>" or ">"
    return table.concat(parts)
  end

  -- The visitor's scheme and host, as URL.origin writes them.
  function M.site_origin(scheme, host)
    local default_port = scheme == "https" and ":443" or ":80"
    host = string.lower(host)
    if string.sub(host, -#default_port) == default_port then host = string.sub(host, 1, -#default_port - 1) end
    return scheme .. "://" .. host
  end

  local NO_WHOLE_BODY = set_of({ 101, 204, 205, 206, 304 })

  -- editableBody, for an HTML page: read from the headers the answer came with.
  function M.is_editable_page(status, method, headers)
    if NO_WHOLE_BODY[status] or method == "HEAD" or headers["Content-Range"] ~= nil then return false end
    for _, directive in ipairs(split(joined(headers["Cache-Control"]) or "", ",")) do
      if string.lower(trim(string.match(directive, "^[^=]*"))) == "no-transform" then return false end
    end

    local encoding = string.lower(trim(joined(headers["Content-Encoding"]) or "identity"))
    return encoding == "identity" and media_type_of(joined(headers["Content-Type"])) == "text/html"
  end

  -- ── The scanner ────────────────────────────────────────────────────────────
  -- The HTML tokenizer's states, as far as they decide what is a tag. Each reads from `pos` and returns where to go
  -- on, or nil and where the bytes start that it cannot judge before the next chunk: never more than a tag's name.

  local SPACE = " \t\n\f\r"
  local NAME_END = "[" .. SPACE .. "/>]"
  -- Held for the names below; a longer one is none of them.
  local LONGEST_NAME = 9
  -- Whose content is text, not markup.
  local RAW_TEXT = set_of({
    "script", "style", "title", "textarea", "xmp", "iframe", "noembed", "noframes", "noscript",
  })
  local FOREIGN = set_of({ "svg", "math" })
  -- Text up to `]]>` inside one of those, and a comment up to `>` anywhere else.
  local CDATA = "<![CDATA["

  -- "whole", "partial" where the buffer ends inside the word, or nil.
  local function word_at(buffer, at, word)
    local piece = string.lower(string.sub(buffer, at, at + #word - 1))
    if piece == word then return "whole" end
    return #piece < #word and string.sub(word, 1, #piece) == piece and "partial" or nil
  end

  local function is_name_end(buffer, at) return string.find(string.sub(buffer, at, at), NAME_END) ~= nil end

  local function enter_tag(scan, name, closing)
    scan.name, scan.closing, scan.slashed, scan.state = name, closing, false, "before_attribute"
  end

  local function leave_tag(scan, buffer, pos)
    local name = scan.name
    scan.state = "text"
    if scan.closing then
      if FOREIGN[name] then scan.foreign = math.max(scan.foreign - 1, 0) end
      return pos + 1
    end

    if (name == "head" or name == "body") and not scan.opened[name] then
      scan.opened[name] = true
      scan:insert(name .. "-start", buffer, pos + 1)
    elseif FOREIGN[name] and not scan.slashed then
      scan.foreign = scan.foreign + 1
    elseif name == "plaintext" then
      scan.state = "plaintext"
    -- `<title/>` holds text in HTML, and nothing in an SVG.
    elseif RAW_TEXT[name] and not (scan.slashed and scan.foreign > 0) then
      scan.state, scan.raw, scan.escaped = "raw_text", name, nil
    end
    return pos + 1
  end

  local function skip_to(scan, buffer, pos, set, state)
    local at = string.find(buffer, set, pos)
    if at then scan.state = state end
    return at
  end

  local STATES = {}

  function STATES.text(scan, buffer, pos)
    local at = string.find(buffer, "<", pos, true)
    if at == nil then return nil, #buffer + 1 end

    local comment = word_at(buffer, at, "<!--")
    if comment == "partial" then return nil, at end
    if comment == "whole" then
      -- From its own dashes, which `<!-->` closes with.
      scan.state, scan.fresh = "comment", true
      return at + 2
    end

    if scan.foreign > 0 then
      local opening = string.sub(buffer, at, at + #CDATA - 1)
      if opening == CDATA then
        scan.state = "cdata"
        return at + #CDATA
      end
      if #opening < #CDATA and string.sub(CDATA, 1, #opening) == opening then return nil, at end
    end

    local closing = string.sub(buffer, at + 1, at + 1) == "/"
    local name_at = closing and at + 2 or at + 1
    local first = string.sub(buffer, name_at, name_at)
    if first == "" then return nil, at end
    if not string.find(first, "%a") then
      if closing and first == ">" then return name_at + 1 end
      if closing or first == "!" or first == "?" then
        scan.state = "bogus_comment"
        return name_at
      end
      return at + 1
    end

    local name_end = string.find(buffer, NAME_END, name_at)
    if name_end == nil then
      if #buffer - name_at < LONGEST_NAME then return nil, at end
      enter_tag(scan, "", closing)
      scan.state = "long_name"
      return #buffer + 1
    end

    local name = string.lower(string.sub(buffer, name_at, name_end - 1))
    if closing and scan.opened[name] then scan:insert(name .. "-end", buffer, at) end
    enter_tag(scan, name, closing)
    return name_end
  end

  function STATES.long_name(scan, buffer, pos) return skip_to(scan, buffer, pos, NAME_END, "before_attribute") end

  function STATES.bogus_comment(scan, buffer, pos)
    local at = skip_to(scan, buffer, pos, ">", "text")
    return at and at + 1
  end

  -- Ends at `-->` or `--!>`. `fresh` while the opening's own dashes are at `pos`: they close it before `>` alone.
  function STATES.comment(scan, buffer, pos)
    local plain = string.find(buffer, "-->", pos, true)
    local banged = string.find(buffer, "--!>", scan.fresh and pos + 2 or pos, true)
    if plain or banged then
      scan.state = "text"
      if banged and (plain == nil or banged < plain) then return banged + 4 end
      return plain + 3
    end

    local held = string.find(buffer, "%-%-?!?$", math.max(pos, #buffer - 2)) or #buffer + 1
    if scan.fresh and held < pos + 2 then return nil, pos end
    scan.fresh = false
    return nil, held
  end

  function STATES.cdata(scan, buffer, pos)
    local at = string.find(buffer, "]]>", pos, true)
    if at == nil then return nil, string.find(buffer, "%]%]?$", math.max(pos, #buffer - 1)) or #buffer + 1 end
    scan.state = "text"
    return at + 3
  end

  -- Nothing ends it.
  function STATES.plaintext(_, buffer) return #buffer + 1 end

  function STATES.before_attribute(scan, buffer, pos)
    local char = string.sub(buffer, pos, pos)
    if char == ">" then return leave_tag(scan, buffer, pos) end
    scan.slashed = char == "/"
    if not is_name_end(buffer, pos) then scan.state = "attribute" end
    return pos + 1
  end

  function STATES.attribute(scan, buffer, pos)
    local at = string.find(buffer, "[" .. SPACE .. "/>=]", pos)
    if at == nil then return nil, #buffer + 1 end
    if string.sub(buffer, at, at) == "=" then
      scan.state = "before_value"
      return at + 1
    end
    scan.state = "after_attribute"
    return at
  end

  function STATES.after_attribute(scan, buffer, pos)
    local at = string.find(buffer, "[^" .. SPACE .. "]", pos)
    if at == nil then return nil, #buffer + 1 end
    if string.sub(buffer, at, at) == "=" then
      scan.state = "before_value"
      return at + 1
    end
    scan.state = "before_attribute"
    return at
  end

  function STATES.before_value(scan, buffer, pos)
    local at = string.find(buffer, "[^" .. SPACE .. "]", pos)
    if at == nil then return nil, #buffer + 1 end
    local char = string.sub(buffer, at, at)
    if char == '"' or char == "'" then
      scan.state, scan.quote = "quoted_value", char
      return at + 1
    end
    scan.state = "unquoted_value"
    return at
  end

  function STATES.quoted_value(scan, buffer, pos)
    local at = skip_to(scan, buffer, pos, scan.quote, "before_attribute")
    return at and at + 1
  end

  function STATES.unquoted_value(scan, buffer, pos)
    return skip_to(scan, buffer, pos, "[" .. SPACE .. ">]", "before_attribute")
  end

  -- Text up to the element's own end tag. In a script, `<!--` hides one more level: `<!-- <script> </script> -->`.
  function STATES.raw_text(scan, buffer, pos)
    local at = string.find(buffer, "<", pos, true)
    if scan.escaped then
      local shown = string.find(buffer, "-->", pos, true)
      if shown and (at == nil or shown < at) then
        scan.escaped = nil
        return shown + 3
      end
      if at == nil then return nil, string.find(buffer, "%-%-?$", math.max(pos, #buffer - 1)) or #buffer + 1 end
    end
    if at == nil then return nil, #buffer + 1 end

    local end_tag = "</" .. scan.raw
    local ends = word_at(buffer, at, end_tag)
    if ends == "partial" or (ends and at + #end_tag > #buffer) then return nil, at end
    if ends and is_name_end(buffer, at + #end_tag) then
      if scan.escaped == "twice" then scan.escaped = "once" else enter_tag(scan, scan.raw, true) end
      return at + #end_tag
    end

    if scan.raw == "script" then
      local word = scan.escaped == "once" and "<script" or (scan.escaped == nil and "<!--" or nil)
      local found = word and word_at(buffer, at, word)
      if found == "partial" or (found and word == "<script" and at + #word > #buffer) then return nil, at end
      if found and word == "<!--" then
        scan.escaped = "once"
        return at + 2
      end
      if found and is_name_end(buffer, at + #word) then
        scan.escaped = "twice"
        return at + #word
      end
    end
    return at + 1
  end

  local SCANNER = {}
  SCANNER.__index = SCANNER

  function SCANNER:insert(anchor, buffer, at)
    local html = self.inserts[anchor]
    if html == nil then return end
    self.inserts[anchor] = nil
    self.out[#self.out + 1] = string.sub(buffer, self.sent, at - 1)
    self.out[#self.out + 1] = html
    self.sent = at
  end

  -- The chunk with each tag at its anchor. Bytes it cannot judge yet lead the next one; the last chunk keeps none.
  function SCANNER:feed(chunk, is_last)
    if self.held == "" and next(self.inserts) == nil then return chunk end

    local buffer = self.held .. chunk
    local pos, held_from = 1, #buffer + 1
    self.out, self.sent = {}, 1
    while pos <= #buffer and next(self.inserts) ~= nil do
      local going_on, hold = STATES[self.state](self, buffer, pos)
      if going_on == nil then
        held_from = hold or held_from
        break
      end
      pos = going_on
    end

    if is_last then held_from = #buffer + 1 end
    self.held = string.sub(buffer, held_from)
    self.out[#self.out + 1] = string.sub(buffer, self.sent, held_from - 1)
    return table.concat(self.out)
  end

  -- `inserts`: the HTML for each anchor.
  function M.html_scanner(inserts)
    return setmetatable({ inserts = copy(inserts), state = "text", held = "", opened = {}, foreign = 0 }, SCANNER)
  end
end

-- applyResponseSteps: each step whose `when` holds, in order. Also the HTML to add at each anchor of the page, or
-- nil for none. `visitor`: the request's method, and the site's origin as the visitor sees it. A protocol switch
-- passes untouched.
function M.run_response_steps(steps, status, headers, visitor)
  if status == 101 then return M.unrun_results("response", steps) end

  local editable = M.is_editable_page(status, visitor.method, headers)
  local inserts = {}
  local results = M.step_results("response", steps, function(step)
    if not M.condition_holds(step.when, status, headers["Content-Type"]) then return "skipped" end
    if step["do"] ~= "html.insert" then
      apply_header_step(headers, step)
      return "applied"
    end

    if not editable then return "skipped" end
    inserts[step.at] = (inserts[step.at] or "") .. M.render_tag(step, visitor.site_origin)
    return "applied"
  end)
  return results, next(inserts) ~= nil and inserts or nil
end

-- Whether a plan may edit the page, which it can only read uncompressed.
function M.edits_page(plan)
  for _, step in ipairs(plan.response) do
    if step["do"] == "html.insert" and M.can_run_step("response", step) then return true end
  end
  return false
end

-- ── Local rules (local-rules.ts) ─────────────────────────────────────────────

-- The worker's own well-known pages, which its rules can exempt: no local rule may answer for them.
local EXEMPT_PATHS = set_of({
  "/robots.txt", "/llms.txt", "/llms-full.txt", "/favicon.ico", "/manifest.json", "/site.webmanifest",
  "/ads.txt", "/app-ads.txt", "/security.txt", "/humans.txt",
})
local EXEMPT_PATTERNS = { "^/sitemap[^/]*%.xml$", "^/apple%-touch%-icon[^/]*%.png$" }

-- canonicalLocalPath over the raw request path, or nil. The worker reads the path the URL parser
-- gives, so anything it would percent-encode is refused here too, and dot segments resolve as it
-- resolves them, before empty segments go: `/a//../b` is `/a/b`, never `/b`.
function M.canonical_local_path(pathname)
  if string.sub(pathname, 1, 1) ~= "/" or string.find(pathname, "[^!-~]")
    or string.find(pathname, "[%%\\;#?\"<>`{}%^]") then
    return nil
  end

  local resolved = {}
  for _, segment in ipairs(split(string.sub(pathname, 2), "/")) do
    if segment == ".." then
      resolved[#resolved] = nil
    elseif segment ~= "." then
      resolved[#resolved + 1] = segment
    end
  end

  local kept = {}
  for _, segment in ipairs(resolved) do
    if segment ~= "" then kept[#kept + 1] = segment end
  end
  return "/" .. table.concat(kept, "/")
end

-- DNA's paths, certificate renewals and every other well-known page always reach the call.
function M.is_exempt_path(path)
  if path == "/.well-known" or string.sub(path, 1, 13) == "/.well-known/" then return true end
  if EXEMPT_PATHS[path] then return true end
  for _, pattern in ipairs(EXEMPT_PATTERNS) do
    if string.find(path, pattern) then return true end
  end
  return false
end

-- URLSearchParams.getAll for every name: `+` is a space, and names and values are percent-decoded.
local function query_values(query)
  local values = {}
  for _, pair in ipairs(split(query, "&")) do
    if pair ~= "" then
      local eq = string.find(pair, "=", 1, true)
      local name = unescape(eq and string.sub(pair, 1, eq - 1) or pair)
      local list = values[name] or {}
      list[#list + 1] = unescape(eq and string.sub(pair, eq + 1) or "")
      values[name] = list
    end
  end
  return values
end

-- The first of a repeated name, as forwarding to the worker reads it.
local function first_of_each_cookie(header)
  local cookies, count = {}, 0
  for _, pair in ipairs(M.cookies_of(header)) do
    if cookies[pair[1]] == nil then
      cookies[pair[1]] = pair[2]
      count = count + 1
    end
  end
  return cookies, count
end

-- The canonical path of the raw request target, or nil. nginx and the worker's URL parser may split a target
-- holding a raw `#` differently, so none is read from one.
function M.local_path_of(request_uri)
  if string.find(request_uri, "#", 1, true) then return nil end
  return M.canonical_local_path(string.match(request_uri, "^[^?]*"))
end

-- requestFacts: what a profile rule can read of a request, from the original request target.
function M.request_facts(method, request_uri, entries, exclude)
  local headers = entry_lookup(entries)
  local query = string.match(request_uri, "^[^#?]*%??([^#]*)")
  local cookies, cookie_count = first_of_each_cookie(headers["cookie"])
  return {
    path = M.local_path_of(request_uri),
    method = method,
    headers = headers,
    query = query_values(query),
    cookies = cookies,
    exclude = exclude,
    absence_known = {
      headers = #entries <= FORWARDED_MAX_NAMES and #exclude.headers <= FORWARDED_MAX_NAMES,
      cookies = cookie_count <= FORWARDED_MAX_NAMES and #exclude.cookies <= FORWARDED_MAX_NAMES,
    },
  }
end

local function path_holds(test, path)
  local value = test.value
  if test.op == "exact" then return path == value end
  if test.op == "prefix" then
    return value == "/" or path == value or string.sub(path, 1, #value + 1) == value .. "/"
  end
  if test.op == "suffix" then return #path >= #value and string.sub(path, -#value) == value end
  return string.find(path, value, 1, true) ~= nil
end

local function value_test_holds(test, value)
  if test.op == "in" then return contains(test.values, value) end
  if test.op == "exact" then return value == test.value end
  if test.op == "prefix" then return string.sub(value, 1, #test.value) == test.value end
  if test.op == "suffix" then return #value >= #test.value and string.sub(value, -#test.value) == test.value end
  return string.find(value, test.value, 1, true) ~= nil
end

-- Any present value satisfying the test is enough, as in the worker; `absent` holds only on none.
local function value_holds(test, present)
  if test.op == "present" then return #present > 0 end
  if test.op == "absent" then return #present == 0 end
  for _, value in ipairs(present) do
    if value_test_holds(test, value) then return true end
  end
  return false
end

local function one_or_none(value)
  if value == nil then return {} end
  return { value }
end

-- matchesRequest: every test present must hold, and on any doubt one does not.
function M.matches_request(match, facts)
  if match.path ~= nil and (facts.path == nil or not path_holds(match.path, facts.path)) then return false end
  if match.method ~= nil and not contains(match.method, facts.method) then return false end

  for name, test in pairs(match.header or {}) do
    if contains(facts.exclude.headers, name) then return false end
    if test.op == "absent" and not facts.absence_known.headers then return false end
    if not value_holds(test, one_or_none(facts.headers[name])) then return false end
  end

  for name, test in pairs(match.query or {}) do
    if is_namespace_param(name) or not value_holds(test, facts.query[name] or {}) then return false end
  end

  for name, test in pairs(match.cookie or {}) do
    if is_namespace_cookie(name) or contains(facts.exclude.cookies, name) then return false end
    if test.op == "absent" and not facts.absence_known.cookies then return false end
    local value = facts.cookies[name]
    -- The worker compares the decoded value, so an escape could make the two disagree.
    if value ~= nil and string.find(value, "%", 1, true) then return false end
    if not value_holds(test, one_or_none(value)) then return false end
  end

  return true
end

local function is_switched_on(rule, switches)
  if rule["then"] == "block" then return switches.blocks end
  if rule["then"] == "relay" then return switches.relays end
  return switches.site_sample_rate == nil or rule.rate > switches.site_sample_rate
end

M.NO_LOCAL_OUTCOME = { kind = "none" }

-- unreadablePathOutcome: a path no rule can read may be a priced path written another way (`/premium/%61`), so it
-- is drawn at the highest rate a sample rule could give it: one with a path test, or one whose other tests hold.
function M.unreadable_path_outcome(profile, facts, switches)
  local highest = nil
  for _, rule in ipairs(profile.rules) do
    if rule["then"] == "sample" and is_switched_on(rule, switches)
      and (rule.match.path ~= nil or M.matches_request(rule.match, facts))
      and (highest == nil or rule.rate > highest.rate) then
      highest = rule
    end
  end

  if highest == nil then return M.NO_LOCAL_OUTCOME end
  return { kind = "sample", ruleId = highest.id, rate = highest.rate }
end

-- localOutcome: { kind = "block", ruleId }, { kind = "relay", ruleId, target }, { kind = "sample", ruleId, rate }
-- or { kind = "none" }.
function M.local_outcome(profile, facts, switches)
  if facts.path == nil then return M.unreadable_path_outcome(profile, facts, switches) end
  if M.is_exempt_path(facts.path) then return M.NO_LOCAL_OUTCOME end

  for _, rule in ipairs(profile.rules) do
    if is_switched_on(rule, switches) and M.matches_request(rule.match, facts) then
      if rule["then"] == "block" then return { kind = "block", ruleId = rule.id } end
      if rule["then"] == "relay" then return { kind = "relay", ruleId = rule.id, target = rule.target } end
      return { kind = "sample", ruleId = rule.id, rate = rule.rate }
    end
  end

  return M.NO_LOCAL_OUTCOME
end

-- What the site set itself: DNA_LOCAL_RULES=false skips block rules, and its own DNA_SAMPLE_RATE
-- lets a sample rule apply only where the rule raises it. `relays` is false where this build cannot relay, or the
-- host's relays are paused.
function M.local_rule_switches(settings, relays)
  return {
    blocks = settings.local_rules,
    relays = relays,
    site_sample_rate = settings.chosen_by_site.sample_rate and settings.sample_rate or nil,
  }
end

function M.local_block_answer(rule_id)
  return M.block_answer({ ruleId = rule_id }, "local-block")
end

-- The answer when the decision call fails, or nil to fall open. A request that took the host's once-a-minute
-- call in place of its local block gets that block; a paying one never falls open.
function M.failed_call_answer(refreshed_block_rule, paying, fail_mode)
  if refreshed_block_rule then return M.local_block_answer(refreshed_block_rule) end
  if paying then return M.payment_unavailable_answer() end
  if fail_mode == "closed" then return M.block_answer(nil, "fail-closed") end
  return nil
end

local function matches_any(matches, facts)
  for _, match in ipairs(matches or {}) do
    if M.matches_request(match, facts) then return true end
  end
  return false
end

-- presentsProfileCredential: a request any of the profile's credentials matches is paying.
function M.presents_profile_credential(profile, facts)
  return matches_any(profile and profile.credentials, facts)
end

-- ── The request body (send-body.ts) ──────────────────────────────────────────

-- Raw bytes. A larger body is named as kept back, never cut: a cut one would parse as something else.
M.SEND_BODY_MAX_BYTES = 1048576

function M.profile_asks_for_body(profile, facts)
  return matches_any(profile and profile.sendBody, facts)
end

local function read_spooled_body(size)
  local file = ngx.req.get_body_file()
  local f = file and io.open(file, "rb")
  if not f then return nil end
  local data = f:read(size)
  f:close()
  return data
end

-- requestBodyField: what the call says of the body, `body` as read_body returns it. A site that keeps bodies
-- back says so on every call, so DNA never asks in vain.
function M.request_body_field(body, asked, allowed)
  if not allowed then return { omitted = "site" } end
  if not asked then return nil end

  local size = body.streamed and body.streamed.size or #body.data
  if size > M.SEND_BODY_MAX_BYTES then return { omitted = "too-large" } end

  local data = body.data or read_spooled_body(size)
  -- Named, never sent as empty: DNA would judge a body the visitor did not send.
  if data == nil then
    M.log_every("spooled body", 60, ngx.ERR, "dna: cannot read a request body from disk, so DNA decides without it")
    return { omitted = "unreadable" }
  end
  return { base64 = ngx.encode_base64(data) }
end

-- ── Budgets, sampling and again (budgets.ts, sampling.ts, again.ts) ──────────

M.BUDGET_BOUNDS = { decision = { 1000, 10000 }, paying = { 5000, 25000 } }

local function bounded(value, bounds, fallback)
  if value == nil then return fallback end
  return math.min(math.max(value, bounds[1]), bounds[2])
end

-- decisionBudgets: a budget the site set itself is never moved; DNA's is held between the bounds.
function M.decision_budgets(settings, profile)
  local budgets = profile and profile.budgets or {}
  local chosen = settings.chosen_by_site
  return {
    timeout_ms = chosen.timeout_ms and settings.timeout_ms
      or bounded(budgets.decisionMs, M.BUDGET_BOUNDS.decision, settings.timeout_ms),
    payment_timeout_ms = chosen.payment_timeout_ms and settings.payment_timeout_ms
      or bounded(budgets.payingMs, M.BUDGET_BOUNDS.paying, settings.payment_timeout_ms),
  }
end

M.SAMPLE_RATE_HEADER = "x-d3-sample-rate"

function M.sample_rate_for(outcome, site_rate)
  if outcome.kind == "sample" then return outcome.rate end
  return site_rate
end

-- Signed requests and DNA's own endpoints are always sent: the traffic DNA exists for, and the
-- links a fully covered page hands out.
function M.always_sent(by_name, paths)
  if by_name["signature"] ~= nil or by_name["signature-input"] ~= nil then return true end
  for _, path in ipairs(paths) do
    if string.sub(path, 1, 16) == "/.well-known/d3/" or path == "/.well-known/poppy.json" then return true end
  end
  return false
end

local function uniform()
  local bytes = random.bytes(4)
  local a, b, c, d = string.byte(bytes, 1, 4)
  return (((a * 256 + b) * 256 + c) * 256 + d) / 4294967296
end

-- drawSampleRate: the rate a sent request reports, 1 for one always sent, or nil to skip the call.
-- A paying request is never skipped: that would serve a paid page free.
function M.draw_sample_rate(rate, paying, always, draw)
  if rate >= 1 or paying or always then return 1 end
  if (draw or uniform)() < rate then return rate end
  return nil
end

-- asksAgain: only a pass without a payment asks again, and only with an object: `true` or `null` is not an `again`.
function M.asks_again(decision)
  return is_record(decision.again) and decision.action == "pass" and decision.payment == nil
end

-- againAsksForBody: a name this build does not know is not sent.
function M.again_asks_for_body(decision)
  local send = decision.again.send
  return is_array(send) and contains(send, "body")
end

local function readable_names(raw, is_readable)
  local names = array()
  if not is_array(raw) then return names end
  for _, name in ipairs(raw) do
    if #names == LIMITS.send_values then break end
    if type(name) == "string" and is_readable(name) then names[#names + 1] = name end
  end
  return names
end

-- againAsksForValues: a name it may not ask for, or one past the limit, is left out and the call still goes.
function M.again_asks_for_values(decision)
  local send, values = decision.again.send, decision.again.values
  if not is_array(send) or not contains(send, "values") or not is_record(values) then return NO_VALUES end

  return {
    headers = readable_names(values.headers, NAME_CHECKS.header),
    cookies = readable_names(values.cookies, NAME_CHECKS.cookie),
  }
end

-- valuesToSend: those the site always sends, those the profile names, and those an `again` asks for.
function M.values_to_send(site, profile, again)
  local out = { headers = array(), cookies = array() }
  for _, source in ipairs({ site, profile and profile.sendValues or NO_VALUES, again or NO_VALUES }) do
    for kind, names in pairs(out) do
      for _, name in ipairs(source[kind]) do names[#names + 1] = name end
    end
  end
  return out
end

-- againBudgetMs: how long the one extra call may take: the budget asked for, within the request kind's bounds,
-- unless the site set its own.
function M.again_budget_ms(decision, paying, budgets, chosen_by_site)
  local own = paying and budgets.payment_timeout_ms or budgets.timeout_ms
  if (paying and chosen_by_site.payment_timeout_ms) or (not paying and chosen_by_site.timeout_ms) then return own end

  local asked = decision.again.budgetMs
  if type(asked) ~= "number" or asked ~= asked or asked == math.huge or asked == -math.huge then return own end

  local bounds = paying and M.BUDGET_BOUNDS.paying or M.BUDGET_BOUNDS.decision
  return math.min(math.max(math.floor(asked + 0.5), bounds[1]), bounds[2])
end

-- ── The profile store (profile-store.ts) ─────────────────────────────────────

-- The site's lua_shared_dict, so every worker holds the same profile. Without it each worker keeps
-- its own, as an SDK keeps one per isolate.
M.PROFILE_DICT = "dna_profiles"
-- The longest a host goes without a call while requests arrive that a block rule or sampling would answer without one.
M.PROFILE_REFRESH_S = 60
-- How long a host's relay rules give way after a relay fails, so a service that is down costs one request a minute.
M.RELAY_PAUSE_S = 60
local PROFILE_MAX_HOSTS_PER_WORKER = 256

local function worker_dict(size, adds_per_ttl)
  local cache = lrucache.new(size)
  local window_ends, adds = 0, 0
  return {
    get = function(_, key) return cache:get(key) end,
    set = function(_, key, value, ttl) cache:set(key, value, ttl) return true end,
    add = function(_, key, value, ttl)
      if cache:get(key) ~= nil then return false end

      -- Past this many, a key added would push out one still counting, and every host would claim a turn again.
      if ngx.now() >= window_ends then window_ends, adds = ngx.now() + ttl, 0 end
      if adds >= adds_per_ttl then return false end

      adds = adds + 1
      cache:set(key, value, ttl)
      return true
    end,
    delete = function(_, key) cache:delete(key) end,
  }
end

local per_worker_profiles = worker_dict(4 * PROFILE_MAX_HOSTS_PER_WORKER, PROFILE_MAX_HOSTS_PER_WORKER)
local parsed_profiles = lrucache.new(PROFILE_MAX_HOSTS_PER_WORKER)

local function profile_dict()
  local shared = ngx.shared[M.PROFILE_DICT]
  if shared then return shared end

  M.log_every("profile dict", 3600, ngx.WARN, "dna: no lua_shared_dict ", M.PROFILE_DICT,
    ", so each nginx worker keeps its own profile of DNA's rules")
  return per_worker_profiles
end

function M.profile_host(host)
  if type(host) ~= "string" or not string.find(host, "^[\33-\126]*$") then return nil end

  local lowered = string.lower(host)
  local port_at
  if string.sub(lowered, 1, 1) == "[" then
    local close = string.find(lowered, "]:", 1, true)
    port_at = close and close + 1
  else
    port_at = string.find(lowered, ":", 1, true)
  end
  local named = (port_at and port_at > 1) and string.sub(lowered, 1, port_at - 1) or lowered
  named = (string.gsub(named, "%.+$", ""))
  if string.find(named, "^%[[0-9a-f:.]+%]$") then return named end
  if string.find(named, "^[a-z0-9_%-][a-z0-9_.%-]*$") and not string.find(named, "..", 1, true) then return named end
  return nil
end

-- The profile held for the host, parsed once per worker for each one stored.
function M.held_profile(host)
  local stored = profile_dict():get("p:" .. host)
  if stored == nil then return nil end

  local cached = parsed_profiles:get(host)
  if cached and cached.stored == stored then return cached.profile end

  local profile = M.parse_profile(M.json_decode(stored))
  parsed_profiles:set(host, { stored = stored, profile = profile })
  return profile
end

-- Two clocks, since a shared dict tells nobody when a profile runs out: the first request without one finds the
-- other clock unset and asks again, rather than being drawn at the site's own rate.
local function refresh_key(host, held)
  return (held and "r:" or "n:") .. host
end

-- takeFromDecision: "none", "taken", "dropped" or "refused". One this build cannot read is refused,
-- and the old one goes too, because DNA sent a new one only since the old one is out of date.
function M.take_profile(host, raw)
  if raw == nil then return "none" end

  local dict = profile_dict()
  local profile = raw ~= NULL and M.parse_profile(raw) or nil
  if profile == nil then
    dict:delete("p:" .. host)
    return raw == NULL and "dropped" or "refused"
  end

  local stored = M.json_encode(raw)
  if not dict:set("p:" .. host, stored, profile.ttlSeconds) then
    dict:delete("p:" .. host)
    return "refused"
  end
  M.note_call(host, true)
  -- A profile that lives under a minute must not run out while this clock still counts.
  M.give_back_turn(host, false)
  parsed_profiles:set(host, { stored = stored, profile = profile })
  return "taken"
end

-- claimRefresh: true where the host has had no call for a minute, across workers. That request takes one, and
-- claims the turn.
function M.claim_refresh(host, held)
  return profile_dict():add(refresh_key(host, held), true, M.PROFILE_REFRESH_S) == true
end

-- giveBackTurn: the request that claimed the turn ended without a call, so the next one may claim it.
function M.give_back_turn(host, held)
  profile_dict():delete(refresh_key(host, held))
end

-- noteCall: a call is being made, so the host's next refresh turn is a minute from now.
function M.note_call(host, held)
  profile_dict():set(refresh_key(host, held), true, M.PROFILE_REFRESH_S)
end

-- pauseRelays, relaysPaused: shared as widely as the profile whose rules they switch off.
function M.pause_relays(host) profile_dict():set("s:" .. host, true, M.RELAY_PAUSE_S) end
function M.relays_paused(host) return profile_dict():get("s:" .. host) == true end

-- ── The phases ───────────────────────────────────────────────────────────────

-- nginx reads `X_D3_Tier` as the same header under underscores_in_headers, so every spelling goes.
local function clear_every_spelling(names)
  for name in pairs(ngx.req.get_headers(0, true)) do
    if names[hyphenated(name)] then ngx.req.clear_header(name) end
  end
end

local VERDICT_HEADERS = { ["x-d3-tier"] = true, ["x-d3-identity"] = true }

-- Only DNA's verdict may reach the upstream under these names, never a visitor's.
function M.clear_verdict_headers() clear_every_spelling(VERDICT_HEADERS) end

-- A plan's request steps on what the origin gets. Once M.strip_for_origin has run, so no step sees a credential.
local function step_origin_request(steps)
  apply_request_steps(steps, {
    header = function(name) return M.lookup(M.header_entries(ngx.req.get_headers(0)))[name] end,
    set_header = function(name, value) ngx.req.set_header(name, value) end,
    clear_header = function(name) clear_every_spelling({ [hyphenated(name)] = true }) end,
    query = function() return ngx.var.args or "" end,
    -- $args, as in M.strip_for_origin.
    set_query = function(query) ngx.var.args = query end,
  })
end

-- No credential of ours and no visitor's verdict reaches the origin, in a header,
-- a cookie or the URL, whether DNA answered, failed, or is turned off.
function M.strip_for_origin(by_name)
  for _, name in ipairs(M.ORIGIN_STRIPPED_HEADERS) do ngx.req.clear_header(name) end
  M.clear_verdict_headers()

  local cookie = by_name["cookie"]
  -- Every cookie of ours: the visitor id is the one a browser carries with no
  -- credential beside it, and a check for the two credentials left it behind.
  if cookie and M.holds_own_cookie(cookie) then
    local kept = M.strip_own_cookies(cookie)
    if kept == nil then ngx.req.clear_header("Cookie") else ngx.req.set_header("Cookie", kept) end
  end

  -- $args, not ngx.req.set_uri_args(): that re-escapes, so a %XX already in the
  -- query would reach the origin double-encoded.
  local args = ngx.var.args
  if args ~= nil and args ~= "" then
    local kept = string.sub(M.strip_pay_params("?" .. args), 2)
    if kept ~= args then ngx.var.args = kept end
  end
end

local BODY_CHUNK = 65536

-- starts_as_json for a body on disk, read past `first` while only whitespace leads,
-- since padding would otherwise hide a call. Leaves the file just after `first`.
local function file_starts_as_json(f, first)
  local byte, chunk = first_value_byte(first), first
  while byte == nil and chunk ~= nil and chunk ~= "" do
    chunk = f:read(BODY_CHUNK)
    byte = chunk and first_nonspace_byte(chunk, 1)
  end
  f:seek("set", #first)
  return opens_json(byte)
end

-- The site's own body buffer can be larger than the relay's message limit.
local function body_exceeds_limit(max_bytes)
  return max_bytes and (tonumber(ngx.var.content_length) or 0) > max_bytes
end

-- The body as the payload needs it. In memory, or a JSON call small enough to
-- read, it comes back whole. Anything else nginx spilled to disk is streamed for
-- its digest and, for JSON, searched for our credential keys, never held whole.
function M.read_body(method, content_type, max_bytes)
  if body_exceeds_limit(max_bytes) then return {} end
  ngx.req.read_body()
  -- nginx knows a chunked body's length only after reading it. Check before copying it into Lua.
  if body_exceeds_limit(max_bytes) then return {} end
  local data = ngx.req.get_body_data()
  if data ~= nil then return { data = data } end

  local file = ngx.req.get_body_file()
  local f = file and io.open(file, "rb")
  if not f then return { data = "" } end

  local json_call = method == "POST" and is_json_type(content_type)
  local size = f:seek("end")
  if max_bytes and size > max_bytes then f:close() return {} end
  f:seek("set")
  local first = f:read(BODY_CHUNK) or ""
  local looks_json = file_starts_as_json(f, first)
  -- Small enough to parse, and a call may be in it: read whole.
  if (json_call or looks_json) and size <= M.MCP_BODY_MAX_BYTES then
    local whole = first .. (f:read("*a") or "")
    f:close()
    return { data = whole }
  end

  -- Otherwise searched only where a call could be: a JSON POST, or a body that starts as JSON.
  local search = json_call or looks_json
  local digest, tail, names, jsonrpc = sha256:new(), "", false, false
  local chunk = first
  while chunk ~= nil and chunk ~= "" do
    digest:update(chunk)
    if search then
      -- The previous chunk's tail keeps a key split across two chunks findable.
      local window = tail .. chunk
      names = names or names_credential(window)
      jsonrpc = jsonrpc or find_quoted(window, '"jsonrpc"')
      tail = string.sub(chunk, -32)
    end
    chunk = f:read(BODY_CHUNK)
  end
  f:close()

  return { streamed = {
    size = size,
    digest = "sha-256=:" .. ngx.encode_base64(digest:final()) .. ":",
    names_credential = names,
    jsonrpc = jsonrpc and looks_json,
    -- Only a JSON POST past the read cap is streamed and still a call.
    too_large = json_call,
  } }
end

-- `body` as read_body returns it.
function M.body_may_carry_credential(body)
  if body.streamed then return body.streamed.names_credential end
  return starts_as_json(body.data) and names_credential(body.data)
end

-- After M.access raised, at whatever point: whether the request may pay, so it is
-- answered 502 rather than served free. A key in a JSON body counts, read or not.
function M.may_pay_after_error(by_name, args, body)
  return M.presents_payment(by_name, args, {})
    or string_or_nil(by_name[MCP_DNA_KEY_HEADER]) ~= nil
    or M.body_may_carry_credential(body)
end

-- Whether the request carries a credential the host's profile names. Only the full install holds one.
local function presents_held_credential(revision, entries, exclude)
  if revision ~= M.ADAPTER_SET then return false end

  local profile_host = M.profile_host(ngx.var.http_host or ngx.var.host)
  local profile = profile_host and M.held_profile(profile_host)
  return profile ~= nil and M.presents_profile_credential(profile,
    M.request_facts(ngx.req.get_method(), ngx.var.request_uri, entries, exclude))
end

-- For dna_access.lua once M.access has raised: strips the request, returns whether it may pay.
-- The revision is read as dna_access.lua reads it, since the 1.3.0 file passes none.
function M.contain_access_error()
  local revision = ngx.ctx.dna_revision or M.ADAPTER_SET
  local entries = M.header_entries(ngx.req.get_headers(0))
  local by_name = M.lookup(entries)
  local body = M.read_body(ngx.req.get_method(), by_name["content-type"])
  local paying = M.may_pay_after_error(by_name, ngx.var.args, body)
    or presents_held_credential(revision, entries, M.cached_settings(os.getenv).exclude)
  M.strip_for_origin(by_name)
  return paying
end

-- Our build of this install, by its own version. A copy you change sends a type of its own (PROTOCOL.md, Naming your adapter).
-- Only the full install sends it: web_bot_auth_verify.lua runs revision 1, a different build.
local DNA_ADAPTER = "openresty:1.8.0"

local function post_decision(settings, payload, budget_ms, sample_rate)
  local httpc = http.new()
  httpc:set_timeout(budget_ms)
  return httpc:request_uri(settings.endpoint, {
    method = "POST",
    body = M.json_encode(payload),
    ssl_verify = true,
    headers = {
      ["Content-Type"] = "application/json",
      ["Authorization"] = settings.api_key and ("Bearer " .. settings.api_key) or nil,
      ["dna-adapter"] = payload.adapterSet == M.ADAPTER_SET and DNA_ADAPTER or nil,
      [M.SAMPLE_RATE_HEADER] = sample_rate and js_number_string(sample_rate) or nil,
    },
  })
end

-- set_timeout bounds each socket step, not the call: a resolver that never
-- answers, or a decision trickled a byte at a time, would hold the request far
-- past the budget. The call races a sleep, and the loser is killed.
local function with_deadline(budget_ms, fn, ...)
  if http == nil then return nil, "lua-resty-http did not load" end
  local call = ngx.thread.spawn(fn, ...)
  local clock = ngx.thread.spawn(function() ngx.sleep(budget_ms / 1000) end)
  local ok, res, err, body = ngx.thread.wait(call, clock)
  ngx.thread.kill(call)
  ngx.thread.kill(clock)
  if not ok then return nil, tostring(res) end
  if res == nil and err == nil then return nil, "deadline" end
  return res, err, body
end

local MCP_RELAY_TIMEOUT_MS = 30000
local SITE_MCP_BODY_MAX_BYTES = 65536
local MCP_JSON_STATUS = set_of({ 200, 400, 404, 413, 415, 429 })

-- The TLS options table in connect() arrived with lua-resty-http 0.16.
function M.site_mcp_http_supported(version)
  local major, minor = (version or ""):match("^(%d+)%.(%d+)")
  return major ~= nil and (tonumber(major) > 0 or tonumber(minor) >= 16)
end

function M.site_mcp_body(body)
  if body.data and #body.data <= SITE_MCP_BODY_MAX_BYTES then return body.data end
end

-- The decision URL's own host and port, reached over HTTPS with our key, or nil.
local function dna_https_host(settings)
  if not http or not M.site_mcp_http_supported(http._VERSION) then return nil end
  local endpoint = settings.endpoint
  if not settings.api_key or not endpoint then return nil end
  if not endpoint:match("^https://") or endpoint:match("^https://[^/?#]*@") then return nil end
  local parts = http:parse_uri(endpoint)
  if not parts or not parts[2]:match("^[%w.%-]+$") or not parts[4]:match("^/") then return nil end
  return { host = parts[2], port = parts[3] }
end

function M.site_mcp_target(settings, scheme, authority, origin)
  local site = string.lower((string.gsub(authority or "", ":443$", "")))
  if scheme ~= "https" or not site:match("^[a-z0-9.%-]+$") or (origin and origin ~= "https://" .. site) then
    return nil, 403
  end
  for _, name in ipairs({ "content-type", "mcp-session-id", "mcp-protocol-version" }) do
    if contains(settings.exclude.headers, name) then return nil, 404 end
  end
  local target = dna_https_host(settings)
  if target == nil then return nil, 404 end
  target.site = site
  return target
end

function M.site_mcp_headers(settings, target, incoming, ip)
  local headers = {
    authorization = "Bearer " .. settings.api_key,
    ["x-d3-site-host"] = target.site,
    ["x-d3-real-ip"] = ip,
  }
  for _, name in ipairs({ "content-type", "mcp-session-id", "mcp-protocol-version", "mcp-method", "mcp-name",
    "accept", "user-agent" }) do
    if not contains(settings.exclude.headers, name) then headers[name] = incoming[name] end
  end
  return headers
end

local function site_mcp_json_headers()
  return { ["content-type"] = "application/json", ["x-content-type-options"] = "nosniff" }
end

function M.site_mcp_response(res)
  if not res then return 503 end
  local status = res.status
  if status == 202 or status == 204 then return status end
  local kind = res.headers["content-type"]
  if not MCP_JSON_STATUS[status] or type(kind) ~= "string" or
      string.lower(trim(kind:match("^[^;]*"))) ~= "application/json" then
    return status == 404 and 404 or 503
  end

  local chunks, size = {}, 0
  while true do
    local chunk, err = res.body_reader(BODY_CHUNK)
    if err then return 503 end
    if not chunk then break end
    size = size + #chunk
    if size > M.MCP_RESULT_MAX_BYTES then return 503 end
    chunks[#chunks + 1] = chunk
  end
  if size == 0 then return 503 end
  local headers = site_mcp_json_headers()
  for _, name in ipairs({ "mcp-session-id", "mcp-protocol-version", "retry-after" }) do
    if type(res.headers[name]) == "string" then headers[name] = res.headers[name] end
  end
  return status, headers, table.concat(chunks)
end

local function relay_site_mcp(target, request)
  local client = http.new()
  client:set_timeout(MCP_RELAY_TIMEOUT_MS)
  local ok = client:connect({
    scheme = "https", host = target.host, port = target.port, ssl_server_name = target.host, ssl_verify = true,
  })
  if not ok then return 503 end
  local status, headers, body = M.site_mcp_response(client:request(request))
  client:close()
  return status, headers, body
end

function M.site_mcp()
  local settings = M.cached_settings(os.getenv)
  local incoming = M.lookup(M.header_entries(ngx.req.get_headers(0)))
  local target, denied = M.site_mcp_target(settings, ngx.var.scheme, ngx.var.http_host, incoming.origin)
  if not target then return denied end
  local method = ngx.req.get_method()
  if method ~= "POST" and method ~= "DELETE" then return 405, { Allow = "POST, DELETE" } end
  local request = {
    method = method, path = "/v1/site-mcp",
    headers = M.site_mcp_headers(settings, target, incoming, ngx.var.remote_addr),
  }
  if method == "POST" then
    request.body = M.site_mcp_body(M.read_body(method, "application/json", SITE_MCP_BODY_MAX_BYTES))
    if not request.body then
      return 413, site_mcp_json_headers(),
        '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"The message is larger than 64 KB."}}'
    end
  end
  return with_deadline(MCP_RELAY_TIMEOUT_MS, relay_site_mcp, target, request)
end

-- Our own answer, whole: the response ends here.
local function respond(built)
  ngx.status = built.status
  for _, pair in ipairs(built.headers) do ngx.header[pair[1]] = pair[2] end
  if #built.set_cookies > 0 then ngx.header["Set-Cookie"] = built.set_cookies end
  -- Lua would otherwise fill in nginx's default_type.
  if not built.content_type then ngx.header["Content-Type"] = nil end
  if built.body then
    ngx.print(built.body)
  else
    -- Without this, nginx fills an empty 302 with its own HTML page.
    ngx.header["Content-Length"] = 0
    ngx.send_headers()
  end

  return ngx.exit(ngx.HTTP_OK)
end

-- ── Relay (relay.ts) ─────────────────────────────────────────────────────────

M.RELAY_PATH = "/v1/relay"
-- On an answer DNA means the visitor to see. Anything else is an error of the relay itself.
M.RELAY_MARKER = "x-d3-relay"
-- The longest a relayed answer may go quiet once it has begun.
local RELAY_IDLE_MS = 120000

-- relayEndpoint: nil when relay is switched off, or nothing would authenticate it over HTTPS.
function M.relay_endpoint(settings)
  local at = settings.relay and dna_https_host(settings) or nil
  if at == nil then return nil end
  at.bearer, at.exclude, at.carry_allowed = settings.api_key, settings.exclude, settings.relay_carry
  return at
end

-- A failed relay's body is already sent for any other method.
function M.can_fall_back_to_origin(method, target)
  return target.onFail ~= "error" and (method == "GET" or method == "HEAD")
end

-- The headers `Connection` says end at this hop.
local function connection_names(header)
  if type(header) == "table" then header = table.concat(header, ",") end
  local names = {}
  for name in string.gmatch(header or "", "[^,%s]+") do names[hyphenated(name)] = true end
  return names
end

local function is_relayed(name, exclude, carries)
  local plain = hyphenated(name)
  if HOP_BY_HOP_HEADERS[plain] or plain == "expect" then return false end
  if contains(exclude.headers, name) or contains(exclude.headers, plain) then return false end
  if string.sub(plain, 1, 5) == "x-d3-" or string.sub(plain, 1, 6) == "d3pay-" then return false end
  if plain == "authorization" or plain == "cookie" then return carries end
  if NEVER_FORWARDED[plain] then return false end
  -- The session it names is one of the MCP server the relay answers for, which is DNA's own.
  return carries or plain == "mcp-session-id" or not is_held_header(plain)
end

-- relayRequestHeaders. `request`: method, uri, host, ip and header entries, as the visitor sent them.
function M.relay_headers(request, at, target)
  local carries = target.carry == "all" and at.carry_allowed
  local headers = {}
  local by_name = entry_lookup(request.entries)
  local hops = connection_names(by_name["connection"])
  for _, entry in ipairs(request.entries) do
    if not hops[hyphenated(entry[1])] and is_relayed(entry[1], at.exclude, carries) then headers[entry[1]] = entry[2] end
  end

  -- Ours travel as their headers, never as cookies.
  if headers.cookie then
    headers.cookie = M.cookies_without(headers.cookie, function(name)
      return is_namespace_cookie(name) or contains(at.exclude.cookies, name)
    end)
  end
  for name, value in pairs(own_credential_headers(by_name["cookie"])) do headers[name] = value end

  -- The relay's own Authorization is our key, so a carried one travels under a name only we set.
  if headers.authorization then headers["x-d3-carry-authorization"] = headers.authorization end
  headers.authorization = "Bearer " .. at.bearer
  headers["x-d3-relay-service"] = target.to
  headers["x-d3-method"] = request.method
  headers["x-d3-host"] = request.host
  headers["x-d3-uri"] = request.uri
  headers["x-d3-real-ip"] = request.ip
  return headers
end

-- servedAnswer: the headers the visitor gets, or nil for an answer DNA did not mark as served.
function M.relayed_answer_headers(headers)
  if headers[M.RELAY_MARKER] ~= "served" then return nil end

  local out = {}
  for name, value in pairs(headers) do
    local plain = hyphenated(name)
    if not HOP_BY_HOP_HEADERS[plain] and plain ~= M.RELAY_MARKER and plain ~= M.REF_HEADER then out[plain] = value end
  end
  out["x-d3-edge"] = "relay"
  return out
end

-- The visitor's body whole: from memory, or read from nginx's file as it is sent. nil and an error for one it
-- cannot read, which is never sent as empty.
function M.relay_body(method)
  if method == "GET" or method == "HEAD" then return "", 0 end
  ngx.req.read_body()
  local data = ngx.req.get_body_data()
  if data then return data, #data end

  local path = ngx.req.get_body_file()
  if path == nil then return "", 0 end
  local f = io.open(path, "rb")
  if not f then return nil, "cannot read the request body from disk" end

  local size = f:seek("end")
  f:seek("set")
  return function()
    local chunk = f:read(BODY_CHUNK)
    if chunk == nil then f:close() end
    return chunk
  end, size
end

local function connect_and_send(at, budget_ms, request)
  local client = http.new()
  client:set_timeout(budget_ms)
  local connected, connect_error = client:connect({
    scheme = "https", host = at.host, port = at.port, ssl_server_name = at.host, ssl_verify = true,
  })
  if not connected then return nil, connect_error or "cannot connect" end

  local res, request_error = client:request(request)
  if res then return res, nil, client end
  client:close()
  return nil, request_error or "no answer"
end

-- Sends the request to DNA's relay. The answer to serve, its headers and its connection, or nothing when it is not
-- served, which pauses the host's relay rules.
local function open_relay(at, target, request, profile_host)
  local body, size = M.relay_body(request.method)
  local res, err, client = nil, size, nil
  if body ~= nil then
    local headers = M.relay_headers(request, at, target)
    -- Empty rather than absent, or lua-resty-http would put its own name there.
    headers["user-agent"] = headers["user-agent"] or ""
    if size > 0 then headers["content-length"] = tostring(size) end
    local budget_ms = target.budgetMs or M.RELAY_BUDGET_MS.default
    res, err, client = with_deadline(budget_ms, connect_and_send, at, budget_ms,
      { method = request.method, path = M.RELAY_PATH, headers = headers, body = size > 0 and body or nil })
  end

  local answer_headers = res and M.relayed_answer_headers(res.headers)
  if answer_headers then return { res = res, headers = answer_headers, client = client } end

  if client then client:close() end
  -- A body this server cannot read says nothing of DNA's relay.
  if profile_host and body ~= nil then M.pause_relays(profile_host) end
  M.log_every("relay " .. target.to, 10, ngx.WARN, "dna: relay ", target.to, " not served (",
    err or ("HTTP " .. res.status), "), and again until this stops")
  return nil
end

-- withPaymentHeaders over a relayed answer: set beside what DNA's service answered.
local function add_receipt_to_relayed(payment)
  local paid_headers = M.header_safe_payment_headers(payment and payment.headers)
  local cookies = M.payment_set_cookies(payment)
  if next(paid_headers) == nil and #cookies == 0 then return end

  for name, value in pairs(paid_headers) do
    local lowered = string.lower(name)
    if lowered ~= "set-cookie" then
      local held = M.MERGED_HEADERS[lowered] and joined(ngx.header[name]) or nil
      ngx.header[name] = held and held .. ", " .. value or value
    end
  end
  if #cookies > 0 then
    local held = ngx.header["Set-Cookie"]
    local all = type(held) == "table" and copy(held) or { held }
    for _, cookie in ipairs(cookies) do all[#all + 1] = cookie end
    ngx.header["Set-Cookie"] = all
  end
  ngx.header["Cache-Control"] = M.private_cache_control(joined(ngx.header["Cache-Control"]))
end

-- Whether the answer reached its own end: one cut short must not look whole to the visitor.
local function stream_body(res)
  local framed = res.headers["Content-Length"] ~= nil or http.transfer_encoding_is_chunked(res.headers)
  while res.body_reader do
    local chunk, err = res.body_reader(BODY_CHUNK)
    if chunk and chunk ~= "" then
      -- A visitor who left ends the relay.
      if not ngx.print(chunk) or not ngx.flush(true) then return false end
    end
    if err then return err == "closed" and not framed end
    if not chunk then return true end
  end
  return true
end

local function send_relayed(relayed, payment)
  relayed.client:set_timeout(RELAY_IDLE_MS)
  ngx.status = relayed.res.status
  for name, value in pairs(relayed.headers) do ngx.header[name] = value end
  add_receipt_to_relayed(payment)
  ngx.header["x-d3-edge"] = "relay"
  -- Lua would otherwise fill in nginx's default_type.
  if relayed.headers["content-type"] == nil then ngx.header["Content-Type"] = nil end
  ngx.send_headers()
  ngx.flush(true)
  return stream_body(relayed.res)
end

-- Streams DNA's answer and ends the request. An error here must not reach dna_access.lua, which would call the
-- origin after part of this answer went out.
local function serve_relayed(relayed, payment)
  local ok, whole = pcall(send_relayed, relayed, payment)
  relayed.client:close()
  if not ok then ngx.log(ngx.ERR, "dna: a relayed answer broke off: ", whole) end
  return ngx.exit(ok and whole and ngx.HTTP_OK or ngx.ERROR)
end

local function is_decision(decision)
  return is_record(decision) and (decision.action == "pass" or decision.action == "block")
end

-- Asks DNA about one request and answers as it says: the page, a block, or a
-- gate's own answer. Fails open, except for a request that pays. `revision` is
-- what the install honours: 3 from dna.server.conf, which also installs the
-- response half, 1 from an access line alone. Only revision 3 names its build,
-- so only it is sent a profile and holds one.
function M.access(revision, has_relay)
  -- M.log reads this: a location whose own access_by_lua replaced DNA's never sets it.
  ngx.ctx.dna_asked = true

  -- Decided already, before an internal redirect (try_files, index, error_page):
  -- every answer that lets the request on sets x-d3-edge, and the credentials are
  -- already off the request, so a second decision would read a paying visitor as
  -- an unpaid one. It holds across both entry points, so a config upgraded in one
  -- location and not another still decides once.
  if ngx.header["x-d3-edge"] ~= nil then return end

  local entries = M.header_entries(ngx.req.get_headers(0))
  local by_name = M.lookup(entries)

  local settings = M.cached_settings(os.getenv)
  if not settings.endpoint then
    M.strip_for_origin(by_name)
    ngx.header["x-d3-edge"] = "disabled"
    return
  end

  -- $uri, the path nginx routes on: decoded and its dot segments resolved, so
  -- `/.well-known/acme-challenge/../../page` is `/page` here too.
  if M.is_acme_challenge(ngx.var.uri) then
    M.strip_for_origin(by_name)
    ngx.header["x-d3-edge"] = "pass"
    return
  end

  local method = ngx.req.get_method()
  local request_uri = ngx.var.request_uri
  local host = ngx.var.http_host or ngx.var.host
  local request_id = ngx.var.request_id

  local profile_host = M.profile_host(host)
  local holds_profiles = revision == M.ADAPTER_SET and profile_host ~= nil
  local profile = holds_profiles and M.held_profile(profile_host) or nil
  local facts = M.request_facts(method, request_uri, entries, settings.exclude)
  local relay_at = revision == M.ADAPTER_SET and M.relay_endpoint(settings) or nil
  local outcome = M.NO_LOCAL_OUTCOME
  if profile then
    local relays = relay_at ~= nil and not M.relays_paused(profile_host)
    outcome = M.local_outcome(profile, facts, M.local_rule_switches(settings, relays))
  end
  -- Not reported: the endpoint already applies the same rule, and a refresh turn is how it corrects one.
  local rate = M.sample_rate_for(outcome, settings.sample_rate)
  local always_sent = M.always_sent(by_name, { M.path_of(request_uri), ngx.var.uri })
  local refresh = holds_profiles and (outcome.kind == "block" or outcome.kind == "relay" or (rate < 1 and not always_sent))
    and M.claim_refresh(profile_host, profile ~= nil)
  if refresh then rate = 1 end
  if outcome.kind == "block" and not refresh then return respond(M.local_block_answer(outcome.ruleId)) end

  local relayable = { method = method, uri = request_uri, host = host, ip = ngx.var.remote_addr, entries = entries }
  -- Whether the profile's relay rule answered. Where it did not, the origin may still serve the request.
  local function answer_by_relay_rule(payment)
    local relayed = open_relay(relay_at, outcome.target, relayable, profile_host)
    if relayed then
      serve_relayed(relayed, payment)
      return true
    end
    if M.can_fall_back_to_origin(method, outcome.target) then return false end

    respond(M.with_payment_headers(M.fail_closed_answer("relay_unavailable"), payment))
    return true
  end

  local relay_rule_failed = false
  if outcome.kind == "relay" and not refresh then
    if answer_by_relay_rule(nil) then return end
    relay_rule_failed = true
  end

  local body = M.read_body(method, by_name["content-type"])
  local request = {
    method = method,
    url = request_uri,
    host = host,
    ip = ngx.var.remote_addr,
    secure = ngx.var.scheme == "https",
    timestamp = ngx.now(),
    entries = entries,
    body = body.data,
    streamed = body.streamed,
  }
  local supports_site_mcp = has_relay and revision == M.ADAPTER_SET
    and M.site_mcp_target(settings, ngx.var.scheme, ngx.var.http_host) ~= nil
  local function extract_under(held, again_values)
    local extracted, carriage = M.extract(request, {
      revision = revision, exclude = settings.exclude, debug = settings.debug_log_raw_payload,
      send_values = M.values_to_send(settings.send_values, held, again_values),
    })
    extracted.requestId = request_id
    extracted.profileId = held and held.id or nil
    extracted.supportsSiteMcp = supports_site_mcp or nil
    return extracted, carriage
  end
  local payload, mcp = extract_under(profile)

  local function add_body(held, body_asked)
    payload.body = M.request_body_field(body, body_asked or M.profile_asks_for_body(held, facts), settings.send_body)
  end

  local state = {
    ref = request_id,
    request_id = request_id,
    host = host,
    path = M.path_of(request_uri),
    method = method,
    revision = revision,
  }
  ngx.ctx.dna = state
  if revision == M.ADAPTER_SET then
    M.save_state(request_id, state)
    ngx.header[M.REF_HEADER] = request_id
  end

  -- Our own answer, whole. The report carries it.
  local function send(built)
    state.mode = built.mode
    state.answer = built
    return respond(built)
  end

  -- Also on fail-open: an endpoint we could not reach is no reason to hand the origin a credential.
  local function to_origin()
    M.strip_for_origin(by_name)
    if mcp and mcp.origin_body then
      ngx.req.set_body_data(mcp.origin_body)
      ngx.req.clear_header("Content-Digest")
    end
  end

  local paying = M.presents_payment(by_name, ngx.var.args, payload.headers)
    or M.presents_profile_credential(profile, facts)

  if mcp and mcp.unreadable_credential then
    if refresh then M.give_back_turn(profile_host, profile ~= nil) end
    return send(M.unreadable_call_answer(mcp.unreadable_reason))
  end

  -- No decision and no report: an unsampled request costs what the install costs uninstalled.
  local function serve_undecided(mode)
    to_origin()
    state.mode = mode
    state.no_report = true
    ngx.header["x-d3-edge"] = mode
  end

  if relay_rule_failed then return serve_undecided("fail-open") end

  local drawn = M.draw_sample_rate(rate, paying, always_sent)
  if drawn == nil then return serve_undecided("unsampled") end
  local stated_rate = (settings.sample_rate < 1 or rate < 1) and drawn or nil

  local budgets = M.decision_budgets(settings, profile)
  local function ask(budget_ms)
    local res, err = with_deadline(budget_ms, post_decision, settings, payload, budget_ms, stated_rate)
    local decision = res and res.status >= 200 and res.status < 300 and M.json_decode(res.body) or nil
    if is_decision(decision) then return decision, res end
    return nil, res, err
  end

  add_body(profile, false)
  if holds_profiles then M.note_call(profile_host, profile ~= nil) end
  local decision, res, err = ask(paying and budgets.payment_timeout_ms or budgets.timeout_ms)
  -- One more call, under the profile the first answer carried, whose credentials make the request
  -- paying from here on. A second `again` is a failed call.
  if decision and M.asks_again(decision) then
    if holds_profiles then M.take_profile(profile_host, decision.profile) end
    local held = holds_profiles and M.held_profile(profile_host) or nil
    paying = paying or M.presents_profile_credential(held, facts)
    payload = extract_under(held, M.again_asks_for_values(decision))
    payload.again = true
    add_body(held, M.again_asks_for_body(decision))
    decision, res, err = ask(M.again_budget_ms(decision, paying, M.decision_budgets(settings, held), settings.chosen_by_site))
    if decision and M.asks_again(decision) then decision, err = nil, "again twice in a row" end
  end

  -- Set here, so proxy_pass adds the origin's Set-Cookie beside ours rather than
  -- replacing it; M.header_filter then narrows the origin's caching.
  local function add_payment_headers(payment)
    local paid_headers = M.header_safe_payment_headers(payment and payment.headers)
    local paid_cookies = M.payment_set_cookies(payment)
    for name, value in pairs(paid_headers) do
      if string.lower(name) ~= "set-cookie" then ngx.header[name] = value end
    end
    if #paid_cookies > 0 then ngx.header["Set-Cookie"] = paid_cookies end
    if next(paid_headers) ~= nil or #paid_cookies > 0 then state.payment_headers = paid_headers end
  end

  -- `payment` is that of a decision whose plan was refused: the agent may have paid, and the receipt is its proof.
  local function answer_failed_call(payment)
    -- The rule the once-a-minute call stood in for answers, and is not reported, as without the call.
    if refresh and outcome.kind == "relay" then
      state.no_report = true
      if answer_by_relay_rule(payment) then return end
    end

    -- The once-a-minute call is no failure of a request sampling would have let through uncalled.
    local failed = M.failed_call_answer(refresh and outcome.kind == "block" and outcome.ruleId, paying,
      refresh and "open" or settings.fail_mode)
    if failed then
      if failed.mode == "local-block" then state.no_report = true end
      return send(M.with_payment_headers(failed, payment))
    end

    to_origin()
    add_payment_headers(payment)
    state.mode = "fail-open"
    ngx.header["x-d3-edge"] = "fail-open"
  end

  if not decision then
    local reason = err or (res and ("HTTP " .. res.status)) or "invalid decision"
    -- A dead key fails open and looks like a working site: this line is how it gets found.
    if res and (res.status == 401 or res.status == 403) then reason = reason .. ", check DNA_API_KEY: " .. tostring(res.body) end
    M.log_every("decision " .. (err or (res and res.status) or "invalid"), 10, ngx.ERR,
      "dna: decision call failed (", reason, "), and again until this stops")
    -- Nothing to report to an endpoint that could not be reached at all.
    if res == nil and err ~= "timeout" and err ~= "deadline" then state.no_report = true end
    return answer_failed_call(nil)
  end

  if holds_profiles and M.take_profile(profile_host, decision.profile) == "refused" then
    M.log_every("profile refused " .. profile_host, 60, ngx.WARN, "dna: refused the profile DNA sent for ",
      profile_host, ", so its requests take the call")
  end

  if decision.mcpKeyArgument ~= nil then M.remember_key_argument(host, decision.mcpKeyArgument == true) end

  if decision.action == "block" then return send(M.block_answer(decision, "block")) end

  local payment = M.is_record(decision.payment) and decision.payment or nil
  if payment and payment.status ~= nil then
    local mode = M.payment_edge_mode(tonumber(payment.status) or 502)
    return send(M.build_payment_answer(payment, mode, mcp and mcp.rpc and mcp.rpc.id))
  end

  -- Only the full install names its build, so no plan is meant for a revision 1 one, which has no response half.
  local plan = nil
  if revision == M.ADAPTER_SET then plan = M.parse_plan(decision.plan) end
  if plan == false then
    M.log_every("plan refused " .. host, 60, ngx.WARN, "dna: refused the plan DNA sent for ", host)
    local held = holds_profiles and M.held_profile(profile_host) or nil
    paying = paying or M.presents_profile_credential(held, facts)
    return answer_failed_call(payment)
  end

  local passed_mode = "pass"
  if plan then
    state.plan = plan
    if M.required_step_unavailable(plan) then
      return send(M.with_payment_headers(M.fail_closed_answer("step_unavailable"), payment))
    end

    local relay = M.planned_relay(plan)
    local relayed = relay and relay_at
      and open_relay(relay_at, relay, M.stepped_request(relayable, plan.request), profile_host)
    if relayed then
      state.mode, state.relayed = "relay", true
      state.request_results = M.request_results(plan.request, "applied")
      return serve_relayed(relayed, payment)
    end

    -- With no relay to call nothing was sent, so any method may still go to the origin.
    local origin_may_serve = relay == nil or (relay_at == nil and relay.onFail ~= "error")
      or (relay_at ~= nil and M.can_fall_back_to_origin(method, relay))
    state.request_results = M.request_results(plan.request, relay_at and "failed" or "unsupported")
    if not origin_may_serve then
      return send(M.with_payment_headers(M.fail_closed_answer("relay_unavailable"), payment))
    end
    if relay and relay_at then passed_mode = "fail-open" end
  end

  to_origin()
  if plan then
    step_origin_request(plan.request)
    if M.edits_page(plan) then
      -- Put back for nginx's own gzip once the origin has answered.
      state.accept_encoding = ngx.var.http_accept_encoding
      ngx.req.clear_header("Accept-Encoding")
    end
  end
  add_payment_headers(payment)

  if mcp and mcp.rpc then
    state.mcp_edits = M.mcp_result_edits(mcp.rpc.method, payment and payment.meta, M.key_argument_on(host))
    -- A compressed answer cannot be rewritten, so the receipt would be lost.
    if state.mcp_edits then ngx.req.clear_header("Accept-Encoding") end
  end

  state.mode = passed_mode
  ngx.header["x-d3-edge"] = passed_mode
  -- From revision 2 DNA may pass before working out who is asking (ADR 0072): no verdict, no headers.
  local verdict = decision.verdict
  if M.is_record(verdict) then
    ngx.req.set_header("X-D3-Tier", type(verdict.tier) == "string" and verdict.tier or "")
    ngx.req.set_header("X-D3-Identity", type(verdict.identity) == "string" and verdict.identity or "")
  end
end

-- The plan's steps on the origin's answer. The tags for its page wait for M.body_filter.
local function step_origin_answer(state)
  if state.accept_encoding then ngx.req.set_header("Accept-Encoding", state.accept_encoding) end

  local inserts
  state.response_results, inserts = M.run_response_steps(state.plan.response, ngx.status, ngx.header, {
    method = ngx.req.get_method(),
    site_origin = M.site_origin(ngx.var.scheme, ngx.var.http_host or ngx.var.host),
  })
  if inserts == nil then return end

  for _, name in ipairs(M.REPRESENTATION_HEADERS) do ngx.header[name] = nil end
  state.page = { scanner = M.html_scanner(inserts) }
end

-- The origin's response headers: a paid page narrowed to private caching, and an
-- MCP result DNA adds to readied for M.body_filter.
function M.header_filter()
  local ref = ngx.header[M.REF_HEADER]
  if ref == nil then return end
  ngx.header[M.REF_HEADER] = nil

  -- After an internal redirect ngx.ctx is new, so the access phase's state comes back by its ref.
  local state = ngx.ctx.dna or M.load_state(ref)
  if not state then return end
  ngx.ctx.dna = state
  state.response_half = true

  if state.answer or state.relayed then return end
  -- The origin's answer first, then what is ours to add to it.
  if state.plan then step_origin_answer(state) end
  if state.mode then ngx.header["x-d3-edge"] = state.mode end

  if state.payment_headers then
    -- The receipt replaces any the origin sent; Set-Cookie and the CORS list were appended in the access phase.
    for name, value in pairs(state.payment_headers) do
      if not M.MERGED_HEADERS[string.lower(name)] then ngx.header[name] = value end
    end
    ngx.header["Cache-Control"] = M.private_cache_control(joined(ngx.header["Cache-Control"]))
  end

  local edits = state.mcp_edits
  if edits == nil then return end

  local status = ngx.status
  local declared = tonumber(ngx.header["Content-Length"])
  local encoding = ngx.header["Content-Encoding"]
  if not is_json_type(ngx.header["Content-Type"]) or status == 204 or status == 304
    or ngx.req.get_method() == "HEAD" or (declared and declared > M.MCP_RESULT_MAX_BYTES) then
    return
  end

  if encoding ~= nil and encoding ~= "identity" then
    M.log_every("encoded " .. ngx.var.uri, 3600, ngx.WARN, "dna: ", ngx.var.uri, " answered an MCP call ",
      tostring(encoding), "-encoded, so DNA could not add its receipt")
    return
  end

  state.rewrite = { chunks = {}, bytes = 0 }
  -- They describe the origin's bytes, which the rewrite changes. Dropped before
  -- the body is seen, so an answer left alone loses them too.
  for _, name in ipairs(M.REPRESENTATION_HEADERS) do ngx.header[name] = nil end
  if edits.meta then ngx.header["Cache-Control"] = M.private_cache_control(joined(ngx.header["Cache-Control"])) end
end

-- A page given its tags streams as it comes. The origin's MCP result: held whole up to
-- the cap and given the receipt in its _meta or the key argument on tools/list. Past
-- the cap it streams as it came.
function M.body_filter()
  local state = ngx.ctx.dna
  if state and state.page then
    state.page.seen = true
    local chunk = ngx.arg[1]
    local edited = state.page.scanner:feed(chunk, ngx.arg[2])
    if edited ~= chunk then ngx.arg[1] = edited end
    return
  end

  local rewrite = state and state.rewrite
  if not rewrite then return end
  rewrite.seen = true
  if rewrite.passing then return end

  local chunk, eof = ngx.arg[1], ngx.arg[2]
  rewrite.chunks[#rewrite.chunks + 1] = chunk
  rewrite.bytes = rewrite.bytes + #chunk

  if rewrite.bytes > M.MCP_RESULT_MAX_BYTES then
    rewrite.passing = true
    ngx.arg[1] = table.concat(rewrite.chunks)
    rewrite.chunks = nil
    return
  end

  if not eof then
    ngx.arg[1] = nil
    return
  end

  local whole = table.concat(rewrite.chunks)
  rewrite.chunks = nil
  ngx.arg[1] = M.rewrite_result(whole, state.mcp_edits.meta, state.mcp_edits.lists_tools) or whole
end

local function post_report(premature, url, api_key, body)
  if premature then return end

  local httpc = http.new()
  httpc:set_timeout(3000)
  local res, err = httpc:request_uri(url, {
    method = "POST",
    body = body,
    ssl_verify = true,
    headers = {
      ["Content-Type"] = "application/json",
      ["Authorization"] = api_key and ("Bearer " .. api_key) or nil,
    },
  })
  if not res or res.status >= 300 then
    M.log_every("report failed", 60, ngx.ERR, "dna: response report failed (", err or ("HTTP " .. res.status),
      "), and again until this stops")
  end
end

-- After the response: reports what the visitor got to /v1/report, without delaying anyone.
function M.log()
  local uri = ngx.var.uri
  local state = ngx.ctx.dna
  if not state then
    -- After an internal redirect only the marker on the response still names it.
    local ref = ngx.header[M.REF_HEADER]
    state = M.load_state(type(ref) == "string" and ref or nil)
  end

  if not state then
    if not ngx.ctx.dna_asked and M.cached_settings(os.getenv).endpoint then
      M.log_every("access " .. uri, 3600, ngx.ERR, "dna: ", uri,
        " runs its own access_by_lua, which replaces DNA's: DNA never asks about it")
    end
    return
  end

  if state.revision == M.ADAPTER_SET and not state.answer and not state.response_half then
    M.log_every("header " .. uri, 3600, ngx.ERR, "dna: ", uri, " runs its own header_filter_by_lua, which",
      " replaces DNA's: a paid page there keeps the origin's caching, an MCP result gets no receipt, and no",
      " response step of a plan runs")
  elseif (state.rewrite and not state.rewrite.seen) or (state.page and not state.page.seen) then
    M.log_every("body " .. uri, 3600, ngx.ERR, "dna: ", uri, " runs its own body_filter_by_lua, which",
      " replaces DNA's: an MCP result gets no receipt, and a page none of a plan's tags")
  end

  M.forget_state(state.ref)
  if not state.mode or state.no_report or http == nil then return end

  local settings = M.cached_settings(os.getenv)
  local url = settings.endpoint and M.report_url(settings.endpoint)
  if not url then return end

  local report = {
    requestId = state.request_id,
    ts = math.floor(ngx.now() * 1000),
    host = state.host,
    path = state.path,
    method = state.method,
    mode = state.mode,
    status = ngx.status,
    contentType = joined(ngx.header["Content-Type"]),
    contentLength = tonumber(joined(ngx.header["Content-Length"])) or tonumber(ngx.var.body_bytes_sent),
  }

  if state.plan and state.plan.report then report.steps = M.plan_results(state) end

  if state.answer then
    local headers = {}
    for _, pair in ipairs(state.answer.headers) do headers[string.lower(pair[1])] = pair[2] end
    -- Joined as a Headers.get joins them (builtAnswerOf).
    if #state.answer.set_cookies > 0 then headers["set-cookie"] = table.concat(state.answer.set_cookies, ", ") end
    report.answer = { headers = headers, body = state.answer.body }
  else
    -- Seconds per upstream tried, comma-separated; the origin round trip is their sum.
    local times = ngx.var.upstream_response_time
    if times then
      local total, any = 0, false
      for t in string.gmatch(times, "[%d.]+") do
        total = total + tonumber(t)
        any = true
      end
      if any then report.originLatencyMs = math.floor(total * 1000 + 0.5) end
    end
  end

  -- The log phase cannot open a connection, so a timer sends it. Each report holds
  -- a timer while it waits; past these the site's own timers keep their headroom.
  if ngx.timer.pending_count() < 256 and ngx.timer.running_count() < 128 then
    local ok, err = ngx.timer.at(0, post_report, url, settings.api_key, M.json_encode(report))
    if not ok then M.log_every("report dropped", 60, ngx.ERR, "dna: response report dropped (", err, ")") end
  else
    M.log_every("report dropped", 60, ngx.WARN, "dna: response reports dropped: too many timers running")
  end
end

return M
