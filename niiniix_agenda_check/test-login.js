const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureAgenda, loginFeedback } = require('./index');

test('herkent inlogfouten zonder accountgegevens in het resultaat', () => {
  assert.equal(loginFeedback('De gebruikersnaam is niet geregistreerd op deze site.'), 'GEBRUIKERSNAAM_GEWEIGERD');
  assert.equal(loginFeedback('Het wachtwoord dat je hebt ingevoerd voor deze gebruiker is onjuist.'), 'WACHTWOORD_GEWEIGERD');
  assert.equal(loginFeedback('Invalid credentials'), 'GEGEVENS_GEWEIGERD');
  assert.equal(loginFeedback('Enter verification code'), 'EXTRA_CONTROLE');
  assert.equal(loginFeedback('Service tijdelijk niet beschikbaar'), '');
});

// Run with AGENDA_BROWSER_TEST=1 after installing Playwright and its Chromium browser.
test('herstelt sessies en controleert toegang tot de beschermde agenda', {
  skip: process.env.AGENDA_BROWSER_TEST !== '1',
}, async (t) => {
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ executablePath: process.env.AGENDA_CHROMIUM || undefined });
  t.after(() => browser.close());
  for (const [site, origin, calendar, login] of [
    ['WordPress', 'https://privesaunarosmalen.nl', '/wp-admin/admin.php?page=nnx-bookings&nnx_month=2027-12', '/wp-login.php'],
    ['SMG', 'https://hosts.specialmoments.group', '/rooms/804/planning?date=2027-12-14', '/login'],
  ]) {
    await t.test(site, async () => {
      const page = await browser.newPage();
      const attempts = new Map();
      const prefix = site.toLowerCase();
      const options = { [prefix + '_username']: 'fixture', [prefix + '_password']: 'first' };
      let outcome = 'invalid';
      let posts = 0;
      let signedIn = false;
      let extraMarkup = '';
      let submitAttributes = '';
      const form = () => '<form method="post"><input type="text"><input type="password"><button type="submit" ' +
        submitAttributes + '>Log in</button></form>' + extraMarkup;
      await page.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        assert.equal(url.origin, origin);
        if (url.pathname === login) {
          if (request.method() === 'POST') {
            posts++;
            if (outcome === 'success') {
              signedIn = true;
              return route.fulfill({ contentType: 'text/html', body: '<p>Aangemeld</p>' });
            }
            const error = outcome === 'invalid' ? 'Wachtwoord is onjuist' : 'Tijdelijke storing';
            return route.fulfill({ contentType: 'text/html', body: form() + '<div id="login_error">' + error + '</div>' });
          }
          return route.fulfill({ contentType: 'text/html', body: form() });
        }
        if (!signedIn) return route.fulfill({ contentType: 'text/html', body: form() });
        return route.fulfill({ contentType: 'text/html', body: '<h1>Boekingsagenda</h1>' });
      });
      const run = async () => {
        await page.goto(origin + (signedIn ? calendar : login));
        return ensureAgenda(page, site, origin + calendar, async () =>
          page.url() === origin + calendar && await page.getByText('Boekingsagenda').count() === 1,
        options, attempts);
      };
      assert.equal(await run(), false);
      assert.equal(attempts.get(site).reason, 'WACHTWOORD_GEWEIGERD');
      assert.equal(await run(), false);
      assert.equal(posts, 1);
      options[prefix + '_password'] = 'corrected';
      outcome = 'temporary';
      assert.equal(await run(), false);
      assert.equal(attempts.get(site).reason, 'ONBEVESTIGD');
      assert.equal(await run(), false);
      assert.equal(posts, 2);
      attempts.get(site).next = 0;
      outcome = 'success';
      assert.equal(await run(), true);
      assert.equal(posts, 3);
      assert.equal(attempts.has(site), false);
      assert.equal(await run(), true);
      assert.equal(posts, 3);
      signedIn = false;
      submitAttributes = 'formaction="https://invalid.example/"';
      assert.equal(await run(), false);
      assert.equal(attempts.get(site).reason, 'FORMULIER_ONBEKEND');
      assert.equal(posts, 3);
      submitAttributes = '';
      extraMarkup = '<input autocomplete="one-time-code">';
      attempts.get(site).next = 0;
      assert.equal(await run(), false);
      assert.equal(attempts.get(site).reason, 'EXTRA_CONTROLE');
      assert.equal(posts, 3);
      await page.close();
    });
  }
});
