<?php
// WooCommerce > Agent payments: connect the shop to DNA, see that it works, test it.

namespace D3\Dna;

final class AgentPaymentsPage
{
    const CONNECT_ACTION = 'd3_dna_connect';
    const KEY_ACTION = 'd3_dna_save_key';
    const DISCONNECT_ACTION = 'd3_dna_disconnect';
    const LIMIT_MS = 4000;
    const CLOSE_MS = 3000;

    const TEST_FAILURES = [
        'no_402' => ['Agents get no price', "Your shop answered, but didn't ask the agent to pay. If a page cache or another plugin answers your payment page, leave that page out of it, then test again."],
        'too_slow' => ["An agent couldn't get a price", 'Your shop took longer than 4 seconds to answer. Nothing was paid. Try again, and if it keeps happening, ask your host for more PHP workers.'],
        'blocked' => ['Something blocked the agent', 'Your shop refused the request before DNA could ask for a price. Check your security plugin, firewall and host for a rule that blocks bots on the payment page.'],
        'unreachable' => ["DNA couldn't be reached", 'The test did not run. Nothing was paid. Try again in a minute.'],
        'price_mismatch' => ['The agent was asked for another price', "The price wasn't the total of the test order. Nothing was paid. Check for a plugin that changes order totals, then test again."],
        'not_confirmed' => ["The test can't run yet", 'It needs a confirmed shop, a payment rule that is on, and a checkout agents can use.'],
        'rate_limited' => ['Too many tests', 'DNA allows a few tests an hour for each shop. Try again later.'],
        'invalid_pay_url' => ["DNA couldn't test this address", "The payment page must be on https, on this shop's own address. Check the site address in Settings > General."],
        'not_found' => ['The test ran out of time', 'No result came back. Nothing was paid. Try again.'],
        'invalid_key' => ["DNA doesn't accept this shop's key", 'The test did not run. Reload this page to see what to do.'],
    ];

    const CONNECT_FAILURES = [
        'state_invalid' => 'That connection was not started here, or it took more than an hour. Connect again.',
        'code_invalid' => 'The approval was used already or ran out of time. Connect again.',
        'site_mismatch' => 'The approval was for another site address. Connect again from this shop.',
        'not_allowed' => 'Your account may not connect this shop. Ask an administrator of this site and of your DNA organization.',
        'rate_limited' => 'Too many tries. Wait a few minutes, then connect again.',
        'unreachable' => "DNA couldn't be reached. Try again in a minute.",
        'bad_answer' => "DNA's answer was not one this shop can use, so nothing was saved. Try again.",
        'not_saved' => "The key couldn't be saved in WordPress's database. Try again.",
        'bad_key' => "That doesn't look like a DNA key. Copy it again from your DNA dashboard.",
    ];

    public static function register()
    {
        add_action('admin_menu', [self::class, 'addPage'], 55);
        add_filter('plugin_action_links_' . plugin_basename(dirname(__DIR__) . '/d3-dna.php'), [self::class, 'addLink']);
        add_filter('removable_query_args', [self::class, 'dropNews']);
        add_action('admin_post_' . self::CONNECT_ACTION, [self::class, 'handleConnect']);
        add_action('admin_post_' . self::KEY_ACTION, [self::class, 'handleKey']);
        add_action('admin_post_' . self::DISCONNECT_ACTION, [self::class, 'handleDisconnect']);
    }

    public static function addPage()
    {
        add_submenu_page('woocommerce', 'Agent payments', 'Agent payments', 'manage_options', Admin::PAGE, [self::class, 'render']);
    }

    public static function addLink($links)
    {
        if (!current_user_can('manage_options')) return $links;

        $text = self::hasKey() ? 'Settings' : 'Set up';
        return array_merge(['d3-dna' => sprintf('<a href="%s">%s</a>', esc_url(self::url()), $text)], $links);
    }

    /** So a reload shows the shop as it is now, not the last result again. */
    public static function dropNews($args)
    {
        return self::asked('page') === Admin::PAGE ? array_merge($args, ['tested', 'connect', 'disconnected']) : $args;
    }

    private static function hasKey(): bool
    {
        return (string) Runtime::settings()['api_key'] !== '';
    }

    public static function url(array $query = []): string
    {
        return add_query_arg($query, admin_url('admin.php?page=' . Admin::PAGE));
    }

    public static function handleConnect()
    {
        self::allow(self::CONNECT_ACTION);
        $address = Connect::start();
        // Not wp_safe_redirect(): the dashboard is another site.
        if ($address !== '') wp_redirect($address);
        else wp_safe_redirect(self::url());
        exit;
    }

    public static function handleKey()
    {
        self::allow(self::KEY_ACTION);
        $problem = Connect::saveKey(wp_unslash($_POST['key'] ?? null));
        wp_safe_redirect(self::url($problem === null ? [] : ['connect' => $problem]));
        exit;
    }

    public static function handleDisconnect()
    {
        self::allow(self::DISCONNECT_ACTION);
        Connect::disconnect();
        wp_safe_redirect(self::url(['disconnected' => 1]));
        exit;
    }

    public static function render()
    {
        if (!current_user_can('manage_options')) return;

        echo '<div class="wrap d3-dna">';
        self::style();
        echo '<h1>Agent payments</h1><hr class="wp-header-end">';
        $failure = self::asked('connect');
        if ($failure !== '') self::notice('error', "The shop wasn't connected", self::CONNECT_FAILURES[$failure] ?? self::CONNECT_FAILURES['bad_answer']);

        self::hasKey() ? self::renderConnected() : self::renderStart();
        echo '</div>';
    }

    private static function renderStart()
    {
        if (self::asked('disconnected') !== '') {
            self::notice('info', 'Disconnected from DNA', "Agents can't pay on this shop now. Its rule and key are still in DNA until you remove them there. " . self::link(SiteApi::dashboard(), 'Open DNA'));
        } elseif (Settings::unreadable()) {
            self::notice('warning', "The saved key can't be read", "WordPress's secret keys changed since it was saved. Connect again.");
        }

        $problems = Connect::problems();
        if ($problems !== []) self::problemNotice("This shop can't connect yet", $problems);

        echo '<div class="card"><p><strong>Let AI agents buy from your shop. They pay in USDC, and WooCommerce completes the order.</strong></p>';
        echo '<ol><li>Sign in to DNA.</li><li>Set the most an agent can pay for one order, and approve.</li><li>DNA checks that the shop is yours.</li></ol>';
        self::connectButton('Connect to DNA', $problems !== [], 'button-hero');
        echo '<p class="description">No DNA account? You can create one on the next page. Shoppers keep your normal checkout.</p></div>';
        self::renderKeyForm();
        Admin::renderServerDetails();
    }

    private static function renderKeyForm()
    {
        echo '<details><summary>Already have a key? Enter it by hand</summary>';
        if (!Settings::canSave()) {
            echo '<p>Add it to <code>wp-config.php</code>, above the line that requires <code>wp-settings.php</code>:</p><pre>' . esc_html(Admin::configLines()) . '</pre></details>';
            return;
        }

        if (Runtime::isSetBySite('DNA_API_KEY')) {
            echo '<p>Set it as <code>DNA_API_KEY</code> in <code>wp-config.php</code>, or remove that line and reload this page.</p></details>';
            return;
        }

        self::openForm(self::KEY_ACTION);
        echo '<p><label for="d3-dna-key">DNA key</label></p><p><input type="password" id="d3-dna-key" name="key" class="regular-text" required autocomplete="off" spellcheck="false" aria-describedby="d3-dna-key-help"></p>';
        $path = Connect::payPath();
        $page = 'your order payment page' . ($path === null ? '' : ', <code>' . esc_html($path) . '</code>,');
        echo '<p class="description" id="d3-dna-key-help">Make one in DNA, and set up a payment rule for ' . $page . ' there too. ' . self::link(SiteApi::dashboard(), 'Open DNA') . '</p>';
        echo '<p><button type="submit" class="button">Save key</button></p></form></details>';
    }

    private static function renderConnected()
    {
        $status = SiteStatus::read();
        $last = CheckoutTest::lastResult();
        $limit = Connect::isReady() ? SiteStatus::limitToTest($status) : null;
        if (self::asked('tested') !== '' && $last !== null) self::testNotice($last);
        else self::statusNotice($status);

        if (($status['ownership'] ?? null) === 'checking') {
            self::renderRows([self::connectionRow($status, 'Done'), self::ruleRow($status), self::ownershipRow($status)]);
        } else {
            if ($limit !== null) self::renderTest();
            $rows = [self::connectionRow($status, 'Working')];
            if (!isset($status['error'])) array_push($rows, self::ownershipRow($status), self::payoutRow($status), self::limitRow($status));
            if ($limit !== null || $last !== null) $rows[] = self::speedRow($last);
            self::renderRows($rows);
        }
        if (($status['ownership'] ?? null) !== 'confirmed') echo '<p><a class="button" href="' . esc_url(self::url()) . '">Check again</a></p>';

        Admin::renderServerDetails();
        self::renderDisconnect($status);
    }

    private static function statusNotice(array $status)
    {
        $problems = Connect::shopProblems();
        $site = esc_html((string) Runtime::hostOf(home_url()));
        $canConnect = Connect::problems() === [];
        $keyElsewhere = in_array('DNA_API_KEY', Connect::overridden(), true);
        $again = $canConnect ? 'Connect the shop again.' : 'Disconnect below, then enter a new key by hand.';
        if ($keyElsewhere) $again = 'Replace <code>DNA_API_KEY</code> in <code>wp-config.php</code> or on your server.';
        $rule = $status['rule'] ?? null;
        $error = $status['error'] ?? null;
        $dashboard = self::link(SiteApi::dashboard(), 'Open DNA');

        if (Runtime::settings()['endpoint'] === null) {
            self::notice('error', 'DNA is turned off', "Agents can't pay until <code>DNA_ENABLED</code> or <code>DNA_ENDPOINT</code> is changed in <code>wp-config.php</code> or on your server.");
        } elseif (Runtime::settings()['pay_link_path'] === null && $keyElsewhere && Connect::payPath() !== null) {
            $line = esc_html("define('DNA_PAY_LINK_PATH', '" . Connect::payPath() . "');");
            self::notice('info', "Agent payments aren't set up", "This site has a DNA key, but doesn't let agents pay orders. To turn that on, add <code>$line</code> to <code>wp-config.php</code>, and a payment rule for that path in DNA. $dashboard");
        } elseif ($problems !== []) {
            self::problemNotice("Agents can't pay on this shop now", $problems);
        } elseif (Connect::checkoutMoved()) {
            $path = esc_html((string) Connect::payPath());
            $page = esc_html(Connect::site()) . $path;
            $byHand = [
                'DNA_PAY_LINK_PATH' => "Set <code>DNA_PAY_LINK_PATH</code> to <code>$path</code>",
                'DNA_HOSTS' => 'Add <code>' . esc_html((string) Connect::hostOf(home_url())) . '</code> to <code>DNA_HOSTS</code>',
            ];
            $byHand = array_intersect_key($byHand, array_flip(array_intersect(Connect::movedSettings(), Connect::overridden())));
            $isElsewhere = $byHand !== [];
            $fix = $isElsewhere ? implode('. ', $byHand) . ' in <code>wp-config.php</code> or on your server, and check that your payment rule in DNA covers this address.' : $again;
            self::notice('error', "DNA isn't charging on your payment page", "The page is at <code>$page</code>, and this shop was set up for another address, so agents can't pay. $fix", !$isElsewhere);
        } elseif ($error === 'dna_address') {
            self::problemNotice("This shop can't reach DNA", ['dna_address']);
        } elseif ($error === 'invalid_key') {
            self::notice('error', self::TEST_FAILURES['invalid_key'][0], "It may have been removed in DNA. Agents can't pay until this is fixed. $again", true);
        } elseif ($error === 'not_connected') {
            self::notice('info', 'This shop uses a key entered by hand', "DNA can't show its status here. " . ($canConnect ? 'Connect the shop to see it on this page.' : 'See it in DNA.') . " $dashboard", true);
        } elseif ($error === 'other_dna') {
            self::notice('info', 'This shop uses its own DNA address', 'To see its status here, set <code>DNA_API_URL</code> in <code>wp-config.php</code> to the API address of that DNA.');
        } elseif ($error !== null) {
            self::notice('warning', "DNA couldn't be reached", 'Your shop still works as usual. The status will be back when DNA answers.');
        } elseif ($status['ownership'] === 'taken') {
            self::notice('error', "Another DNA account already proved that $site is theirs", "Agents can't pay into this account. If that account is yours, connect the shop with it, or remove the site there first. $dashboard", true);
        } elseif ($rule === null) {
            self::notice('error', 'This shop has no payment rule', "It was removed or turned off in DNA, so agents can't pay. Turn it on there, or connect again. $dashboard", true);
        } elseif ($rule['overridden']) {
            self::notice('error', 'Another rule in DNA answers agents first', "Agents that rule answers can't pay until you change it. " . self::link($rule['overriding_url'] ?? SiteApi::dashboard(), 'Open that rule'));
        } elseif ($rule['mode'] === 'dry-run' || $status['ownership'] === null) {
            self::notice('warning', "Agents can't pay yet", "The shop is connected, but payments aren't switched on for this DNA account. $dashboard");
        } elseif ($status['ownership'] === 'checking') {
            self::notice('warning', 'Checking that this shop is yours', "This usually takes a minute or two. You can leave this page. Agents can't pay until it finishes.");
        } else {
            self::notice('success', "Agents can pay on $site", $status['test_money'] ? 'This shop takes test money only.' : 'Payments go to your DNA wallet, in USDC.');
        }
    }

    private static function testNotice(array $last)
    {
        if ($last['state'] === 'passed') {
            $price = $last['price_usd'] === null ? 'the right price' : self::dollars($last['price_usd']);
            self::notice('success', 'Your checkout works for agents', "DNA opened a test order as an agent and was asked for $price. Nothing was paid, and the test order was removed.");
            return;
        }

        list($title, $text) = self::TEST_FAILURES[$last['reason']] ?? ["The test didn't finish", "DNA's answer was not one this shop knows. Nothing was paid. Try again."];
        self::notice('error', $title, esc_html($text));
    }

    private static function problemNotice($title, array $problems)
    {
        $texts = [
            'plain_permalinks' => 'Payment links need readable addresses. Choose any structure other than Plain. ' . self::link(admin_url('options-permalink.php'), 'Open permalink settings'),
            'agent_checkout_off' => 'AI shopping is off in WooCommerce, so agents can\'t place an order. ' . self::link(admin_url('admin.php?page=wc-settings&tab=ai-tools&section=shopping'), 'Open AI shopping'),
            'guest_checkout_off' => 'Agents check out as guests, and guest checkout is off. ' . self::link(admin_url('admin.php?page=wc-settings&tab=account'), 'Open account settings'),
            'currency' => 'Agents pay in US dollars. The shop\'s currency must be USD with 2 decimals. ' . self::link(admin_url('admin.php?page=wc-settings'), 'Open currency settings'),
            'no_checkout_page' => 'WooCommerce has no checkout page. ' . self::link(admin_url('admin.php?page=wc-settings&tab=advanced'), 'Choose one'),
            'no_salts' => 'WordPress has no secret keys of its own, so a DNA key can\'t be stored safely. Add them to <code>wp-config.php</code>. ' . self::link('https://api.wordpress.org/secret-key/1.1/salt/', 'Get secret keys'),
            'admin_elsewhere' => 'WordPress is in a folder, or its admin has another address than the shop. Connecting isn\'t supported for that yet. You can still enter a key by hand.',
            'key_elsewhere' => 'DNA uses the <code>DNA_API_KEY</code> in <code>wp-config.php</code>. It is set there, but it is empty. Remove that line, then connect.',
            'dna_address' => '<code>DNA_CONNECT_URL</code> and <code>DNA_API_URL</code> must be https addresses.',
        ];
        $shown = array_values(array_intersect_key($texts, array_flip($problems)));
        self::notice('error', $title, count($shown) === 1 ? $shown[0] : '<ul class="ul-disc"><li>' . implode('</li><li>', $shown) . '</li></ul>');
    }

    private static function renderTest()
    {
        echo '<div class="card"><h2 class="title">Test my checkout</h2><p class="description">DNA opens a temporary order as an agent would, reads the price and stops before paying.</p>';
        echo '<p><button type="button" class="button button-primary" id="d3-dna-test">Test my checkout</button> <span id="d3-dna-testing" role="status"></span></p></div>';
        $settings = wp_json_encode([
            'url' => admin_url('admin-ajax.php'),
            'nonce' => wp_create_nonce(CheckoutTest::START_ACTION),
            'start' => CheckoutTest::START_ACTION,
            'read' => CheckoutTest::READ_ACTION,
            'done' => self::url(['tested' => 1]),
        ], JSON_HEX_TAG | JSON_UNESCAPED_SLASHES);
        echo '<script>(' . self::TEST_SCRIPT . ")($settings);</script>";
    }

    const TEST_SCRIPT = <<<'JS'
function (dna) {
  var button = document.getElementById('d3-dna-test'), said = document.getElementById('d3-dna-testing'), tries = 0;
  function ask(action) {
    var body = new URLSearchParams({ action: action, _ajax_nonce: dna.nonce });
    return fetch(dna.url, { method: 'POST', credentials: 'same-origin', body: body }).then(function (answer) {
      if (!answer.ok) throw new Error(answer.status);
      return answer.json();
    });
  }
  function stop(why) {
    button.disabled = false;
    said.textContent = why;
  }
  function failed() { stop('This page got no answer. Reload it and try again.'); }
  function next(result, wait) {
    if (result.state !== 'running') { location.href = dna.done; return; }
    if (++tries > 40) { stop('No result yet. Reload this page and test again.'); return; }
    setTimeout(function () { ask(dna.read).then(function (again) { next(again, 3000); }).catch(failed); }, wait);
  }
  button.addEventListener('click', function () {
    tries = 0;
    button.disabled = true;
    said.textContent = 'Testing. This takes about 10 seconds.';
    ask(dna.start).then(function (result) { next(result, 5000); }).catch(failed);
  });
}
JS;

    private static function renderRows(array $rows)
    {
        echo '<table class="widefat"><tbody>';
        foreach ($rows as list($label, $text, $note, $state, $tone)) {
            echo '<tr><th scope="row">' . esc_html($label) . '</th><td>' . $text . ($note === '' ? '' : '<p class="description">' . $note . '</p>') . '</td>';
            echo '<td class="d3-dna-state d3-dna-' . esc_attr($tone) . '">' . esc_html($state) . '</td></tr>';
        }
        echo '</tbody></table>';
    }

    private static function connectionRow(array $status, $done): array
    {
        $error = $status['error'] ?? null;
        if ($error !== null) {
            $states = ['invalid_key' => ['Refused', 'bad'], 'not_connected' => ['By hand', 'good'], 'other_dna' => ['By hand', 'good']];
            list($state, $tone) = $states[$error] ?? ['Unknown', 'warn'];
            return ['Connection', 'This shop has a DNA key', '', $state, $tone];
        }

        $name = $status['organization'];
        return ['Connection', $name === '' ? 'Connected to DNA' : 'Connected to your ' . esc_html($name) . ' organization', '', $done, 'good'];
    }

    private static function ruleRow(array $status): array
    {
        $rule = $status['rule'];
        return $rule === null
            ? ['Checkout rule', 'None', '', 'Missing', 'bad']
            : ['Checkout rule', 'Orders up to ' . self::dollars($rule['limit_usd']), '', 'Done', 'good'];
    }

    private static function ownershipRow(array $status): array
    {
        $site = esc_html((string) Runtime::hostOf(home_url()));
        $checked = $status['checked_at'];
        switch ($status['ownership']) {
            case 'confirmed':
                return ['Shop ownership', "Confirmed for $site", '', 'Confirmed', 'good'];
            case 'taken':
                return ['Shop ownership', 'Proved by another DNA account', '', 'Taken', 'bad'];
            case 'checking':
                $ago = $checked === null ? '' : 'Last checked ' . esc_html(human_time_diff($checked, time())) . ' ago';
                return ['Shop ownership', 'DNA is asking your shop to confirm its key', $ago, 'Checking', 'warn'];
            default:
                return ['Shop ownership', 'DNA checks this once a payment rule is on', '', 'Not started', 'warn'];
        }
    }

    private static function payoutRow(array $status): array
    {
        $payout = $status['payout'];
        if ($payout === null) return ['Payout wallet', "DNA didn't give its details. Try again in a minute.", '', 'Unknown', 'warn'];

        $balance = $payout['balance_usd'] === null ? '' : 'Balance ' . self::dollars($payout['balance_usd']) . ' in ' . ($status['test_money'] ? 'test USDC' : 'USDC');
        // On a phone it breaks in half, not one character short.
        $address = implode('<wbr>', array_map('esc_html', str_split($payout['address'], (int) ceil(strlen($payout['address']) / 2))));
        return ['Payout wallet', "<code>$address</code>", $balance, 'Ready', 'good'];
    }

    private static function limitRow(array $status): array
    {
        $rule = $status['rule'];
        if ($rule === null) return ['Order limit', 'No payment rule', '', 'Off', 'bad'];

        $text = 'Up to ' . self::dollars($rule['limit_usd']) . ' for one order ' . self::link($rule['url'], 'Change in DNA');
        if ($rule['mode'] !== 'enforce' || $status['ownership'] !== 'confirmed' || !Connect::isReady()) return ['Order limit', $text, '', 'Not in use', 'warn'];
        return $rule['overridden'] ? ['Order limit', $text, '', 'Not for all agents', 'warn'] : ['Order limit', $text, '', 'On', 'good'];
    }

    private static function speedRow(?array $last): array
    {
        $note = 'The limit is 4 seconds. A slower shop makes agents try again.';
        $ms = $last['ms'] ?? null;
        if (($last['reason'] ?? null) === 'too_slow') return ['Shop speed', 'More than 4 seconds in the last test', $note, 'Too slow', 'bad'];
        if ($ms === null) return ['Shop speed', 'Test your checkout to measure it', $note, 'Not tested', 'warn'];

        $text = number_format($ms / 1000, 1) . ' seconds in the last test';
        if ($ms > self::LIMIT_MS) return ['Shop speed', $text, $note, 'Too slow', 'bad'];
        return ['Shop speed', $text, $note, $ms > self::CLOSE_MS ? 'Close to limit' : 'Good', $ms > self::CLOSE_MS ? 'warn' : 'good'];
    }

    private static function renderDisconnect(array $status)
    {
        if (in_array('DNA_API_KEY', Connect::overridden(), true)) {
            echo '<p class="description">The key is set in <code>wp-config.php</code> or on your server. To disconnect, remove <code>DNA_API_KEY</code> there.</p>';
            return;
        }

        echo '<details><summary>Disconnect from DNA</summary><p>This shop forgets its key, and agents can no longer pay. ';
        echo 'The rule and the key stay in DNA until you remove them there. ' . self::link($status['rule']['url'] ?? SiteApi::dashboard(), 'Open DNA') . '</p>';
        self::openForm(self::DISCONNECT_ACTION);
        echo '<p><button type="submit" class="button">Disconnect</button></p></form></details>';
    }

    private static function notice($type, $title, $html, $offersConnect = false)
    {
        echo '<div class="notice notice-' . $type . '" role="' . ($type === 'error' ? 'alert' : 'status') . "\"><p><strong>$title</strong><br>$html</p>";
        if ($offersConnect && Connect::problems() === []) self::connectButton('Connect again');
        echo '</div>';
    }

    private static function connectButton($label, $disabled = false, $class = '')
    {
        self::openForm(self::CONNECT_ACTION);
        echo '<p><button type="submit" class="button button-primary ' . $class . '"' . ($disabled ? ' disabled' : '') . '>' . esc_html($label) . '</button></p></form>';
    }

    private static function openForm($action)
    {
        echo '<form method="post" action="' . esc_url(admin_url('admin-post.php')) . '"><input type="hidden" name="action" value="' . esc_attr($action) . '">';
        wp_nonce_field($action, '_wpnonce', false);
    }

    private static function link($address, $label): string
    {
        return $address === null ? '' : '<a href="' . esc_url($address) . '">' . esc_html($label) . '</a>';
    }

    private static function dollars($amount): string
    {
        return '$' . number_format((float) $amount, 2);
    }

    private static function asked($name): string
    {
        return is_string($_GET[$name] ?? null) ? sanitize_key($_GET[$name]) : '';
    }

    private static function allow($action)
    {
        if (!current_user_can('manage_options')) wp_die('', 403);
        check_admin_referer($action);
    }

    private static function style()
    {
        echo '<style>
.d3-dna{max-width:820px}.d3-dna .card{max-width:none;padding-bottom:1em}.d3-dna table.widefat{margin:20px 0}
.d3-dna table.widefat>tbody>tr>*{padding:12px 14px;vertical-align:top;border-bottom:1px solid #dcdcde}.d3-dna table.widefat>tbody>tr:last-child>*{border-bottom:0}
.d3-dna th[scope=row]{width:130px;font-weight:600}.d3-dna td p.description{margin:2px 0 0}.d3-dna td code{padding:0;background:none;overflow-wrap:anywhere}
.d3-dna-state{width:110px}.d3-dna-good{color:#007017!important}.d3-dna-warn{color:#8a5a00!important}.d3-dna-bad{color:#b32d2e!important}
.d3-dna details{margin:16px 0}.d3-dna summary{color:var(--wp-admin-theme-color,#2271b1);cursor:pointer;width:fit-content}.d3-dna pre{overflow-x:auto;padding:12px;background:#fff;border:1px solid #c3c4c7}
@media(max-width:600px){.d3-dna table.widefat>tbody>tr{display:grid;grid-template-columns:1fr auto;border-bottom:1px solid #dcdcde}.d3-dna table.widefat>tbody>tr>*{border:0;width:auto}
.d3-dna table.widefat>tbody>tr>th{padding-bottom:0}.d3-dna table.widefat>tbody>tr>td{grid-column:1/-1;padding-top:4px}.d3-dna table.widefat>tbody>tr>td.d3-dna-state{grid-area:1/2;padding:12px 14px 0}}
</style>';
    }
}
