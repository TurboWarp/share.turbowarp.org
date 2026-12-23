// Must be set before requiring the app so the database is in-memory, even if run without `npm test`
process.env.NODE_ENV = 'test';

const {test} = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const supertest = require('supertest');
const app = require('../src/server');
const adminApp = require('../src/admin');
const db = require('../src/db');
const Limits = require('../src/config/limits');

const {parseProject} = require('../src/parse');

const request = supertest(app);
const adminRequest = supertest(adminApp);

// The naughty word list is obfuscated in the source, so do the same here
const rot13 = (text) => text.replace(/[a-z]/g, (c) => String.fromCharCode((c.charCodeAt(0) - 97 + 13) % 26 + 97));
const NAUGHTY_1 = rot13('shpx');
const NAUGHTY_2 = rot13('fuvg');

const md5 = (data) => crypto.createHash('md5').update(data).digest('hex');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

const makeAsset = (content) => {
  const data = Buffer.from(content);
  return {
    data,
    md5ext: `${md5(data)}.svg`,
    sha256: sha256(data)
  };
};

const makeProjectJSON = (assets) => JSON.stringify({
  targets: [
    {
      isStage: true,
      name: 'Stage',
      costumes: assets.map((asset, i) => ({
        name: `costume${i}`,
        assetId: asset.md5ext.split('.')[0],
        md5ext: asset.md5ext,
        dataFormat: 'svg'
      })),
      sounds: []
    }
  ],
  meta: {
    semver: '3.0.0'
  }
});

const assetInformationFor = (assets) => Object.fromEntries(assets.map((asset) => [
  asset.md5ext,
  {
    sha256: asset.sha256,
    size: asset.data.byteLength
  }
]));

const createProject = async (assets, title = 'Test') => {
  const res = await request.post('/api/projects/new')
    .send({
      project: makeProjectJSON(assets),
      assetInformation: assetInformationFor(assets),
      title
    })
    .expect('Content-Type', /json/)
    .expect(200);
  return res.body;
};

const uploadAsset = (projectId, ownershipToken, asset, data = asset.data) => request
  .post(`/api/projects/${projectId}/assets/${asset.md5ext}`)
  .set('x-ownership-token', ownershipToken)
  .set('content-type', 'application/octet-stream')
  .send(data);

const uploadCompleteProject = async (assets, title) => {
  const project = await createProject(assets, title);
  for (const md5ext of project.missingMd5exts) {
    const asset = assets.find((i) => i.md5ext === md5ext);
    await uploadAsset(project.projectId, project.ownershipToken, asset).expect(200);
  }
  await request.post(`/api/projects/${project.projectId}/complete`)
    .set('x-ownership-token', project.ownershipToken)
    .expect(200);
  return project;
};

test('static pages', async () => {
  for (const path of ['/', '/privacy', '/contact', '/deleted']) {
    const res = await request.get(path)
      .expect('Content-Type', /html/)
      .expect(200);
    assert.ok(res.text.includes('is not affiliated with Scratch'));
  }
  const home = await request.get('/').expect(200);
  assert.ok(home.text.includes('By uploading a project, you agree to our <a href="/privacy">privacy policy</a>'));
  await request.get('/style.css').expect('Content-Type', /css/).expect(200);
  await request.get('/robots.txt').expect(200);
  await request.get('/icons/green-flag-button.svg').expect(200);
  await request.get('/js/parse.js').expect('Content-Type', /javascript/).expect(200);
  await request.get('/js/vendor/jszip.min.js').expect(200);
  await request.get('/js/vendor/scaffolding-full.js').expect(200);
});

test('404', async () => {
  const page = await request.get('/does-not-exist')
    .expect('Content-Type', /html/)
    .expect(404);
  assert.ok(page.text.includes('Error 404'));

  const api = await request.get('/api/does-not-exist')
    .expect('Content-Type', /json/)
    .expect(404);
  assert.strictEqual(api.body.message, 'Not Found');
});

test('full upload flow', async () => {
  const asset = makeAsset(`<svg xmlns="http://www.w3.org/2000/svg">${Math.random()}</svg>`);
  const project = await createProject([asset], '<b>title</b>');
  assert.deepStrictEqual(project.missingMd5exts, [asset.md5ext]);

  // Not visible until complete
  await request.get(`/projects/${project.projectId}`).expect(404);
  await request.get(`/api/projects/${project.projectId}`).expect(404);
  const incompleteAssets = await request.get(`/api/projects/${project.projectId}/assets`).expect(404);
  assert.strictEqual(incompleteAssets.headers['cache-control'], undefined);

  // Can't complete with missing assets
  await request.post(`/api/projects/${project.projectId}/complete`)
    .set('x-ownership-token', project.ownershipToken)
    .expect(400);

  // Asset upload validation
  await uploadAsset(project.projectId, 'wrong', asset).expect(401);
  await request.post(`/api/projects/${project.projectId}/assets/${asset.md5ext}`)
    .set('content-type', 'application/octet-stream')
    .send(asset.data)
    .expect(400);
  const wrongData = Buffer.from(asset.data);
  wrongData[0] ^= 1;
  const mismatch = await uploadAsset(project.projectId, project.ownershipToken, asset, wrongData).expect(400);
  assert.strictEqual(mismatch.body.message, 'md5 mismatch');
  await uploadAsset(project.projectId, project.ownershipToken, asset, Buffer.concat([asset.data, Buffer.from('x')]))
    .expect(400);
  await uploadAsset(project.projectId, project.ownershipToken, asset).expect(200);
  // Already uploaded
  await uploadAsset(project.projectId, project.ownershipToken, asset).expect(400);

  await request.post(`/api/projects/${project.projectId}/complete`)
    .set('x-ownership-token', 'wrong')
    .expect(401);
  await request.post(`/api/projects/${project.projectId}/complete`)
    .set('x-ownership-token', project.ownershipToken)
    .expect(200);

  const page = await request.get(`/projects/${project.projectId}`)
    .expect('Content-Type', /html/)
    .expect(200);
  assert.ok(page.text.includes('&lt;b&gt;title&lt;/b&gt;'));
  assert.ok(!page.text.includes('<b>title</b>'));

  const projectAssets = await request.get(`/api/projects/${project.projectId}/assets`)
    .expect('Content-Type', /json/)
    .expect('Cache-Control', /immutable/)
    .expect(200);
  assert.deepStrictEqual(projectAssets.body, {[asset.md5ext]: asset.sha256});

  const projectData = await request.get(`/api/projects/${project.projectId}`)
    .buffer(true)
    .parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    })
    .expect(200);
  assert.strictEqual(projectData.body.toString(), makeProjectJSON([asset]));

  const assetRes = await request.get(`/api/assets/${asset.sha256}`)
    .expect('Content-Type', 'application/octet-stream')
    .expect('Cache-Control', /immutable/)
    .expect(200);
  assert.ok(Buffer.compare(assetRes.body, asset.data) === 0);

  await request.put(`/api/projects/${project.projectId}/started`).expect(200);
});

test('assets are deduplicated and garbage collected', async () => {
  const asset = makeAsset(`<svg xmlns="http://www.w3.org/2000/svg">${Math.random()}</svg>`);
  const first = await uploadCompleteProject([asset]);

  const second = await createProject([asset]);
  assert.deepStrictEqual(second.missingMd5exts, []);
  await request.post(`/api/projects/${second.projectId}/complete`)
    .set('x-ownership-token', second.ownershipToken)
    .expect(200);

  // Lying about the size of a known asset is rejected
  await request.post('/api/projects/new')
    .send({
      project: makeProjectJSON([asset]),
      assetInformation: {
        [asset.md5ext]: {
          sha256: asset.sha256,
          size: asset.data.byteLength + 1
        }
      },
      title: 'x'
    })
    .expect(400);

  await request.delete(`/api/projects/${first.projectId}`)
    .set('x-ownership-token', first.ownershipToken)
    .expect(200);
  await request.get(`/api/assets/${asset.sha256}`).expect(200);

  await request.delete(`/api/projects/${second.projectId}`)
    .set('x-ownership-token', second.ownershipToken)
    .expect(200);
  await request.get(`/api/assets/${asset.sha256}`).expect(404);
  await request.get(`/projects/${second.projectId}`).expect(404);
  await request.get(`/api/projects/${second.projectId}/assets`).expect(404);
});

test('asset caching', async (t) => {
  const asset = makeAsset(`<svg xmlns="http://www.w3.org/2000/svg">${Math.random()}</svg>`);
  const project = await uploadCompleteProject([asset]);
  const url = `/api/assets/${asset.sha256}`;
  const etag = `"${asset.sha256}"`;

  const getAssetData = t.mock.method(db, 'getAssetData');

  const head = await request.head(url)
    .expect('ETag', etag)
    .expect('Content-Type', 'application/octet-stream')
    .expect(200);
  assert.strictEqual(+head.headers['content-length'], asset.data.byteLength);

  for (const ifNoneMatch of [etag, `W/${etag}`]) {
    await request.get(url)
      .set('If-None-Match', ifNoneMatch)
      .expect('ETag', etag)
      .expect('Cache-Control', /immutable/)
      .expect(304);
  }
  assert.strictEqual(getAssetData.mock.callCount(), 0);

  const changed = await request.get(url)
    .set('If-None-Match', '"something else"')
    .expect('ETag', etag)
    .expect(200);
  assert.ok(Buffer.compare(changed.body, asset.data) === 0);

  await request.delete(`/api/projects/${project.projectId}`)
    .set('x-ownership-token', project.ownershipToken)
    .expect(200);
  await request.get(url).set('If-None-Match', etag).expect(404);
  await request.head(url).expect(404);
});

test('project asset count limit', async () => {
  const assets = Array.from({length: Limits.MAX_PROJECT_ASSETS + 1}, (_, i) => makeAsset(`asset ${i}`));
  const res = await request.post('/api/projects/new')
    .send({project: makeProjectJSON(assets), assetInformation: assetInformationFor(assets), title: 'x'})
    .expect(400);
  assert.ok(res.text.includes('too many assets'));

  const allowed = await createProject(assets.slice(1));
  assert.strictEqual(allowed.missingMd5exts.length, Limits.MAX_PROJECT_ASSETS);
  await request.delete(`/api/projects/${allowed.projectId}`)
    .set('x-ownership-token', allowed.ownershipToken)
    .expect(200);
});

test('invalid new project requests', async () => {
  const asset = makeAsset('<svg></svg>');
  await request.post('/api/projects/new')
    .send({project: '{', assetInformation: {}, title: 'x'})
    .expect(400);
  await request.post('/api/projects/new')
    .send({project: '{"targets":[null]}', assetInformation: {}, title: 'x'})
    .expect(400);
  await request.post('/api/projects/new')
    .send({project: makeProjectJSON([asset]), assetInformation: {}, title: 'x'})
    .expect(400);
  await request.post('/api/projects/new')
    .send({project: makeProjectJSON([asset]), assetInformation: assetInformationFor([asset])})
    .expect(400);
  await request.post('/api/projects/new')
    .set('content-type', 'application/json')
    .send('not json')
    .expect('Content-Type', /json/)
    .expect(400);
  await request.post('/api/projects/new').expect(400);
});

test('custom fonts', async () => {
  const fontData = Buffer.from(`not really a font ${Math.random()}`);
  const font = {
    data: fontData,
    md5ext: `${md5(fontData)}.ttf`,
    sha256: sha256(fontData)
  };
  const costume = makeAsset(`<svg xmlns="http://www.w3.org/2000/svg">${Math.random()}</svg>`);

  const projectJSON = JSON.parse(makeProjectJSON([costume]));
  projectJSON.customFonts = [
    {system: true, family: 'Comic Sans MS', fallback: 'sans-serif'},
    {system: false, family: 'Custom', fallback: 'sans-serif', md5ext: font.md5ext}
  ];
  const projectData = JSON.stringify(projectJSON);
  assert.deepStrictEqual(parseProject(projectData).md5exts, [costume.md5ext, font.md5ext]);

  const res = await request.post('/api/projects/new')
    .send({project: projectData, assetInformation: assetInformationFor([costume, font]), title: 'x'})
    .expect(200);
  assert.deepStrictEqual(res.body.missingMd5exts.sort(), [costume.md5ext, font.md5ext].sort());
  for (const asset of [costume, font]) {
    await uploadAsset(res.body.projectId, res.body.ownershipToken, asset).expect(200);
  }
  await request.post(`/api/projects/${res.body.projectId}/complete`)
    .set('x-ownership-token', res.body.ownershipToken)
    .expect(200);
  const projectAssets = await request.get(`/api/projects/${res.body.projectId}/assets`).expect(200);
  assert.strictEqual(projectAssets.body[font.md5ext], font.sha256);

  const withFonts = (customFonts) => JSON.stringify({...projectJSON, customFonts});
  assert.throws(() => parseProject(withFonts({})), /customFonts is not an array/);
  assert.throws(() => parseProject(withFonts([null])), /font is not an object/);
  assert.throws(() => parseProject(withFonts([{system: false}])), /font md5ext is not string/);
  assert.throws(() => parseProject(withFonts([{system: false, md5ext: 'abc.ttf'}])), /Invalid font md5ext/);
  assert.throws(() => parseProject(withFonts([{system: false, md5ext: `${md5(fontData)}.ttf.ttf`}])), /Invalid font md5ext/);
  assert.throws(() => parseProject(withFonts([{system: false, md5ext: `${md5(fontData)}.exe`}])), /Unknown font format/);
  assert.throws(() => parseProject(withFonts([{system: false, md5ext: `${md5(fontData)}.TTF`}])), /Unknown font format/);
});

test('naughty and long titles are replaced on creation', async () => {
  const naughty = await uploadCompleteProject([], `oh ${NAUGHTY_1}`);
  const page = await request.get(`/projects/${naughty.projectId}`).expect(200);
  assert.ok(page.text.includes('<title>Project - '));

  const long = await uploadCompleteProject([], 'a'.repeat(101));
  const longPage = await request.get(`/projects/${long.projectId}`).expect(200);
  assert.ok(longPage.text.includes('<title>Project - '));
});

test('editing project', async () => {
  const project = await uploadCompleteProject([]);
  const edit = (body, token = project.ownershipToken) => request.post(`/api/projects/${project.projectId}`)
    .set('x-ownership-token', token)
    .send(body);

  await edit({title: 'new'}, 'wrong').expect(401);
  await edit({title: NAUGHTY_2}).expect(400);
  await edit({title: 'a'.repeat(101)}).expect(400);
  await edit({description: NAUGHTY_2}).expect(400);
  await edit({description: 'a'.repeat(10001)}).expect(400);
  await edit({title: 'New title', description: '\nline one & <two>'}).expect(200);

  const page = await request.get(`/projects/${project.projectId}`).expect(200);
  assert.ok(page.text.includes('<title>New title - '));
  assert.ok(page.text.includes('\n\nline one &amp; &lt;two&gt;</textarea>'));
  assert.ok(page.text.includes('<meta name="description" content="\nline one &amp; &lt;two&gt;">'));

  await edit({description: '" onload="alert(1)'}).expect(200);
  const quotePage = await request.get(`/projects/${project.projectId}`).expect(200);
  assert.ok(quotePage.text.includes('content="&quot; onload=&quot;alert(1)"'));

  await request.delete(`/api/projects/${project.projectId}`).expect(400);
  await request.delete(`/api/projects/${project.projectId}`)
    .set('x-ownership-token', 'wrong')
    .expect(401);
});

test('reports and admin server', async () => {
  const project = await uploadCompleteProject([], 'Reported project');

  await request.post(`/api/projects/${project.projectId}/report`)
    .send({body: 'a'.repeat(10001)})
    .expect(400);
  await request.post(`/api/projects/${project.projectId}/report`)
    .send({})
    .expect(400);
  await request.post('/api/projects/does-not-exist/report')
    .send({body: 'this is a report'})
    .expect(404);
  await request.post(`/api/projects/${project.projectId}/report`)
    .send({body: 'this is a <report>'})
    .expect(200);
  await request.post(`/api/projects/${project.projectId}/report`)
    .send({body: 'another report'})
    .expect(200);

  // None of the admin stuff exists on the public server
  await request.get('/admin').expect(404);
  await request.get('/admin/reports').expect(404);
  await request.get('/api/reports/1').expect(404);

  const reports = await adminRequest.get('/').expect(200);
  assert.ok(reports.text.includes('this is a &lt;report&gt;'));
  assert.ok(reports.text.includes(`https://share.turbowarp.org/projects/${project.projectId}`));
  assert.ok(!reports.text.includes('<footer>'));
  await adminRequest.get('/style.css').expect(200);
  await adminRequest.get('/js/admin.js').expect(200);
  await adminRequest.get('/does-not-exist').expect(404);

  const projectReports = () => db.getOpenReports().filter((i) => i.projectId === project.projectId);
  assert.strictEqual(projectReports().length, 2);
  const reportId = projectReports()[0].reportId;

  await adminRequest.put('/api/reports/abc/dismiss').expect(400);
  await adminRequest.put(`/api/reports/${reportId}/dismiss`)
    .set('Sec-Fetch-Site', 'cross-site')
    .expect(403);
  await adminRequest.put(`/api/reports/${reportId}/dismiss`)
    .set('Sec-Fetch-Site', 'same-site')
    .expect(403);
  assert.strictEqual(projectReports().length, 2);
  await adminRequest.put(`/api/reports/${reportId}/dismiss`)
    .set('Sec-Fetch-Site', 'same-origin')
    .expect(200);
  assert.strictEqual(projectReports().length, 1);

  await adminRequest.delete(`/api/projects/${project.projectId}`)
    .set('Sec-Fetch-Site', 'cross-site')
    .expect(403);
  await request.get(`/api/projects/${project.projectId}`).expect(200);
  await adminRequest.delete(`/api/projects/${project.projectId}`).expect(200);
  await request.get(`/api/projects/${project.projectId}`).expect(404);
  assert.strictEqual(projectReports().length, 0);
});

test('ignoring reports for a project', async () => {
  const project = await uploadCompleteProject([], 'Ignored project');
  const otherProject = await uploadCompleteProject([], 'Other project');
  const reportsFor = (p) => db.getOpenReports().filter((i) => i.projectId === p.projectId);
  const report = (p) => request.post(`/api/projects/${p.projectId}/report`)
    .send({body: 'report'})
    .expect(200);

  await report(project);
  await report(project);
  await report(otherProject);
  assert.strictEqual(reportsFor(project).length, 2);

  await adminRequest.put(`/api/projects/${project.projectId}/ignore-reports`)
    .set('Sec-Fetch-Site', 'cross-site')
    .expect(403);
  assert.strictEqual(reportsFor(project).length, 2);

  await adminRequest.put(`/api/projects/${project.projectId}/ignore-reports`).expect(200);
  // Idempotent, and harmless for projects that don't exist
  await adminRequest.put(`/api/projects/${project.projectId}/ignore-reports`).expect(200);
  await adminRequest.put('/api/projects/does-not-exist/ignore-reports').expect(200);
  await request.put(`/api/projects/${project.projectId}/ignore-reports`).expect(404);

  // Existing reports are dismissed and new ones look successful but aren't stored
  assert.strictEqual(reportsFor(project).length, 0);
  assert.strictEqual(db.getDismissedReports({limit: 100, offset: 0}).filter((i) => i.projectId === project.projectId).length, 2);
  await report(project);
  assert.strictEqual(reportsFor(project).length, 0);

  // Other projects are unaffected
  await report(otherProject);
  assert.strictEqual(reportsFor(otherProject).length, 2);

  // Deleting the project cleans up the ignore entry
  await adminRequest.delete(`/api/projects/${project.projectId}`).expect(200);
});

const logFor = (projectId) => db.getAuditLog({projectId, limit: 1000, offset: 0}).reverse();

const latestLogId = () => (db.getAuditLog({limit: 1, offset: 0})[0] || {logId: 0}).logId;
const logSince = (logId) => db.getAuditLog({limit: 1000, offset: 0}).filter((i) => i.logId > logId).reverse();

test('successful operations are audit logged', async () => {
  const asset = makeAsset(`<svg xmlns="http://www.w3.org/2000/svg">${Math.random()}</svg>`);
  const project = await createProject([asset], 'Logged project');
  await uploadAsset(project.projectId, project.ownershipToken, asset).expect(200);
  await request.post(`/api/projects/${project.projectId}/complete`)
    .set('x-ownership-token', project.ownershipToken)
    .expect(200);
  await request.post(`/api/projects/${project.projectId}`)
    .set('x-ownership-token', project.ownershipToken)
    .set('X-Forwarded-For', '203.0.113.1, 198.51.100.7')
    .set('User-Agent', 'test agent')
    .send({title: 'Renamed', description: 'desc'})
    .expect(200);
  await request.post(`/api/projects/${project.projectId}`)
    .set('x-ownership-token', project.ownershipToken)
    .send({})
    .expect(200);
  await request.put(`/api/projects/${project.projectId}/started`).expect(200);
  await request.post(`/api/projects/${project.projectId}/report`)
    .send({body: 'logged report'})
    .expect(200);
  await request.get(`/projects/${project.projectId}`).expect(200);

  const log = logFor(project.projectId);
  assert.deepStrictEqual(log.map((i) => i.action), ['project.create', 'project.edit', 'project.report']);
  const [create, edit, report] = log;

  assert.strictEqual(create.details.title, 'Logged project');
  assert.strictEqual(create.details.titleReplaced, false);
  assert.strictEqual(create.details.assetCount, 1);
  assert.strictEqual(create.details.missingAssetCount, 1);
  assert.ok(create.ip);

  assert.strictEqual(edit.ip, '198.51.100.7');
  assert.strictEqual(edit.userAgent, 'test agent');
  assert.strictEqual(edit.headers['x-forwarded-for'], '203.0.113.1, 198.51.100.7');
  assert.deepStrictEqual(edit.details, {
    previous: {title: 'Logged project', description: ''},
    title: 'Renamed',
    description: 'desc'
  });
  assert.ok(!JSON.stringify(log).includes(project.ownershipToken));
  assert.match(edit.headers['x-ownership-token'], /^sha256:[a-f0-9]{16}$/);

  assert.strictEqual(report.details.body, 'logged report');
  assert.strictEqual(db.getOpenReports().find((i) => i.reportId === report.details.reportId).reportBody, 'logged report');

  await request.delete(`/api/projects/${project.projectId}`)
    .set('x-ownership-token', project.ownershipToken)
    .expect(200);
  const deletion = logFor(project.projectId).at(-1);
  assert.strictEqual(deletion.action, 'project.delete');
  assert.deepStrictEqual(deletion.details.previous, {title: 'Renamed', description: 'desc'});
});

test('failed and rejected operations are not audit logged', async () => {
  const project = await uploadCompleteProject([], 'Unlogged attempts');
  const before = latestLogId();

  await request.post('/api/projects/new').send({title: 'x'}).expect(400);
  await request.post('/api/projects/new').send({project: makeProjectJSON([]), assetInformation: {}, title: 5}).expect(400);
  await request.post('/api/does-not-exist').expect(404);
  await request.post(`/api/projects/${project.projectId}`)
    .set('x-ownership-token', 'wrong')
    .send({title: 'Hijacked'})
    .expect(401);
  await request.post(`/api/projects/${project.projectId}`)
    .set('x-ownership-token', project.ownershipToken)
    .send({title: 'ok', description: 'a'.repeat(10001)})
    .expect(400);
  await request.delete(`/api/projects/${project.projectId}`)
    .set('x-ownership-token', 'wrong')
    .expect(401);
  await request.post(`/api/projects/${project.projectId}/report`)
    .send({body: 'a'.repeat(50000)})
    .expect(400);
  await request.post('/api/projects/does-not-exist/report')
    .send({body: 'report'})
    .expect(404);
  await adminRequest.delete(`/api/projects/${project.projectId}`)
    .set('Sec-Fetch-Site', 'cross-site')
    .expect(403);
  await adminRequest.put('/api/reports/999999/dismiss').expect(200);
  await adminRequest.put('/api/projects/does-not-exist/ignore-reports').expect(200);
  await adminRequest.delete('/api/projects/does-not-exist').expect(200);

  assert.deepStrictEqual(logSince(before), []);

  assert.strictEqual(db.getProjectText(project.projectId).title, 'Unlogged attempts');
});

test('logged values are bounded by validation', async () => {
  const before = latestLogId();
  const project = await createProject([], 'a'.repeat(1000000));
  const [create] = logSince(before);
  assert.strictEqual(create.projectId, project.projectId);
  assert.strictEqual(create.details.title, 'Project');
  assert.strictEqual(create.details.titleReplaced, true);
  assert.ok(JSON.stringify(create).length < 10000);
});

test('admin projects pages', async () => {
  const project = await uploadCompleteProject([], 'Admin <listed> project');
  await request.post(`/api/projects/${project.projectId}/report`)
    .send({body: 'report for admin page'})
    .expect(200);

  const list = await adminRequest.get('/projects').expect(200);
  assert.ok(list.text.includes('Admin &lt;listed&gt; project'));
  assert.ok(list.text.includes(`project?id=${project.projectId}`));
  const creatorIP = logFor(project.projectId)[0].ip;
  assert.ok(list.text.includes(`projects?ip=${encodeURIComponent(creatorIP)}`));
  const sameIP = await adminRequest.get(`/projects?ip=${encodeURIComponent(creatorIP)}`).expect(200);
  assert.ok(sameIP.text.includes('Admin &lt;listed&gt; project'));
  assert.ok(list.text.includes(`data-project-id="${project.projectId}"`));

  const filtered = await adminRequest.get('/projects?ip=192.0.2.1').expect(200);
  assert.ok(!filtered.text.includes('Admin &lt;listed&gt; project'));
  assert.ok(filtered.text.includes('No projects.'));
  await adminRequest.get('/projects?offset=-1').expect(400);
  await adminRequest.get('/projects?offset=abc').expect(400);
  await adminRequest.get('/projects?offset=100').expect(200);

  const detail = await adminRequest.get(`/project?id=${project.projectId}`).expect(200);
  assert.ok(detail.text.includes('Admin &lt;listed&gt; project'));
  assert.ok(detail.text.includes('report for admin page'));
  assert.ok(detail.text.includes('project.create'));
  assert.ok(detail.text.includes('project.report'));
  await adminRequest.get('/project').expect(400);

  const log = await adminRequest.get(`/log?project=${project.projectId}&action=project.report`).expect(200);
  assert.ok(log.text.includes('report for admin page'));
  assert.ok(!log.text.includes('>project.create<'));
  await adminRequest.get('/log').expect(200);

  await adminRequest.delete(`/api/projects/${project.projectId}`).expect(200);
  const deletion = logFor(project.projectId).at(-1);
  assert.strictEqual(deletion.action, 'admin.project.delete');
  assert.strictEqual(deletion.details.previous.title, 'Admin <listed> project');

  const listAfter = await adminRequest.get('/projects').expect(200);
  assert.ok(!listAfter.text.includes(project.projectId));
  const detailAfter = await adminRequest.get(`/project?id=${project.projectId}`).expect(200);
  assert.ok(detailAfter.text.includes('Deleted or never existed'));
  assert.ok(detailAfter.text.includes('admin.project.delete'));
});

test('dismissing a report is logged against its project', async () => {
  const project = await uploadCompleteProject([], 'Dismissed report project');
  await request.post(`/api/projects/${project.projectId}/report`)
    .send({body: 'to be dismissed'})
    .expect(200);
  const reportId = db.getOpenReports().find((i) => i.projectId === project.projectId).reportId;
  await adminRequest.put(`/api/reports/${reportId}/dismiss`).expect(200);
  const dismissal = logFor(project.projectId).at(-1);
  assert.strictEqual(dismissal.action, 'admin.report.dismiss');
  assert.strictEqual(dismissal.details.reportBody, 'to be dismissed');

  assert.ok(!db.getOpenReports().some((i) => i.reportId === reportId));
  const dismissed = db.getDismissedReports({limit: 100, offset: 0}).find((i) => i.reportId === reportId);
  assert.strictEqual(dismissed.reportBody, 'to be dismissed');
  assert.ok(dismissed.dismissedAt > 0);

  const open = await adminRequest.get('/').expect(200);
  assert.ok(!open.text.includes('to be dismissed'));
  const dismissedPage = await adminRequest.get('/?dismissed=1').expect(200);
  assert.ok(dismissedPage.text.includes('to be dismissed'));
  const projectPage = await adminRequest.get(`/project?id=${project.projectId}`).expect(200);
  assert.ok(projectPage.text.includes('to be dismissed'));

  const before = latestLogId();
  await adminRequest.put(`/api/reports/${reportId}/dismiss`).expect(200);
  assert.deepStrictEqual(logSince(before), []);
});
