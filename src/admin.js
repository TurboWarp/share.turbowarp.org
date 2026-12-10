// The admin server. It has no authentication of its own: it must only be reachable by moderators,
// e.g. by listening on localhost and exposing it with `tailscale serve`. See src/index.js.

const path = require('node:path');
const express = require('express');
const db = require('./db');
const createRenderer = require('./render');
const {notFound, createErrorHandler} = require('./errors');
const {PUBLIC_URL} = require('./config/brand');
const APIError = require('./APIError');
const metrics = require('./metrics');
const {logOperation} = require('./audit');

const app = express();

app.set('case sensitive routing', true);
app.set('x-powered-by', false);
app.set('query parser', (q) => new URLSearchParams(q));

/**
 * @param {number} ms
 * @returns {string}
 */
const formatTimeMs = (ms) => new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z');

/**
 * @param {number} seconds
 * @returns {string}
 */
const formatTime = (seconds) => seconds ? formatTimeMs(seconds * 1000) : 'never';

/**
 * @param {number} bytes
 * @returns {string}
 */
const formatBytes = (bytes) => {
  if (bytes < 1000) {
    return `${bytes} B`;
  }
  if (bytes < 1000 * 1000) {
    return `${(bytes / 1000).toFixed(1)} kB`;
  }
  return `${(bytes / 1000 / 1000).toFixed(1)} MB`;
};

const render = createRenderer({
  isAdmin: true,
  PUBLIC_URL,
  formatTime,
  formatTimeMs,
  formatBytes
});

app.use((req, res, next) => {
  res.header('X-Content-Type-Options', 'nosniff');
  res.header('X-Frame-Options', 'DENY');
  res.header('Referrer-Policy', 'no-referrer');
  next();
});

// Network access is the only thing protecting this server, so make sure other websites open in
// a moderator's browser can't make it do things. Browsers that don't send Sec-Fetch-Site still
// need a CORS preflight for DELETE, which we never allow.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const site = req.get('sec-fetch-site');
    if (typeof site === 'string' && site !== 'same-origin') {
      throw new APIError(403, 'cross-origin request');
    }
  }
  next();
});

app.use(express.static(path.join(__dirname, '..', 'static')));

const PAGE_SIZE = 100;

/**
 * @param {import('express').Request} req
 * @param {string} name
 * @returns {string|null}
 */
const getQueryString = (req, name) => {
  const value = req.query.get(name);
  return value ? value : null;
};

/**
 * @param {import('express').Request} req
 * @returns {number}
 */
const getOffset = (req) => {
  const offset = +(req.query.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new APIError(400, 'invalid offset');
  }
  return offset;
};

/**
 * @param {string} page
 * @param {Record<string, string|number|null>} params
 * @returns {string}
 */
const adminLink = (page, params) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '' && value !== 0) {
      search.set(key, `${value}`);
    }
  }
  const query = search.toString();
  return query ? `${page}?${query}` : page;
};

app.get('/', (req, res) => {
  if (req.query.get('dismissed')) {
    const offset = getOffset(req);
    const reports = db.getDismissedReports({offset, limit: PAGE_SIZE + 1});
    render(res, 'admin/reports', {
      page: 'reports',
      dismissed: true,
      reports: reports.slice(0, PAGE_SIZE),
      previousPage: offset > 0 ? adminLink('./', {dismissed: 1, offset: Math.max(0, offset - PAGE_SIZE)}) : null,
      nextPage: reports.length > PAGE_SIZE ? adminLink('./', {dismissed: 1, offset: offset + PAGE_SIZE}) : null
    });
  } else {
    render(res, 'admin/reports', {
      page: 'reports',
      dismissed: false,
      reports: db.getOpenReports()
    });
  }
});

app.get('/projects', (req, res) => {
  const creatorIP = getQueryString(req, 'ip');
  const offset = getOffset(req);
  const projects = db.getRecentProjects({creatorIP, offset, limit: PAGE_SIZE + 1});
  render(res, 'admin/projects', {
    page: 'projects',
    projects: projects.slice(0, PAGE_SIZE),
    creatorIP,
    offset,
    previousPage: offset > 0 ? adminLink('projects', {ip: creatorIP, offset: Math.max(0, offset - PAGE_SIZE)}) : null,
    nextPage: projects.length > PAGE_SIZE ? adminLink('projects', {ip: creatorIP, offset: offset + PAGE_SIZE}) : null,
    adminLink
  });
});

app.get('/project', (req, res) => {
  const projectId = getQueryString(req, 'id');
  if (!projectId) {
    throw new APIError(400, 'missing id');
  }
  const project = db.getAdminProject(projectId);
  const log = db.getAuditLog({projectId, offset: 0, limit: PAGE_SIZE + 1});
  render(res, 'admin/project', {
    page: 'project',
    projectId,
    project,
    log: log.slice(0, PAGE_SIZE),
    moreLog: log.length > PAGE_SIZE ? adminLink('log', {project: projectId, offset: PAGE_SIZE}) : null,
    adminLink
  });
});

app.get('/log', (req, res) => {
  const filters = {
    projectId: getQueryString(req, 'project'),
    ip: getQueryString(req, 'ip'),
    action: getQueryString(req, 'action')
  };
  const linkParams = {
    project: filters.projectId,
    ip: filters.ip,
    action: filters.action
  };
  const offset = getOffset(req);
  const log = db.getAuditLog({...filters, offset, limit: PAGE_SIZE + 1});
  render(res, 'admin/log', {
    page: 'log',
    filters,
    log: log.slice(0, PAGE_SIZE),
    offset,
    previousPage: offset > 0 ? adminLink('log', {...linkParams, offset: Math.max(0, offset - PAGE_SIZE)}) : null,
    nextPage: log.length > PAGE_SIZE ? adminLink('log', {...linkParams, offset: offset + PAGE_SIZE}) : null,
    adminLink
  });
});

app.put('/api/reports/:report/dismiss', (req, res) => {
  const reportId = +req.params.report;
  if (!Number.isSafeInteger(reportId)) {
    throw new APIError(400, 'invalid report ID');
  }
  const report = db.dismissReport(reportId);
  if (report) {
    logOperation(req, 'admin.report.dismiss', report.projectId, {reportId, reportBody: report.reportBody});
  }
  res.json({});
});

app.put('/api/projects/:project/ignore-reports', (req, res) => {
  if (db.ignoreReports(req.params.project)) {
    logOperation(req, 'admin.project.ignore-reports', req.params.project);
  }
  res.json({});
});

app.delete('/api/projects/:project', (req, res) => {
  const previous = db.getProjectText(req.params.project);
  // Also deletes the project's reports
  if (db.deleteProject(req.params.project)) {
    logOperation(req, 'admin.project.delete', req.params.project, {previous});
    metrics.projectsDeleted.inc({by: 'admin'});
  }
  res.json({});
});

app.use(notFound);
app.use(createErrorHandler(render));

module.exports = app;
