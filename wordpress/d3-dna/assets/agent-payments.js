(function () {
  const SHOW_TRIES = 6;
  const SHOW_AGAIN_MS = 5000;

  // Puts the page at this address in place of the one on screen. A reload would leave a bare error page where the host kills that request.
  function show(address, giveUp, tries) {
    fetch(address, { credentials: 'same-origin' })
      .then(function (answer) {
        if (!answer.ok) throw new Error(answer.status);

        return answer.text();
      })
      .then(function (html) {
        draw(new DOMParser().parseFromString(html, 'text/html'), address);
      })
      .catch(function () {
        if (tries <= 1) {
          giveUp("Your shop's server didn't answer. Reload this page in a minute.");
          return;
        }

        setTimeout(function () {
          show(address, giveUp, tries - 1);
        }, SHOW_AGAIN_MS);
      });
  }

  function draw(page, address) {
    const content = page.querySelector('.wrap.d3-dna');
    // Signed out: the answer is the sign-in page.
    if (!content) {
      location.href = address;
      return;
    }

    document.querySelector('.wrap.d3-dna').replaceWith(content);
    const inMenu = '#adminmenu a[href$="page=d3-dna"]';
    const link = document.querySelector(inMenu);
    const newLink = page.querySelector(inMenu);
    if (link && newLink) link.innerHTML = newLink.innerHTML;

    const canonical = page.getElementById('wp-admin-canonical');
    history.replaceState(null, '', canonical ? canonical.href : address);
    window.scrollTo(0, 0);

    window.d3DnaCheckoutTest = window.d3DnaWatch = undefined;
    const settings = page.getElementById('d3-dna-agent-payments-js-before');
    if (settings) {
      const script = document.createElement('script');
      script.textContent = settings.textContent;
      document.head.append(script);
    }

    begin();
  }

  // "Test my checkout": starts a test, then asks for its result until there is one.
  function offerTest() {
    const dna = window.d3DnaCheckoutTest;
    const button = document.getElementById('d3-dna-test');
    const said = document.getElementById('d3-dna-testing');
    if (!dna || !button || !said) return;

    let tries = 0;

    function ask(action) {
      const body = new URLSearchParams({ action: action, _ajax_nonce: dna.nonce });
      return fetch(dna.url, { method: 'POST', credentials: 'same-origin', body: body }).then(
        function (answer) {
          if (!answer.ok) throw new Error(answer.status);

          return answer.json();
        }
      );
    }

    function stop(why) {
      button.disabled = false;
      said.textContent = why;
    }

    function next(result, wait) {
      if (result.state === 'getting_ready') {
        stop('DNA is still getting this shop ready. Wait a minute, then test again.');
        return;
      }

      if (result.state !== 'running') {
        show(dna.done, stop, SHOW_TRIES);
        return;
      }

      if (++tries > 40) {
        stop('No result yet. Reload this page and test again.');
        return;
      }

      setTimeout(function () {
        ask(dna.read)
          // One lost answer is not the test's result.
          .catch(function () {
            return { state: 'running' };
          })
          .then(function (again) {
            next(again, 3000);
          });
      }, wait);
    }

    button.addEventListener('click', function () {
      tries = 0;
      button.disabled = true;
      said.textContent = 'Testing. This can take half a minute.';
      ask(dna.start)
        .then(function (result) {
          next(result, 5000);
        })
        .catch(function () {
          stop('This page got no answer. Reload it and try again.');
        });
    });
  }

  // While the shop connects, or DNA checks who owns it or starts to use its key: shows how that ended without a reload by hand.
  function watchSetup() {
    const watch = window.d3DnaWatch;
    if (!watch) return;

    let left = 60;

    function look() {
      if (document.hidden) {
        document.addEventListener('visibilitychange', look, { once: true });
        return;
      }

      fetch(watch.url, { method: 'POST', credentials: 'same-origin', body: new URLSearchParams(watch.body) })
        .then(function (answer) {
          // Signed out, or the page is too old to ask: asking again gets the same.
          if (answer.status >= 400 && answer.status < 500) left = 0;

          if (!answer.ok) throw new Error(answer.status);

          return answer.json();
        })
        .then(function (news) {
          if (!news.waiting) {
            show(news.next, tell, SHOW_TRIES);
            return;
          }

          const checked = document.getElementById('d3-dna-checked');
          if (checked && news.checked) checked.textContent = news.checked;
          again();
        })
        .catch(again);
    }

    function tell(why) {
      const text = document.createElement('p');
      text.textContent = why;
      document.querySelector('.wrap.d3-dna .notice').append(text);
    }

    function again() {
      left -= 1;
      if (left > 0) setTimeout(look, watch.every);
    }

    again();
  }

  function begin() {
    offerTest();
    watchSetup();
  }

  begin();
})();
