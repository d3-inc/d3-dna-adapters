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
    said.textContent = 'Testing. This takes about 10 seconds.';
    ask(dna.start)
      .then(function (result) {
        next(result, 5000);
      })
      .catch(failed);
  });
})();
