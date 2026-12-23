const sqlite = require('better-sqlite3');
const nodeCrypto = require('node:crypto');
const APIError = require('./APIError');
const Limits = require('./config/limits');
const environment = require('./environment');

/*

Terminology:
 - SHA-256: A SHA-256 sum in hex format
   Example: 281b3e68790665fde7a4d952e9f43114ceb1778d1ce14fde31371b73db23cfdc
 - md5ext: A MD5 sum and a file extension
   Example: 4626b10e05ba7ec6386b1996e44b0a84.svg

 */

const db = new sqlite(environment.isTest ? ':memory:' : 'unshared.db');

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('secure_delete = FAST');

/*
  BEGIN TRANSACTION;
  ALTER TABLE projects ADD COLUMN created_at INTEGER NOT NULL;
  ALTER TABLE projects ADD COLUMN last_visited_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE projects ADD COLUMN last_loaded_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE projects ADD COLUMN last_started_at INTEGER NOT NULL DEFAULT 0;
  COMMIT;
*/
db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  -- unique ID for project, visible to user
  project_id TEXT PRIMARY KEY NOT NULL,

  -- 1 if all assets have been uploaded
  complete INT NOT NULL,

  -- raw project.json data
  data BLOB NOT NULL,

  project_title TEXT NOT NULL,
  project_description TEXT NOT NULL,

  created_at INTEGER NOT NULL,
  last_visited_at INTEGER NOT NULL DEFAULT 0,
  last_loaded_at INTEGER NOT NULL DEFAULT 0,
  last_started_at INTEGER NOT NULL DEFAULT 0
) STRICT;`);

db.exec(`
CREATE TABLE IF NOT EXISTS ownership_tokens (
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,

  -- secret token to prove project ownership
  ownership_token TEXT NOT NULL,

  PRIMARY KEY(project_id, ownership_token)
) STRICT;`);

db.exec(`
CREATE TABLE IF NOT EXISTS assets (
  -- SHA-256 of data, has already been verified
  asset_sha256 TEXT PRIMARY KEY NOT NULL,

  -- raw asset data
  data BLOB NOT NULL
) STRICT;`);

/*
  BEGIN TRANSACTION;
  CREATE TABLE complete_project_assets_new (
    project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
    asset_sha256 TEXT NOT NULL REFERENCES assets(asset_sha256) ON DELETE CASCADE,
    asset_md5ext TEXT NOT NULL,
    PRIMARY KEY(project_id, asset_md5ext)
  ) STRICT;
  INSERT INTO complete_project_assets_new SELECT project_id, asset_sha256, asset_md5ext FROM complete_project_assets;
  DROP TABLE complete_project_assets;
  ALTER TABLE complete_project_assets_new RENAME TO complete_project_assets;
  COMMIT;
*/
db.exec(`
CREATE TABLE IF NOT EXISTS complete_project_assets (
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,

  -- SHA-256 of the asset
  asset_sha256 TEXT NOT NULL REFERENCES assets(asset_sha256) ON DELETE CASCADE,

  -- user-provided md5ext with file extension
  asset_md5ext TEXT NOT NULL,

  PRIMARY KEY(project_id, asset_md5ext)
) STRICT;`);

db.exec(`
CREATE TABLE IF NOT EXISTS incomplete_project_assets (
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,

  -- user-provided SHA-256 that this asset should have (untrusted)
  asset_sha256 TEXT NOT NULL,

  -- user-provided md5ext with file extension that this asset should have (untrusted)
  asset_md5ext TEXT NOT NULL,

  -- user-provided size in bytes that this asset should have (untrusted)
  asset_size INT NOT NULL,

  PRIMARY KEY(project_id, asset_md5ext)
) STRICT;`);

db.exec(`
CREATE TRIGGER IF NOT EXISTS remove_unused_assets AFTER DELETE ON complete_project_assets
BEGIN
  DELETE FROM assets WHERE asset_sha256=OLD.asset_sha256 AND
    NOT EXISTS (SELECT 1 FROM complete_project_assets WHERE asset_sha256=assets.asset_sha256);
END;`);

db.exec(`CREATE INDEX IF NOT EXISTS complete_project_assets_by_sha256 ON complete_project_assets(asset_sha256);`);
db.exec(`CREATE INDEX IF NOT EXISTS assets_by_size ON assets(length(data));`);

/*
  BEGIN TRANSACTION;
  ALTER TABLE admin_project_reports ADD COLUMN dismissed_at INTEGER;
  COMMIT;
*/
db.exec(`
CREATE TABLE IF NOT EXISTS admin_project_reports (
  report_id INTEGER PRIMARY KEY NOT NULL,
  report_body TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  dismissed_at INTEGER
) STRICT;
`);

db.exec(`
CREATE TABLE IF NOT EXISTS admin_ignored_report_projects (
  -- projects whose new reports are silently discarded
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE
) STRICT;
`);

db.exec(`CREATE INDEX IF NOT EXISTS projects_by_created_at ON projects(created_at);`);

db.exec(`
CREATE TABLE IF NOT EXISTS audit_log (
  log_id INTEGER PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  action TEXT NOT NULL,
  -- not a foreign key so the log outlives deleted projects
  project_id TEXT,
  ip TEXT,
  user_agent TEXT,
  headers TEXT NOT NULL,
  details TEXT NOT NULL
) STRICT;
`);
db.exec(`CREATE INDEX IF NOT EXISTS audit_log_by_project ON audit_log(project_id, action);`);
db.exec(`CREATE INDEX IF NOT EXISTS audit_log_by_ip ON audit_log(ip);`);

const _getTotalProjectDataSize =db.prepare('SELECT sum(length(data)) AS size FROM projects;');
const _getTotalCompleteAssetSize = db.prepare('SELECT sum(length(data)) AS size FROM assets;');
const _getTotalIncompleteAssetSize = db.prepare('SELECT sum(asset_size) AS size FROM incomplete_project_assets;');
const getTotalSizeOfEverything = () => {
  return (
    (_getTotalProjectDataSize.get().size ?? 0) +
    (_getTotalCompleteAssetSize.get().size ?? 0) +
    (_getTotalIncompleteAssetSize.get().size ?? 0)
  );
};

/**
 * @typedef IncompleteProject
 * @property {string} projectId
 * @property {string[]} missingMd5exts
 * @property {string} ownershipToken
 */

/**
 * Maps the md5exts in a project to additional information about them.
 * @typedef {Record<string, {sha256: string; size: number}>} AssetInformation
 */

/**
 * @typedef Report
 * @property {number} reportId
 * @property {string} reportBody
 * @property {string} projectId
 * @property {string} projectTitle
 * @property {string} projectDescription
 * @property {number|null} dismissedAt
 */

const _insertProject = db.prepare(`
  INSERT INTO projects (
    project_id,
    complete,
    data,
    project_title,
    project_description,
    created_at
  ) VALUES (
    ?,
    FALSE,
    ?,
    ?,
    '',
    strftime('%s', 'now')
  );
`);
const createIncompleteProject = db.transaction(
  /**
   * @param {Buffer} encodedProjectJSON
   * @param {{md5exts: string[]}} parsedProject
   * @param {AssetInformation} assetInformation
   * @param {string} projectTitle
   * @returns {IncompleteProject}
   */
  (encodedProjectJSON, parsedProject, assetInformation, projectTitle) => {
    if (encodedProjectJSON.byteLength > Limits.MAX_PROJECT_DATA_SIZE) {
      throw new APIError(400, 'project.json too large');
    }

    if (parsedProject.md5exts.length > Limits.MAX_PROJECT_ASSETS) {
      throw new APIError(400, 'project has too many assets');
    }

    const projectId = nodeCrypto.randomUUID();
    _insertProject.run(projectId, encodedProjectJSON, projectTitle);

    const ownershipToken = createOwnershipToken(projectId);

    const missingMd5exts = [];
    let totalSize = 0;

    for (const md5ext of parsedProject.md5exts) {
      const asset = assetInformation[md5ext];
      if (!asset) {
        throw new APIError(400, `missing asset information: ${md5ext}`);
      }

      if (
        !Number.isSafeInteger(asset.size) ||
        asset.size < 0 ||
        asset.size > Limits.MAX_ASSET_SIZE
      ) {
        throw new APIError(400, `invalid asset size: ${md5ext}`);
      }

      const completeAsset = getCompleteAssetMetadata(asset.sha256);
      if (completeAsset) {
        if (asset.size !== completeAsset.size) {
          throw new APIError(400, 'size of preexisting asset does not match');
        }
        _createCompleteAssetConnection.run(projectId, asset.sha256, md5ext);
      } else {
        missingMd5exts.push(md5ext);
        _createIncompleteAssetConnection.run(projectId, asset.sha256, md5ext, asset.size);
      }

      totalSize += asset.size;
    }

    if (totalSize > Limits.MAX_TOTAL_PROJECT_SIZE) {
      throw new APIError(400, 'total project size is too large');
    }

    if (getTotalSizeOfEverything() > Limits.MAX_EVERYTHING_SIZE) {
      throw new APIError(400, 'the server is out of space');
    }

    return {
      projectId,
      missingMd5exts,
      ownershipToken
    };
  }
);

const _insertOwnershipToken = db.prepare(`
  INSERT INTO ownership_tokens (ownership_token, project_id) VALUES (?, ?);
`);
/**
 * @param {string} projectId
 * @returns {string}
 */
const createOwnershipToken = (projectId) => {
  const token = nodeCrypto.randomUUID();
  _insertOwnershipToken.run(token, projectId);
  return token;
};

const _getCompleteAssetSize = db.prepare(`SELECT length(data) AS size FROM assets WHERE asset_sha256=?;`);
/**
 * @param {string} sha256
 * @returns {{size: number}|null}
 */
const getCompleteAssetMetadata = (sha256) => {
  const result = _getCompleteAssetSize.get(sha256);
  if (!result) {
    return null;
  }
  return {
    size: result.size
  };
};

const _createCompleteAssetConnection = db.prepare(`
  INSERT INTO complete_project_assets (project_id, asset_sha256, asset_md5ext) VALUES (?, ?, ?);
`);

const _createIncompleteAssetConnection = db.prepare(`
  INSERT INTO incomplete_project_assets (project_id, asset_sha256, asset_md5ext, asset_size) VALUES (?, ?, ?, ?);
`);

const _getIncompleteAssetMetadata = db.prepare(`
  SELECT asset_sha256, asset_size FROM incomplete_project_assets WHERE project_id=? AND asset_md5ext=?;
`);
/**
 * @param {string} projectId
 * @param {string} md5ext
 * @returns {{sha256: string; size: number}}
 */
const getIncompleteAssetMetadata = (projectId, md5ext) => {
  const metadata = _getIncompleteAssetMetadata.get(projectId, md5ext);
  if (!metadata) {
    throw new APIError(400, 'unknown asset');
  }
  return {
    sha256: metadata.asset_sha256,
    size: metadata.asset_size
  };
};

const _deleteIncompleteAsset = db.prepare(`
  DELETE FROM incomplete_project_assets WHERE project_id=? AND asset_md5ext=?;
`);
const _createAsset = db.prepare(`
  INSERT INTO assets (asset_sha256, data) VALUES (?, ?) ON CONFLICT DO NOTHING;
`);
const finishIncompleteAsset = db.transaction(
  /**
   * @param {string} projectId
   * @param {string} md5ext
   * @param {Buffer} data
   */
  (projectId, md5ext, data) => {
    const metadata = getIncompleteAssetMetadata(projectId, md5ext);

    if (data.byteLength !== metadata.size) {
      throw new APIError(400, 'size mismatch');
    }

    const expectedMd5 = md5ext.split('.')[0];
    const actualMd5 = nodeCrypto
      .createHash('md5')
      .update(data)
      .digest('hex');
    if (expectedMd5 !== actualMd5) {
      throw new APIError(400, 'md5 mismatch');
    }

    const expectedSha256 = metadata.sha256;
    const actualSha256 = nodeCrypto
      .createHash('sha256')
      .update(data)
      .digest('hex');
    if (expectedSha256 !== actualSha256) {
      throw new APIError(400, 'sha256 mismatch');
    }

    _deleteIncompleteAsset.run(projectId, md5ext);
    _createAsset.run(metadata.sha256, data);
    _createCompleteAssetConnection.run(projectId, metadata.sha256, md5ext);
  }
);

const _hasIncompleteAssets = db.prepare(`
  SELECT 1 FROM incomplete_project_assets WHERE project_id=?;
`);
const _finishIncompleteProject = db.prepare(`
  UPDATE projects SET complete=TRUE WHERE project_id=? AND complete=FALSE RETURNING created_at;
`);
const finishIncompleteProject = db.transaction(
  /**
   * @param {string} projectId
   * @returns {number|null} Seconds since the project was created, or null if it was already complete.
   */
  (projectId) => {
    const hasIncompleteAssets = !!_hasIncompleteAssets.get(projectId);
    if (hasIncompleteAssets) {
      throw new APIError(400, 'project is not complete');
    }
    const result = _finishIncompleteProject.get(projectId);
    if (!result) {
      return null;
    }
    return Math.max(0, Date.now() / 1000 - result.created_at);
  }
);

const _isValidOwnershipToken = db.prepare(`
  SELECT 1 FROM ownership_tokens WHERE project_id=? AND ownership_token=?;
`);
/**
 * @param {string} projectId
 * @param {string} ownershipToken
 * @returns {boolean}
 */
const isValidOwnershipToken = (projectId, ownershipToken) => {
  return !!_isValidOwnershipToken.get(projectId, ownershipToken);
};

const _getCompleteProjectMetadata = db.prepare(`
  SELECT project_title, project_description FROM projects WHERE project_id=? AND complete=TRUE;
`);
/**
 * @param {string} projectId
 * @returns {{title: string; description: string}}
 */
const getCompleteProjectMetadata = (projectId) => {
  const projectMeta = _getCompleteProjectMetadata.get(projectId);
  if (!projectMeta) {
    throw new APIError(404, 'project does not exist');
  }
  return {
    title: projectMeta.project_title,
    description: projectMeta.project_description
  };
};

const _getCompleteAssets = db.prepare(`
  SELECT asset_sha256, asset_md5ext FROM complete_project_assets WHERE project_id=?;
`);
/**
 * @param {string} projectId
 * @returns {Record<string, string>}
 */
const getMd5extToSha256 = (projectId) => {
  const assets = _getCompleteAssets.all(projectId);
  const record = {};
  for (const {asset_sha256, asset_md5ext} of assets) {
    record[asset_md5ext] = asset_sha256;
  }
  return record;
};

const _getCompleteProjectData = db.prepare('SELECT data FROM projects WHERE project_id=? AND complete=TRUE;');
/**
 * @param {string} projectId
 * @returns {Buffer}
 */
const getProjectData = (projectId) => {
  const project = _getCompleteProjectData.get(projectId);
  if (!project) {
    throw new APIError(404, 'project does not exist');
  }
  return project.data;
};

const _getAssetData = db.prepare('SELECT data FROM assets WHERE asset_sha256=?;');
/**
 * @param {string} sha256
 * @returns {Buffer}
 */
const getAssetData = (sha256) => {
  const asset = _getAssetData.get(sha256);
  if (!asset) {
    throw new APIError(404, 'asset does not exist');
  }
  return asset.data;
};

const _setProjectTitle = db.prepare(`UPDATE projects SET project_title=? WHERE project_id=?;`);
/**
 * @param {string} projectId
 * @param {string} title
 */
const setProjectTitle = (projectId, title) => {
  _setProjectTitle.run(title, projectId);
};

const _setProjectDescription = db.prepare(`UPDATE projects SET project_description=? WHERE project_id=?;`);
/**
 * @param {string} projectId
 * @param {string} description
 */
const setProjectDescription = (projectId, description) => {
  _setProjectDescription.run(description, projectId);
};

const _deleteProject = db.prepare(`DELETE FROM projects WHERE project_id=?;`);
/**
 * @param {string} projectId
 * @returns {boolean} true if a project was deleted
 */
const deleteProject = (projectId) => {
  return _deleteProject.run(projectId).changes > 0;
};

const _createReport = db.prepare(`
  INSERT INTO admin_project_reports (project_id, report_body)
  SELECT @projectId, @reportBody WHERE NOT EXISTS (SELECT 1 FROM admin_ignored_report_projects WHERE project_id=@projectId);
`);
/**
 * @param {string} projectId
 * @param {string} reportBody
 * @returns {number|null}
 */
const createReport = (projectId, reportBody) => {
  const result = _createReport.run({projectId, reportBody});
  return result.changes > 0 ? Number(result.lastInsertRowid) : null;
};

const _ignoreReports = db.prepare(`
  INSERT INTO admin_ignored_report_projects (project_id)
  SELECT project_id FROM projects WHERE project_id=? ON CONFLICT DO NOTHING;
`);
const _dismissProjectReports = db.prepare(`
  UPDATE admin_project_reports SET dismissed_at=strftime('%s', 'now')
  WHERE project_id=? AND dismissed_at IS NULL;
`);
const ignoreReports = db.transaction(
  /**
   * @param {string} projectId
   * @returns {boolean}
   */
  (projectId) => {
    const ignored = _ignoreReports.run(projectId).changes > 0;
    _dismissProjectReports.run(projectId);
    return ignored;
  }
);

const _dismissReport = db.prepare(`
  UPDATE admin_project_reports SET dismissed_at=strftime('%s', 'now')
  WHERE report_id=? AND dismissed_at IS NULL
  RETURNING project_id, report_body;
`);
/**
 * @param {number} reportId
 * @returns {{projectId: string; reportBody: string}|null}
 */
const dismissReport = (reportId) => {
  const result = _dismissReport.get(reportId);
  if (!result) {
    return null;
  }
  return {
    projectId: result.project_id,
    reportBody: result.report_body
  };
};

const parseReportRow = (row) => ({
  reportId: row.report_id,
  projectId: row.project_id,
  reportBody: row.report_body,
  projectTitle: row.project_title,
  projectDescription: row.project_description,
  dismissedAt: row.dismissed_at
});

const REPORT_SELECT = `
  SELECT
    report_id,
    project_id,
    report_body,
    project_title,
    project_description,
    dismissed_at
  FROM admin_project_reports INNER JOIN projects USING(project_id)
`;

const _getOpenReports = db.prepare(`${REPORT_SELECT} WHERE dismissed_at IS NULL ORDER BY report_id;`);
/**
 * @returns {Report[]}
 */
const getOpenReports = () => _getOpenReports.all().map(parseReportRow);

const _getDismissedReports = db.prepare(`
  ${REPORT_SELECT} WHERE dismissed_at IS NOT NULL ORDER BY dismissed_at DESC, report_id DESC LIMIT ? OFFSET ?;
`);
/**
 * @param {{limit: number; offset: number}} options
 * @returns {Report[]}
 */
const getDismissedReports = ({limit, offset}) => _getDismissedReports.all(limit, offset).map(parseReportRow);

const _markProjectAsVisited = db.prepare(`UPDATE projects SET last_visited_at = strftime('%s', 'now') WHERE project_id=?;`);
/**
 * @param {string} projectId
 */
const markProjectAsVisited = (projectId) => {
  _markProjectAsVisited.run(projectId);
};

const _markProjectAsLoaded = db.prepare(`UPDATE projects SET last_loaded_at = strftime('%s', 'now') WHERE project_id=?;`);
/**
 * @param {string} projectId
 */
const markProjectAsLoaded = (projectId) => {
  _markProjectAsLoaded.run(projectId);
};

const _markProjectAsStarted = db.prepare(`UPDATE projects SET last_started_at = strftime('%s', 'now') WHERE project_id=?;`);
/**
 * @param {string} projectId
 */
const markProjectAsStarted = (projectId) => {
  _markProjectAsStarted.run(projectId);
};

const _getProjectText = db.prepare(`SELECT project_title, project_description FROM projects WHERE project_id=?;`);
/**
 * @param {string} projectId
 * @returns {{title: string; description: string}|null}
 */
const getProjectText = (projectId) => {
  const result = _getProjectText.get(projectId);
  if (!result) {
    return null;
  }
  return {
    title: result.project_title,
    description: result.project_description
  };
};

const _insertAuditLog = db.prepare(`
  INSERT INTO audit_log (created_at, action, project_id, ip, user_agent, headers, details)
  VALUES (@createdAt, @action, @projectId, @ip, @userAgent, @headers, @details);
`);
/**
 * @typedef AuditLogEntry
 * @property {number} createdAt
 * @property {string} action
 * @property {string|null} projectId
 * @property {string|null} ip
 * @property {string|null} userAgent
 * @property {Record<string, unknown>} headers
 * @property {Record<string, unknown>} details
 */
/**
 * @param {AuditLogEntry} entry
 */
const insertAuditLog = (entry) => {
  _insertAuditLog.run({
    ...entry,
    headers: JSON.stringify(entry.headers),
    details: JSON.stringify(entry.details)
  });
};

/**
 * @typedef {AuditLogEntry & {logId: number}} StoredAuditLogEntry
 */

const parseAuditLogRow = (row) => ({
  logId: row.log_id,
  createdAt: row.created_at,
  action: row.action,
  projectId: row.project_id,
  ip: row.ip,
  userAgent: row.user_agent,
  headers: JSON.parse(row.headers),
  details: JSON.parse(row.details)
});

const _getAuditLog = db.prepare(`
  SELECT * FROM audit_log
  WHERE
    (@projectId IS NULL OR project_id=@projectId) AND
    (@ip IS NULL OR ip=@ip) AND
    (@action IS NULL OR action=@action)
  ORDER BY log_id DESC
  LIMIT @limit OFFSET @offset;
`);
/**
 * @param {{projectId?: string|null; ip?: string|null; action?: string|null; limit: number; offset: number}} options
 * @returns {StoredAuditLogEntry[]}
 */
const getAuditLog = ({projectId = null, ip = null, action = null, limit, offset}) => {
  return _getAuditLog.all({projectId, ip, action, limit, offset}).map(parseAuditLogRow);
};

/**
 * @typedef AdminProjectSummary
 * @property {string} projectId
 * @property {boolean} complete
 * @property {string} title
 * @property {number} createdAt
 * @property {number} lastVisitedAt
 * @property {number} lastLoadedAt
 * @property {number} lastStartedAt
 * @property {number} projectJSONSize
 * @property {number} assetCount
 * @property {number} assetSize
 * @property {number} reportCount
 * @property {string|null} creatorIP
 * @property {string|null} creatorUserAgent
 */

const ADMIN_PROJECT_SUMMARY_SELECT = `
  SELECT
    projects.project_id,
    projects.complete,
    projects.project_title,
    projects.created_at,
    projects.last_visited_at,
    projects.last_loaded_at,
    projects.last_started_at,
    length(projects.data) AS project_json_size,
    (SELECT count(*) FROM complete_project_assets WHERE project_id=projects.project_id) AS asset_count,
    (
      SELECT coalesce(sum(length(assets.data)), 0)
      FROM complete_project_assets INNER JOIN assets USING(asset_sha256)
      WHERE complete_project_assets.project_id=projects.project_id
    ) AS asset_size,
    (SELECT count(*) FROM admin_project_reports WHERE project_id=projects.project_id AND dismissed_at IS NULL) AS report_count,
    creation.ip AS creator_ip,
    creation.user_agent AS creator_user_agent
  FROM projects
  LEFT JOIN audit_log AS creation ON creation.log_id=(
    SELECT min(log_id) FROM audit_log WHERE project_id=projects.project_id AND action='project.create'
  )
`;

const parseAdminProjectSummaryRow = (row) => ({
  projectId: row.project_id,
  complete: !!row.complete,
  title: row.project_title,
  createdAt: row.created_at,
  lastVisitedAt: row.last_visited_at,
  lastLoadedAt: row.last_loaded_at,
  lastStartedAt: row.last_started_at,
  projectJSONSize: row.project_json_size,
  assetCount: row.asset_count,
  assetSize: row.asset_size,
  reportCount: row.report_count,
  creatorIP: row.creator_ip,
  creatorUserAgent: row.creator_user_agent
});

const _getRecentProjects = db.prepare(`
  ${ADMIN_PROJECT_SUMMARY_SELECT}
  WHERE
    @creatorIP IS NULL OR
    projects.project_id IN (SELECT project_id FROM audit_log WHERE ip=@creatorIP AND action='project.create')
  ORDER BY projects.created_at DESC, projects.rowid DESC
  LIMIT @limit OFFSET @offset;
`);
/**
 * @param {{creatorIP?: string|null; limit: number; offset: number}} options
 * @returns {AdminProjectSummary[]}
 */
const getRecentProjects = ({creatorIP = null, limit, offset}) => {
  return _getRecentProjects.all({creatorIP, limit, offset}).map(parseAdminProjectSummaryRow);
};

const _getAdminProject = db.prepare(`
  ${ADMIN_PROJECT_SUMMARY_SELECT}
  WHERE projects.project_id=?;
`);
const _getProjectReports = db.prepare(`
  SELECT report_id, report_body, dismissed_at FROM admin_project_reports WHERE project_id=? ORDER BY report_id;
`);
const _isIgnoringReports = db.prepare(`SELECT 1 FROM admin_ignored_report_projects WHERE project_id=?;`);
const _countOwnershipTokens = db.prepare(`SELECT count(*) AS count FROM ownership_tokens WHERE project_id=?;`);
const _countIncompleteAssets = db.prepare(`SELECT count(*) AS count FROM incomplete_project_assets WHERE project_id=?;`);
/**
 * @param {string} projectId
 * @returns {(AdminProjectSummary & {
 *   description: string;
 *   reports: {reportId: number; reportBody: string; dismissedAt: number|null}[];
 *   ignoringReports: boolean;
 *   ownershipTokenCount: number;
 *   incompleteAssetCount: number;
 * })|null}
 */
const getAdminProject = (projectId) => {
  const row = _getAdminProject.get(projectId);
  if (!row) {
    return null;
  }
  return {
    ...parseAdminProjectSummaryRow(row),
    description: getProjectText(projectId).description,
    reports: _getProjectReports.all(projectId).map((report) => ({
      reportId: report.report_id,
      reportBody: report.report_body,
      dismissedAt: report.dismissed_at
    })),
    ignoringReports: !!_isIgnoringReports.get(projectId),
    ownershipTokenCount: _countOwnershipTokens.get(projectId).count,
    incompleteAssetCount: _countIncompleteAssets.get(projectId).count
  };
};

const _countProjects = db.prepare('SELECT complete, count(*) AS count FROM projects GROUP BY complete;');
/**
 * @returns {{complete: number; incomplete: number}}
 */
const countProjects = () => {
  const counts = {
    complete: 0,
    incomplete: 0
  };
  for (const {complete, count} of _countProjects.all()) {
    counts[complete ? 'complete' : 'incomplete'] += count;
  }
  return counts;
};

const _countAssets = db.prepare('SELECT count(*) AS count FROM assets;');
const countAssets = () => _countAssets.get().count;

const _countReports = db.prepare('SELECT count(*) AS count FROM admin_project_reports WHERE dismissed_at IS NULL;');
const countReports = () => _countReports.get().count;

const getStorageSizes = () => ({
  projectData: _getTotalProjectDataSize.get().size ?? 0,
  assets: _getTotalCompleteAssetSize.get().size ?? 0,
  incompleteAssets: _getTotalIncompleteAssetSize.get().size ?? 0
});

const getDatabaseFileSizes = () => {
  const pageSize = db.pragma('page_size', {simple: true});
  return {
    size: db.pragma('page_count', {simple: true}) * pageSize,
    free: db.pragma('freelist_count', {simple: true}) * pageSize
  };
};

module.exports = {
  countProjects,
  countAssets,
  countReports,
  getStorageSizes,
  getDatabaseFileSizes,
  createIncompleteProject,
  finishIncompleteAsset,
  finishIncompleteProject,
  isValidOwnershipToken,
  getCompleteProjectMetadata,
  getMd5extToSha256,
  getProjectData,
  getCompleteAssetMetadata,
  getAssetData,
  setProjectTitle,
  setProjectDescription,
  deleteProject,
  createReport,
  dismissReport,
  ignoreReports,
  getOpenReports,
  getDismissedReports,
  markProjectAsVisited,
  markProjectAsLoaded,
  markProjectAsStarted,
  getProjectText,
  insertAuditLog,
  getAuditLog,
  getRecentProjects,
  getAdminProject
};
