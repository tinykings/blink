import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const auth = readFileSync(new URL('../js/github-auth.js', import.meta.url), 'utf8')
    .replace(/^import .*;\n/, '')
    .replace(/export /g, '')
    .replace('{ GIST_FILENAME };', '');
const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8')
    .replace(/^import [\s\S]*?;\n/gm, '');

function setupFooter(repository, fetch) {
    const listeners = new Map();
    const status = { hidden: true };
    const statusText = {};
    const repoLink = { addEventListener: (event, handler) => listeners.set(event, handler) };
    const elements = {
        'repo-link': repoLink,
        'feed-sync-status': status,
        'feed-sync-text': statusText
    };
    const context = vm.createContext({
        FEED_REPOSITORY: repository,
        LOCAL_DEV: false,
        localStorage: { getItem: key => key === 'blink:github-token' ? 'test-token' : null },
        fetch,
        document: {
            addEventListener: (event, handler) => listeners.set(event, handler),
            getElementById: id => elements[id],
            querySelector: () => null
        },
        window: { addEventListener() {} },
        setTimeout() {},
        clearTimeout() {}
    });
    vm.runInContext(auth, context);
    vm.runInContext(main, context);
    listeners.get('DOMContentLoaded')();
    return {
        repoLink, status, statusText,
        click: () => listeners.get('click')({
            preventDefault: () => assert.fail('GitHub link navigation should proceed')
        })
    };
}

for (const repository of ['someone/my-reader', 'another/fork']) {
    test(`footer links to and refreshes deployed repository ${repository}`, async () => {
        const requests = [];
        const app = setupFooter(repository, async (url, options) => {
            requests.push({ url, options });
            return { ok: true, status: 204 };
        });
        assert.equal(app.repoLink.href, `https://github.com/${repository}`);
        const refresh = app.click();
        await app.click();
        await refresh;
        assert.equal(requests.length, 1);
        const [{ url, options }] = requests;
        assert.equal(url, `https://api.github.com/repos/${repository}/actions/workflows/main.yml/dispatches`);
        assert.equal(options.method, 'POST');
        assert.equal(options.headers.Authorization, 'Bearer test-token');
        assert.deepEqual(JSON.parse(options.body), { ref: 'main' });
        assert.equal(app.statusText.textContent, 'Feed refresh queued.');
    });
}

test('footer reports a failed refresh and allows a retry', async () => {
    let fail = true;
    const app = setupFooter('someone/my-reader', async () => fail
        ? { ok: false, status: 403, json: async () => ({ message: 'Actions access denied' }) }
        : { ok: true, status: 204 });
    await app.click();
    assert.equal(app.status.className, 'feed-sync-status error');
    assert.match(app.statusText.textContent, /Actions access denied/);
    fail = false;
    await app.click();
    assert.equal(app.status.className, 'feed-sync-status success');
});

test('unconfigured local repository uses the project fallback', () => {
    const context = vm.createContext({ FEED_REPOSITORY: '__FEED_REPOSITORY__' });
    vm.runInContext(auth, context);
    assert.equal(vm.runInContext('getFeedRepository()', context), 'tinykings/blink');
});

for (const file of ['index.html', 'index.template.html']) {
    test(`${file} has a GitHub footer link and no feed manager or settings`, () => {
        const html = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
        assert.match(html, /<a id="repo-link"[^>]*class="btn floating-btn github-btn"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/);
        assert.equal((html.match(/id="repo-link"/g) || []).length, 1);
        assert.doesNotMatch(html, /id="(?:settings-link|settings-modal|feeds-modal|manage-feeds-btn|disable-shorts-toggle)"/);
        assert.match(html, /id="setup-gist-id"/);
        assert.match(html, /id="setup-github-token"/);
        assert.match(html, /id="setup-save-btn"/);
        assert.match(html, /id="mark-read-btn"/);
    });
}
