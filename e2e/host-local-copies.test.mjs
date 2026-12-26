// End-to-end test of local copies of published artifacts: two real daemons of one person and the real Node host behind a
// relay that counts Link requests, can be cut and can lose an answer. The cases are in `lib/local-copies.mjs`;
// `cloudflare-local-copies.test.mjs` runs the same ones against the product Worker.
//
import { after, before, describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { findChrome, launch, useBrowserPool } from './lib/browser.mjs';
useBrowserPool();
import { startSite } from './lib/linked-site.mjs';
import { localCopyCases, startTwoComputers } from './lib/local-copies.mjs';
import { browserOff, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

function skip() {
  if (browserOff || !findChrome()) return 'no browser (E2E_BROWSER=0 or no Chrome)';
  const built = ['dist/daemon/shell/index.html', 'dist/daemon/home/index.html', 'dist/server/editors/whiteboard/index.html', 'dist/server/editors/slides/index.html', 'dist/server/support.js'];
  const missing = built.filter(f => !fs.existsSync(path.join(repoRoot, f)));
  return missing.length ? `not built (npm run build): no ${missing.join(', ')}` : false;
}

describe('two computers with copies of published artifacts, and a Node site', { skip: skip() }, () => {
  const ctx = {};

  before(async () => {
    const root = tmpDir('host-local-copies');
    ctx.site = await startSite({ root });
    ctx.owner = await launch({ width: 1280, height: 860 });
    await ctx.site.signIn(ctx.owner);
    [ctx.desk, ctx.laptop] = await startTwoComputers({ root, site: ctx.site, owner: ctx.owner });
  });

  after(async () => {
    await ctx.owner?.close();
    await Promise.all([ctx.desk?.stop(), ctx.laptop?.stop()]);
    await ctx.site?.stop();
    removeTmp();
  });

  localCopyCases(it, ctx);
});
