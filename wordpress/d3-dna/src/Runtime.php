<?php
// DNA in a PHP request: reads it, asks DNA, then answers or lets WordPress run
// with DNA's credentials gone. Protocol.php holds the contract; this is the I/O.
// WordPress is the origin here, and it reads the request from PHP's
// superglobals, so those are what get stripped.

namespace D3\Dna;

final class Runtime
{
    // Our build of this plugin. A copy you change sends a type of its own (PROTOCOL.md, Naming your adapter).
    const DNA_ADAPTER = 'wordpress:1.8.0';

    const DECISION_MAX_BYTES = 4194304;
    const BODY_CHUNK = 65536;
    const KEY_ARGUMENT_MEMORY_S = 300;
    // curl's CURLE_OPERATION_TIMEDOUT, which PHP defines only when the curl extension is loaded.
    const CURL_TIMED_OUT = 28;

    // A DNA that answers slowly holds a PHP worker per request for the whole budget: past this many
    // timeouts in the window, unpaid requests stop asking for a while and fail as DNA_FAIL_MODE says.
    const BREAKER_TIMEOUTS = 5;
    const BREAKER_WINDOW_S = 10;
    const BREAKER_OPEN_S = 10;

    // WordPress's login, post-password and WooCommerce session cookies, named by a per-site hash, so no exclusion list can name them.
    const WORDPRESS_SESSION_COOKIE = '/^(?:wordpress_(?:sec_|logged_in_)?|wordpressuser_|wordpresspass_|wp-postpass_|wp_woocommerce_session_)[0-9a-f]{32}$/D';
    // The same cookies when a site names them itself, in wp-config.php.
    const WORDPRESS_COOKIE_CONSTANTS = ['AUTH_COOKIE', 'SECURE_AUTH_COOKIE', 'LOGGED_IN_COOKIE', 'USER_COOKIE', 'PASS_COOKIE'];

    /** This request's state once DNA decided it; null before, and on a request DNA never asked about. */
    private static $state = null;
    private static $keyAnswer = null;
    private static $settings = null;

    // ── Entry ────────────────────────────────────────────────────────────────

    /** Asks DNA about this request and answers as it says. Never throws: a failure fails open, except for a request that pays. */
    public static function run()
    {
        try {
            self::access();
        } catch (\Throwable $e) {
            self::logEvery('access error', 10, 'request handling failed; the page was served, and a paying request got a 502: ' . $e->getMessage());
            self::containAccessError();
        }
    }

    /** After access() threw at whatever point: strip the request, and refuse it if it may pay. */
    private static function containAccessError()
    {
        $paying = true;
        try {
            $byName = Protocol::lookup(self::headerEntriesFromServer($_SERVER));
            $paying = self::mayPayAfterError($byName, self::queryOf(self::requestTarget($_SERVER)), self::readBody(
                $_SERVER['REQUEST_METHOD'] ?? 'GET',
                $byName['content-type'] ?? null
            ));
            self::stripForOrigin();
        } catch (\Throwable $e) {
            self::logEvery('contain error', 10, 'could not remove payment credentials from this request, so it got a 502: ' . $e->getMessage());
        }

        if ($paying) self::send(self::unconfirmedPayment());
        if (!headers_sent()) header('x-d3-edge: fail-open');
    }

    /** Never throws: reading the settings may be what failed. */
    private static function unconfirmedPayment(): array
    {
        $answer = Protocol::paymentUnavailableAnswer();
        try {
            return ShopPolicy::withRetryAdvice($answer, self::settings()['pay_link_path']);
        } catch (\Throwable $e) {
            return $answer;
        }
    }

    /** Whether a request may pay, read loosely: a key in a JSON body counts, read as a call or not. */
    public static function mayPayAfterError(array $byName, $query, array $body)
    {
        if (Protocol::presentsPayment($byName, $query, [])) return true;
        if (($byName[Protocol::MCP_DNA_KEY_HEADER] ?? '') !== '') return true;
        if (!empty($body['streamed'])) return $body['streamed']['names_credential'];

        $data = $body['data'] ?? '';
        return Protocol::startsAsJson($data) && Protocol::namesCredential($data);
    }

    private static function access()
    {
        $settings = self::settings();
        if ($settings['endpoint'] === null) {
            self::stripForOrigin();
            header('x-d3-edge: disabled');
            return;
        }

        $target = self::requestTarget($_SERVER);
        $entries = self::headerEntriesFromServer($_SERVER);
        $byName = Protocol::lookup($entries);
        $method = self::restMethod(strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET')), $target, $_GET, $_SERVER);
        $host = self::decidedHost(self::requestHost($_SERVER), self::siteHosts());
        $exclude = [
            'headers' => $settings['exclude']['headers'],
            'cookies' => self::withWordPressSessionCookies($settings['exclude']['cookies'], $byName['cookie'] ?? null),
        ];

        $facts = Protocol::requestFacts($method, $target, $entries, $exclude);
        $profile = self::heldProfile($host);
        $relayAt = Relay::endpoint($settings);
        $outcomeOf = function ($relays) use ($settings, $profile, $facts, $target) {
            $local = $profile === null ? Protocol::NO_LOCAL_OUTCOME : Protocol::localOutcome($profile, $facts, [
                'blocks' => $settings['local_rules'],
                'relays' => $relays,
                'site_sample_rate' => $settings['chosen_by_site']['sample_rate'] ? $settings['sample_rate'] : null,
            ]);
            return ShopPolicy::shopOutcome($local, Protocol::pathOf($target), $settings['pay_link_path'], self::queryOf($target) !== '' || $_POST !== []);
        };
        $local = $outcomeOf($relayAt !== null && !self::relaysPaused($host));
        // The visitor's own method, which a relay is sent with: `$method` is the one WordPress would serve.
        $sentMethod = (string) ($_SERVER['REQUEST_METHOD'] ?? 'GET');
        $body = null;
        if ($local['kind'] === 'relay') {
            $body = self::readBody($method, $byName['content-type'] ?? null);
            // DNA decides instead, unless the rule says that nothing else may answer.
            if (!self::canRelay($sentMethod, $body) && !Plan::isRequired(['do' => 'relay'] + $local['target'])) $local = $outcomeOf(false);
        }
        // Not reported: the endpoint never hears of a local block.
        $rate = Protocol::sampleRateFor($local, $settings['sample_rate']);
        $refresh = $local['kind'] === 'block' || $local['kind'] === 'relay'
            ? self::claimProfileRefresh($host)
            : Protocol::mayBeSkipped($rate, $byName, Protocol::pathOf($target)) && self::claimSampledCall($host, $profile !== null);
        if ($refresh) $rate = 1.0;
        if ($local['kind'] === 'block' && !$refresh) self::send(Protocol::localBlockAnswer($local['ruleId']));

        $body = $body ?? self::readBody($method, $byName['content-type'] ?? null);
        $requestId = self::requestId();

        $request = [
            'method' => $method,
            'url' => $target,
            'host' => $host,
            'ip' => isset($_SERVER['REMOTE_ADDR']) && $_SERVER['REMOTE_ADDR'] !== '' ? (string) $_SERVER['REMOTE_ADDR'] : null,
            'secure' => self::isSecure($_SERVER),
            'timestamp' => microtime(true),
            'entries' => $entries,
            'body' => $body['data'] ?? null,
            'streamed' => $body['streamed'] ?? null,
            'body_unavailable' => !empty($body['unavailable']),
        ];
        $extractUnder = function ($held, $sendBody, array $againValues) use ($request, $exclude, $requestId, $body, $settings) {
            list($payload, $mcp) = Protocol::extract($request, [
                'revision' => Protocol::ADAPTER_SET,
                'exclude' => $exclude,
                'send' => Protocol::valuesToSend($settings['send_values'], $held, $againValues),
                'debug' => $settings['debug_log_raw_payload'],
            ]);
            $payload['requestId'] = $requestId;
            $bodyField = Protocol::requestBodyField($body, $sendBody, $settings['send_body']);
            return [Protocol::withProfile($payload, $held, $bodyField), $mcp];
        };
        list($payload, $mcp) = $extractUnder($profile, Protocol::profileAsksForBody($profile, $facts), Protocol::NO_VALUES);

        self::$state = [
            'request_id' => $requestId,
            'host' => $host,
            'path' => Protocol::pathOf($target),
            'method' => $method,
            'mode' => null,
            'answer' => null,
            'no_report' => false,
            'withheld' => null,
            'payment_headers' => [],
            'payment_cookies' => [],
            'response_steps' => [],
            // Per header a response step may change, WordPress's own values and those we left there.
            'step_headers' => [],
            // The outcomes DNA asked to hear of, by phase; null when it did not.
            'step_outcomes' => null,
            // The visitor's request, as ResponseSteps::apply() reads it.
            'visitor' => ['method' => $sentMethod, 'origin' => ResponseSteps::siteOrigin($request['secure'], $host)],
            // The page a plan adds tags to: `decided` at its first bytes, `held` until then, and what adds them, if any.
            'page' => ['decided' => true, 'held' => '', 'inserter' => null],
            'mcp_edits' => null,
            'rewrite' => null,
            'decided_at' => null,
            'shutting_down' => false,
        ];
        register_shutdown_function(function () {
            self::$state['shutting_down'] = true;
            // Registered from inside a shutdown function, so it runs after every other one,
            // WordPress's own output flush included: finishing the request first would cut it off.
            register_shutdown_function([self::class, 'report']);
        });

        $relayed = ['method' => $sentMethod, 'uri' => $target, 'host' => $host, 'ip' => $request['ip'], 'headers' => $byName, 'exclude' => $exclude];
        // A relay rule's answer. Returns once WordPress is to serve, after a relay that failed.
        $serveLocalRelay = function () use ($relayAt, $relayed, $local, $body, $mcp) {
            self::$state['no_report'] = true;
            $canRelay = self::canRelay($relayed['method'], $body);
            if ($canRelay && self::relay($relayAt, $relayed, $local['target'], $body)) exit;

            if (!$canRelay || !Relay::canFallBackToOrigin($relayed['method'], $local['target'])) {
                self::sendWithPayment(Protocol::failClosedAnswer('relay_unavailable'));
            }
            if ($mcp['unreadable_credential']) self::send(Protocol::unreadableCallAnswer($mcp['unreadable_reason']));

            self::passUndecided($mcp);
        };
        if ($local['kind'] === 'relay' && !$refresh) {
            $serveLocalRelay();
            return;
        }

        if ($mcp !== null && $mcp['unreadable_credential']) {
            if ($refresh) self::giveBackTurn($host, $profile !== null);
            self::send(Protocol::unreadableCallAnswer($mcp['unreadable_reason']));
        }

        $paying = Protocol::presentsPayment($byName, self::queryOf($target), $payload['headers'])
            || Protocol::presentsProfileCredential($profile, $facts);
        $drawn = Protocol::drawSampleRate($rate, $paying, $byName, Protocol::pathOf($target), mt_rand(0, 999999) / 1000000);
        if ($drawn === null) {
            // No decision and no report: an unsampled request costs what the plugin costs switched off.
            self::$state['no_report'] = true;
            self::toOrigin($mcp);
            self::passOn('unsampled');
            return;
        }

        $statedRate = $settings['sample_rate'] < 1 || $rate < 1 ? $drawn : null;
        $budgets = Protocol::decisionBudgets($settings, $profile);
        $ask = function (array $payload, $budgetMs) use ($settings, &$paying, $statedRate) {
            // A paying request still asks: it never falls open, so waiting is the only way it is served.
            $res = !$paying && Memory::holds('breaker open', self::BREAKER_OPEN_S)
                ? ['status' => null, 'body' => null, 'error' => 'not asked: DNA timed out repeatedly just now', 'errno' => -1]
                : self::decide($settings, $payload, $budgetMs, $statedRate);
            if (!$paying && $res['errno'] === self::CURL_TIMED_OUT) self::countTimeout();
            return $res;
        };

        // What a request gets when its call failed, or its plan is one this build must refuse.
        $serveUndecided = function () use ($settings, $mcp, $refresh, $local, $serveLocalRelay, &$paying) {
            if ($refresh && $local['kind'] === 'relay') {
                $serveLocalRelay();
                return;
            }

            // An endpoint that did not answer is not told of a local block.
            $blockedRule = $refresh && $local['kind'] === 'block' ? $local['ruleId'] : null;
            if ($blockedRule !== null) self::$state['no_report'] = true;
            // The once-a-minute call is no failure of a request sampling would have let through uncalled.
            $answer = Protocol::failedCallAnswer($blockedRule, $paying, $refresh ? 'open' : $settings['fail_mode']);
            if ($paying && $blockedRule === null) $answer = ShopPolicy::withRetryAdvice($answer, $settings['pay_link_path']);
            if ($answer !== null) self::sendWithPayment($answer);

            self::passUndecided($mcp);
        };

        self::noteProfileCall($host, $profile !== null);
        $res = $ask($payload, $paying ? $budgets['payment_timeout_ms'] : $budgets['timeout_ms']);
        $decision = self::validDecision($res);
        if ($decision !== null && Protocol::asksAgain($decision)) {
            self::takeProfile($host, $decision);
            // Not read back: where PHP can keep nothing, the second call must still carry what the first answer asked for.
            $againProfile = Protocol::profileAfterDecision($decision, $profile);
            $paying = $paying || Protocol::presentsProfileCredential($againProfile, $facts);
            $againBudgets = Protocol::decisionBudgets($settings, $againProfile);
            $againMs = Protocol::againBudgetMs($decision, $paying, $againBudgets, $settings['chosen_by_site']);
            $sendBody = Protocol::againAsksForBody($decision) || Protocol::profileAsksForBody($againProfile, $facts);
            list($repeated) = $extractUnder($againProfile, $sendBody, Protocol::againAsksForValues($decision));
            $repeated['again'] = true;
            $res = $ask($repeated, $againMs);
            $decision = self::validDecision($res);
            if ($decision !== null && Protocol::asksAgain($decision)) {
                $res['error'] = 'DNA asked for another call twice in a row';
                $decision = null;
            }
        }
        self::$state['decided_at'] = microtime(true);
        self::$keyAnswer = self::keyAnswerIn($res);

        if ($decision === null) {
            self::logDecisionFailure($res);
            if ($res['status'] === null) self::$state['no_report'] = true;
            $serveUndecided();
            return;
        }

        if (self::takeProfile($host, $decision) === 'refused') {
            self::logEvery('profile refused', 3600, 'DNA sent a profile this build cannot read, so every request on ' . $host . ' takes the decision call');
        }
        if (property_exists($decision, 'mcpKeyArgument')) self::rememberKeyArgument($host, $decision->mcpKeyArgument === true);

        if ($decision->action === 'block') self::send(Protocol::blockAnswer($decision, 'block'));

        $payment = Protocol::isRecord($decision->payment ?? null) ? $decision->payment : null;
        $plan = Plan::NONE;
        if ($payment !== null && property_exists($payment, 'status')) {
            $status = is_int($payment->status) ? $payment->status : 502;
            $late = isset(array_change_key_case(Protocol::headerSafePaymentHeaders($payment->headers ?? null))['retry-after']);
            $answer = Protocol::buildPaymentAnswer($payment, Protocol::paymentEdgeMode($status), $mcp['rpc'] ?? null);
            if (!ShopPolicy::siteAnswers(self::$state['path'], $status, $paying, $settings['pay_link_path'], ShopPolicy::wantsPage($byName), $late)) {
                self::send($answer);
            }
            self::$state['withheld'] = $answer;
            self::addFilter('parse_request', [self::class, 'sendWithheld'], PHP_INT_MIN, 1);
            $payment = null;
        } else {
            $plan = Plan::ofDecision($decision);
        }

        self::$state['payment_headers'] = ShopPolicy::withoutDiscovery(Protocol::headerSafePaymentHeaders($payment->headers ?? null), $settings['pay_link_path']);
        self::$state['payment_cookies'] = Protocol::headerSafeSetCookies($payment->setCookies ?? null);
        if ($plan === null) {
            self::logEvery('plan refused', 3600, 'DNA sent a plan this build cannot read, so the request was handled as if DNA had not answered');
            $serveUndecided();
            return;
        }

        if ($plan['report']) {
            self::$state['step_outcomes'] = ['request' => Plan::unrunOutcomes($plan['request']), 'response' => Plan::unrunOutcomes($plan['response'])];
        }
        if (Plan::isUnavailable($plan)) self::sendWithPayment(Protocol::failClosedAnswer('step_unavailable'));

        $mode = 'pass';
        $relay = Plan::requestRelay($plan['request']);
        if ($relay !== null) {
            $canRelay = $relayAt !== null && self::canRelay($sentMethod, $body);
            list($relayed['uri'], $relayed['headers']) = RequestSteps::apply($plan['request'], $relayed['uri'], $relayed['headers']);
            $served = $canRelay && self::relay($relayAt, $relayed, $relay, $body);
            self::noteRequestOutcomes($plan['request'], $served ? 'applied' : ($canRelay ? 'failed' : 'unsupported'));
            if ($served) exit;

            // Nothing was sent where this build cannot relay, so WordPress may still have any request.
            $mayServe = $canRelay ? Relay::canFallBackToOrigin($sentMethod, $relay) : !Plan::isRequired($relay);
            if (!$mayServe) self::sendWithPayment(Protocol::failClosedAnswer('relay_unavailable'));
            if ($canRelay) $mode = 'fail-open';
        } else {
            self::noteRequestOutcomes($plan['request'], null);
        }

        self::toOrigin($mcp);
        self::$state['response_steps'] = $plan['response'];
        if ($mcp !== null && $mcp['rpc'] !== null) {
            $keyArgument = property_exists($decision, 'mcpKeyArgument') ? $decision->mcpKeyArgument === true : self::keyArgumentOn($host);
            self::$state['mcp_edits'] = Protocol::mcpResultEdits($mcp['rpc']['method'], $payment->meta ?? null, $keyArgument);
            if (self::$state['mcp_edits'] !== null) {
                self::$state['rewrite'] = ['held' => '', 'passing' => false, 'decided' => false];
            }
        }
        if ($paying || self::carriesPayment() || Protocol::isRecord($payment->meta ?? null)) self::keepOutOfPageCaches();

        // From revision 2 DNA may pass before working out who is asking: no verdict, no headers.
        $verdict = $decision->verdict ?? null;
        if (Protocol::isRecord($verdict)) {
            $_SERVER['HTTP_X_D3_TIER'] = is_string($verdict->tier ?? null) ? $verdict->tier : '';
            $_SERVER['HTTP_X_D3_IDENTITY'] = is_string($verdict->identity ?? null) ? $verdict->identity : '';
        }

        self::applyRequestSteps($plan['request']);
        if (Plan::insertsHtml($plan['response'])) {
            self::$state['page']['decided'] = false;
            // A page some plugin compressed cannot be read.
            self::editHeader('accept-encoding', function () {
                return null;
            });
        }
        self::passOn($mode);
    }

    /** WordPress serves with no decision: its call failed, its plan was refused, or the relay in its place failed. */
    private static function passUndecided($mcp)
    {
        self::toOrigin($mcp);
        if (self::carriesPayment()) self::keepOutOfPageCaches();
        self::passOn('fail-open');
    }

    private static function noteRequestOutcomes(array $steps, $relayed)
    {
        if (self::$state['step_outcomes'] !== null) self::$state['step_outcomes']['request'] = Plan::requestOutcomes($steps, $relayed);
    }

    /**
     * WordPress lets a query or a form name the page over the path, so
     * `<payment link>?rest_route=/wp/v2/posts` would get what DNA refused.
     * Asked once WordPress knows which names do that.
     */
    public static function sendWithheld($wp)
    {
        $answer = self::$state['withheld'] ?? null;
        if ($answer !== null && ShopPolicy::namesAnotherPage($_GET + $_POST, (array) $wp->public_query_vars)) self::send($answer);
    }

    /** Opens the breaker once DNA has timed out BREAKER_TIMEOUTS times within the window. */
    private static function countTimeout()
    {
        if (Memory::count('decision timeouts', self::BREAKER_WINDOW_S) < self::BREAKER_TIMEOUTS) return;

        Memory::hold('breaker open', self::BREAKER_OPEN_S);
        self::logEvery('breaker', 60, 'DNA timed out ' . self::BREAKER_TIMEOUTS . ' times in ' . self::BREAKER_WINDOW_S
            . ' s, so requests that do not pay skip it for ' . self::BREAKER_OPEN_S . ' s');
    }

    /** The decision, or null for anything that is not a 2xx carrying `pass` or `block`. */
    private static function validDecision(array $res)
    {
        if ($res['status'] === null || $res['status'] < 200 || $res['status'] >= 300) return null;

        $decision = Protocol::jsonDecode($res['body']);
        if (!Protocol::isRecord($decision)) return null;

        $action = $decision->action ?? null;
        return $action === 'pass' || $action === 'block' ? $decision : null;
    }

    /** What keyAnswerIn() says of this request, or null when DNA was not asked. */
    public static function keyAnswer(): ?string
    {
        return self::$keyAnswer;
    }

    /** 'accepted', 'unknown', 'refused', or null when the answer is not about the key. DNA also calls a key unknown that it made a moment ago. */
    public static function keyAnswerIn(array $res): ?string
    {
        if (self::validDecision($res) !== null) return 'accepted';
        if ($res['status'] !== 401) return null;

        $said = Protocol::jsonDecode($res['body']);
        return Protocol::isRecord($said) && ($said->error ?? null) === 'unknown-key' ? 'unknown' : 'refused';
    }

    private static function logDecisionFailure(array $res)
    {
        $reason = $res['error'] ?? ($res['status'] !== null ? 'HTTP ' . $res['status'] : 'invalid decision');
        // A dead key fails open and looks like a working site: this line is how it gets found.
        if ($res['status'] === 401 || $res['status'] === 403) {
            $reason .= ', check DNA_API_KEY: ' . substr((string) $res['body'], 0, 200);
        }
        // Keyed by the kind of failure: curl's message names the milliseconds, which differ every time.
        $kind = $res['status'] !== null ? 'HTTP ' . $res['status'] : 'curl ' . $res['errno'];
        self::logEvery('decision ' . $kind, 10, "decision call failed ($reason); requests follow DNA_FAIL_MODE until DNA answers. Repeats every 10 s while it lasts.");
    }

    /**
     * WordPress runs next, and DNA's half of the response goes on as WordPress's
     * output leaves: through an output handler rather than header_register_callback,
     * whose one slot another plugin's would take, or DNA's take from the site's own.
     */
    private static function passOn($mode)
    {
        self::$state['mode'] = $mode;
        header('x-d3-edge: ' . $mode);
        ob_start([self::class, 'onOutput'], 1);
        // Last, so no other plugin's filter runs after it and drops its refusal.
        self::addFilter('rest_pre_dispatch', [self::class, 'refuseOverriddenMethod'], PHP_INT_MAX, 3);
    }

    /** A hook from before WordPress loads its plugin API, set the way WordPress takes ones set that early. */
    private static function addFilter($hook, callable $callback, $priority, $acceptedArgs)
    {
        if (function_exists('add_filter')) {
            add_filter($hook, $callback, $priority, $acceptedArgs);
            return;
        }

        $GLOBALS['wp_filter'][$hook][$priority][] = ['function' => $callback, 'accepted_args' => $acceptedArgs];
    }

    /**
     * The REST API's own word on the method, at dispatch. restMethod() cannot know
     * a prefix a plugin renames wp-json to, and DNA reads a GET or DELETE as the
     * free MCP handshake: one the override runs as another method is refused.
     * Only a request that carries the override itself, as the one WordPress built
     * from the wire does; a plugin's own rest_do_request() calls carry none.
     */
    public static function refuseOverriddenMethod($result, $server, $request)
    {
        if (!empty($result) || self::$state === null || !is_object($request) || !method_exists($request, 'get_method')) {
            return $result;
        }

        $runs = strtoupper((string) $request->get_method());
        $asked = self::$state['method'];
        if (!self::carriesOverride($request) || $asked === 'POST' || $runs === $asked) return $result;

        self::logEvery('overridden method', 3600, "a REST request sent as $asked ran as $runs, so it was refused");
        return new \WP_Error(
            'dna_method_override_refused',
            "This request was sent as $asked with a method override to $runs. Send it as a plain $runs.",
            ['status' => 400]
        );
    }

    /** Whether a REST request being dispatched carries a method override, where the REST server reads one from. */
    private static function carriesOverride($request)
    {
        if (!defined('REST_REQUEST') || !REST_REQUEST) return false;

        $query = method_exists($request, 'get_query_params') ? $request->get_query_params() : [];
        $override = $query['_method'] ?? (method_exists($request, 'get_header') ? $request->get_header('x-http-method-override') : null);
        return is_string($override) && $override !== '';
    }

    /**
     * A page cache plugin stores pages from its own buffer, which sees neither our
     * headers nor the payer, so one paid visit would serve the page free to all.
     * WP Super Cache, W3 Total Cache, WP Rocket and LiteSpeed Cache all read this.
     */
    private static function keepOutOfPageCaches()
    {
        if (!defined('DONOTCACHEPAGE')) define('DONOTCACHEPAGE', true);
        // LiteSpeed's server-level cache, which runs without the plugin.
        header('X-LiteSpeed-Cache-Control: no-cache');
    }

    /** Also on fail-open: an endpoint we could not reach is no reason to hand the origin a credential. */
    private static function toOrigin($mcp)
    {
        self::stripForOrigin();
        if ($mcp !== null && $mcp['origin_body'] !== null) self::replaceOriginBody($mcp['origin_body']);
    }

    // ── The request as PHP holds it ──────────────────────────────────────────

    /** The request headers PHP has, by their wire names: `HTTP_X_FOO` is `x-foo`. */
    public static function headerEntriesFromServer(array $server)
    {
        $raw = [];
        foreach ($server as $key => $value) {
            if (!is_string($key) || !is_string($value) || strncmp($key, 'HTTP_', 5) !== 0) continue;

            $raw[strtolower(str_replace('_', '-', substr($key, 5)))] = $value;
        }
        // The CGI spec puts these two outside HTTP_*; some servers send both.
        foreach (['CONTENT_TYPE' => 'content-type', 'CONTENT_LENGTH' => 'content-length'] as $key => $name) {
            if (!isset($raw[$name]) && isset($server[$key]) && is_string($server[$key])) $raw[$name] = $server[$key];
        }

        return Protocol::headerEntries($raw);
    }

    public static function requestHost(array $server)
    {
        return (string) ($server['HTTP_HOST'] ?? $server['SERVER_NAME'] ?? '');
    }

    /** As WordPress's is_ssl() reads it. A forwarded proto header is the visitor's to set, so it is not read. */
    public static function isSecure(array $server)
    {
        if (isset($server['HTTPS']) && $server['HTTPS'] !== '' && strtolower((string) $server['HTTPS']) !== 'off') return true;

        return isset($server['SERVER_PORT']) && (string) $server['SERVER_PORT'] === '443';
    }

    /** Path plus query, as the agent sent it; bytes URL parsing would escape go escaped. */
    public static function requestTarget(array $server)
    {
        $uri = (string) ($server['REQUEST_URI'] ?? '');
        $uri = preg_replace('~^[A-Za-z][A-Za-z0-9+.\-]*://[^/?#]*~', '', $uri);
        $hash = strpos($uri, '#');
        if ($hash !== false) $uri = substr($uri, 0, $hash);
        if ($uri === '' || $uri[0] !== '/') $uri = '/' . $uri;

        return preg_replace_callback('/[\x00-\x20"<>\x7f-\xff]/', function ($m) {
            return sprintf('%%%02X', ord($m[0]));
        }, $uri);
    }

    /** The query of a request target: the one the payload names is the one a payment is looked for in. */
    public static function queryOf($target)
    {
        $at = strpos($target, '?');
        return $at === false ? '' : (string) substr($target, $at + 1);
    }

    /**
     * The method WordPress serves the request as. On the REST API, `?_method=`
     * or `X-HTTP-Method-Override` turn a GET into the POST that runs an MCP tool,
     * and DNA reads a GET as the free handshake: it is told the method that runs.
     */
    public static function restMethod($method, $target, array $get, array $server)
    {
        $override = $get['_method'] ?? $server['HTTP_X_HTTP_METHOD_OVERRIDE'] ?? null;
        if (!is_string($override) || $override === '' || !self::isRestRequest($target, $get)) return $method;

        return strtoupper($override);
    }

    /**
     * Whether WordPress routes the request to its REST API. Read as WordPress
     * reads the path, decoded and with its slashes collapsed, and wherever the
     * prefix sits, since a site in a subdirectory serves it under that.
     */
    public static function isRestRequest($target, array $get)
    {
        if (isset($get['rest_route'])) return true;

        $prefix = function_exists('rest_get_url_prefix') ? trim((string) rest_get_url_prefix(), '/') : 'wp-json';
        $path = preg_replace('~/+~', '/', rawurldecode(Protocol::pathOf($target)));
        foreach (array_unique([$prefix, 'wp-json']) as $segment) {
            if ($segment !== '' && preg_match('~(?:^|/)' . preg_quote($segment, '~') . '(?:/|$)~i', $path) === 1) return true;
        }

        return false;
    }

    /**
     * The hosts this site's rules are for, from DNA_HOSTS alone: WP_HOME and the
     * home option are often built from the very Host header they would check.
     */
    public static function siteHosts()
    {
        return Protocol::parseExclusionList(self::setting('DNA_HOSTS'), true);
    }

    /** A URL's authority as a Host header names it: lowercase, with its port when it has one. */
    public static function hostOf($url)
    {
        $parts = is_string($url) ? parse_url($url) : false;
        if (!is_array($parts) || !isset($parts['host'])) return null;

        return strtolower($parts['host']) . (isset($parts['port']) ? ':' . $parts['port'] : '');
    }

    /**
     * The host DNA reads this site's rules by. The Host header is the visitor's
     * to write, and a server that answers any name (a default vhost, or nginx
     * routing by an absolute request target) would otherwise let a request pick
     * a host with no rules at all: one the site doesn't list is decided as its first.
     */
    public static function decidedHost($requested, array $siteHosts)
    {
        if ($siteHosts === []) return $requested;

        return in_array(rtrim(strtolower($requested), '.'), $siteHosts, true) ? $requested : $siteHosts[0];
    }

    /** The site's cookie exclusions, plus every WordPress login cookie this request carries. */
    public static function withWordPressSessionCookies(array $excluded, $cookieHeader)
    {
        foreach (Protocol::cookiesOf($cookieHeader) as $cookie) {
            $name = $cookie[0];
            if (self::isWordPressSessionCookie($name) && !in_array($name, $excluded, true)) $excluded[] = $name;
        }

        return $excluded;
    }

    public static function isWordPressSessionCookie($name): bool
    {
        if (preg_match(self::WORDPRESS_SESSION_COOKIE, $name) === 1) return true;

        foreach (self::WORDPRESS_COOKIE_CONSTANTS as $constant) {
            if (defined($constant) && $name === (string) constant($constant)) return true;
        }

        $hash = defined('COOKIEHASH') ? (string) COOKIEHASH : '';
        return $hash !== '' && substr($name, -strlen($hash)) === $hash;
    }

    public static function requestId()
    {
        $bytes = random_bytes(16);
        $bytes[6] = chr((ord($bytes[6]) & 0x0f) | 0x40);
        $bytes[8] = chr((ord($bytes[8]) & 0x3f) | 0x80);
        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($bytes), 4));
    }

    /**
     * The body as the payload needs it: `data` whole when it is small enough to
     * read as a call, `streamed` (digest and credential search) past that, or
     * `unavailable` when there was one and php://input does not hold it.
     */
    public static function readBody($method, $contentType)
    {
        $in = @fopen('php://input', 'rb');
        $first = '';
        while ($in !== false && strlen($first) <= Protocol::MCP_BODY_MAX_BYTES && !feof($in)) {
            $chunk = fread($in, self::BODY_CHUNK);
            if ($chunk === false || $chunk === '') break;
            $first .= $chunk;
        }

        if (strlen($first) <= Protocol::MCP_BODY_MAX_BYTES) {
            if ($in !== false) fclose($in);
            if ($first !== '' || !self::hadBody($_SERVER, $contentType, $_POST, $_FILES)) {
                return ['data' => $first, 'cut' => self::isCutShort($_SERVER, $first)];
            }

            return ['unavailable' => true, 'too_large' => (int) ($_SERVER['CONTENT_LENGTH'] ?? 0) > Protocol::SEND_BODY_MAX_BYTES];
        }

        // Past the read cap: hashed as it streams, and searched for our keys only where a call could be.
        $jsonCall = $method === 'POST' && Protocol::isJsonType($contentType);
        // Whitespace padding can push a call's first byte past the read cap, so it is looked for as the body streams.
        $opening = Protocol::firstValueByte($first);
        $digest = hash_init('sha256');
        $names = false;
        $jsonrpc = false;
        $tail = '';
        $size = 0;
        $chunk = $first;
        while ($chunk !== '' && $chunk !== false) {
            $size += strlen($chunk);
            hash_update($digest, $chunk);
            if ($jsonCall || Protocol::opensJson($opening)) {
                // The previous chunk's tail keeps a key split across two chunks findable.
                $window = $tail . $chunk;
                $names = $names || Protocol::namesCredential($window);
                $jsonrpc = $jsonrpc || strpos($window, '"jsonrpc"') !== false;
                $tail = substr($chunk, -32);
            }
            $chunk = feof($in) ? '' : fread($in, self::BODY_CHUNK);
            if ($opening === null && is_string($chunk)) $opening = Protocol::firstNonSpaceByte($chunk);
        }
        fclose($in);

        return ['size' => $size, 'cut' => $size < (int) ($_SERVER['CONTENT_LENGTH'] ?? 0), 'streamed' => [
            'digest' => 'sha-256=:' . base64_encode(hash_final($digest, true)) . ':',
            'names_credential' => $names,
            'jsonrpc' => $jsonrpc && Protocol::opensJson($opening),
            // Only a JSON POST past the read cap is streamed and still a call.
            'too_large' => $jsonCall,
        ]];
    }

    /** Asked when php://input reads empty: PHP parses a multipart POST and keeps no bytes of it, and a chunked one declares no length. */
    public static function hadBody(array $server, $contentType, array $post, array $files)
    {
        if ((int) ($server['CONTENT_LENGTH'] ?? 0) > 0) return true;

        return stripos((string) $contentType, 'multipart/form-data') === 0
            && ($post !== [] || $files !== [] || isset($server['HTTP_TRANSFER_ENCODING']));
    }

    /** A visitor who left mid-upload: the part PHP got is not the body. */
    public static function isCutShort(array $server, $data)
    {
        return strlen($data) < (int) ($server['CONTENT_LENGTH'] ?? 0);
    }

    private static function serverKey($header)
    {
        return 'HTTP_' . strtoupper(str_replace('-', '_', $header));
    }

    /**
     * No credential of ours and no visitor's verdict reaches WordPress, in a
     * header, a cookie or the URL, whether DNA answered, failed, or is turned off.
     * A request with nothing of ours on it is left exactly as PHP read it.
     */
    public static function stripForOrigin()
    {
        $query = $_SERVER['QUERY_STRING'] ?? null;
        self::stripRequestCopy($_SERVER);
        // PHP fills $_ENV with the request too when variables_order lists E.
        if (!empty($_ENV)) self::stripRequestCopy($_ENV);
        self::argvAfter($query);

        // By the name PHP made of it, which turns `__Host-d3person ` into `__Host-d3person_`: still ours.
        foreach (array_keys($_COOKIE ?? []) as $name) {
            if (Protocol::isNamespaceCookie((string) $name)) unset($_COOKIE[$name], $_REQUEST[$name]);
        }

        // PHP's own names too: it reads `d3pay.handoff` as `d3pay_handoff`.
        foreach ($_GET ?? [] as $name => $value) {
            if (!Protocol::isNamespaceParam((string) $name)) continue;

            unset($_GET[$name]);
            if (isset($_REQUEST[$name]) && $_REQUEST[$name] === $value) unset($_REQUEST[$name]);
        }
    }

    /** register_argc_argv hands a web request its query as argv, split on `+`: again, where the query is no longer `$before`. */
    private static function argvAfter($before)
    {
        if (!isset($_SERVER['argv']) || !is_array($_SERVER['argv']) || !is_string($before) || $before === $_SERVER['QUERY_STRING']) return;

        $_SERVER['argv'] = $_SERVER['QUERY_STRING'] === '' ? [] : explode('+', $_SERVER['QUERY_STRING']);
        $_SERVER['argc'] = count($_SERVER['argv']);
    }

    /** One copy of the request PHP keeps ($_SERVER, $_ENV): our headers, cookies and params out of it. */
    private static function stripRequestCopy(array &$vars)
    {
        foreach (array_merge(Protocol::ORIGIN_STRIPPED_HEADERS, Protocol::VERDICT_HEADERS) as $name) {
            unset($vars[self::serverKey($name)]);
        }

        $cookie = $vars['HTTP_COOKIE'] ?? null;
        if (is_string($cookie) && Protocol::holdsOwnCookie($cookie)) {
            $kept = Protocol::stripOwnCookies($cookie);
            if ($kept === null) {
                unset($vars['HTTP_COOKIE']);
            } else {
                $vars['HTTP_COOKIE'] = $kept;
            }
        }

        self::editUrls($vars, [Protocol::class, 'stripPayParams']);
    }

    /** The URL as each server keeps it: Apache's rewrite keeps the query it redirected, IIS the original URL. */
    private static function editUrls(array &$vars, callable $edit)
    {
        $urls = ['REQUEST_URI', 'UNENCODED_URL', 'HTTP_X_ORIGINAL_URL', 'HTTP_X_REWRITE_URL'];
        $queries = ['QUERY_STRING', 'REDIRECT_QUERY_STRING'];
        foreach (array_merge($urls, $queries) as $key) {
            if (!isset($vars[$key]) || !is_string($vars[$key])) continue;

            $edited = in_array($key, $queries, true) ? (string) substr($edit('?' . $vars[$key]), 1) : $edit($vars[$key]);
            if ($edited !== $vars[$key]) $vars[$key] = $edited;
        }
    }

    /** The plan's request steps, in order, on every copy of the request WordPress reads. */
    public static function applyRequestSteps(array $steps)
    {
        foreach ($steps as $step) {
            if ($step['do'] === 'query.remove') {
                self::removeParam($step['name']);
            } elseif ($step['do'] === 'cookie.remove') {
                self::editHeader('cookie', function ($cookie) use ($step) {
                    return RequestSteps::cookieWithout($cookie, $step['name']);
                });
                self::forgetCookie($step['name']);
            } elseif (in_array($step['do'], Plan::HEADER_STEPS, true)) {
                self::editHeader($step['name'], function ($value) use ($step) {
                    return RequestSteps::headerAfter($value, $step);
                });
            }
        }
    }

    /** One request header, in $_SERVER and in $_ENV where PHP keeps the request there too. `$edit` maps null, for absent, too. */
    private static function editHeader($name, callable $edit)
    {
        $copies = [&$_SERVER];
        if (isset($_ENV['REQUEST_URI'])) $copies[] = &$_ENV;

        $key = self::serverKey($name);
        foreach ($copies as &$vars) {
            $value = $edit($vars[$key] ?? null);
            if ($value === null) {
                unset($vars[$key]);
            } else {
                $vars[$key] = $value;
            }
        }
    }

    /** $_COOKIE once the header lost a cookie. Another cookie PHP gives the same name, `a_b` for `a.b`, takes its place. */
    private static function forgetCookie($name)
    {
        $key = str_replace('.', '_', $name);
        $left = null;
        foreach (Protocol::cookiesOf($_SERVER['HTTP_COOKIE'] ?? null) as $cookie) {
            parse_str(rawurlencode($cookie[0]) . '=', $made);
            if ((string) key($made) !== $key) continue;

            // `a[b]` makes an array of `a`, which this cookie was no part of.
            if (is_array(current($made))) return;
            $left = $left ?? rawurldecode($cookie[1]);
        }

        self::replaceInput($_COOKIE, $key, $left);
    }

    /** A parameter out of every URL, and of $_GET under each name PHP made of it. */
    private static function removeParam($name)
    {
        $isParam = RequestSteps::isParam($name);
        $query = $_SERVER['QUERY_STRING'] ?? null;
        $remove = function ($url) use ($isParam) {
            return Protocol::queryWithout($url, $isParam);
        };
        self::editUrls($_SERVER, $remove);
        if (isset($_ENV['REQUEST_URI'])) self::editUrls($_ENV, $remove);
        self::argvAfter($query);

        $gone = Protocol::queryWithout('?' . $query, function ($written) use ($isParam) {
            return !$isParam($written);
        });
        parse_str((string) substr($gone, 1), $removed);
        parse_str((string) ($_SERVER['QUERY_STRING'] ?? ''), $left);
        foreach (array_keys($removed) as $key) {
            // Ours are off $_GET already, under every name PHP reads as one of them.
            if (!Protocol::isNamespaceParam((string) $key)) self::replaceInput($_GET, $key, $left[$key] ?? null);
        }
    }

    /** One entry of $_GET or $_COOKIE, null to take it out, and of $_REQUEST where PHP made that entry from these. */
    private static function replaceInput(array &$input, $key, $value)
    {
        $madeByPhp = ($_REQUEST[$key] ?? null) === self::requestEntry($key);
        if ($value === null) {
            unset($input[$key]);
        } else {
            $input[$key] = $value;
        }
        if (!$madeByPhp) return;

        $entry = self::requestEntry($key);
        if ($entry === null) {
            unset($_REQUEST[$key]);
        } else {
            $_REQUEST[$key] = $entry;
        }
    }

    /** What PHP puts in $_REQUEST under a name: the last to hold it, in the order the server set. */
    private static function requestEntry($key)
    {
        $entry = null;
        $inputs = ['G' => $_GET, 'P' => $_POST, 'C' => $_COOKIE];
        foreach (str_split(strtoupper(ini_get('request_order') ?: (string) ini_get('variables_order'))) as $letter) {
            $entry = $inputs[$letter][$key] ?? $entry;
        }

        return $entry;
    }

    /**
     * The MCP call WordPress reads, without our credential: the REST API reads
     * $HTTP_RAW_POST_DATA first, and php://input answers the same bytes to anything else.
     */
    private static function replaceOriginBody($body)
    {
        $GLOBALS['HTTP_RAW_POST_DATA'] = $body;
        $_SERVER['CONTENT_LENGTH'] = (string) strlen($body);
        unset($_SERVER['HTTP_CONTENT_DIGEST'], $_SERVER['HTTP_CONTENT_LENGTH']);
        InputStream::install($body);
    }

    // ── Asking DNA ───────────────────────────────────────────────────────────

    /**
     * POSTs the payload under a hard budget: curl's timeout covers the whole call,
     * connecting and resolving included. Returns status (null when none came back),
     * body, error and curl's error number.
     */
    private static function decide(array $settings, array $payload, $budgetMs, $sampleRate = null)
    {
        $failed = function ($error, $errno = 0) {
            return ['status' => null, 'body' => null, 'error' => $error, 'errno' => $errno];
        };
        if (!function_exists('curl_init')) return $failed('PHP has no curl extension, which DNA needs to bound its call');

        $json = Protocol::encodePayload($payload);
        if ($json === null) return $failed('the payload did not encode');

        $headers = ['Content-Type: application/json', 'dna-adapter: ' . self::DNA_ADAPTER, 'Expect:'];
        if ($settings['api_key'] !== null) $headers[] = 'Authorization: Bearer ' . Protocol::trim($settings['api_key']);
        if ($sampleRate !== null) $headers[] = Protocol::SAMPLE_RATE_HEADER . ': ' . Protocol::jsNumberText($sampleRate);

        $body = '';
        $ch = curl_init($settings['endpoint']);
        curl_setopt_array($ch, self::curlOptions((int) ceil($budgetMs)) + [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $json,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_WRITEFUNCTION => function ($ch, $data) use (&$body) {
                if (strlen($body) + strlen($data) > self::DECISION_MAX_BYTES) return 0;
                $body .= $data;
                return strlen($data);
            },
        ]);
        $ok = curl_exec($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $errno = curl_errno($ch);
        $error = curl_error($ch);
        self::closeCurl($ch);

        if ($ok === false || $status === 0) return $failed($error !== '' ? $error : 'no response', $errno);

        return ['status' => $status, 'body' => $body, 'error' => null, 'errno' => 0];
    }

    /** PHP 8 frees a handle by itself, and 8.5 deprecates closing one: a notice printed would send WordPress's headers early. */
    private static function closeCurl($ch)
    {
        if (PHP_VERSION_ID < 80000) curl_close($ch);
    }

    private static function curlOptions($budgetMs)
    {
        $options = [
            CURLOPT_TIMEOUT_MS => $budgetMs,
            CURLOPT_CONNECTTIMEOUT_MS => $budgetMs,
            // Without it, a budget under a second can turn into none on builds that time DNS out with signals.
            CURLOPT_NOSIGNAL => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_SSL_VERIFYHOST => 2,
        ];
        $share = self::persistentShare();
        if ($share !== null) $options[CURLOPT_SHARE] = $share;

        return $options;
    }

    /** PHP 8.5 keeps connections and TLS sessions across requests; before it, every call opens its own. */
    private static function persistentShare()
    {
        static $share = false;
        if ($share === false) {
            $share = function_exists('curl_share_init_persistent')
                ? @curl_share_init_persistent([CURL_LOCK_DATA_DNS, CURL_LOCK_DATA_CONNECT, CURL_LOCK_DATA_SSL_SESSION])
                : null;
            if ($share === false) $share = null;
        }

        return $share;
    }

    // ── The relay (relay.ts) ─────────────────────────────────────────────────

    /** Whether the visitor's body can go to DNA whole: PHP keeps no bytes of a multipart form, and a visitor may leave midway. */
    public static function canRelay($method, array $body)
    {
        return $method === 'GET' || $method === 'HEAD' || (empty($body['unavailable']) && empty($body['cut']));
    }

    /** Serves DNA's answer in place of WordPress's: true when it did. One that fails pauses the host's relays. */
    private static function relay(array $endpoint, array $request, array $target, array $body)
    {
        $why = Relay::stream($endpoint, $request, $target, self::relayBody($request['method'], $body), [self::class, 'beginRelayed']);
        if ($why === null) return true;

        self::pauseRelays($request['host']);
        self::logEvery('relay ' . $target['to'], 60, 'the relay to ' . $target['to'] . ' was not served (' . $why . '), so relays on ' . $request['host']
            . ' stop for ' . Relay::PAUSE_S . ' s');
        return false;
    }

    /** What Relay::stream() sends: the bytes held, or php://input read again past what is held. */
    private static function relayBody($method, array $body)
    {
        if ($method === 'GET' || $method === 'HEAD') return null;

        return isset($body['streamed']) ? ['stream' => fopen('php://input', 'rb'), 'size' => $body['size']] : ['data' => $body['data']];
    }

    /** DNA marked its answer as served: its status and headers, and the receipt of the plan that relayed. */
    public static function beginRelayed($status, array $headers)
    {
        self::$state['mode'] = 'relay';
        // No round trip to WordPress to report.
        self::$state['decided_at'] = null;
        // Seen in the body's writes instead, so the request ends in order and still reports.
        ignore_user_abort(true);
        if (function_exists('set_time_limit')) @set_time_limit(0);

        self::closeOutputBuffers();
        if (headers_sent()) return;

        // DNA's bytes and its type go as they came.
        foreach (['zlib.output_compression', 'default_mimetype', 'default_charset'] as $setting) @ini_set($setting, '');
        header_remove();
        foreach ($headers as $pair) header($pair[0] . ': ' . $pair[1], false);
        // nginx holds an answer back in its buffers otherwise, and keeps this header to itself.
        header('X-Accel-Buffering: no');
        http_response_code($status);
        self::decorate();
        if (self::carriesPayment()) self::keepOutOfPageCaches();
    }

    /** Shared as the profile is: per host, for every PHP request on this server. */
    private static function pauseRelays($host)
    {
        $key = Protocol::profileHostOf($host);
        if ($key !== null) Memory::hold('relays paused ' . self::profileSlot($key), Relay::PAUSE_S);
    }

    public static function relaysPaused($host)
    {
        $key = Protocol::profileHostOf($host);
        return $key !== null && Memory::holds('relays paused ' . self::profileSlot($key), Relay::PAUSE_S);
    }

    // ── Answering ────────────────────────────────────────────────────────────

    /** As send(), with the receipt and cookies the decision carried. */
    private static function sendWithPayment(array $answer)
    {
        self::send(Protocol::withPayment($answer, self::$state['payment_headers'], self::$state['payment_cookies']));
    }

    /** Our own answer, whole, in place of WordPress. Ends the request. */
    private static function send(array $answer)
    {
        if (self::$state !== null) {
            self::$state['mode'] = $answer['mode'];
            self::$state['answer'] = $answer;
        }

        self::closeOutputBuffers();
        if (headers_sent($file, $line)) {
            self::logEvery('sent early', 3600, "output from $file:$line was sent before DNA ran, so DNA's blocks and payment answers go out with status 200. Remove that output, or move the wp-config.php include above it.");
        } else {
            header_remove();
            // PHP would otherwise add a text/html type to a redirect.
            if (!$answer['content_type']) ini_set('default_mimetype', '');
            foreach ($answer['headers'] as $pair) header($pair[0] . ': ' . $pair[1]);
            foreach ($answer['set_cookies'] as $cookie) header('Set-Cookie: ' . $cookie, false);
            if ($answer['body'] === null) header('Content-Length: 0');
            // After the headers: PHP turns the status into a 401 on WWW-Authenticate and a 302 on Location.
            http_response_code($answer['status']);
        }
        if ($answer['body'] !== null) echo $answer['body'];
        exit;
    }

    private static function closeOutputBuffers()
    {
        while (ob_get_level() > 0 && @ob_end_clean()) {
        }
    }

    // ── The response WordPress sends ─────────────────────────────────────────

    /**
     * Everything WordPress prints passes here before PHP sends its headers. DNA's
     * headers go on each time until then, so one WordPress sets late is still
     * narrowed; an MCP result DNA adds to is held whole to rewrite, and a page
     * DNA adds tags to is edited as it passes.
     */
    public static function onOutput($chunk, $phase)
    {
        if (self::$state === null) return $chunk;
        if (!headers_sent()) self::decorate();

        // Closed before the headers left, as a download closes every buffer before it sets its own:
        // PHP's own callback puts ours on instead. Taken only for a response that needs it, since it has one slot.
        if (($phase & PHP_OUTPUT_HANDLER_FINAL) && !headers_sent() && !self::shuttingDown() && (self::carriesPayment() || self::$state['response_steps'] !== [])) {
            header_register_callback([self::class, 'decorate']);
        }

        return self::editPage(self::rewriteMcpResult($chunk, $phase), $phase);
    }

    /** The page with the plan's tags in it, as it passes. */
    private static function editPage($chunk, $phase)
    {
        $page = &self::$state['page'];
        if ($page['decided'] && $page['inserter'] === null) return $chunk;

        $final = ($phase & PHP_OUTPUT_HANDLER_FINAL) !== 0;
        if ($phase & PHP_OUTPUT_HANDLER_CLEAN) {
            $page['held'] = '';
            $chunk = '';
            if ($page['inserter'] !== null) $page['inserter']->clean();
        }

        if (!$page['decided']) {
            // As for an MCP result: whitespace says nothing about the page yet, unless it is flushed on purpose. Nor
            // does half a first tag, and a header the page sets before the rest may still say to leave it alone.
            $page['held'] .= $chunk;
            $blank = trim($page['held']) === '';
            $flushed = ($phase & PHP_OUTPUT_HANDLER_FLUSH) && $page['held'] !== '';
            $begins = preg_match('/^\s*(?:<[^>]*)?$/D', $page['held']) === 1;
            if ($begins && !$final && !$flushed && strlen($page['held']) <= self::BODY_CHUNK) return '';

            $chunk = $page['held'];
            $page['held'] = '';
            self::decidePage($blank && $final);
        }

        return $page['inserter'] === null ? $chunk : $page['inserter']->write($chunk, $final);
    }

    /** Settles, at the page's first bytes, whether tags go into it, by the headers it has now. */
    private static function decidePage($empty)
    {
        $page = &self::$state['page'];
        if (!$empty && !headers_sent()) {
            $inserts = self::responseStepsRun(ResponseSteps::headersOf(headers_list()))['inserts'];
            if ($inserts !== []) $page['inserter'] = new HtmlInserter($inserts);
        }
        $page['decided'] = true;
        self::decorate();
    }

    private static function rewriteMcpResult($chunk, $phase)
    {
        $rewrite = &self::$state['rewrite'];
        if ($rewrite === null || $rewrite['passing']) return $chunk;

        if ($phase & PHP_OUTPUT_HANDLER_CLEAN) {
            $rewrite['held'] = '';
            $chunk = '';
        }
        $final = ($phase & PHP_OUTPUT_HANDLER_FINAL) !== 0;

        if (!$rewrite['decided']) {
            // Whitespace says nothing about the answer yet: the buffer starting, an ob_clean,
            // a newline after some plugin's closing tag that output_buffering holds back.
            // A flush (a stream's keepalive) or the cap still decides, as for any output.
            $waiting = !($phase & PHP_OUTPUT_HANDLER_FLUSH)
                && strlen($rewrite['held']) + strlen($chunk) <= Protocol::MCP_RESULT_MAX_BYTES;
            if (!$final && $waiting && trim($chunk) === '') {
                $rewrite['held'] .= $chunk;
                return '';
            }

            $rewrite['decided'] = true;
            if (headers_sent() || !self::resultRewritable(headers_list())) {
                $rewrite['passing'] = true;
                $out = $rewrite['held'] . $chunk;
                $rewrite['held'] = '';
                return $out;
            }
            self::decorate();
        }

        $rewrite['held'] .= $chunk;
        $outgrown = strlen($rewrite['held']) > Protocol::MCP_RESULT_MAX_BYTES;

        if ($final && !$outgrown) {
            $edits = self::$state['mcp_edits'];
            $whole = $rewrite['held'];
            $rewrite['held'] = '';
            return Protocol::rewriteResult($whole, $edits['meta'], $edits['lists_tools']) ?? $whole;
        }

        // Someone flushed on purpose (a stream), or the answer outgrew the cap: what is held goes as it is.
        if (($phase & (PHP_OUTPUT_HANDLER_FLUSH | PHP_OUTPUT_HANDLER_FINAL)) || $outgrown) {
            $rewrite['passing'] = true;
            $held = $rewrite['held'];
            $rewrite['held'] = '';
            return $held;
        }

        return '';
    }

    private static function shuttingDown()
    {
        return self::$state['shutting_down'] || (function_exists('doing_action') && doing_action('shutdown'));
    }

    /** A receipt or our Set-Cookie: what makes a response one visitor's. */
    private static function carriesPayment()
    {
        return self::$state['payment_headers'] !== [] || self::$state['payment_cookies'] !== [];
    }

    /** DNA's headers onto WordPress's, as they stand now. The status is kept: a Location or WWW-Authenticate would move it. */
    public static function decorate()
    {
        if (self::$state === null || headers_sent()) return;

        $state = &self::$state;
        $status = http_response_code();
        self::runResponseSteps();
        header('x-d3-edge: ' . $state['mode']);

        $rewrite = $state['rewrite'];
        $rewriting = $rewrite !== null && $rewrite['decided'] && !$rewrite['passing'];
        $narrow = self::carriesPayment() || ($rewriting && $state['mcp_edits']['meta'] !== null);
        $decorated = self::decoratedHeaders(headers_list(), $state['payment_headers'], $narrow, $state['payment_cookies']);
        foreach ($decorated['replace'] as $name => $value) header($name . ': ' . $value, true);
        // Checked each time, not once: WordPress may replace its CORS list after DNA first added to it.
        foreach ($decorated['append'] as $pair) {
            if (!self::hasHeaderLine(headers_list(), $pair[0], $pair[1])) header($pair[0] . ': ' . $pair[1], false);
        }
        if ($rewriting || self::$state['page']['inserter'] !== null) {
            foreach (ResponseSteps::BYTE_HEADERS as $name) header_remove($name);
        }

        self::keepStepHeaders();
        if (is_int($status)) http_response_code($status);
    }

    /** The plan's header steps, on WordPress's own headers: before ours, and with the same result however often this runs. */
    private static function runResponseSteps()
    {
        $state = &self::$state;
        if ($state['response_steps'] === []) return;

        $now = ResponseSteps::headersOf(headers_list());
        $run = self::responseStepsRun($now);
        $own = $run['own'];
        if ($state['step_outcomes'] !== null) $state['step_outcomes']['response'] = $run['outcomes'];

        $state['step_headers'] = [];
        foreach (ResponseSteps::names($state['response_steps']) as $name) {
            $state['step_headers'][$name] = ['own' => $own[$name] ?? [], 'left' => []];
            self::writeHeader($name, $now[$name] ?? [], $run['headers'][$name] ?? []);
        }
    }

    /** The steps on WordPress's own headers among those PHP holds. Whether tags go in stays as it was once decided. */
    private static function responseStepsRun(array $now)
    {
        $state = self::$state;
        $status = http_response_code();
        $own = ResponseSteps::ownHeaders($now, $state['step_headers']);
        $run = ResponseSteps::apply($state['response_steps'], [
            'status' => is_int($status) ? $status : 200,
            'headers' => ResponseSteps::withDefaultType($own, ini_get('default_mimetype')),
        ], $state['visitor']);
        if ($state['page']['decided'] && $state['page']['inserter'] === null) {
            foreach ($state['response_steps'] as $index => $step) {
                if ($step['do'] === 'html.insert') $run['outcomes'][$index] = 'skipped';
            }
        }

        return $run + ['own' => $own];
    }

    private static function writeHeader($name, array $from, array $to)
    {
        if ($from === $to) return;

        header_remove($name);
        foreach ($to as $value) header($name . ': ' . $value, false);
    }

    /** What the visitor would get now, our own headers included: what differs from it next time is WordPress's doing. */
    private static function keepStepHeaders()
    {
        if (self::$state['step_headers'] === []) return;

        $left = ResponseSteps::headersOf(headers_list());
        foreach (self::$state['step_headers'] as $name => $kept) self::$state['step_headers'][$name]['left'] = $left[$name] ?? [];
    }

    /**
     * DNA's headers against WordPress's: Set-Cookie and the CORS list are appended,
     * the rest replace, and a paid page's caching is narrowed to one visitor.
     * `$extraCookies` (setCookies) follow DNA's own Set-Cookie, each appended.
     */
    public static function decoratedHeaders(array $headerList, array $paymentHeaders, $narrow, array $extraCookies = [])
    {
        $replace = [];
        $append = [];
        foreach ($paymentHeaders as $name => $value) {
            $lower = strtolower($name);
            if (in_array($lower, Protocol::MERGED_HEADERS, true)) {
                $append[] = [$lower, $value];
            } else {
                $replace[$lower] = $value;
            }
        }
        foreach ($extraCookies as $cookie) $append[] = ['set-cookie', $cookie];

        if ($narrow) {
            $cacheControl = $replace['cache-control'] ?? self::responseHeader($headerList, 'cache-control');
            $replace['cache-control'] = Protocol::privateCacheControl($cacheControl);
        }

        return ['replace' => $replace, 'append' => $append];
    }

    /** Whether headers_list() holds this exact header, name in any case. */
    public static function hasHeaderLine(array $headerList, $name, $value)
    {
        foreach ($headerList as $line) {
            $colon = strpos($line, ':');
            if ($colon !== false && strcasecmp(substr($line, 0, $colon), $name) === 0 && Protocol::trim(substr($line, $colon + 1)) === Protocol::trim($value)) {
                return true;
            }
        }

        return false;
    }

    /** One response header from headers_list(), repeats joined; null when absent. */
    public static function responseHeader(array $headerList, $name)
    {
        $values = [];
        foreach ($headerList as $line) {
            $colon = strpos($line, ':');
            if ($colon !== false && strcasecmp(substr($line, 0, $colon), $name) === 0) {
                $values[] = Protocol::trim(substr($line, $colon + 1));
            }
        }

        return $values === [] ? null : implode(', ', $values);
    }

    private static function resultRewritable(array $headerList)
    {
        $status = http_response_code();
        if ($status === 204 || $status === 304 || ($_SERVER['REQUEST_METHOD'] ?? '') === 'HEAD') return false;
        if (!Protocol::isJsonType(self::responseHeader($headerList, 'content-type'))) return false;

        $declared = self::responseHeader($headerList, 'content-length');
        if ($declared !== null && (int) $declared > Protocol::MCP_RESULT_MAX_BYTES) return false;

        $encoding = self::responseHeader($headerList, 'content-encoding');
        if ($encoding !== null && strtolower($encoding) !== 'identity') {
            self::logEvery('encoded', 3600, 'an MCP call was answered ' . $encoding . '-encoded, so DNA could not add its receipt');
            return false;
        }

        return true;
    }

    // ── Key argument memory (mcp-response.ts) ────────────────────────────────

    /** Per server, as the packages keep it per isolate: a decision that passes early does not say. */
    private static function rememberKeyArgument($host, $on)
    {
        $key = 'key-argument ' . $host;
        // Refreshed at half its life, not per request: the flag rides every decision.
        if ($on && !Memory::holds($key, self::KEY_ARGUMENT_MEMORY_S / 2)) Memory::hold($key, self::KEY_ARGUMENT_MEMORY_S);
        if (!$on && Memory::holds($key, self::KEY_ARGUMENT_MEMORY_S)) Memory::drop($key);
    }

    private static function keyArgumentOn($host)
    {
        return Memory::holds('key-argument ' . $host, self::KEY_ARGUMENT_MEMORY_S);
    }

    // ── The profile (profile-store.ts) ───────────────────────────────────────

    // Hosts share this many slots, so a visitor naming hosts cannot fill the disk: one that collides is dropped and takes the call again.
    const PROFILE_SLOTS = 256;
    // The longest a host goes without a call while requests arrive that a block rule or sampling would answer without one.
    const PROFILE_REFRESH_S = 60;

    /** A host in DNA_HOSTS has a slot of its own: that list is the site's, so it is short and no visitor adds to it. */
    private static function profileSlot($key)
    {
        $listed = array_search($key, array_map([Protocol::class, 'profileHostOf'], self::siteHosts()), true);
        if ($listed !== false) return "listed $listed";

        return hexdec(substr(hash('sha256', $key), 0, 6)) % self::PROFILE_SLOTS;
    }

    /** Names the key a profile came for: a site that changes keys may have changed organizations. */
    private static function keyMark()
    {
        return substr(hash('sha256', (string) self::settings()['api_key']), 0, 16);
    }

    /** The host's profile, read again as it arrived each time: a file in a shared temp directory is never trusted unread. */
    public static function heldProfile($host)
    {
        $key = Protocol::profileHostOf($host);
        if ($key === null) return null;

        $held = Protocol::jsonDecode(Memory::recall('profile ' . self::profileSlot($key), Protocol::PROFILE_MAX_TTL_S));
        if (!Protocol::isRecord($held) || ($held->host ?? null) !== $key || ($held->for ?? null) !== self::keyMark()) return null;

        return Protocol::parseProfile($held->profile ?? null);
    }

    /**
     * takeFromDecision: the profile a decision carried replaces the one held. One
     * this build cannot read is refused and the old one goes too: the endpoint sent
     * a new one only because the old one is out of date.
     */
    public static function takeProfile($host, $decision)
    {
        $key = Protocol::profileHostOf($host);
        if (!property_exists($decision, 'profile') || $key === null) return 'none';

        $profile = $decision->profile === null ? null : Protocol::parseProfile($decision->profile);
        if ($profile === null) {
            if (self::heldProfile($key) !== null) Memory::drop('profile ' . self::profileSlot($key));
            return $decision->profile === null ? 'dropped' : 'refused';
        }

        $held = Protocol::jsonEncode((object) ['host' => $key, 'for' => self::keyMark(), 'profile' => $decision->profile]);
        Memory::remember('profile ' . self::profileSlot($key), $held, $profile['ttlSeconds']);
        self::noteProfileCall($key, true);
        // A profile that lives under a minute must not run out while this clock still counts.
        self::giveBackTurn($key, false);
        return 'taken';
    }

    /** True once a minute per host: that request takes the call instead of the local block, and claims the turn. */
    private static function claimProfileRefresh($host)
    {
        $key = Protocol::profileHostOf($host);
        return $key !== null && Memory::claim(self::callKey($key, true), self::PROFILE_REFRESH_S);
    }

    /**
     * As claimProfileRefresh, for a request sampling could skip. Read back, because where PHP can keep nothing every
     * claim succeeds, and every request would take the call.
     */
    private static function claimSampledCall($host, $held)
    {
        $key = Protocol::profileHostOf($host);
        if ($key === null) return false;

        $call = self::callKey($key, $held);
        return Memory::claim($call, self::PROFILE_REFRESH_S) && Memory::holds($call, self::PROFILE_REFRESH_S);
    }

    /**
     * Two clocks, since nothing here notices a profile running out: the first request without one finds the other
     * clock unset and asks again, rather than being drawn at the site's own rate.
     */
    private static function callKey($key, $held)
    {
        return ($held ? 'profile call ' : 'call without a profile ') . self::profileSlot($key);
    }

    /** The request that claimed the turn ended without a call, so the next one may claim it. */
    private static function giveBackTurn($host, $held)
    {
        $key = Protocol::profileHostOf($host);
        if ($key !== null) Memory::drop(self::callKey($key, $held));
    }

    /** A call is being made, so the host's next refresh turn is a minute from now. */
    private static function noteProfileCall($host, $held)
    {
        $key = Protocol::profileHostOf($host);
        if ($key !== null) Memory::hold(self::callKey($key, $held), self::PROFILE_REFRESH_S);
    }

    // ── The report ───────────────────────────────────────────────────────────

    /**
     * After the visitor has the whole response: what they got, to /v1/report. Only
     * where PHP can end the response first (PHP-FPM, LiteSpeed); elsewhere the
     * visitor's connection would wait on it, so nothing is reported. It still holds
     * a PHP worker while it runs, so it gets the decision's budget and no more.
     */
    public static function report()
    {
        $state = self::$state;
        if ($state === null || $state['mode'] === null || $state['no_report']) return;

        $settings = self::settings();
        $url = Protocol::reportUrl($settings['endpoint']);
        if ($url === null || !function_exists('curl_init')) return;

        if (function_exists('fastcgi_finish_request')) {
            fastcgi_finish_request();
        } elseif (function_exists('litespeed_finish_request')) {
            litespeed_finish_request();
        } else {
            return;
        }
        // PHP writes the session, and frees its lock for the visitor's next request, only after this returns.
        if (function_exists('session_status') && session_status() === PHP_SESSION_ACTIVE) session_write_close();

        // Read again: an answer PHP held whole runs its steps only as the finish above sends it.
        $report = self::reportOf(self::$state, headers_list(), http_response_code(), microtime(true));
        $ch = curl_init($url);
        $headers = ['Content-Type: application/json', 'Expect:'];
        if ($settings['api_key'] !== null) $headers[] = 'Authorization: Bearer ' . Protocol::trim($settings['api_key']);
        curl_setopt_array($ch, self::curlOptions((int) ceil($settings['timeout_ms'])) + [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => Protocol::jsonEncode($report),
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => true,
        ]);
        $ok = curl_exec($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $errno = curl_errno($ch);
        $error = curl_error($ch);
        self::closeCurl($ch);
        if ($ok === false || $status >= 300 || $status === 0) {
            self::logEvery(
                'report ' . ($status !== 0 ? $status : 'curl ' . $errno),
                60,
                'response report failed (' . ($error !== '' ? $error : 'HTTP ' . $status) . '); enforcement is unaffected. Repeats every 60 s while it lasts.'
            );
        }
    }

    /** types.ts ResponseReport, from what PHP sent. */
    public static function reportOf(array $state, array $headerList, $status, $now)
    {
        $report = [
            'requestId' => $state['request_id'],
            'ts' => (int) floor($now * 1000),
            'host' => Protocol::latin1ToUtf8($state['host']),
            'path' => Protocol::latin1ToUtf8($state['path']),
            'method' => $state['method'],
            'mode' => $state['mode'],
        ];
        if (isset($state['step_outcomes'])) $report['steps'] = Plan::results($state['step_outcomes']['request'], $state['step_outcomes']['response']);

        if ($state['answer'] !== null) {
            $answer = $state['answer'];
            $headers = [];
            foreach ($answer['headers'] as $pair) $headers[strtolower($pair[0])] = $pair[1];
            // Joined as a Headers.get joins them (builtAnswerOf).
            if ($answer['set_cookies'] !== []) $headers['set-cookie'] = implode(', ', $answer['set_cookies']);
            $report['status'] = $answer['status'];
            if (isset($headers['content-type'])) $report['contentType'] = $headers['content-type'];
            if ($answer['body'] !== null) $report['contentLength'] = strlen($answer['body']);
            $report['answer'] = (object) array_filter(['headers' => (object) $headers, 'body' => $answer['body']], function ($v) {
                return $v !== null;
            });
            return (object) $report;
        }

        if (is_int($status)) $report['status'] = $status;
        $type = self::responseHeader($headerList, 'content-type');
        if ($type !== null) $report['contentType'] = $type;
        $length = self::responseHeader($headerList, 'content-length');
        if ($length !== null && preg_match('/^\d{1,15}$/D', $length) === 1) $report['contentLength'] = (int) $length;
        if ($state['decided_at'] !== null) $report['originLatencyMs'] = (int) round(($now - $state['decided_at']) * 1000);
        return (object) $report;
    }

    // ── Settings and logging ─────────────────────────────────────────────────

    /** Read once per request: a constant in wp-config.php, else the server's environment, else what connecting saved. */
    public static function settings()
    {
        if (self::$settings === null) {
            self::$settings = Protocol::settings([self::class, 'setting']);
            self::$settings['pay_link_path'] = ShopPolicy::payPath(self::setting('DNA_PAY_LINK_PATH'));
            $overflow = Protocol::exclusionOverflowWarning(self::$settings['exclude']);
            if ($overflow !== null) self::logEvery('exclusion overflow', 3600, $overflow);
        }

        return self::$settings;
    }

    /**
     * One setting by its DNA_* name; the SDKs' older names are not read, since a
     * WordPress site's other plugins may define them for their own use.
     */
    public static function setting($name)
    {
        if (strncmp($name, 'DNA_', 4) !== 0) return null;

        if (defined($name)) {
            $value = constant($name);
            if (is_bool($value)) return $value ? 'true' : 'false';
            return is_scalar($value) ? (string) $value : null;
        }

        $value = self::fromServer($name);
        if (self::isSetBySite($name)) return $value;
        // A key set by hand is not for the DNA this shop was once connected to.
        if ($name === 'DNA_ENDPOINT' && self::isSetBySite('DNA_API_KEY')) return $value;

        return Settings::get($name) ?? $value;
    }

    /** Whether wp-config.php or the server sets it, which wins over a saved setting. */
    public static function isSetBySite($name)
    {
        if (defined($name)) return true;

        $value = self::fromServer($name);
        // An empty endpoint is a setting of its own: it turns DNA off.
        return $value !== null && ($value !== '' || $name === 'DNA_ENDPOINT');
    }

    private static function fromServer($name)
    {
        $value = getenv($name);
        if (is_string($value)) return $value;

        return isset($_SERVER[$name]) && is_string($_SERVER[$name]) ? $_SERVER[$name] : null;
    }

    /** One line per key per interval, not one per request: a DNA outage would otherwise write a line for every page served. */
    public static function logEvery($key, $seconds, $message)
    {
        if (Memory::claim('log ' . $key, $seconds)) error_log('d3-dna: ' . $message);
    }
}
