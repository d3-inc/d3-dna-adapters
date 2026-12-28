// "Test my checkout": starts a test, then asks for its result until there is one.
(function () {
  const dna = window.d3DnaCheckoutTest;
  const button = document.getElementById('d3-dna-test');
  const said = document.getElementById('d3-dna-testing');
  if (!dna || !button || !said) return;

  let tries = 0;

  function ask(action) {
    const body = new URLSearchParams({ action: action, _ajax_nonce: dna.nonce });
    return fetch(dna.url, { method: 'POST', credentials: 'same-origin', body: body }).then(function (answer) {
      if (!answer.ok) throw new Error(answer.status);

      return answer.json();
    });
  }

  function stop(why) {
    button.disabled = false;
    said.textContent = why;
  }

  function failed() {
    stop('This page got no answer. Reload it and try again.');
  }

  function next(result, wait) {
    if (result.state === 'getting_ready') {
      stop('DNA is still getting this shop ready. Wait a minute, then test again.');
      return;
    }

    if (result.state !== 'running') {
      location.href = dna.done;
      return;
    }

    if (++tries > 40) {
      stop('No result yet. Reload this page and test again.');
      return;
    }

    setTimeout(function () {
      ask(dna.read)
        .then(function (again) {
          next(again, 3000);
        })
        .catch(failed);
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
      .catch(failed);
  });
})();

// While the shop connects, or DNA checks who owns it or starts to use its key: shows how that ended without a reload by hand.
(function () {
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
          location.replace(news.next);
          return;
        }

        const checked = document.getElementById('d3-dna-checked');
        if (checked && news.checked) checked.textContent = news.checked;
        again();
      })
      .catch(again);
  }

  function again() {
    left -= 1;
    if (left > 0) setTimeout(look, watch.every);
  }

  again();
})();
